import { crowded, sentenceEnd, sentences, splitCue, wordBreak } from './sentences'

export interface Track {
  id: string
  lang: string
  name: string
  auto: boolean
}
export interface Cue {
  start: number
  end: number
  text: string
  update?: boolean
}
export type Mode = 'zh' | 'original' | 'only'
export type NameEdit = { start: number; end: number; to: string }
export type Group = {
  first: number
  last: number
  zh: string
  terms?: import('./context').Term[]
  edits?: NameEdit[]
}

// The model can suggest substitutions, never a replacement transcript.
export function nameEdits(text: string, changes: unknown, terms: readonly { source: string }[]) {
  if (!Array.isArray(changes) || !changes.length || changes.length > 8) return
  const edits: NameEdit[] = []
  for (const item of changes) {
    const from = item?.from,
      to = item?.to
    if (
      typeof from !== 'string' ||
      !from ||
      from.trim() !== from ||
      from.length > 64 ||
      /[!?。！？,，;；\r\n]/u.test(from) ||
      from.split(/\s+/u).length > 6 ||
      // Never let a proposed name replacement consume a clause or change a quantity.
      /\b(?:not|no|never|without|cannot|avoid|unless|[a-z]+n['’]t|do|use|enable|disable|install|remove|delete|add|set|open|close|run|turn|push|pull|start|stop|send|save|replace|update|move|click|select|download|upload|seconds?|ms|minutes?|one|two|three|four|five|six|seven|eight|nine|ten)\b|不|没|无|禁止|ない|[=<>%+*/]/iu.test(
        from,
      ) ||
      !/\p{L}/u.test(from) ||
      typeof to !== 'string' ||
      /\b(?:no|not|never|without|cannot|unless|[a-z]+n['’]t|do|use|enable|disable|install|remove|delete|add|set|run|turn|push|pull)\b|[!?。！？,，;；\r\n]|不要|禁止/iu.test(
        to,
      ) ||
      (from.match(/\d+/g) ?? []).join() !== (to.match(/\d+/g) ?? []).join() ||
      !terms.some((t) => t.source === to) ||
      from === to
    )
      return
    const start = text.indexOf(from),
      end = start + from.length
    if (
      start < 0 ||
      start !== text.lastIndexOf(from) ||
      edits.some((e) => start < e.end && end > e.start)
    )
      return
    // Don't replace a syllable inside another Latin word.
    if (
      (/[\p{Script=Latin}\d]$/u.test(text.slice(0, start)) &&
        /^[\p{Script=Latin}\d]/u.test(from)) ||
      (/^[\p{Script=Latin}\d]/u.test(text.slice(end)) && /[\p{Script=Latin}\d]$/u.test(from))
    )
      return
    edits.push({ start, end, to })
  }
  return edits.sort((a, b) => b.start - a.start)
}
export function applyNameEdits(text: string, edits: NameEdit[] = []) {
  for (const e of edits) text = text.slice(0, e.start) + e.to + text.slice(e.end)
  return text
}
export type Reference = { before: string[]; after: string[] }
export type Unit = {
  id: number
  text: string
  gap: number
  duration: number
  reference?: Reference
  draft?: string
}
export interface Batch {
  lang: string
  before: string[]
  rows: Unit[]
  after: string[]
}
export function isChinese(lang: string) {
  return /^(zh|yue|cmn|wuu|nan|hak)(-|$)/i.test(lang)
}
export function choose(tracks: Track[], lang: string) {
  if (isChinese(lang)) return 'chinese'
  if (!tracks.length) return 'none'
  const code = lang.split('-')[0]
  const same = tracks.filter((t) => t.lang.split('-')[0] === code)
  if (!same.length) return tracks.every((t) => isChinese(t.lang)) ? 'noSource' : 'choose'
  return (same.find((t) => !t.auto) ?? same[0]).id
}
export function joinText(a: string, b: string) {
  return (
    a +
    (a && b && !/^[,.;:?!。，！、？\u3040-\u30ff\u3400-\u9fff]/.test(b) && !a.endsWith('-')
      ? ' '
      : '') +
    b
  )
}
export function clean(raw: Cue[]): Cue[] {
  const out: Cue[] = []
  for (const c of raw
    .filter((c) => Number.isFinite(c.start) && c.start >= 0 && c.text?.trim())
    .sort((a, b) => a.start - b.start)) {
    const text = c.text.replace(/\s+/g, ' ').trim()
    const prev = out.at(-1)
    if (prev && c.start === prev.start) {
      prev.end = Math.max(c.end, prev.end)
      if (text.startsWith(prev.text)) prev.text = text
      else if (!prev.text.startsWith(text)) prev.text = joinText(prev.text, text)
      continue
    }
    if (prev && prev.end > c.start && c.update && text.startsWith(prev.text)) {
      prev.text = text
      prev.end = c.end
      continue
    }
    out.push({ text, start: c.start, end: c.end })
  }
  return out.flatMap((c, i) => {
    const next = out[i + 1]?.start ?? Infinity
    if (Number.isFinite(c.end) && c.end > c.start)
      return splitCue({ ...c, end: Math.min(c.end, next) })
    // A transcript marker can contain several screens. Bound a missing end per
    // screen, not per marker, without extending a short answer over a long silence.
    const screens = sentences(c.text)
    const end = Math.min(next, c.start + 6 * screens.length)
    return splitCue({ ...c, end }, screens)
  })
}
export function parseJson3(events: any[]): Cue[] {
  const raw: Cue[] = []
  const timed = events.filter(
    (e) =>
      Array.isArray(e?.segs) &&
      e.segs.some((s: any) => typeof s?.utf8 === 'string' && s.utf8.trim()),
  )
  for (const [i, e] of timed.entries()) {
    const segs = e.segs
    const t = Number(e.tStartMs) / 1000
    const duration = Number(e.dDurationMs) / 1000
    const end = Number.isFinite(duration) && duration > 0 ? t + duration : Infinity
    // An invalid offset must not insert text into the following event.
    const next = Number(timed[i + 1]?.tStartMs) / 1000
    const limit = next > t ? Math.min(next, end) : end
    let start = t,
      part = ''
    for (const s of segs) {
      if (typeof s?.utf8 !== 'string') continue
      const at = t + Number(s.tOffsetMs) / 1000
      if (at > start && at < limit && s.utf8.trim()) {
        if (!part.trim()) start = at
        else if (wordBreak(part, s.utf8, at - start)) {
          raw.push({ start, end: at, text: part })
          part = ''
          start = at
        }
      }
      part += s.utf8
    }
    if (part.trim()) raw.push({ start, end, text: part })
  }
  return clean(raw)
}
export function locate(cues: readonly { end: number }[], time: number) {
  let lo = 0,
    hi = cues.length
  while (lo < hi) {
    const m = (lo + hi) >>> 1
    if (cues[m].end <= time) lo = m + 1
    else hi = m
  }
  return lo
}
export function boundary(a: Cue, b: Cue) {
  return (
    b.start - a.end >= 0.25 - 1e-6 ||
    /^([→>]|[-–—]\s|\[[^\]]{1,32}\]|[^:：]{1,24}[:：]\s)/u.test(b.text) ||
    sentenceEnd(a.text, b.text)
  )
}
export function makeBatch(cues: Cue[], i: number, lang: string, limit = 22): Batch {
  let j = i,
    chars = 0
  while (j < cues.length && j - i < 24) {
    const c = cues[j]
    if (j > i && (chars + c.text.length > 2600 || c.start - cues[i].start >= limit + 7)) break
    chars += c.text.length
    j++
    if (c.end - cues[i].start >= limit && (j === cues.length || boundary(c, cues[j]))) break
  }
  // Prefer an earlier complete sentence to a hard cut inside the next one.
  if (j < cues.length && j > i + 1 && !boundary(cues[j - 1], cues[j])) {
    for (let k = j - 1; k > i; k--) {
      if (boundary(cues[k - 1], cues[k])) {
        j = k
        break
      }
    }
  }
  return rangeBatch(cues, i, j, lang)
}
export function rangeBatch(cues: Cue[], i: number, j: number, lang: string) {
  const rows = cues.slice(i, j).map((c, k) => ({
    id: i + k,
    text: c.text,
    duration: Math.round((c.end - c.start) * 1000),
    gap: k ? Math.round((c.start - cues[i + k - 1].end) * 1000) : 0,
  }))
  return {
    lang,
    rows,
    before: cues.slice(Math.max(0, i - 2), i).map((c) => c.text),
    after: cues.slice(j, j + 2).map((c) => c.text),
  }
}
// A punctuation-free boundary can split a phrase. Keep the final group with
// the next batch, without altering already displayed or cached neighbours.
export function deferTail(
  cues: Cue[],
  groups: Group[],
  batch: Batch,
  next: Batch | undefined,
  current: number,
) {
  const last = groups.at(-1)
  if (
    !last ||
    groups.length < 2 ||
    last.first <= current ||
    !next ||
    next.rows[0].id !== last.last + 1
  )
    return
  const a = cues[last.last],
    b = cues[last.last + 1]
  if (!b || boundary(a, b)) return
  if (
    cues[last.last].end - cues[last.first].start > 8 ||
    next.rows.length + last.last - last.first + 1 > 24
  )
    return
  const left = rangeBatch(cues, batch.rows[0].id, last.first, batch.lang)
  const right = rangeBatch(cues, last.first, next.rows.at(-1)!.id + 1, next.lang)
  if (right.rows.reduce((sum, r) => sum + r.text.length, 0) > 3200) return
  return { left, right, last }
}
// A request may cover many screens. Enforce the boundaries again on the reply.
export function barriers(rows: Unit[]) {
  const cuts: number[] = []
  let text = '',
    span = 0
  for (const [i, row] of rows.entries()) {
    const joined = joinText(text, row.text)
    const duration = span + row.gap + row.duration
    if (
      i &&
      (duration > 5500 ||
        crowded(joined) ||
        boundary(
          { start: 0, end: 0, text: rows[i - 1].text },
          { start: row.gap / 1000, end: 0, text: row.text },
        ))
    ) {
      cuts.push(row.id)
      text = row.text
      span = row.duration
    } else {
      text = joined
      span = duration
    }
  }
  return cuts
}
export function validGroups(data: any, rows: Unit[], cuts = barriers(rows)): Group[] {
  let expected = rows[0].id
  const result: Group[] = []
  if (!Array.isArray(data?.groups)) throw Error('format')
  for (const g of data.groups) {
    if (
      g?.first !== expected ||
      !Number.isInteger(g.last) ||
      g.last < expected ||
      g.last > rows.at(-1)!.id ||
      cuts.some((id) => id > expected && id <= g.last) ||
      typeof g.zh !== 'string' ||
      !g.zh.trim() ||
      g.zh.length > 1600
    )
      throw Error('format')
    result.push({ first: g.first, last: g.last, zh: g.zh.trim() })
    expected = g.last + 1
  }
  if (expected !== rows.at(-1)!.id + 1) throw Error('format')
  return result
}
export const errors: Record<string, string> = {
  language: '未读到所选语言的原文，请切换字幕来源',
  missing: '请填写当前服务商的 API Key',
  auth: '密钥无效，请检查 API Key',
  funds: '服务额度不足或已达消费上限',
  permission: '请在双幕设置中授权访问 OpenAI',
  model: '翻译模型不可用，请检查权限或切换模型',
  speechModel: '语音模型不可用，请检查转写权限',
  speechFormat: '语音转写结果异常',
  region: '当前地区无法使用 OpenAI',
  request: '翻译请求未通过服务校验',
  refused: '模型未能翻译这段字幕',
  rate: '请求过于频繁，稍后重试',
  network: '翻译服务暂时不可用',
  format: '这段字幕翻译失败',
  read: '字幕读取失败，点击重试',
  none: '此视频没有可用字幕',
  listening: '正在识别视频语音',
  syncing: '等待字幕，可点击播放跳过',
  realtime: '无法预读音频，已切回实时识别',
  recognizing: '正在识别并翻译语音…',
  speaking: '正在显示语音识别字幕',
  audio: '无法读取视频音频，请重试',
  probe: '语种不明，请在有对白时点重试',
  biliLogin: '字幕访问受限，请登录 B 站后重试',
  noSource: '缺少外语原字幕',
  chinese: '中文原声，已跳过',
  choose: '请在扩展中选择原字幕',
  live: '正在直播，已跳过',
  loading: '正在读取字幕…',
  off: '已关闭翻译',
  ready: '正在显示字幕',
  waiting: '翻译中…',
  idle: '等待正片播放',
  disabled: '已关闭自动翻译',
}
