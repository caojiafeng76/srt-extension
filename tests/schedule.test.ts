import { expect, test } from 'bun:test'
import { Attempts, Lead, RateError } from '../src/schedule'

test('倍速和慢响应提前补充，恢复后逐步缩回并保持预读范围', () => {
  const lead = new Lead()
  expect(lead.seconds(1)).toBe(20)
  expect(lead.seconds(2)).toBe(40)
  expect(lead.seconds(2, true)).toBe(24)
  lead.sample(18)
  expect(lead.seconds(1)).toBeGreaterThan(20)
  expect(lead.seconds(2)).toBeLessThan(60)
  expect(lead.seconds(5, true)).toBeLessThan(35)
  for (let i = 0; i < 8; i++) lead.sample(1)
  expect(lead.seconds(1)).toBe(20)
})

test('失败次数按段隔离，拆分消耗实际调用次数', () => {
  const first = new Attempts()
  const next = new Attempts()
  expect(first.retry(1, 3000)).toBeTrue()
  expect(first.retry(2, 3000)).toBeFalse()
  expect(next.remaining).toBe(3)
  expect(next.retryAt).toBe(0)
  expect(next.retry(3, 3000)).toBeFalse()
})

test('限流支持秒数、日期及缺失的 Retry-After', () => {
  const now = Date.now()
  const until = (value: string) =>
    new RateError(new Response(null, { headers: { 'Retry-After': value } })).until
  expect(until('6') - now).toBeWithin(6000, 6100)
  expect(until('') - now).toBeWithin(12000, 12100)
  const date = new Date(now + 30000).toUTCString()
  expect(until(date)).toBeCloseTo(Date.parse(date), -1)
})
