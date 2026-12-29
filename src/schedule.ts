// Compare media time left with elapsed wall time, including queueing.
export class Lead {
  private recent = 0
  sample(seconds: number) {
    if (seconds > 0 && Number.isFinite(seconds)) this.recent = Math.max(seconds, this.recent * 0.8)
  }
  seconds(rate: number, audio = false) {
    const base = audio ? 12 : 20
    return Math.min(audio ? 30 : 55, Math.max(1, rate) * Math.max(base, this.recent * 1.5 + 2))
  }
}

export const maxCalls = 3
export const maxRechecks = 2
export class CallBudget {
  calls = 0
  private limit: number
  constructor(remaining?: number) {
    this.limit =
      remaining !== undefined && Number.isInteger(remaining)
        ? Math.min(maxCalls, remaining)
        : maxCalls
  }
  consume() {
    if (this.calls >= this.limit) throw Error('format')
    this.calls++
  }
}

export class Attempts {
  rechecks = 0
  remaining = maxCalls
  retryAt = 0
  retry(calls: number, delay: number) {
    this.remaining -= Math.max(1, calls)
    this.retryAt = Date.now() + delay
    return this.remaining > 0
  }
}

export class RateError extends Error {
  until: number
  constructor(response: Response) {
    super('rate')
    const value = response.headers?.get('Retry-After')?.trim()
    const ms =
      value && /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value || '') - Date.now()
    this.until = Date.now() + (ms > 0 && Number.isFinite(ms) ? ms : 12000)
  }
}
