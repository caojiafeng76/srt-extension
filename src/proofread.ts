import { rangeBatch, type Cue, type Batch, type Group, type Reference } from './core'
import { Tutorial, type Translated } from './tutorial'
import { suspicious } from './quality'
import type { CachedLine } from './cache'

export type Subject = Cue & { line: Translated; displayText?: string }
export function spokenSubject(line: CachedLine): Subject {
  return { line, start: line.start, end: line.end, text: line.text }
}
// Locate by the original timeline, never by the filtered order of review rows.
export function neighbors(cues: Cue[], item: Cue): Reference {
  let lo = 0,
    hi = cues.length
  while (lo < hi) {
    const i = (lo + hi) >>> 1
    if (cues[i].start < item.start) lo = i + 1
    else hi = i
  }
  const before = cues
    .slice(Math.max(0, lo - 2), lo)
    .filter((c) => c.end <= item.start && item.start - c.end < 12)
  while (lo < cues.length && cues[lo].start < item.end) lo++
  const after = cues.slice(lo, lo + 2).filter((c) => c.start - item.end < 12)
  return {
    before: before.map((c) => c.text.slice(-100)),
    after: after.map((c) => c.text.slice(0, 100)),
  }
}

type Request = (
  batch: Batch,
  action: 'review' | 'manual',
  time: number,
  background: boolean,
  reviewId?: string,
) => Promise<{ groups?: Group[]; error?: string }>

// Mark only actual suspects before sending the request. A resumed request
// contains exactly the previously selected lines, including term conflicts.
type CaptionReview =
  { id: string; draft: (flagged: Subject[]) => void; resume?: false } | { id: string; resume: true }
// One session belongs to one Playback, including its particular Bilibili part.
// Object identity distinguishes simultaneous captions and live screens sharing a media time.
export class Proofreader {
  tutorial = new Tutorial()
  private enabled = true
  private generation = 0
  private checked = new WeakSet<Translated>()
  private visibleVision?: { line: Translated; original: string; zh: string }
  private pending = new WeakSet<Translated>()
  private changed = new WeakSet<Translated>()
  private current?: Subject
  private manual?: Translated
  private id = ''
  private epoch = 0
  constructor(
    private request: Request,
    private save: (line: CachedLine, started: number) => void,
    private valid: () => boolean,
    private reference?: (item: Subject) => Reference,
  ) {}
  setSmart(enabled: boolean) {
    if (this.enabled !== enabled) this.generation++
    this.enabled = enabled
  }
  cancelBackground() {
    this.generation++
  }
  // A visual correction stays on this screen even when the text cache is updated later.
  presentation(item: Subject, shown?: { original: string; zh: string }) {
    const { line } = item
    if (this.visibleVision?.line === line) return this.visibleVision
    this.visibleVision = undefined
    if (
      shown &&
      (shown.original !== item.text || shown.zh !== line.zh) &&
      !this.changed.has(line) &&
      !this.pending.has(line) &&
      this.manual !== line &&
      !suspicious(shown.original, shown.zh, this.tutorial.active)
    )
      this.visibleVision = { line, original: shown.original, zh: shown.zh }
    return this.visibleVision
  }
  reset() {
    this.epoch++
    this.visibleVision = undefined
    this.pending = new WeakSet()
    this.current = undefined
    this.id = ''
    this.manual = undefined
  }
  isPending(line: Translated) {
    return this.pending.has(line)
  }
  private replace(item: Subject, result: Translated, started: number, manual = false) {
    const prior = item.line.zh
    if (manual && this.visibleVision?.line === item.line) this.visibleVision = undefined
    const { line, text, start, end } = item
    line.zh = result.zh
    line.terms = result.terms
    this.changed.add(line)
    this.save(
      {
        start,
        end,
        text,
        zh: result.zh,
        terms: result.terms,
        replace: true,
        ...(manual ? { manual: true } : { automaticFrom: prior }),
      },
      started,
    )
  }
  async check(items: Subject[], lang: string, started: number, captions?: CaptionReview) {
    const technical = this.tutorial.active
    const generation = this.generation
    if (!this.valid() || (!technical && !this.enabled)) {
      if (captions && !captions.resume) captions.draft([])
      for (const { line } of items) this.checked.add(line)
      return
    }
    const flagged: Subject[] = []
    for (const item of items) {
      const { line, text } = item
      if (!line.zh || this.checked.has(line)) continue
      this.checked.add(line)
      if (
        captions?.resume ||
        suspicious(text, line.zh, technical) ||
        (technical && this.tutorial.inconsistent(text, line.zh))
      )
        flagged.push(item)
      else if (technical) this.tutorial.learn(line.terms)
    }
    if (captions && !captions.resume) captions.draft(flagged)
    if (!flagged.length) return
    const epoch = this.epoch
    if (technical) for (const { line } of flagged) this.pending.add(line)
    try {
      // Non-contiguous lines must not be merged or renumbered by the model.
      for (let i = 0; i < flagged.length; i += 24) {
        const part = flagged.slice(i, i + 24)
        const batch: Batch = rangeBatch(part, 0, part.length, lang || 'auto')
        const current = () =>
          epoch === this.epoch && this.valid() && (technical || generation === this.generation)
        if (!current()) return
        batch.rows = batch.rows.map((r, j) => ({
          ...r,
          draft: part[j].line.zh,
          reference: this.reference?.(part[j]) ?? neighbors(items, part[j]),
        }))
        // Drop remote neighbors before the message size limit could discard an entire check.
        if (JSON.stringify(batch).length > 18500) for (const row of batch.rows) delete row.reference
        const { groups, error } = await this.request(
          batch,
          'review',
          part[0].start,
          !technical,
          captions?.id,
        )
        if (!current() || error === 'stale') return
        for (const [j, item] of part.entries()) {
          const result = groups?.length === part.length ? groups[j] : undefined
          if (
            !result ||
            result.first !== j ||
            result.last !== j ||
            !result.zh ||
            this.manual === item.line ||
            this.changed.has(item.line) ||
            item.line.zh !== batch.rows[j].draft ||
            suspicious(item.text, result.zh, technical)
          )
            continue
          if (technical) this.tutorial.reconcile(item.text, result)
          if (item.line.zh === result.zh) continue
          this.replace(item, result, started)
        }
        // An unchanged or failed check is final too. A cancelled check stays
        // resumable. The store compares the draft and protects manual edits.
        if (captions)
          for (const [j, item] of part.entries()) {
            const { line, text, start, end } = item
            if (!this.changed.has(line) && line.zh === batch.rows[j].draft)
              this.save(
                {
                  start,
                  end,
                  text,
                  zh: line.zh,
                  terms: line.terms,
                  replace: true,
                  automaticFrom: line.zh,
                },
                started,
              )
          }
      }
    } catch {
      // A failed check leaves every initial translation usable.
    } finally {
      if (this.epoch === epoch) for (const { line } of flagged) this.pending.delete(line)
    }
  }
  display(item: Subject | undefined) {
    if (!item) this.visibleVision = undefined
    if (
      this.current?.line !== item?.line ||
      this.current?.text !== item?.text ||
      this.current?.displayText !== item?.displayText
    )
      this.id = item ? crypto.randomUUID() : ''
    this.current = item
  }
  info() {
    return {
      tutorial: this.tutorial.mode,
      technical: this.tutorial.active,
      preview: (this.current?.displayText ?? this.current?.text)?.slice(0, 120),
      sentence: this.id,
      checking: !!this.current && this.pending.has(this.current.line),
      retranslating: !!this.manual,
    }
  }
  async retranslate(id: string, lang: string) {
    const item = this.current
    if (!item || !id || this.id !== id || !this.valid()) return 'changed'
    if (this.manual || this.pending.has(item.line)) return 'busy'
    const started = Date.now(),
      epoch = this.epoch
    this.manual = item.line
    try {
      const batch: Batch = rangeBatch(
        [{ ...item, text: item.displayText ?? item.text }],
        0,
        1,
        lang || 'auto',
      )
      const technical = this.tutorial.active
      if (this.reference) batch.rows[0].reference = this.reference(item)
      const { groups } = await this.request(batch, 'manual', item.start, false)
      if (epoch !== this.epoch || !this.valid()) return 'changed'
      const result = groups?.[0]
      if (!result?.zh || result.first !== 0 || result.last !== 0) return 'failed'
      if (suspicious(item.displayText ?? item.text, result.zh, technical)) return 'failed'
      this.replace(item, result, started, true)
      if (technical) this.tutorial.reconcile(item.displayText ?? item.text, result)
      return 'done'
    } catch {
      return 'failed'
    } finally {
      if (epoch === this.epoch) this.manual = undefined
    }
  }
}
