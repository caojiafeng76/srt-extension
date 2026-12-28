import { rangeBatch, type Cue, type Batch, type Group } from './core'
import { Tutorial, suspicious, type Translated } from './tutorial'
import type { CachedLine } from './cache'

export type Subject = Cue & { line: Translated; displayText?: string }
export function spokenSubject(line: CachedLine): Subject {
  return { line, start: line.start, end: line.end, text: line.text }
}
type Request = (
  batch: Batch,
  action: 'review' | 'manual',
  time: number,
) => Promise<{ groups?: Group[] }>
// One session belongs to one Playback, including its particular Bilibili part.
// Object identity distinguishes simultaneous captions and live screens sharing a media time.
export class Proofreader {
  tutorial = new Tutorial()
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
  ) {}
  reset() {
    this.epoch++
    this.pending = new WeakSet()
    this.current = undefined
    this.id = ''
    this.manual = undefined
  }
  isPending(line: Translated) {
    return this.pending.has(line)
  }
  corrected(line: Translated) {
    return this.changed.has(line)
  }
  private replace(item: Subject, result: Translated, started: number) {
    const { line, text, start, end } = item
    line.zh = result.zh
    line.terms = result.terms
    this.changed.add(line)
    this.save({ start, end, text, zh: result.zh, terms: result.terms, replace: true }, started)
  }
  async check(items: Subject[], lang: string, started: number) {
    if (!this.tutorial.active || !this.valid()) return
    const flagged: Subject[] = []
    for (const item of items) {
      const { line, text } = item
      if (suspicious(text, line.zh) || this.tutorial.inconsistent(text, line.zh, line.terms))
        flagged.push(item)
      else this.tutorial.learn(line.terms)
    }
    if (!flagged.length) return
    const epoch = this.epoch
    for (const { line } of flagged) this.pending.add(line)
    try {
      // Non-contiguous lines must not be merged or renumbered by the model.
      for (let i = 0; i < flagged.length; i += 24) {
        const part = flagged.slice(i, i + 24)
        const batch = rangeBatch(part, 0, part.length, lang || 'auto')
        batch.rows = batch.rows.map((r, j) => ({ ...r, draft: part[j].line.zh }))
        const { groups } = await this.request(batch, 'review', part[0].start)
        if (epoch !== this.epoch || !this.valid()) return
        if (groups?.length !== part.length) continue
        for (const [j, item] of part.entries()) {
          const result = groups[j]
          if (
            result.first !== j ||
            result.last !== j ||
            !result.zh ||
            suspicious(item.text, result.zh) ||
            this.tutorial.inconsistent(item.text, result.zh, result.terms)
          )
            continue
          this.tutorial.learn(result.terms)
          this.replace(item, result, started)
        }
      }
    } catch {
      // A failed check leaves every initial translation usable.
    } finally {
      if (this.epoch === epoch) for (const { line } of flagged) this.pending.delete(line)
    }
  }
  display(item: Subject | undefined) {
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
      const batch = rangeBatch(
        [{ ...item, text: item.displayText ?? item.text }],
        0,
        1,
        lang || 'auto',
      )
      const { groups } = await this.request(batch, 'manual', item.start)
      if (epoch !== this.epoch || !this.valid()) return 'changed'
      const result = groups?.[0]
      if (!result?.zh || result.first !== 0 || result.last !== 0) return 'failed'
      this.replace(item, result, started)
      this.tutorial.learn(result.terms)
      return 'done'
    } catch {
      return 'failed'
    } finally {
      if (epoch === this.epoch) this.manual = undefined
    }
  }
}
