import {
  joinText,
  barriers,
  boundary,
  locate,
  makeBatch,
  rangeBatch,
  type Batch,
  type Cue,
  type Group,
} from './core'
import { cachedTranslations, splitCue, sentences } from './sentences'

export const lifetime = 7 * 24 * 60 * 60 * 1000
export interface CachedLine extends Cue {
  terms?: import('./context').Term[]
  // A complete translation needs no network access on replay. Only an
  // interrupted text check may be resumed with identical service settings.
  review?: { id: string; scope: string }
  replace?: boolean
  automaticFrom?: string
  manual?: boolean
  rawText?: string
  // Single-sentence revisions within a legacy multi-sentence record.
  revisions?: (Cue & { zh: string; terms?: import('./context').Term[] })[]
  originalOnly?: boolean
  upgrade?: boolean
  zh: string
  // Caption groups must still match every source cue, including internal boundaries.
  cues?: Cue[]
}
export type StoredLine = CachedLine & { expires: number }

function matches(cues: Cue[], first: number, savedCues: Cue[]) {
  return (
    !!savedCues.length &&
    savedCues.every((saved, i) => {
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

// Keep verified old screens and their edits when a code span is no longer split.
// Only reuse exact matches. Missing screens still go through the usual batching.
export function compatibleCues(cues: Cue[], lines: CachedLine[]) {
  if (!lines.length) return cues
  const old = new Map(lines.map((l) => [l.start, l]))
  return cues.flatMap((c) => {
    const first = old.get(c.start)
    if ((first && first.end >= c.end) || !/[!?]/.test(c.text)) return [c]
    const parts = splitCue(c, sentences(c.text, true))
    if (parts.length < 2 || !parts.some((part) => old.has(part.start))) return [c]
    return parts.every((part) => {
      const saved = old.get(part.start)
      return (
        !saved ||
        (saved.zh &&
          saved.end === part.end &&
          saved.cues?.length === 1 &&
          matches([part], 0, saved.cues))
      )
    })
      ? parts
      : [c]
  })
}
// Restore whole groups only. Split batches at both edges of every cached range
// so neither the normal request nor deferTail can translate cached rows.
export function restore(cues: Cue[], lang: string, saved: CachedLine[], plan?: CaptionPlan) {
  const lookup = new Map(saved.map((line) => [line.start, line]))
  const results = new Map<number, Group>()
  for (let i = 0; i < cues.length; i++) {
    const line = lookup.get(cues[i].start)
    if (!line?.cues) continue
    const saved = line.cues.flatMap((cue) => splitCue(cue))
    if (!matches(cues, i, saved)) continue
    const end = i + saved.length
    const cuts = [i, ...barriers(rangeBatch(cues, i, end, lang).rows), end]
    const originals = cuts.slice(1).map((until, k) =>
      cues
        .slice(cuts[k], until)
        .map((c) => c.text)
        .join(' '),
    )
    const translations = cachedTranslations(line.zh, originals)
    // Do not restore an indivisible translation across a new sentence boundary.
    if (translations.length !== originals.length) continue
    for (const [k, zh] of translations.entries()) {
      const first = cuts[k],
        last = cuts[k + 1] - 1
      const revision = line.revisions?.find(
        (r) =>
          r.start === cues[first].start &&
          r.end === cues[last].end &&
          r.text === cues.slice(first, last + 1).reduce((s, c) => joinText(s, c.text), ''),
      )
      const terms = revision?.terms ?? line.terms
      const group = { first, last, zh: revision?.zh ?? zh, ...(terms ? { terms } : {}) }
      for (let row = first; row <= last; row++) results.set(row, group)
    }
    i = end - 1
  }
  return { results, ...captionBatches(cues, lang, results, plan) }
}

type CaptionPlan = {
  time: number
  expand: boolean
  locked?: Map<number, Batch>
}

// Repartition only untouched gaps after a seek or setting change. Retried and
// failed batches keep their original boundaries and request budgets.
export function captionBatches(
  cues: Cue[],
  lang: string,
  results: Map<number, Group>,
  plan?: CaptionPlan,
) {
  const owner: number[] = []
  const batches: Batch[] = []
  const time = plan?.time ?? 0
  let focus = plan ? locate(cues, time) : 0
  while (
    focus > 0 &&
    focus < cues.length &&
    time - cues[focus - 1].start < 5.5 &&
    !boundary(cues[focus - 1], cues[focus])
  )
    focus--
  let i = 0
  while (i < cues.length) {
    const cached = results.get(i)
    if (cached) {
      // A cached cue points straight to the next gap, even on a long replay.
      for (; i <= cached.last; i++) owner[i] = batches.length
      continue
    }
    let batch = plan?.locked?.get(i)
    if (!batch) {
      const distant = plan?.expand && (i < focus || cues[i].start - time >= 60)
      const limit = i === focus ? 10 : distant ? 60 : i === 0 ? 10 : 22
      batch = makeBatch(cues, i, lang, limit)
      const next = batch.rows.find(
        ({ id }) => results.has(id) || (id > i && (id === focus || plan?.locked?.has(id))),
      )
      if (next) batch = rangeBatch(cues, i, next.id, lang)
    }
    const index = batches.push(batch) - 1
    for (const row of batch.rows) owner[row.id] = index
    i += batch.rows.length
  }
  return { owner, batches }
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
      if (!line.zh && !(line.originalOnly && line.text)) continue
      const parts = line.zh ? splitCue(line) : [line]
      const translations = cachedTranslations(
        line.zh,
        parts.map((p) => p.text),
      )
      const visible =
        translations.length === 1
          ? [line]
          : parts.map((part, i) => {
              const revision = line.revisions?.find(
                (r) => r.start === part.start && r.end === part.end && r.text === part.text,
              )
              return revision ?? { ...part, zh: translations[i] }
            })
      for (const part of visible) {
        if (part.end > (this.lines.at(-1)?.end ?? 0)) this.lines.push(part)
      }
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
