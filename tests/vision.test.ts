import { expect, test } from 'bun:test'
import { Budget, usage, hour, limit } from '../src/vision/budget'
import { active, parseReview, validate, type Input } from '../src/vision/review'
import { payload } from '../src/vision/api'
import { Overlay } from '../src/vision/player'
import { difference } from '../src/vision/frames'
import { deepseek, luna, sol } from '../src/providers'

function storage(n: number) {
  const data = { visionUsage: Array(n).fill(Date.now()), visionLimit: 360 }
  return {
    data,
    db: {
      get: async () => ({ ...data }),
      set: async (change: object) => {
        Object.assign(data, change)
      },
    } as unknown as chrome.storage.LocalStorageArea,
  }
}
test('defaults to fine, counts a rolling real hour without resetting at a clock boundary', () => {
  expect([undefined, 0, 60, 180, 360, 999].map(limit)).toEqual([360, 360, 60, 180, 360, 360])
  expect(usage([0, 1, 10, 100], hour + 1)).toEqual([10, 100])
  expect(() => usage(['bad'])).toThrow()
})
test('two tabs compete for the last photo, the cap survives worker restart and downgrade', async () => {
  const { data, db } = storage(359)
  const b = new Budget(db)
  let sent = 0
  const request = () =>
    b.reserve(
      2,
      async () => {},
      (n) => {
        sent += n
      },
    )
  const results = await Promise.allSettled([request(), request()])
  expect(results.map((x) => x.status)).toEqual(['fulfilled', 'rejected'])
  expect(sent).toBe(1)
  expect(data.visionUsage).toHaveLength(360)
  data.visionLimit = 60
  await expect(
    new Budget(db).reserve(
      1,
      async () => {},
      () => {},
    ),
  ).rejects.toThrow('budget')
})
test('cancelling before dispatch refunds the reservation, submitted images stay counted', async () => {
  const { data, db } = storage(0)
  const b = new Budget(db)
  let checks = 0
  await expect(
    b.reserve(
      2,
      async () => {
        if (++checks === 2) throw Error('stale')
      },
      () => {},
    ),
  ).rejects.toThrow('stale')
  expect(data.visionUsage).toHaveLength(0)
  await b.reserve(
    2,
    async () => {},
    () => {},
  )
  expect(data.visionUsage).toHaveLength(2)
})
const line = { start: 10, end: 13, original: 'Open this in super base.', zh: '打开这个。' }
const photo = { time: 10.1, url: 'data:image/jpeg;base64,/9j/AA==' }
const input: Input = { lines: [line], speech: true, photos: [photo, { ...photo, time: 11 }] }
const revision = {
  index: 0,
  zh: '在 Supabase 中开启行级安全策略。',
  certain: true,
  evidence: 'Supabase RLS selected',
  corrections: [{ from: 'super base', to: 'Supabase' }],
}
const result = { scene: '操作', terms: ['Supabase'], revisions: [revision] }
test('both APIs receive ordered inline images on the selected model only', () => {
  validate(input)
  for (const m of [deepseek, luna, sol] as const) {
    const b = payload(m, input)
    expect(b.model).toBe(m)
    const content = b.messages?.[1].content ?? b.input?.[0].content
    expect(content).toHaveLength(3)
    expect(JSON.stringify(content)).toContain(photo.url)
    expect(content?.[1]).toHaveProperty('type', m === deepseek ? 'image_url' : 'input_image')
  }
})
test('reject malformed photos, oversized messages and frames from the future', () => {
  for (const p of [
    { ...photo, time: 13 },
    { ...photo, time: 7 },
    { ...photo, url: 'https://example.invalid/a' },
    { ...photo, url: photo.url + 'a'.repeat(410000) },
  ]) {
    expect(() => validate({ ...input, photos: [p] })).toThrow()
  }
  expect(() => validate({ ...input, photos: [] })).toThrow()
  expect(() => validate({ ...input, photos: Array(3).fill(photo) })).toThrow()
})
test('only ASR accepts a grounded unique name edit, native track stays immutable', () => {
  expect(parseReview(result, input).revisions[0].original).toBe('Open this in Supabase.')
  expect(parseReview(result, { ...input, speech: false }).revisions).toEqual([])
  expect(parseReview({ ...result, terms: [] }, input).revisions).toEqual([])
  expect(
    parseReview(result, { ...input, lines: [{ ...line, original: 'super base super base' }] })
      .revisions,
  ).toEqual([])
  expect(line.original).toBe('Open this in super base.')
})
test('reject uncertain, ungrounded, duplicate and out-of-scope revisions', () => {
  for (const patch of [
    { certain: false },
    { evidence: '' },
    { index: 1 },
    { zh: '<img>' },
    { zh: '' },
    { corrections: [{ from: 'super', to: 'hijack' }] },
  ]) {
    expect(
      parseReview({ ...result, revisions: [{ ...revision, ...patch }] }, input).revisions,
    ).toEqual([])
  }
  expect(parseReview({ ...result, revisions: [revision, revision] }, input).revisions).toHaveLength(
    1,
  )
})
test('media, active reading and skip boundaries are independent', () => {
  expect(active(line, 12, 0)).toBeTrue()
  expect(active(line, 13, 0)).toBeFalse()
  expect(active({ ...line, until: 55 }, 14, 54)).toBeTrue()
  expect(active({ ...line, until: 55 }, 11, 55)).toBeFalse()
})
test('same subtitle across ticks changes once, identical next line has independent identity', () => {
  const view = new Overlay(),
    target = { ...line, key: {} }
  const change = parseReview(result, input).revisions[0]
  view.offer(target.key, change, 2)
  expect(view.render(target, 3, true)).toBe(target)
  expect(view.render(target, 2, false)).toBe(target)
  expect(view.render(target, 2, true)).toBe(change)
  view.offer(target.key, { ...change, zh: '错误的二次修订' }, 2)
  expect(view.render({ ...target }, 2, true)).toBe(change)
  expect(view.render({ ...target, key: {} }, 2, true).zh).toBe(line.zh)
  view.clear()
  expect(view.render(target, 2, true)).toBe(target)
})
test('black, duplicate and small highlights differ', () => {
  const a = new Uint8ClampedArray(400)
  expect(difference(a, a).black).toBeTrue()
  a.fill(100)
  const b = a.slice()
  b.fill(230, 0, 4)
  expect(difference(a, a).change).toBe(0)
  expect(difference(a, b)).toEqual({ black: false, change: 0.01 })
})
