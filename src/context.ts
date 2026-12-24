export type Term = { source: string; target: string }
export type Summary = { summary: string; terms: Term[] }
export type VideoHints = Summary & { title: string; recent?: string }
export type SummaryInput = {
  title: string
  excerpt: string
  previous?: Summary
  translations: string
}
type Sample = { start: number; end: number; text: string; zh: string }
type Snapshot = { end: number; data: Summary }
export function contextMinutes(value: unknown) {
  return value === 1 || value === 5 ? value : 3
}

function compact(value: unknown, max: number) {
  return typeof value === 'string'
    ? value
        .replace(/[\s\u200b\ufeff]+/gu, ' ')
        .trim()
        .slice(0, max)
    : ''
}

function terms(value: unknown): Term[] {
  if (!Array.isArray(value)) return []
  const unique = new Map<string, Term>()
  for (const term of value.slice(0, 32)) {
    const source = compact(term?.source, 64),
      target = compact(term?.target, 64)
    if (
      source &&
      target &&
      source === term.source &&
      target === term.target &&
      !/[<>]/u.test(source)
    )
      unique.set(source, { source, target })
    if (unique.size === 16) break
  }
  return [...unique.values()]
}

export function readHints(value: any): VideoHints | undefined {
  if (!value) return
  const title = compact(value.title, 160),
    summary = compact(value.summary, 300)
  const recent = compact(value.recent, 180)
  const list = terms(value.terms)
  if (title || summary || list.length || recent)
    return { title, summary, terms: list, recent: recent || undefined }
}

export function readSummary(value: any, input: SummaryInput): Summary | undefined {
  const summary = compact(value?.summary, 300)
  if (!summary || !Array.isArray(value.terms)) return
  const evidence = input.title + '\n' + input.excerpt
  return {
    summary,
    terms: terms(value.terms).filter(
      (t) =>
        evidence.includes(t.source) || input.previous?.terms.some((old) => old.source === t.source),
    ),
  }
}

// All times are media seconds. Never use a later snapshot when seeking backwards.
export class VideoContext {
  title = ''
  enabled = true
  epoch = 0
  private seconds = 180
  private track = ''
  private samples: Sample[] = []
  private snapshots: Snapshot[] = []
  private submitted = new Set<string>()
  private lastEnd?: number
  private nextTime = 0
  private pending = false
  private queued?: Sample
  private run = 0

  constructor(private request: (input: SummaryInput) => Promise<Summary | undefined>) {}

  configure(enabled: boolean, minutes: number) {
    const seconds = contextMinutes(minutes) * 60
    if (enabled !== this.enabled) {
      this.enabled = enabled
      // Clear the text but keep the request ledger when toggling mid-video.
      this.clearHistory()
    }
    if (seconds !== this.seconds) {
      this.seconds = seconds
      this.nextTime = this.lastEnd === undefined ? 0 : this.lastEnd + seconds
      this.queued = undefined
    }
  }

  select(track: string, title: string) {
    const cleanTitle = compact(title, 160)
    if (track !== this.track || this.title !== cleanTitle) this.reset()
    this.track = track
    this.title = cleanTitle
  }

  seek() {
    this.run++
    this.samples = []
    this.pending = false
    this.queued = undefined
    this.nextTime = 0
  }

  private clearHistory() {
    this.seek()
    this.epoch++
    this.snapshots = []
  }

  reset() {
    this.clearHistory()
    this.submitted.clear()
    this.lastEnd = undefined
  }

  private at(time: number) {
    return this.snapshots.findLast((s) => s.end <= time && time - s.end < this.seconds * 2)?.data
  }

  hints(time: number, speech = false) {
    if (!this.enabled) return
    const recent = speech
      ? this.samples
          .filter((s) => s.end <= time && time - s.end < 12)
          .slice(-2)
          .map((s) => s.text)
          .join(' ')
          .slice(-180)
      : undefined
    return readHints({ title: this.title, ...this.at(time), recent })
  }

  record(sample: Sample) {
    if (
      !this.enabled ||
      !sample.text.trim() ||
      !Number.isFinite(sample.start) ||
      !Number.isFinite(sample.end)
    )
      return
    this.samples = this.samples.filter(
      (s) => s.start < sample.start && sample.start - s.end < this.seconds,
    )
    this.samples.push({ ...sample, text: sample.text.slice(-3000), zh: sample.zh.slice(-600) })
    this.samples = this.samples.slice(-80)
    if (
      this.track === 'audio' &&
      this.samples.length < 2 &&
      sample.text.length < 60 &&
      !this.at(sample.start)
    )
      return
    this.schedule(sample)
  }

  private schedule(sample: Sample) {
    const slot = this.seconds + ':' + Math.floor(sample.start / this.seconds)
    if (sample.start < this.nextTime || this.submitted.has(slot)) return
    if (this.pending) {
      this.queued = sample
      return
    }
    const input: SummaryInput = {
      title: this.title,
      previous: this.at(sample.start),
      excerpt: this.samples
        .map((s) => s.text)
        .join('\n')
        .slice(-3000),
      translations: this.samples
        .map((s) => s.zh)
        .join('\n')
        .slice(-600),
    }
    const run = this.run
    this.submitted.add(slot)
    this.lastEnd = sample.end
    this.nextTime = 0
    this.pending = true
    void this.request(input)
      .then((data) => {
        if (run !== this.run || !data) return
        this.snapshots.push({ end: sample.end, data })
        this.snapshots.sort((a, b) => a.end - b.end)
        if (this.snapshots.length > 24) this.snapshots.shift()
      })
      .catch(() => {})
      .finally(() => {
        if (run !== this.run) return
        this.pending = false
        const queued = this.queued
        this.queued = undefined
        if (queued) this.schedule(queued)
      })
  }
}
