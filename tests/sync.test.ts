import { StartupPosition } from '../src/startup'
import { test, expect, spyOn } from 'bun:test'
import { SubtitleWait } from '../src/wait'
import { clusterInfo } from '../src/webm'
import { splitAhead } from '../src/ahead'

function player(report?: (stage?: string) => void) {
  class Media extends EventTarget {
    currentSrc = 'blob:a'
    paused = false
    ended = false
    seeking = false
    pause() {
      this.paused = true
    }
    async play() {
      this.paused = false
      this.dispatchEvent(new Event('play'))
    }
  }
  const media = new Media()
  const wait = new SubtitleWait(
    media as unknown as HTMLVideoElement,
    () => true,
    () => {},
    report,
  )
  return { media, wait }
}
test('等待进度只在步骤改变时更新，跳过、切换视频和关闭后不会被迟到的进度重新显示', async () => {
  const stages: Array<string | undefined> = []
  const { media, wait } = player((stage) => stages.push(stage))
  wait.begin()
  wait.progress('translate')
  wait.progress('translate')
  wait.progress('retry')
  wait.progress('translate')
  await media.play()
  expect(wait.bypassed('startup')).toBeTrue()
  expect(wait.expired('startup')).toBeFalse()
  wait.progress('review')
  wait.progress('translate')
  expect(stages).toEqual(['captions', 'translate', 'retry', 'translate', undefined])
  wait.begin('next', 'recognize')
  wait.reset()
  wait.progress('retry')
  wait.begin('last', 'original')
  wait.dispose()
  expect(stages.slice(-4)).toEqual(['recognize', undefined, 'original', undefined])
})

test('翻译、重试、校对和移交沿用首次暂停的五秒期限', () => {
  let now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const { media, wait } = player()
  const next = new SubtitleWait(
    media as unknown as HTMLVideoElement,
    () => true,
    () => {},
  )
  try {
    wait.begin('startup', 'source')
    now = 1000
    wait.progress('translate')
    now = 3000
    wait.progress('retry')
    expect(next.inherit(wait)).toBeTrue()
    next.bindStartup('caption:0')
    next.progress('review')
    now = 4999
    next.expire()
    expect(media.paused).toBeTrue()
    now = 5000
    next.expire()
    expect(media.paused).toBeFalse()
    expect(next.expired('caption:0')).toBeTrue()
    expect(next.begin('caption:0')).toBeFalse()
    expect(next.begin('caption:1')).toBeTrue()
    next.finish()
    media.pause()
    now = 20000
    next.expire()
    expect(media.paused).toBeTrue()
  } finally {
    next.dispose()
    wait.dispose()
    clock.mockRestore()
  }
})

test('只在开始和拖动后等一次，译文就绪立即恢复', () => {
  const { media, wait } = player()
  wait.begin()
  expect(media.paused).toBeTrue()
  wait.finish()
  expect(media.paused).toBeFalse()
  wait.begin()
  expect(media.paused).toBeFalse()
  wait.reset()
  wait.begin()
  expect(media.paused).toBeTrue()
  wait.dispose()
  expect(media.paused).toBeFalse()
})
test('启动等待和首批字幕共用一次等待，手动跳过后下一批仍能暂停', async () => {
  const { media, wait } = player()
  wait.begin()
  await media.play()
  wait.bindStartup('caption:3')
  expect(wait.begin('caption:3')).toBeFalse()
  expect(wait.begin('caption:4')).toBeTrue()
  expect(media.paused).toBeTrue()
  wait.finish()
  expect(media.paused).toBeFalse()
  expect(wait.begin('caption:4')).toBeFalse()
  wait.dispose()
})
test('不接管用户的暂停，手动播放后不重复拦截', async () => {
  const { media, wait } = player()
  media.pause()
  wait.begin()
  wait.finish()
  expect(media.paused).toBeTrue()
  await media.play()
  wait.begin()
  await media.play()
  expect(wait.holding).toBeFalse()
  wait.begin()
  expect(media.paused).toBeFalse()
  media.pause()
  wait.dispose()
  expect(media.paused).toBeTrue()
})
test('等待期间换了视频源，不自动启动新片', () => {
  const { media, wait } = player()
  wait.begin()
  media.currentSrc = 'blob:b'
  wait.dispose()
  expect(media.paused).toBeTrue()
})
test('连续切 P 只接管双幕在同一视频源上的暂停，旧请求不能触发播放', async () => {
  const { media, wait } = player()
  const next = new SubtitleWait(
    media as unknown as HTMLVideoElement,
    () => true,
    () => {},
  )
  media.pause()
  expect(next.inherit(wait)).toBeFalse()
  await media.play()
  wait.begin('startup', 'source')
  expect(player().wait.inherit(wait)).toBeFalse()
  expect(next.inherit(wait)).toBeTrue()
  wait.dispose()
  expect(media.paused).toBeTrue()
  expect(next.holding).toBeTrue()
  next.bindStartup('caption:0')
  next.bindStartup('caption:3')
  await media.play()
  expect(next.begin('caption:3')).toBeFalse()
  expect(next.begin('caption:4')).toBeTrue()
  media.currentSrc = 'blob:b'
  const last = new SubtitleWait(
    media as unknown as HTMLVideoElement,
    () => true,
    () => {},
  )
  expect(last.inherit(next)).toBeFalse()
  next.dispose()
  last.dispose()
  expect(media.paused).toBeTrue()
})
test('解析 WebM 的时间戳，拒绝非音频块和超限长度', () => {
  expect(clusterInfo(new Uint8Array([31, 67, 182, 117, 0x41, 0x20, 231, 130, 39, 16]))).toEqual({
    length: 294,
    start: 10,
  })
  expect(clusterInfo(new Uint8Array(20))).toBeUndefined()
  expect(clusterInfo(new Uint8Array([31, 67, 182, 117, 0x20, 0x10]))).toBeUndefined()
  expect(
    clusterInfo(new Uint8Array([31, 67, 182, 117, 0x3f, 0xff, 0xff, 231, 129, 0])),
  ).toBeUndefined()
})
test('预读的语音按视频时间排列，跳转跳过已播放的片段，静音不上传', () => {
  const plane = new Float32Array(160000)
  expect(splitAhead([plane], 70, 70)).toHaveLength(0)
  plane.fill(0.5, 0, 16000)
  plane.fill(0.5, 64000, 96000)
  const chunks = splitAhead([plane], 70, 70)
  expect(chunks.length).toBe(2)
  expect(chunks[0].start).toBeCloseTo(70)
  expect(chunks[0].end).toBeLessThan(72)
  expect(chunks[1].start).toBeCloseTo(73.85)
  expect(splitAhead([plane], 70, 74.5)[0].start).toBeCloseTo(74.5)
})

test('预读 60 秒分十段，保留硬切尾音和非整帧的采样边界', () => {
  const input = new Float32Array(60 * 16000).fill(0.25)
  const chunks = splitAhead([input], 12, 12)
  expect(chunks.map((s) => [s.start, s.end])).toEqual(
    Array.from({ length: 10 }, (_, i) => [12 + i * 6, 18 + i * 6]),
  )
  const short = splitAhead([input.slice(0, 97920)], 0, 0)
  expect(short.at(-1)?.end).toBe(6.12)
  expect(short.every((c) => c.pcm.length >= 16000 && c.pcm.length <= 96000)).toBeTrue()
  const tiny = splitAhead([input.slice(0, 96001)], 0, 0)
  expect(tiny.reduce((n, c) => n + c.pcm.length, 0)).toBe(96001)
  expect(short.reduce((n, c) => n + c.pcm.length, 0)).toBe(97920)
  const lead = input.slice(0, 102400)
  lead.fill(0, 0, 3200)
  const split = splitAhead([lead], 0, 0)
  expect(split[0].start).toBeCloseTo(0.05, 6)
  expect(split[0].end).toBe(split[1].start)
  expect(split[1].end).toBe(6.4)
})

test('起播回退只使用同一分 P 和源的可靠落点一次，尊重主动跳转', () => {
  const { media } = player()
  const v = Object.assign(media, {
    currentTime: 20,
    seekable: { length: 1, start: () => 0, end: () => 80 },
  }) as unknown as HTMLVideoElement
  const start = new StartupPosition()
  start.input(false)
  start.observe(v, 'one', 'seeked')
  v.currentTime = 23
  expect(start.take(v, 'two')).toBeUndefined()
  expect(start.take(v, 'one')).toBe(20)
  start.observe(v, 'one', 'seeked')
  v.currentTime = 26
  expect(start.take(v, 'one')).toBeUndefined()
  start.observe(v, 'two', 'loadedmetadata')
  start.input(false)
  start.observe(v, 'two', 'seeking')
  v.currentTime = 40
  start.observe(v, 'two', 'seeked')
  v.currentTime = 42
  expect(start.take(v, 'two')).toBeUndefined()
})
