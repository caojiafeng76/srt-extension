import { nameEdits, applyNameEdits } from '../core'
export interface Line {
  original: string
  zh: string
  start: number
  end: number
  until?: number
}
export type Photo = { time: number; url: string }
export type Evidence = { scene: string; terms: string[] }
export type Input = { lines: Line[]; speech: boolean; photos: Photo[]; prior?: Evidence }
export type Revision = { index: number; zh: string; original: string }
export type Analysis = Evidence & { revisions: Revision[] }
const safe = (s: unknown, n: number): s is string =>
  typeof s === 'string' && s.length <= n && !/[<>\u0000-\u001f]/u.test(s)
export function validate(input: Input) {
  if (
    !input ||
    !Array.isArray(input.lines) ||
    !input.lines.length ||
    input.lines.length > 3 ||
    typeof input.speech !== 'boolean' ||
    !Array.isArray(input.photos) ||
    !input.photos.length ||
    input.photos.length > 2 ||
    input.lines.some(
      (l) =>
        !l ||
        !safe(l.original, 700) ||
        !l.original.trim() ||
        !safe(l.zh, 700) ||
        !Number.isFinite(l.start) ||
        !Number.isFinite(l.end) ||
        l.end <= l.start,
    ) ||
    JSON.stringify({ ...input, photos: null }).length > 8000
  )
    throw Error('format')
  const first = input.lines[0]
  for (const p of input.photos) {
    if (
      !p ||
      !Number.isFinite(p.time) ||
      p.time < 0 ||
      p.time < first.start - 2 ||
      p.time >= first.end ||
      typeof p.url !== 'string' ||
      p.url.length > 409623 ||
      !/^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]+={0,2}$/.test(p.url)
    )
      throw Error('format')
  }
}
export function parseReview(value: any, input: Input): Analysis {
  if (
    !value ||
    !safe(value.scene, 200) ||
    !Array.isArray(value.terms) ||
    !Array.isArray(value.revisions) ||
    value.revisions.length > 3
  )
    throw Error('format')
  const terms: string[] = [
    ...new Set<string>(value.terms.filter((s: unknown) => safe(s, 64) && s.trim() === s && s)),
  ].slice(0, 8)
  const revisions: Revision[] = []
  for (const r of value.revisions) {
    if (
      !r ||
      !Number.isInteger(r.index) ||
      !safe(r.zh, 400) ||
      !/[\p{Script=Han}]/u.test(r.zh) ||
      !safe(r.evidence, 150) ||
      !r.evidence.trim() ||
      !Array.isArray(r.corrections) ||
      r.certain !== true
    )
      continue
    const line = input.lines[r.index]
    if (!line || revisions.some((a) => a.index === r.index)) continue
    let original = line.original
    if (r.corrections.length) {
      if (!input.speech) continue
      const edits = nameEdits(
        original,
        r.corrections,
        terms.map((source) => ({ source })),
      )
      if (!edits) continue
      original = applyNameEdits(original, edits)
    }
    if (original !== line.original || r.zh.trim() !== line.zh)
      revisions.push({ index: r.index, original, zh: r.zh.trim() })
  }
  return { terms, scene: value.scene, revisions }
}
export function active(line: Line, media: number, now: number) {
  return line.until !== undefined ? now < line.until : line.start <= media && media < line.end
}
