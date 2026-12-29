// Compare quantities with their units attached. "秒" by itself also matches "毫秒".
const scales: Record<string, [string, number]> = {
  ms: ['time', 1],
  millisecond: ['time', 1],
  毫秒: ['time', 1],
  s: ['time', 1000],
  second: ['time', 1000],
  秒: ['time', 1000],
  秒钟: ['time', 1000],
  min: ['time', 60000],
  minute: ['time', 60000],
  分钟: ['time', 60000],
  hour: ['time', 3600000],
  小时: ['time', 3600000],
  kb: ['kb', 1],
  千字节: ['kb', 1],
  mb: ['mb', 1],
  兆字节: ['mb', 1],
  gb: ['gb', 1],
  吉字节: ['gb', 1],
  px: ['px', 1],
  像素: ['px', 1],
  '%': ['%', 1],
}
const chinese = /[零〇一二两三四五六七八九十百千万]+/gu
function chineseValue(word: string) {
  let n = 0,
    part = 0,
    digit = 0
  for (const c of word.replaceAll('两', '二').replaceAll('〇', '零')) {
    const unit = ({ 十: 10, 百: 100, 千: 1000, 万: 10000 } as Record<string, number>)[c]
    if (unit === 10000) {
      n += (part + digit) * unit
      part = 0
      digit = 0
    } else if (unit) {
      part += (digit || 1) * unit
      digit = 0
    } else digit = digit * 10 + '零一二三四五六七八九'.indexOf(c)
  }
  return String(n + part + digit)
}
function quantities(text: string) {
  const out: string[] = []
  text = text.replace(/(\d),(?=\d{3}(?!\d))/g, '$1').replaceAll('％', '%')
  for (const [, digits, unit = ''] of text.matchAll(
    /(?<!\w)([+-]?\d+(?:\.\d+)?)\s*(%|毫秒|秒钟?|分钟|小时|[千兆吉]字节|像素|(?:milliseconds?|seconds?|minutes?|hours?|ms|min|s|[kmg]b|px)\b)?/gi,
  )) {
    const name = unit.toLowerCase().replace(/(second|minute|hour)s$/, '$1')
    const [kind, scale] = scales[name] ?? ['', 1]
    const [integer, fraction = ''] = digits.split('.')
    const scaled = BigInt(integer + fraction) * BigInt(scale)
    let value = String(scaled),
      places = fraction.length
    while (places > 0 && value.endsWith('0')) {
      value = value.slice(0, -1)
      places--
    }
    out.push(kind + ':' + (scaled === 0n ? '0' : value + 'e-' + places))
  }
  return out
}
function changedNumbers(text: string, zh: string, technical: boolean) {
  const source = quantities(text)
  if (!source.length && !technical) return false
  const target = quantities(zh)
  // In a range, swapping endpoints reverses the operation. Elsewhere the
  // Chinese sentence can put two quantities in a different order.
  const ordered = /\bfrom\b.+\bto\b/i.test(text)
  if (!ordered) {
    source.sort()
    target.sort()
  }
  if (source.join() === target.join()) return false
  if (source.length && zh.search(chinese) >= 0) {
    const words = quantities(zh.replace(chinese, chineseValue))
    let offset = 0
    if (
      source.every((n) => {
        const i = words.indexOf(n, offset)
        if (i < 0) return false
        if (ordered) offset = i
        words.splice(i, 1)
        return true
      }) &&
      target.length <= source.length
    )
      return false
  }
  return true
}

const opposites = [
  [/\b(?:turn|move|go|to the) left\b/i, /\b(?:turn|move|go|to the) right\b/i, /左/, /右/],
  [
    /\b(?:add|insert|append)\b/i,
    /\b(?:delete|remove|overwrite)\b/i,
    /添加|插入|追加/,
    /删除|移除|覆盖/,
  ],
  [/\b(?:enable|turn on)\b/i, /\b(?:disable|turn off)\b/i, /启用|开启/, /禁用|关闭/],
  [/\b(?:increase|increment)\b/i, /\b(?:decrease|decrement)\b/i, /增加|递增/, /减少|递减/],
  [/\bpush\b/i, /\bpull\b/i, /推送/, /拉取/],
] as const

function changedCode(text: string, zh: string) {
  for (const [literal] of text.matchAll(/(?<!\w)--?[a-zA-Z_][\w-]*(?:=[\w-]+)?/g)) {
    if (!new RegExp('(?<![\\w-])' + literal + '(?![\\w=-])').test(zh)) return true
  }
  for (const [token] of text.matchAll(
    /[A-Za-z_$][\w$]*(?:(?:\??\.)[\w$]+)+(?:\(\))?|\b[\w$]+\(\)|\b[a-z]+[A-Z][\w$]*|\b\w+_\w+|\x60[^\x60\n]+\x60|<\w+\s*\/>/g,
  )) {
    if (!zh.includes(token.replaceAll('\x60', ''))) return true
  }
  const operators = (s: string) =>
    s
      .replace(/<\w+\s*\/>/g, '')
      .match(/!==?|===?|>>|<<|>=|<=|(?<=[\w)])\s*[<>](?=\s*[-\w])/g)
      ?.map((op) => op.trim())
      .join()
  if (operators(text) && operators(text) !== operators(zh)) return true
  if (/\btrue\b/i.test(text) && /\bfalse\b/i.test(zh) && !/\bfalse\b/i.test(text)) return true
  if (/\bfalse\b/i.test(text) && /\btrue\b/i.test(zh) && !/\btrue\b/i.test(text)) return true
  for (const [, name] of text.matchAll(
    /\b(?:set|reset|increment|decrement)\s+([a-zA-Z_$][\w$]*)\s+(?:to|by|=)\s*[-\d]/gi,
  )) {
    if (!zh.includes(name)) return true
  }
  return false
}

export function suspicious(text: string, zh: string, technical = true) {
  const prose = text.replace(
    /https?:\/\/\S+|\x60[^\x60]*\x60|--?[\w-]+|\b[\w-]+(?:[./:][\w-]+)+/g,
    ' ',
  )
  if (
    !/\p{Script=Han}/u.test(zh) &&
    !/[={}();]/.test(prose) &&
    !/^\s*(?:git|npm|bun|yarn|docker|pip|python|pnpm|sudo|curl|echo|cd|ls|rm|mkdir|cargo)\s/i.test(
      prose,
    ) &&
    ((prose.match(/\b(?:[a-z]{2,}|I|a)\b/g)?.length ?? 0) >= 3 ||
      /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}]{5}/u.test(
        prose,
      )) &&
    (text.toLowerCase().replace(/[\s.!?]+$/, '') === zh.toLowerCase().replace(/[\s.!?]+$/, '') ||
      !/\p{L}/u.test(zh))
  )
    return true
  const negative = /\b(?:no|not|never|without|cannot|avoid|unless|[a-z]+n['’]t)\b/i.test(prose)
  if (
    negative &&
    !/不|勿|别|没|无|禁止|未|免|非|莫|除非|切忌|拒绝|\bIS\s+NOT\s+NULL\b/i.test(zh) &&
    !/\b(?:not only|no problem|no wonder|not bad)\b/i.test(text)
  )
    return true
  if (
    !negative &&
    /\b(?:set|enable|disable|open|delete|add|remove|push|pull|install|use|run)\b/i.test(text) &&
    /不要|请勿|切勿|不能|禁止/.test(zh)
  )
    return true
  if (changedNumbers(text, zh, technical)) return true
  if (/\bIS\s+NULL\b/i.test(text) && /不为空|非空|IS\s+NOT\s+NULL/i.test(zh)) return true
  if (/\bIS\s+NOT\s+NULL\b/i.test(text) && /IS\s+NULL/i.test(zh)) return true
  if (text.includes('>>') && /覆盖/.test(zh)) return true
  for (const [a, b, za, zb] of opposites) {
    if (a.test(text) && !b.test(text) && zb.test(zh) && !za.test(zh)) return true
    if (b.test(text) && !a.test(text) && za.test(zh) && !zb.test(zh)) return true
  }
  return (technical || /--\w|[<>]|\x60|[=!]=|\?\.|\w+\(\)/.test(text)) && changedCode(text, zh)
}
