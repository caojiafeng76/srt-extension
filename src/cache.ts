import { locate, makeBatch, rangeBatch, type Batch, type Cue, type Group } from './core'

export const lifetime = 7 * 24 * 60 * 60 * 1000
export interface CachedLine extends Cue {
  zh: string
  // Caption groups must still match every source cue, including internal boundaries.
  cues?: Cue[]
}
export type StoredLine = CachedLine & { expires: number }

function matches(cues: Cue[], first: number, line: CachedLine) {
  return (
    !!line.cues?.length &&
    line.cues.every((saved, i) => {
      const current = cues[first + i]
      return (
        current &&
        current.text === saved.text &&
        current.start === saved.start &&
        current.end === saved.end
      )
    })
  )
}

// Restore whole groups only. Split batches at both edges of every cached range
// so neither the normal request nor deferTail can translate cached rows.
export function restore(cues: Cue[], lang: string, saved: CachedLine[]) {
  const lookup = new Map(saved.map((line) => [line.start, line]))
  const results = new Map<number, Group>()
  const owner: number[] = []
  const batches: Batch[] = []
  for (let i = 0; i < cues.length; i++) {
    const line = lookup.get(cues[i].start)
    if (!line?.cues || !matches(cues, i, line)) continue
    const group = { first: i, last: i + line.cues.length - 1, zh: line.zh }
    for (let row = i; row <= group.last; row++) results.set(row, group)
    i = group.last
  }
  let i = 0
  while (i < cues.length) {
    const cached = results.get(i)
    if (cached) {
      // A cached cue points straight to the next gap, even on a long replay.
      for (; i <= cached.last; i++) owner[i] = batches.length
      continue
    }
    let batch = makeBatch(cues, i, lang, i === 0 ? 10 : 22)
    const next = batch.rows.find((row) => results.has(row.id))
    if (next) batch = rangeBatch(cues, i, next.id, lang)
    const index = batches.push(batch) - 1
    for (const row of batch.rows) owner[row.id] = index
    i += batch.rows.length
  }
  return { results, owner, batches }
}

export interface Interval {
  start: number
  end: number
}

// Speech and confirmed silence can be disjoint. Never bridge skipped or failed audio.
export class AudioTimeline {
  readonly coverage: Interval[] = []
  readonly lines: CachedLine[] = []
  constructor(records: CachedLine[]) {
    for (const line of [...records].sort((a, b) => a.start - b.start)) {
      const prev = this.coverage.at(-1)
      if (prev && line.start <= prev.end) prev.end = Math.max(prev.end, line.end)
      else this.coverage.push({ start: line.start, end: line.end })
      // Simultaneous tabs may return overlapping speech. Keep end times
      // monotonic so binary search can still find the outer utterance.
      if (line.zh && line.end > (this.lines.at(-1)?.end ?? 0)) this.lines.push(line)
    }
  }
  at(time: number) {
    const line = this.lines[locate(this.lines, time)]
    return line && line.start <= time ? line : undefined
  }
  covered(time: number) {
    const span = this.coverage[locate(this.coverage, time)]
    return span && span.start <= time ? span : undefined
  }
  gaps(start: number, end: number) {
    const missing: Interval[] = []
    for (let i = locate(this.coverage, start); i < this.coverage.length; i++) {
      const span = this.coverage[i]
      if (span.start >= end) break
      if (span.start > start) missing.push({ start, end: span.start })
      start = Math.max(start, span.end)
    }
    if (start < end) missing.push({ start, end })
    return missing
  }
}
