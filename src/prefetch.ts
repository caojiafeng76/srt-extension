import type { Batch, Cue } from './core'

// Work in media seconds. A restored position or a seek is not time watched.
export class CaptionWindow {
  private from = 0
  private warmed = false
  private filling = true

  start(time: number) {
    this.from = time
    this.filling = true
  }

  allows(time: number, duration: number, start: number, end: number, lead: number, smart: boolean) {
    if (!smart) {
      // Preserve the original adaptive, roughly one-minute prefetch.
      if (start - time <= lead) this.filling = true
      if (start - time > 60) this.filling = false
      return this.filling
    }
    if (time - this.from >= 60) this.warmed = true
    if (duration > 0 && duration - time <= 180) return true
    // Check the end of the batch so a large distant request cannot turn a
    // two-minute window into three. Never withhold an imminent line.
    return start - time <= lead || end - time <= (this.warmed ? 120 : 60)
  }
}

// Start at the playhead. Only an explicitly requested full pass wraps around.
export function nextCaptionBatch(
  batches: Batch[],
  from: number,
  whole: boolean,
  results: ReadonlyMap<number, unknown>,
  failed: ReadonlyMap<number, string>,
  available: (index: number) => boolean,
  bypass: (index: number) => boolean,
) {
  const limit = whole ? batches.length : batches.length - from
  for (let step = 0; step < limit; step++) {
    const j = (from + step) % batches.length
    if (failed.has(j) || results.has(batches[j].rows[0].id)) continue
    if (available(j)) return j
    if (!bypass(j)) break
  }
  return -1
}
