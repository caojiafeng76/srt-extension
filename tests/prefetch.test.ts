import { expect, test } from 'bun:test'
import { captionBatches, restore } from '../src/cache'
import { CaptionWindow, nextCaptionBatch } from '../src/prefetch'
import { Proofreader, type Subject } from '../src/proofread'

function lesson(minutes: number) {
  return Array.from({ length: minutes * 20 }, (_, i) => ({
    start: 3 * i,
    end: 3 * i + 3,
    text: 'Line ' + i + '.',
  }))
}
const cues = lesson(10)

test('智能预缓存从开播位置计时，先预译一分钟，连续播放一分钟后预译两分钟', () => {
  const plan = new CaptionWindow()
  plan.start(120)
  const allow = (time: number, end: number) => plan.allows(time, 600, end - 30, end, 20, true)
  expect(allow(120, 180)).toBeTrue()
  expect(allow(120, 181)).toBeFalse()
  expect(allow(179, 299)).toBeFalse()
  plan.start(250)
  expect(allow(250, 370)).toBeFalse()
  expect(allow(310, 430)).toBeTrue()
  expect(allow(310, 431)).toBeFalse()
  expect(allow(419, 600)).toBeFalse()
  expect(allow(420, 600)).toBeTrue()
  expect(plan.allows(420, NaN, 598, 600, 20, true)).toBeFalse()
  expect(plan.allows(420, 600, 598, 600, 20, false)).toBeFalse()
})

test.each([10, 20, 30, 60])('%d 分钟教程观看一半时只预译到两分钟后', (minutes) => {
  const track = lesson(minutes)
  const duration = minutes * 60
  const plan = new CaptionWindow()
  plan.start(0)
  const { batches } = restore(track, 'en', [], { time: 0, expand: true })
  let index = 0
  for (let time = 0; time <= duration / 2; time++) {
    while (index < batches.length) {
      const { rows } = batches[index]
      const start = track[rows[0].id].start
      const end = track[rows.at(-1)!.id].end
      if (!plan.allows(time, duration, start, end, 20, true)) break
      index++
    }
  }
  const translated = batches.slice(0, index).flatMap((b) => b.rows)
  expect(track[translated.at(-1)!.id].end).toBe(duration / 2 + 120)
  expect(translated.every((row, i) => row.id === i)).toBeTrue()
})

test('关闭后使用原有高低水位，急需的长句不会等到结束才翻译', () => {
  const w = new CaptionWindow()
  const old = (ahead: number) => w.allows(0, 300, ahead, ahead + 22, 20, false)
  expect(old(36)).toBeTrue()
  expect(old(61)).toBeFalse()
  expect(old(36)).toBeFalse()
  expect(old(20)).toBeTrue()
  expect(w.allows(0, 600, 10, 200, 20, true)).toBeTrue()
})

test('十分钟教程首批约十秒，远处合批，跳转落点优先，失败和命中区间不合并', () => {
  const { batches, owner } = restore(cues, 'en', [], { time: 0, expand: true })
  expect(batches[0].rows).toHaveLength(4)
  expect(batches[owner[20]].rows).toHaveLength(20)
  const locked = batches[owner[20]]
  const results = new Map([[50, { first: 50, last: 50, zh: '已校对' }]])
  const next = captionBatches(cues, 'en', results, {
    time: 225.1,
    expand: true,
    locked: new Map([[20, locked]]),
  })
  expect(next.batches[next.owner[20]]).toBe(locked)
  expect(next.batches[next.owner[75]].rows.map((r) => r.id)).toEqual([75, 76, 77, 78])
  const ids = next.batches.flatMap((b, k) =>
    b.rows.map((row) => {
      expect(next.owner[row.id]).toBe(k)
      return row.id
    }),
  )
  expect(ids).toEqual(cues.map((_, i) => i).filter((i) => i !== 50))
  const small = captionBatches(cues, 'en', results, { time: 0, expand: false })
  expect(small.batches.every((b) => b.rows.length <= 8)).toBeTrue()
})

test('仅手动整片缓存绕回片头，跳过命中和失败，等待重试不重复派单', () => {
  const { batches } = restore(cues, 'en', [], { time: 0, expand: true })
  const done = new Map([[0, true]])
  const failed = new Map([[1, 'format']])
  const choose = (start: number, whole: boolean, wait = -1, skip = false) =>
    nextCaptionBatch(
      batches,
      start,
      whole,
      done,
      failed,
      (k) => k !== wait,
      () => skip,
    )
  expect(choose(5, true)).toBe(5)
  expect(choose(batches.length, false)).toBe(-1)
  expect(choose(batches.length, true)).toBe(2)
  expect(choose(2, true, 2)).toBe(-1)
  expect(choose(2, true, 2, true)).toBe(3)
  for (const b of batches) done.set(b.rows[0].id, true)
  expect(choose(5, true)).toBe(-1)
})

test('校对只标记疑点，中断保留标记，失败清除标记，关闭时不再标记', async () => {
  const item = (): Subject => ({
    start: 1,
    end: 2,
    text: 'Wait 20 seconds.',
    line: { zh: '等20毫秒。' },
  })
  const normal = { start: 2, end: 3, text: 'Hello.', line: { zh: '你好。' } }
  const saved: string[] = []
  const calls: string[] = []
  const proof = new Proofreader(
    async (batch, action, _time, _low, id) => {
      calls.push(id!)
      expect(batch.rows).toHaveLength(1)
      return id === 'cancel' ? { error: 'stale' } : { error: 'network' }
    },
    (line) => saved.push(line.zh),
    () => true,
  )
  const pending = item()
  await proof.check([normal, pending], 'en', 1, {
    id: 'cancel',
    draft: (items) => expect(items).toEqual([pending]),
  })
  expect(saved).toHaveLength(0)
  await proof.check([item()], 'en', 2, { id: 'resume', resume: true })
  expect(saved).toEqual(['等20毫秒。'])
  proof.setSmart(false)
  await proof.check([item()], 'en', 3, {
    id: 'off',
    draft: (items) => expect(items).toHaveLength(0),
  })
  expect(calls).toEqual(['cancel', 'resume'])
})
