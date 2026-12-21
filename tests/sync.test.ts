import { test, expect } from 'bun:test'
import { SubtitleWait } from '../src/wait'
import { clusterInfo } from '../src/webm'
import { splitAhead } from '../src/ahead'

function player() {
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
  )
  return { media, wait }
}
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
test('解析 WebM 的时间戳，拒绝非音频块和超限长度', () => {
  expect(clusterInfo(new Uint8Array([31, 67, 182, 117, 0x41, 0x20, 231, 130, 39, 16]))).toEqual({
    length: 294,
    start: 10,
  })
  expect(clusterInfo(new Uint8Array(20))).toBeUndefined()
  expect(clusterInfo(new Uint8Array([31, 67, 182, 117, 0x20, 0x10]))).toBeUndefined()
  expect(clusterInfo(new Uint8Array([31, 67, 182, 117, 0x3f, 0xff, 0xff, 231, 129, 0]))).toBeUndefined()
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
