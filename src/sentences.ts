import type { Cue } from './core'

const closing = /["'”’»）)\]」』]+$/u
const eastAsian = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/gu
const joiner =
  /^(?:and then|and|but|so|because|when|while|which|that|if|then|now|next|instead|let['’]s|or|although|where|before|after)\b/i
const dangling =
  /\b(?:a|an|the|to|of|for|in|on|at|by|with|and|or|but|is|are|will|can|would|my|your|this|that)$/i

// Punctuation inside a code expression or URL is not a sentence ending.
// Keep indices in the original string so timing and source text stay exact.
function protectedSpans(text: string) {
  return [
    ...text.matchAll(
      /https?:\/\/[^\s]+|www\.[^\s]+|\x60[^\x60\n]+\x60|[\w$)\]]+\?\.[\w$]+(?:\(\))?|(?<!\w)\?\?(?=\s*[\w$"'(\[])|\?\?(?=[\w$"'(\[])|(?<!\w)!\s*[\w$]+|!==?|--?[\w-]+(?:=\S+)?/gi,
    ),
  ].map((m) => {
    const raw = m[0].replace(/[.,;:!。！？]+$/u, '')
    return [m.index!, m.index! + raw.length]
  })
}
function protectedAt(spans: number[][], at: number) {
  return spans.some(([first, end]) => at >= first && at < end)
}

// The period in e.g., an initial or a title does not finish a sentence.
export function sentenceEnd(text: string, next = '') {
  const s = text.trimEnd().replace(closing, '')
  if ((s.endsWith('!') && next.startsWith('=')) || (s.endsWith('?') && /^[?.]/.test(next)))
    return false
  if (/[!?。！？؟।…]$/u.test(s)) return true
  if (!s.endsWith('.')) return false
  if (/\d\.$/.test(s) && /^\d/.test(next)) return false
  if (/\bno\.$/i.test(s) && /^\s*\d/u.test(next)) return false
  return !/(?:\b(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|fig|e\.g|i\.e)|\b[A-Z]|(?:\b[A-Za-z]\.)+[A-Za-z])\.$/i.test(
    s,
  )
}

// Use the next word's actual timestamp. Favor conjunctions and punctuation
// before falling back to a word boundary in long, unpunctuated auto captions.
export function wordBreak(part: string, next: string, seconds: number) {
  const word = next.trimStart()
  if (!word || /^[,.;:!?。！？，”’」』]/u.test(word)) return false
  if (/[!?.]$/.test(part) && protectedAt(protectedSpans(part + next), part.length - 1)) return false
  if (sentenceEnd(part, next)) return true
  if (/(?:[!=<>]=?|>>|<<|<\w+)\s*$/.test(part) || /^(?:[!=<>]=?|>>|<<|\/>)/.test(word)) return false
  const left = part.trimEnd()
  if (seconds >= 1.5 && (/[,，;；]$/u.test(left) || joiner.test(word))) return true
  return (seconds >= 3.6 || crowded(part + next)) && !dangling.test(left)
}

export function crowded(text: string) {
  // Width and words both matter for technical English and scripts without spaces.
  if (text.length > 84 || text.trim().split(/\s+/u).length > 14) return true
  return text.length + (text.match(eastAsian)?.length ?? 0) * 1.6 > 84
}

const words = new Intl.Segmenter(undefined, { granularity: 'word' })

// Prefer a spoken clause over a mechanical character limit. Never cut through
// a word, decimal, or single long identifier just to fit a screen.
function divide(text: string, ratio = 0.5) {
  const spans = protectedSpans(text)
  const middle = text.length * ratio
  let best = Infinity,
    cut = 0
  for (const { index, isWordLike } of words.segment(text)) {
    if (!index || !isWordLike || spans.some(([a, b]) => index > a && index < b)) continue
    const left = text.slice(0, index).trimEnd(),
      right = text.slice(index)
    if (
      !left ||
      (!/\s$/u.test(text.slice(0, index)) && /[\w./-]$/u.test(left) && /^\w/u.test(right))
    )
      continue
    if (
      /(?:[!=<>]=?|>>|<<|<\w+|\w\.)\s*$/.test(left) ||
      /^\s*(?:[!=<>]=?|>>|<<|\/>|\.\w)/.test(right)
    )
      continue
    const distance = Math.abs(index - middle) / text.length
    const cost =
      distance +
      (dangling.test(left) ? 0.18 : 0) -
      (/[，,、;；:：—。！？!?]$/u.test(left) ? 0.28 : joiner.test(right) ? 0.19 : 0)
    if (cost < best) {
      cut = index
      best = cost
    }
  }
  return cut
}

function phrases(text: string): string[] {
  const cut = crowded(text) ? divide(text) : 0
  if (!cut) return [text]
  return [...phrases(text.slice(0, cut).trimEnd()), ...phrases(text.slice(cut))]
}

export function sentences(text: string, legacy = false) {
  const spans = legacy ? [] : protectedSpans(text)
  const parts: string[] = []
  let from = 0
  for (const mark of text.matchAll(/(?=\s+>>\s)|[.!?。！？؟।…]+["'”’»）)\]」』]*/gu)) {
    const end = mark.index + mark[0].length
    if (mark[0] && protectedAt(spans, mark.index)) continue
    // A dot inside a number, domain or object path is not punctuation.
    if (mark[0] === '.' && end < text.length && !/\s/u.test(text[end])) continue
    // Preserve shell redirects and bit shifts, but keep caption speaker changes.
    if (
      !mark[0] &&
      (/\b(?:echo|cat|printf|tee|type|write-output|log|stdout)\b|[=|$]/i.test(
        text.slice(from, end),
      ) ||
        /^\s+>>\s+(?:\d+|[\w/-]+\.\w+)/.test(text.slice(end)))
    )
      continue
    const part = text.slice(from, end).trim()
    if (!part || (mark[0] && !sentenceEnd(part, text.slice(end)))) continue
    parts.push(...phrases(part))
    from = end
  }
  const tail = text.slice(from).trim()
  if (tail) parts.push(...phrases(tail))
  return parts
}

// Only interpolate inside a single untimed cue. Keep both external endpoints exact.
export function splitCue(cue: Cue, pieces = sentences(cue.text)): Cue[] {
  if (pieces.length <= 1) return [cue]
  const weights = pieces.map((text) => Math.max(3, text.replace(/\s/gu, '').length))
  const total = weights.reduce((a, b) => a + b, 0)
  let used = 0,
    start = cue.start
  return pieces.map((text, i) => {
    used += weights[i]
    const end =
      i === pieces.length - 1 ? cue.end : cue.start + ((cue.end - cue.start) * used) / total
    const line = { start, end, text }
    start = end
    return line
  })
}

// Older cached groups can span several sentences. Reuse their translations
// locally, favoring complete sentences and then the nearest clause.
export function cachedTranslations(zh: string, originals: string[]): string[] {
  if (originals.length < 2) return [zh]
  const parts = sentences(zh)
  if (parts.length === originals.length) return parts
  const result: string[] = []
  let rest = zh,
    length = originals.reduce((n, s) => n + s.length, 0)
  for (const original of originals.slice(0, -1)) {
    const cut = divide(rest, original.length / length)
    if (!cut) return [zh]
    result.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut)
    length -= original.length
  }
  return [...result, rest]
}
