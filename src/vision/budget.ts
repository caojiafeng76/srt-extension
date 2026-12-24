export const hour = 3600000
export function limit(value: unknown) {
  return value === 60 || value === 180 ? value : 360
}
export function usage(raw: unknown, now = Date.now()) {
  if (raw === undefined) return [] as number[]
  if (!Array.isArray(raw) || raw.some((t) => !Number.isSafeInteger(t))) throw Error('budget')
  return (raw as number[]).filter((t) => t > now - hour).sort((a, b) => a - b)
}
// The service worker is the only writer. Keep the check and reservation in one queue.
export class Budget {
  private tail = Promise.resolve()
  constructor(private storage: Pick<chrome.storage.LocalStorageArea, 'get' | 'set'>) {}
  reserve(count: number, check: () => Promise<void>, dispatch: (n: number) => void) {
    const task = this.tail.then(async () => {
      const p = await this.storage.get(['visionUsage', 'visionLimit'])
      const times = usage(p.visionUsage)
      const n = Math.min(count, limit(p.visionLimit) - times.length)
      if (n < 1) throw Error('budget')
      await check()
      await this.storage.set({ visionUsage: [...times, ...Array(n).fill(Date.now())] })
      try {
        await check()
        dispatch(n)
      } catch (e) {
        await this.storage.set({ visionUsage: times })
        throw e
      }
    })
    this.tail = task.catch(() => {})
    return task
  }
}
