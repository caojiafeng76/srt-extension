import { test, expect, afterEach, mock, spyOn } from 'bun:test'
import { AudioTimeline, type CachedLine } from '../src/cache'
import { VideoContext } from '../src/context'
import { Vision } from '../src/vision/player'
import { Frames } from '../src/vision/frames'
import { Speech } from '../src/speech'
import { Ahead } from '../src/ahead'
import { SubtitleWait } from '../src/wait'

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const globals = globalThis as any
const saved = [globals.MediaStreamTrackProcessor, globals.OfflineAudioContext]
afterEach(() => {
  mock.restore()
  ;[globals.MediaStreamTrackProcessor, globals.OfflineAudioContext] = saved
})

function setup() {
  let clock = 100
  spyOn(performance, 'now').mockImplementation(() => clock)
  const stop = mock(() => {})
  const track = { stop }
  let feed: ReadableStreamDefaultController
  globals.MediaStreamTrackProcessor = class {
    readable = new ReadableStream({
      start(controller) {
        feed = controller
      },
    })
  }
  globals.OfflineAudioContext = class {
    async decodeAudioData() {
      return {
        duration: 6,
        numberOfChannels: 1,
        getChannelData: () => new Float32Array(96000).fill(0.5),
      }
    }
  }
  const video = Object.assign(new EventTarget(), {
    paused: false,
    currentTime: 0,
    readyState: 4,
    currentSrc: 'blob:example',
    duration: 24,
    ended: false,
    playbackRate: 1,
    captureStream: () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
    pause() {
      this.paused = true
    },
    async play() {
      this.paused = false
      video.dispatchEvent(new Event('play'))
    },
  })
  const media = video as unknown as HTMLVideoElement
  const wait = new SubtitleWait(
    media,
    () => true,
    () => {},
  )
  const error = mock((_code: string) => {})
  const requests: string[] = []
  let buffered = false
  const hooks = {
    valid: () => true,
    error,
    request: async (message: any): Promise<any> => {
      requests.push(message.type)
      if (message.type === 'ahead') return buffered ? { buffer: 'AA==', start: 0 } : {}
      if (message.type === 'recognize') return { text: 'Hello' }
      return { groups: [{ zh: '你好' }] }
    },
  }
  async function frames(seconds: number, tone = true) {
    for (let i = 0; i < Math.round(seconds * 50); i++) {
      feed.enqueue({
        numberOfFrames: 320,
        numberOfChannels: 1,
        sampleRate: 16000,
        copyTo: (samples: Float32Array) => samples.fill(tone ? 0.5 : 0),
        close() {},
      })
    }
    video.currentTime += seconds
    await settle()
  }
  return {
    media,
    video,
    wait,
    hooks,
    frames,
    stop,
    requests,
    error,
    advance: (ms: number) => (clock += ms),
    buffer: () => (buffered = true),
  }
}

test('回放已缓存的语音不创建音轨，不暂停，不提交任何请求', async () => {
  const s = setup()
  const captured = spyOn(s.video, 'captureStream')
  const cached = new AudioTimeline([{ start: 0, end: 3, text: 'line', zh: '译文' }])
  const hooks = { ...s.hooks, cached }
  const live = new Speech(s.media, hooks, 'en', s.wait)
  const ahead = new Ahead(s.media, hooks, 'en', s.wait, () => {})
  for (const time of [0, 1, 2.9]) {
    s.video.currentTime = time
    live.tick()
    ahead.tick()
    await settle()
    expect(s.video.paused).toBe(false)
  }
  expect(captured).not.toHaveBeenCalled()
  expect(s.requests).toEqual([])
  live.close()
  ahead.close()
  s.wait.dispose()
})

test('音频预读跨过两段缓存只提交中间缺失的两秒，不携带旧译文', async () => {
  const s = setup()
  s.buffer()
  s.video.duration = 6
  const lines: CachedLine[] = []
  const saved = { text: 'private transcription', zh: '之前的译文' }
  const cached = new AudioTimeline([
    { ...saved, start: 0, end: 2 },
    { ...saved, start: 4, end: 6 },
  ])
  const requests: any[] = []
  const ahead = new Ahead(
    s.media,
    {
      ...s.hooks,
      cached,
      save: (line) => lines.push(line),
      request: async (m: any) => {
        requests.push(m)
        return s.hooks.request(m)
      },
    },
    'en',
    s.wait,
    () => {},
  )
  ahead.tick()
  s.video.currentTime = 2
  for (let i = 0; i < 3; i++) {
    ahead.tick()
    await settle()
  }
  expect(s.requests).toEqual(['ahead', 'recognize', 'translate'])
  expect(atob(requests[1].pcm).length).toBe(2 * 16000 * 2)
  expect(requests[2].previous).toEqual([])
  expect(requests[2].batch.before).toEqual([])
  expect(lines).toEqual([{ start: 2, end: 4, text: 'Hello', zh: '你好' }])
  ahead.close()
  s.wait.dispose()
})

test('实时专名同步显示，关闭增强后不传递旧术语或历史', async () => {
  const s = setup()
  const context = new VideoContext(async () => undefined)
  context.select('audio', 'PyTorch tutorial')
  const batches: any[] = []
  const speech = new Speech(
    s.media,
    {
      ...s.hooks,
      context,
      request: async (m: any) => {
        if (m.type === 'recognize') return { text: 'pie torch' }
        batches.push(m)
        return {
          groups: [
            { zh: 'PyTorch', edits: context.enabled ? [{ start: 0, end: 9, to: 'PyTorch' }] : [] },
          ],
        }
      },
    },
    'en',
  )
  speech.tick()
  async function speak() {
    await s.frames(1)
    await s.frames(0.7, false)
    return speech.tick()
  }
  expect((await speak()).original).toBe('PyTorch')
  await speak()
  expect(batches[1].batch.before).toEqual(['PyTorch'])
  context.configure(false, 3)
  expect((await speak()).original).toBe('pie torch')
  expect(batches[2].previous).toEqual([])
  expect(batches[2].batch.before).toEqual([])
  expect(batches[2].context).toBeUndefined()
  speech.close()
  s.wait.dispose()
})

for (const stage of ['recognize', 'translate', 'completed'])
  test('预读中关闭上下文不会重发音频 ' + stage, async () => {
    const s = setup()
    s.buffer()
    const context = new VideoContext(async () => undefined)
    context.select('audio', 'Lecture')
    const calls: string[] = []
    const pending = Promise.withResolvers<void>()
    const ahead = new Ahead(
      s.media,
      {
        ...s.hooks,
        context,
        request: async (m: any) => {
          if (m.type === 'ahead') return s.hooks.request(m)
          calls.push(m.type)
          if (stage === m.type) await pending.promise
          return m.type === 'recognize'
            ? { text: 'pie torch' }
            : { groups: [{ zh: '译文', edits: [{ start: 0, end: 9, to: 'PyTorch' }] }] }
        },
      },
      'en',
      s.wait,
      () => {},
    )
    ahead.tick()
    await settle()
    ahead.tick()
    await settle()
    context.configure(false, 3)
    pending.resolve()
    await settle()
    for (let i = 0; i < 3; i++) {
      ahead.tick()
      await settle()
    }
    expect(calls.filter((c) => c === 'recognize')).toHaveLength(1)
    expect(ahead.tick().original).toBe(stage === 'completed' ? 'PyTorch' : '')
    expect(s.error).not.toHaveBeenCalled()
    ahead.close()
    s.wait.dispose()
  })

test('实时识别在自然停顿时暂停，等待和阅读期间保持连接，恢复时清屏', async () => {
  const s = setup()
  const speech = new Speech(s.media, s.hooks, 'en', s.wait)
  speech.tick()
  await s.frames(1)
  await s.frames(0.7, false)
  expect(s.video.paused).toBeTrue()
  expect(speech.tick().zh).toBe('你好')
  s.advance(700)
  expect(speech.tick().zh).toBe('你好')
  expect(s.stop).not.toHaveBeenCalled()
  s.advance(400)
  expect(speech.tick().zh).toBe('')
  expect(s.video.paused).toBeFalse()
  await s.frames(1)
  await s.frames(0.7, false)
  expect(s.video.paused).toBeTrue()
  expect(s.requests).toEqual(['recognize', 'translate', 'recognize', 'translate'])
  await s.video.play()
  expect(speech.tick().zh).toBe('')
  speech.close()
  s.wait.dispose()
})

test('关闭同步后，实时识别仍可翻译，检测到停顿也不暂停', async () => {
  const s = setup()
  const speech = new Speech(s.media, s.hooks, 'en')
  speech.tick()
  await s.frames(1)
  await s.frames(0.7, false)
  expect(s.video.paused).toBeFalse()
  expect(speech.tick().zh).toBe('你好')
  speech.close()
  s.wait.dispose()
})

test('识别到静音或噪声但没有文本时，立即放行', async () => {
  const s = setup()
  s.hooks.request = async () => ({ text: '' })
  const speech = new Speech(s.media, s.hooks, 'en', s.wait)
  speech.tick()
  await s.frames(1)
  await s.frames(0.7, false)
  expect(s.video.paused).toBeFalse()
  expect(speech.tick().zh).toBe('')
  expect(s.error).not.toHaveBeenCalled()
  speech.close()
  s.wait.dispose()
})

test('六秒硬切和用户自己暂停均不触发同步等待', async () => {
  const s = setup()
  const speech = new Speech(s.media, s.hooks, 'en', s.wait)
  speech.tick()
  await s.frames(6)
  expect(s.requests).toEqual(['recognize', 'translate'])
  expect(s.wait.holding).toBeFalse()
  await s.frames(1)
  s.video.pause()
  speech.tick()
  s.advance(600)
  speech.tick()
  await settle()
  expect(s.wait.holding).toBeFalse()
  expect(s.video.paused).toBeTrue()
  expect(s.stop).toHaveBeenCalledTimes(1)
  await s.video.play()
  speech.tick()
  await s.frames(0.1)
  expect(speech.tick().zh).toBe('')
  speech.close()
  s.wait.dispose()
})

for (const stage of ['recognize', 'translate'])
  test('手动跳过后忽略迟到的 ' + stage, async () => {
    const s = setup()
    let complete!: (value: unknown) => void
    const request = s.hooks.request
    s.hooks.request = async (m) =>
      m.type === stage ? new Promise((resolve) => (complete = resolve)) : request(m)
    const speech = new Speech(s.media, s.hooks, 'en', s.wait)
    speech.tick()
    await s.frames(1)
    await s.frames(0.7, false)
    expect(s.wait.holding).toBeTrue()
    await s.video.play()
    complete({ text: 'late', groups: [{ zh: '迟到' }] })
    await settle()
    expect(speech.tick()).toEqual({ original: '', zh: '', busy: false })
    expect(s.video.paused).toBeFalse()
    expect(s.error).not.toHaveBeenCalled()
    speech.close()
    s.wait.dispose()
  })

test('手动跳过后，首段预读时间校正不会重复暂停，过期结果不显示', async () => {
  const s = setup()
  s.video.currentTime = 0.08
  s.buffer()
  let done!: (value: unknown) => void
  const request = s.hooks.request
  s.hooks.request = async (m) =>
    m.type === 'translate' ? new Promise((resolve) => (done = resolve)) : request(m)
  const ahead = new Ahead(s.media, s.hooks, 'en', s.wait, () => {})
  ahead.tick()
  expect(s.wait.holding).toBeTrue()
  await s.video.play()
  await settle()
  ahead.tick()
  await settle()
  expect(s.video.paused).toBeFalse()
  s.video.currentTime = 6.1
  done({ groups: [{ zh: '迟到' }] })
  await settle()
  expect(ahead.tick().zh).toBe('')
  expect(s.error).not.toHaveBeenCalled()
  ahead.close()
  s.wait.dispose()
})

test('两倍速播放已确认的静音不等待，只在下一句前等一次', async () => {
  const s = setup()
  s.buffer()
  s.video.playbackRate = 2
  globals.OfflineAudioContext = class {
    async decodeAudioData() {
      return {
        duration: 6,
        numberOfChannels: 1,
        getChannelData: () => new Float32Array(96000).fill(0.5, 3 * 16000),
      }
    }
  }
  let done!: (value: unknown) => void
  const request = s.hooks.request
  s.hooks.request = async (m) =>
    m.type === 'translate' ? new Promise((resolve) => (done = resolve)) : request(m)
  const ahead = new Ahead(s.media, s.hooks, 'en', s.wait, () => {})
  ahead.tick()
  await settle()
  ahead.tick()
  await settle()
  expect(s.video.paused).toBeFalse()
  s.video.currentTime = 2
  expect(ahead.tick().zh).toBe('')
  expect(s.video.paused).toBeFalse()
  s.video.currentTime = 2.7
  expect(ahead.tick().zh).toBe('')
  expect(s.video.paused).toBeTrue()
  done({ groups: [{ zh: '第二句' }] })
  await settle()
  expect(ahead.tick().zh).toBe('')
  expect(s.video.paused).toBeFalse()
  s.video.currentTime = 3
  expect(ahead.tick().zh).toBe('第二句')
  s.video.currentTime = 6
  expect(ahead.tick().zh).toBe('')
  ahead.close()
  s.wait.dispose()
})

test('预读断档后临时实时收音，恢复时从未识别的尾部接续', async () => {
  const s = setup()
  const modes: boolean[] = []
  const sizes: number[] = []
  const request = s.hooks.request
  s.hooks.request = async (m) => {
    if (m.type === 'recognize') sizes.push(atob(m.pcm).length / 32000)
    return request(m)
  }
  const ahead = new Ahead(s.media, s.hooks, 'en', s.wait, (live) => modes.push(live))
  ahead.tick()
  await settle()
  s.advance(1650)
  ahead.tick()
  await settle()
  expect(modes).toEqual([true])
  expect(s.video.paused).toBeFalse()
  ahead.tick()
  await s.frames(1)
  await s.frames(0.7, false)
  expect(ahead.tick().zh).toBe('你好')
  s.buffer()
  s.advance(2000)
  ahead.tick()
  await settle()
  ahead.tick()
  await settle()
  expect(modes).toEqual([true, false])
  expect(s.stop).toHaveBeenCalledTimes(1)
  ahead.tick()
  await settle()
  expect(ahead.tick().zh).toBe('你好')
  expect(ahead.count).toBe(2)
  // 20 ms frames reach the 650 ms gap at 660 ms. The media clock is
  // at 1.7 s when the capture batch drains, leaving 4.3 s unsubmitted.
  expect(sizes).toEqual([1.66, 4.3])
  expect(s.error).not.toHaveBeenCalled()
  expect(s.video.paused).toBeFalse()
  ahead.close()
  s.wait.dispose()
})

for (const path of ['live', 'ahead']) {
  test('画面修正不重发音频，不改变原始历史或阅读时间 ' + path, async () => {
    const s = setup()
    const calls: string[] = []
    const waiting = Promise.withResolvers<void>()
    const hooks = {
      ...s.hooks,
      request: async (m: any) => {
        if (m.type === 'ahead') return s.hooks.request(m)
        calls.push(m.type)
        if (m.type === 'recognize') return { text: 'Use pie torch.' }
        if (path === 'live') await waiting.promise
        return { groups: [{ zh: '普通译文' }] }
      },
    }
    const reader =
      path === 'live'
        ? new Speech(s.media, hooks, 'en', s.wait)
        : new Ahead(s.media, hooks, 'en', s.wait, () => {})
    let images = 0
    spyOn(Frames.prototype, 'pick').mockReturnValue({
      end: { url: 'local', time: 0.9, serial: 1, scene: 1 },
      before: undefined,
    })
    const vision = new Vision(
      s.media,
      'test',
      async (m: any) => {
        if (m.type === 'visionState') return { grant: 'g', scope: 'once', limit: 360 }
        images++
        expect(m.input.lines[0].original).toBe('Use pie torch.')
        expect(m.input.speech).toBeTrue()
        return {
          data: {
            scene: 'editor',
            terms: ['PyTorch'],
            revisions: [{ index: 0, original: 'Use PyTorch.', zh: '使用 PyTorch。' }],
          },
        }
      },
      () => true,
    )
    await vision.configure()
    s.buffer()
    reader.tick()
    if (path === 'live') {
      await s.frames(1)
      await s.frames(0.7, false)
    } else {
      await settle()
      reader.tick()
      await settle()
    }
    const draw = () => {
      const line = reader.tick()
      const t = line.target!
      return vision.tick('audio', {
        ...t,
        key: t,
        original: 'original' in t ? t.original : t.text,
      })!
    }
    expect(draw().zh).toBe(path === 'live' ? '' : '普通译文')
    waiting.resolve()
    await settle()
    expect(draw().original).toBe('Use PyTorch.')
    expect(draw().zh).toBe('使用 PyTorch。')
    expect(reader.tick().original).toBe('Use pie torch.')
    expect(images).toBe(1)
    expect(calls).toEqual(['recognize', 'translate'])
    if (path === 'live') {
      s.advance(1100)
      expect(reader.tick().zh).toBe('')
      expect(s.video.paused).toBeFalse()
    }
    reader.close()
    vision.close()
    s.wait.dispose()
  })
}
