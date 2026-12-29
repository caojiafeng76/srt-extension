import { test, expect, afterEach, mock, spyOn } from 'bun:test'
import { AudioTimeline, type CachedLine } from '../src/cache'
import { VideoContext } from '../src/context'
import { Vision } from '../src/vision/player'
import { Frames } from '../src/vision/frames'
import { Speech, speechCues } from '../src/speech'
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
  const stages: Array<string | undefined> = []
  const wait = new SubtitleWait(
    media,
    () => true,
    () => {},
    (stage) => stages.push(stage),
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
    stages,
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

test('实时识别在自然停顿时等待，译文就绪即续播，阅读时保持连接', async () => {
  const s = setup()
  const speech = new Speech(s.media, s.hooks, 'en', s.wait)
  speech.tick()
  await s.frames(1)
  await s.frames(0.7, false)
  expect(s.video.paused).toBeFalse()
  expect(speech.tick().zh).toBe('你好')
  expect(s.stages).toEqual(['recognize', 'translate', undefined])
  s.advance(700)
  expect(speech.tick().zh).toBe('你好')
  expect(s.stop).not.toHaveBeenCalled()
  s.advance(400)
  expect(speech.tick().zh).toBe('')
  expect(s.stages.at(-1)).toBeUndefined()
  expect(s.video.paused).toBeFalse()
  await s.frames(1)
  await s.frames(0.7, false)
  expect(s.video.paused).toBeFalse()
  expect(s.requests).toEqual(['recognize', 'translate', 'recognize', 'translate'])
  expect(speech.tick().zh).toBe('你好')
  speech.close()
  s.wait.dispose()
})

for (const mode of ['live', 'ahead', 'avoid']) {
  test('同一段语音中的三句话依次显示，保留每句译文和时间 ' + mode, async () => {
    const s = setup()
    const text = ['Open it.', 'Save it.', 'Run it!']
    const zh = ['打开。', '保存。', '运行！']
    const saved: CachedLine[] = []
    const calls: string[] = []
    const hooks = {
      ...s.hooks,
      originalOnly: () => mode === 'avoid',
      save: (line: CachedLine) => saved.push(line),
      request: async (m: any) => {
        if (m.type === 'ahead') return s.hooks.request(m)
        calls.push(m.type)
        if (m.type === 'recognize') return { text: text.join(' ') }
        expect(m.batch.rows.map((r: any) => r.text)).toEqual(text)
        return { groups: zh.map((zh) => ({ zh })) }
      },
    }
    s.buffer()
    const reader =
      mode === 'ahead'
        ? new Ahead(s.media, hooks, 'en', s.wait, () => {})
        : new Speech(s.media, hooks, 'en', s.wait)
    reader.tick()
    if (mode === 'ahead') {
      await settle()
      reader.tick()
      await settle()
    } else {
      await s.frames(2)
      await s.frames(0.7, false)
    }
    expect(calls).toEqual(mode === 'avoid' ? ['recognize'] : ['recognize', 'translate'])
    expect(saved.map((l) => l.text)).toEqual(text)
    expect(saved[1].end).toBe(saved[2].start)
    expect(reader.count).toBe(3)
    for (let i = 0; i < 3; i++) {
      if (mode === 'ahead') s.video.currentTime = saved[i].start
      const line = reader.tick()
      expect(line.original).toBe(text[i])
      expect(line.zh).toBe(mode === 'avoid' ? '' : zh[i])
      expect(s.video.paused).toBeFalse()
      s.advance(1010)
    }
    if (mode !== 'ahead') {
      expect(reader.tick().zh).toBe('')
      expect(s.video.paused).toBeFalse()
    }
    expect(s.error).not.toHaveBeenCalled()
    reader.close()
    s.wait.dispose()
  })
}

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

test('连续说话满六秒就提交，但不打断播放', async () => {
  const s = setup()
  const speech = new Speech(s.media, s.hooks, 'en', s.wait)
  speech.tick()
  s.video.duration = 60
  await s.frames(5)
  expect(s.video.paused).toBeFalse()
  expect(s.requests).toHaveLength(0)
  await s.frames(1)
  expect(s.video.paused).toBeFalse()
  expect(speech.tick().zh).toBe('你好')
  s.advance(6010)
  expect(speech.tick().zh).toBe('')
  expect(s.video.paused).toBeFalse()
  speech.close()
  s.wait.dispose()
})

test('连续两段收音均不超过 6 秒', async () => {
  const s = setup()
  s.video.duration = 60
  const sizes: number[] = []
  const request = s.hooks.request
  s.hooks.request = async (m) => {
    if (m.type === 'recognize') sizes.push(atob(m.pcm).length / 32000)
    return request(m)
  }
  const speech = new Speech(s.media, s.hooks, '')
  speech.tick()
  await s.frames(6)
  expect(sizes).toEqual([6])
  await s.frames(5)
  expect(sizes).toEqual([6])
  await s.frames(1)
  expect(sizes).toEqual([6, 6])
  speech.close()
  s.wait.dispose()
})

test('YouTube 六秒硬切和用户自己暂停均不触发同步等待', async () => {
  const s = setup()
  const speech = new Speech(s.media, s.hooks, 'en', s.wait)
  speech.tick()
  s.video.duration = 60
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

test('手动跳过上一段后，下一段在五秒内独立等待和恢复', async () => {
  const s = setup()
  const held = Promise.withResolvers<void>()
  const request = s.hooks.request
  let first = true
  s.hooks.request = async (msg) => {
    if (first) {
      first = false
      await held.promise
    }
    return request(msg)
  }
  const speech = new Speech(s.media, s.hooks, 'en', s.wait)
  speech.tick()
  await s.frames(1)
  await s.frames(0.7, false)
  expect(s.wait.holding).toBeTrue()
  await s.video.play()
  await s.frames(1)
  await s.frames(0.7, false)
  s.advance(4500)
  speech.tick()
  expect(s.wait.holding).toBeTrue()
  expect(s.video.paused).toBeTrue()
  held.resolve()
  await settle()
  expect(s.requests).toEqual(['recognize', 'recognize', 'translate'])
  expect(speech.tick().zh).toBe('你好')
  s.advance(1100)
  speech.tick()
  expect(s.video.paused).toBeFalse()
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

test('连续切段不能让尚未返回的上一段失效，按顺序缓存和阅读', async () => {
  const s = setup()
  const first = Promise.withResolvers<void>()
  const saved: CachedLine[] = []
  let count = 0
  const live = new Speech(
    s.media,
    {
      ...s.hooks,
      save: (line) => saved.push(line),
      request: async (m: any) => {
        if (m.type === 'recognize') {
          if (++count === 1) await first.promise
          return { text: count === 1 ? 'First.' : 'Second.' }
        }
        return { groups: [{ zh: count === 1 ? '第一句' : '第二句' }] }
      },
    },
    'en',
    s.wait,
  )
  live.tick()
  await s.frames(6)
  await s.frames(1)
  await s.frames(0.66, false)
  expect(s.wait.holding).toBeTrue()
  first.resolve()
  await settle()
  expect(saved.map((l) => l.text)).toEqual(['First.', 'Second.'])
  expect(live.tick().zh).toBe('第一句')
  s.advance(1050)
  expect(live.tick().zh).toBe('第二句')
  s.advance(1050)
  expect(live.tick().zh).toBe('')
  expect(s.video.paused).toBeFalse()
  live.close()
  s.wait.dispose()
})

test('实时校对耗时超过单句显示时长，结束时立即恢复并保留字幕', async () => {
  const s = setup()
  let pending = true
  const speech = new Speech(
    s.media,
    {
      ...s.hooks,
      request: async (m: any) =>
        m.type === 'recognize' ? { text: 'Ready.' } : { groups: [{ zh: '就绪。' }] },
      pending: () => pending,
    },
    'en',
    s.wait,
  )
  speech.tick()
  await s.frames(1)
  await s.frames(0.7, false)
  expect(s.wait.holding).toBeTrue()
  s.advance(2600)
  pending = false
  expect(speech.tick().zh).toBe('就绪。')
  expect(s.video.paused).toBeFalse()
  s.advance(1100)
  expect(speech.tick().zh).toBe('')
  speech.close()
  s.wait.dispose()
})

test('实时语音首句译好就继续，次句校对不能再暂停', async () => {
  const s = setup()
  let pending: CachedLine | undefined
  const speech = new Speech(
    s.media,
    {
      ...s.hooks,
      request: async (m: any) =>
        m.type === 'recognize'
          ? { text: 'Ready. Never commit.' }
          : { groups: [{ zh: '就绪。' }, { zh: '提交。' }] },
      check: (lines) => {
        pending = lines[1]
      },
      pending: (l) => l === pending,
    },
    'en',
    s.wait,
  )
  speech.tick()
  await s.frames(1)
  await s.frames(0.7, false)
  expect(speech.tick().zh).toBe('就绪。')
  expect(s.video.paused).toBeFalse()
  s.advance(1100)
  expect(speech.tick().subject).toBe(pending!)
  expect(s.wait.holding).toBeFalse()
  pending!.zh = '不要提交。'
  pending = undefined
  expect(speech.tick().zh).toBe('不要提交。')
  expect(s.stages.at(-1)).toBeUndefined()
  s.advance(3100)
  speech.tick()
  expect(s.video.paused).toBeFalse()
  speech.close()
  s.wait.dispose()
})

test('段内较短停顿按照实际发声位置换句，倍速回放保留时间', () => {
  // The second phrase starts at 4s, not the 3s midpoint of two equal strings.
  const pcm = new Int16Array(6 * 16000).fill(2000)
  pcm.fill(0, 3840 * 16, 4000 * 16)
  for (const rate of [1, 2]) {
    const cues = speechCues({ start: 10, end: 10 + 6 * rate, text: 'Open it. Save it.' }, pcm)
    const boundary = 10 + 4 * rate
    expect(cues[0].end).toBeCloseTo(boundary, 6)
    const timeline = new AudioTimeline(cues.map((c, i) => ({ ...c, zh: i ? '保存。' : '打开。' })))
    expect(timeline.at(boundary - 0.01)?.zh).toBe('打开。')
    expect(timeline.at(boundary + 0.01)?.zh).toBe('保存。')
  }
})
test('第 12 秒预读耗尽转实时，持续讲话时 6 秒后即提交，未读完的字幕不被预读取代', async () => {
  const s = setup()
  const modes: boolean[] = []
  const at: number[] = []
  s.video.currentTime = 12
  s.video.duration = 90
  const ahead = new Ahead(
    s.media,
    {
      ...s.hooks,
      request: async (m: any) => {
        if (m.type === 'recognize') at.push(s.video.currentTime)
        if (m.type === 'ahead' && at.length) return { buffer: 'AA==', start: 18 }
        return s.hooks.request(m)
      },
    },
    'en',
    s.wait,
    (live) => modes.push(live),
  )
  ahead.tick()
  await settle()
  s.advance(1650)
  ahead.tick()
  await settle()
  expect(modes).toEqual([true])
  ahead.tick()
  await s.frames(5)
  expect(at).toEqual([])
  await s.frames(1)
  expect(at).toEqual([18])
  s.advance(2000)
  expect(ahead.tick().zh).toBe('你好')
  await settle()
  expect(modes).toEqual([true, false])
  expect(ahead.tick().zh).toBe('你好')
  s.advance(4100)
  ahead.tick()
  await settle()
  expect(modes).toEqual([true, false])
  ahead.close()
  s.wait.dispose()
})

test('连续讲话不暂停，遇到自然停顿限时五秒，晚到结果缓存但不打断新对白', async () => {
  const s = setup()
  const hold = Promise.withResolvers<void>()
  const saved: CachedLine[] = []
  let calls = 0
  const live = new Speech(
    s.media,
    {
      ...s.hooks,
      save: (line) => saved.push(line),
      request: async (msg: any) => {
        if (msg.type === 'translate' && ++calls === 3) await hold.promise
        return s.hooks.request(msg)
      },
    },
    'en',
    s.wait,
  )
  live.tick()
  for (let i = 0; i < 2; i++) {
    await s.frames(6)
    expect(s.stages).toEqual([])
    s.advance(6100)
    live.tick()
  }
  await s.frames(3)
  await s.frames(0.3, false)
  expect(s.video.paused).toBeTrue()
  s.advance(4999)
  live.tick()
  expect(s.video.paused).toBeTrue()
  s.advance(1)
  expect(live.tick().original).toBe('Hello')
  expect(s.video.paused).toBeFalse()
  await s.frames(1)
  hold.resolve()
  await settle()
  expect(live.tick().zh).toBe('')
  expect(saved).toHaveLength(3)
  expect(s.video.paused).toBeFalse()
  live.close()
  s.wait.dispose()
})

test('实时翻译一段网络失败不阻断下一段，也不把失败写入缓存', async () => {
  const s = setup()
  const saved: CachedLine[] = []
  let fail = true
  const live = new Speech(
    s.media,
    {
      ...s.hooks,
      save: (line) => saved.push(line),
      request: async (m: any) => {
        if (m.type === 'translate' && fail) {
          fail = false
          return { error: 'network' }
        }
        return s.hooks.request(m)
      },
    },
    'en',
    s.wait,
  )
  live.tick()
  await s.frames(1)
  await s.frames(0.7, false)
  expect(s.video.paused).toBeFalse()
  expect(live.tick().original).toBe('Hello')
  expect(saved).toHaveLength(0)
  s.advance(1500)
  await s.frames(1)
  await s.frames(0.7, false)
  expect(live.tick().zh).toBe('你好')
  expect(saved).toHaveLength(1)
  expect(s.error).not.toHaveBeenCalled()
  live.close()
  s.wait.dispose()
})

test('B 站起播命中首句缓存就播放，后台仅补识别两秒', async () => {
  const s = setup()
  s.video.currentTime = 20
  s.video.playbackRate = 2
  s.video.duration = 40
  s.wait.begin('startup', 'source')
  const sizes: number[] = []
  const cached = new AudioTimeline(
    [20, 24].map((start) => ({ start, end: start + 2, text: 'Old', zh: '已有' })),
  )
  const hold = Promise.withResolvers<void>()
  const ahead = new Ahead(
    s.media,
    {
      ...s.hooks,
      cached,
      startupSeconds: 6,
      request: async (m: any) => {
        if (m.type === 'ahead') return { start: 20, buffer: 'AA==' }
        if (m.type === 'recognize') sizes.push(atob(m.pcm).length / 32000)
        if (m.type === 'translate') await hold.promise
        return s.hooks.request(m)
      },
    },
    'en',
    s.wait,
    () => {},
  )
  for (let i = 0; i < 4; i++) {
    ahead.tick()
    await settle()
  }
  expect(sizes).toEqual([2])
  expect(s.wait.holding).toBeFalse()
  s.advance(4500)
  ahead.tick()
  expect(s.video.paused).toBeFalse()
  hold.resolve()
  await settle()
  ahead.tick()
  expect(s.video.paused).toBeFalse()
  s.video.currentTime = 22
  expect(ahead.tick().zh).toBe('你好')
  ahead.close()
  s.wait.dispose()
})

for (const duration of [3, 24])
  test('B 站缓存前三秒静音，片尾立即放行或等待缓冲后播放 ' + duration, async () => {
    const s = setup()
    s.video.duration = duration
    s.wait.begin('startup', 'source')
    const cached = new AudioTimeline([{ start: 0, end: 3, text: '', zh: '' }])
    const a = new Ahead(s.media, { ...s.hooks, cached, startupSeconds: 6 }, 'en', s.wait, () => {})
    a.tick()
    await settle()
    expect(s.video.paused).toBe(duration > 3)
    if (duration > 3) {
      s.advance(2000)
      a.tick()
      await settle()
      a.tick()
      expect(s.video.paused).toBeFalse()
      s.video.currentTime = 3
      s.advance(1100)
      a.tick()
      await settle()
      expect(s.video.paused).toBeFalse()
    }
    expect(s.requests.includes('recognize')).toBeFalse()
    a.close()
    s.wait.dispose()
  })

test('B 站有原文的缓存先补译，起播期间不重传音频', () => {
  const s = setup()
  s.video.duration = 6
  s.wait.begin('startup', 'source')
  const cached = new AudioTimeline([{ start: 0, end: 6, text: 'Hi', zh: '', originalOnly: true }])
  const supplement = mock(() => {})
  const a = new Ahead(
    s.media,
    { ...s.hooks, cached, startupSeconds: 6, supplement },
    'en',
    s.wait,
    () => {},
  )
  a.tick()
  expect(s.video.paused).toBeTrue()
  expect(supplement).toHaveBeenCalledTimes(1)
  Object.assign(cached.lines[0], { zh: '你好', originalOnly: false })
  a.tick()
  expect(s.video.paused).toBeFalse()
  expect(s.requests).toEqual([])
  a.close()
  s.wait.dispose()
})
