import type { Term } from './context'

export type TutorialMode = 'auto' | 'on' | 'off'
export type Translated = { zh: string; terms?: Term[] }

const programming =
  /\b(?:javascript|typescript|python|node\.?js|react\.?js|useState|useEffect|SQL|git(?:hub)?|csharp|rust|java|kotlin|angular|docker|kubernetes|CMake|webgl|unreal engine|game development|programming|bash|powershell|npm|pytorch|tensorflow|pandas|django|webpack|vue\.?js|godot)\b|编程|程序设计|前端开发|后端开发|游戏开发|命令行|数据库|代码实战|开发教程/i
const clues =
  /\b(?:react|component|hooks?|closure|function|variable|console|const|callback|dependency|API|code|render|database|query|commit|repository|git|terminal|command|shell|install|class|import|tutorial|unity|gameobject|collider|sprite|velocity|transform|script)\b|教程|开发|入门|组件|脚本|函数|渲染/gi
export function tutorialEvidence(title: string, text: string) {
  if (
    programming.test(title) ||
    (/\bReact\b/.test(title) && /教程|组件|hooks?|tutorial|frontend|入门/i.test(title))
  )
    return true
  const sample = title + ' ' + text
  const distinct = new Set(sample.toLowerCase().match(clues))
  if (/\b(?:React|Unity|Git|SQL)\b/.test(title) && distinct.size >= 2) return true
  if (/(?:C\+\+|C#|\.NET|\b(?:React|Unity)\b.*\b(?:course|basics|development)\b)/i.test(title))
    return true
  return (
    distinct.size >= 3 ||
    (distinct.size >= 1 && programming.test(text)) ||
    /(?:\b(?:const|let|var)\s+\w+\s*=|\bSELECT\b.+\bFROM\b|\bgit (?:push|commit|checkout|clone)\b|\bnpm (?:run|install)\b)/i.test(
      sample,
    )
  )
}

// Only attach annotations to translations containing a verified source/target pair.
// Older cached lines may have no glossary, so recognize common pairs locally too.
const glossary: Term[] = Object.entries({
  closure: '闭包',
  callback: '回调函数',
  component: '组件',
  render: '渲染',
  rendering: '渲染',
  dependency: '依赖',
  'dependency injection': '依赖注入',
  'collision detection': '碰撞检测',
  cache: '缓存',
  variable: '变量',
  function: '函数',
  repository: '仓库',
  branch: '分支',
  query: '查询',
  database: '数据库',
  loop: '循环',
  array: '数组',
  parameter: '参数',
  argument: '实参',
  exception: '异常',
  state: '状态',
  sprite: '精灵',
  commit: '提交',
  index: '索引',
  pointer: '指针',
  thread: '线程',
}).map(([source, target]) => ({ source, target }))

function contains(text: string, source: string) {
  const escaped = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp('(?<![\\w.])' + escaped + '(?!\\w|\\.\\w|\\s*\\()', 'i').test(text)
}
export function lineTerms(text: string, zh: string, terms: unknown): Term[] {
  const found: Term[] = []
  if (!Array.isArray(terms)) return found
  for (const item of terms.slice(0, 32)) {
    const { source, target } = item ?? {}
    if (
      typeof source !== 'string' ||
      typeof target !== 'string' ||
      !/^[A-Za-z][A-Za-z0-9 +#.-]{0,47}$/.test(source) ||
      !/^[\u3400-\u9fff]{1,20}$/.test(target)
    )
      continue
    if (zh.includes(target) && contains(text, source)) found.push({ source, target })
  }
  return found
}

export class Tutorial {
  mode: TutorialMode = 'auto'
  private detected = false
  private recent = ''
  private seen = new Set<string>()
  private visible?: object
  private rendered?: { text: string; zh: string; terms?: Term[]; result: string }
  private first = new Set<string>()
  private known = new Map<string, Term>()
  get active() {
    return this.mode === 'on' || (this.mode === 'auto' && this.detected)
  }
  observe(title: string, text: string) {
    if (this.detected) return
    this.recent = (this.recent + ' ' + text).slice(-4096)
    this.detected = tutorialEvidence(title, this.recent)
  }
  leave() {
    this.visible = undefined
    this.rendered = undefined
    this.first.clear()
  }
  get hints() {
    return [...this.known.values()].slice(-16)
  }
  learn(terms: Term[] = []) {
    for (const pair of terms) {
      const key = pair.source.toLowerCase()
      if (!this.known.has(key) && this.known.size < 256) this.known.set(key, pair)
    }
  }
  inconsistent(text: string, zh: string, terms: Term[] = []) {
    for (const { source, target } of this.hints) {
      if (!zh.includes(target) && contains(text, source)) return true
    }
    return terms.some(({ source, target }) => {
      const old = this.known.get(source.toLowerCase())
      return old && old.target !== target && !zh.includes(old.target) && contains(text, source)
    })
  }
  display(key: object, text: string, line: Translated, visible: boolean) {
    if (!this.active || !visible || !line.zh) return line.zh
    if (this.visible !== key) {
      this.visible = key
      this.first.clear()
      this.rendered = undefined
    }
    const rendered = this.rendered
    if (
      rendered &&
      rendered.text === text &&
      rendered.zh === line.zh &&
      rendered.terms === line.terms
    )
      return rendered.result
    const terms = lineTerms(text, line.zh, [...(line.terms || []), ...glossary]).sort(
      (a, b) => b.target.length - a.target.length,
    )
    const edits: { start: number; end: number; source: string }[] = []
    for (const { source, target } of terms) {
      const id = source.toLowerCase()
      const at = line.zh.indexOf(target),
        end = at + target.length
      if (at < 0 || edits.some((e) => at < e.end && end > e.start)) continue
      if (!this.seen.has(id)) {
        this.seen.add(id)
        this.first.add(id)
      }
      // Reserve longer terms even if the English was already shown.
      edits.push({ start: at, end, source: this.first.has(id) ? source : '' })
    }
    let zh = line.zh
    for (const e of edits.sort((a, b) => b.end - a.end))
      if (e.source && !/^[（(]/.test(zh.slice(e.end)))
        zh = zh.slice(0, e.end) + '（' + e.source + '）' + zh.slice(e.end)
    this.rendered = { text, zh: line.zh, terms: line.terms, result: zh }
    return zh
  }
}

function literals(text: string) {
  return (
    text.match(
      /(?:(?<!\w)--?[\w-]+|[A-Za-z_$][\w$]*(?:\.[\w$]+)+(?:\(\))?|\b[a-z]+[A-Z][\w$]*|\b\w+_\w+|[`][^`\n]+[`]|!==?|===?|>>|<<|>=|<=|<\w+\s*\/>|\b\d+(?:\.\d+)?%?)/g,
    ) ?? []
  )
}
const opposites = [
  [/\b(?:add|insert|append)\b/i, /删除|移除|覆盖/],
  [/\b(?:remove|delete)\b/i, /添加|插入/],
  [/\b(?:enable|turn on)\b/i, /禁用|关闭/],
  [/\b(?:disable|turn off)\b/i, /启用|开启/],
  [/\b(?:increase|increment)\b/i, /减少|递减/],
  [/\b(?:decrease|decrement)\b/i, /增加|递增/],
  [/\b(?:push)\b/i, /拉取/],
  [/\bpull\b/i, /推送/],
] as const
export function suspicious(text: string, zh: string) {
  const negative = /\b(?:no|not|never|without|cannot|avoid|unless|[a-z]+n['’]t)\b/i.test(text)
  if (negative && !/[不勿别没无禁未免非莫]/.test(zh)) return true
  if (
    !negative &&
    /\b(?:set|enable|disable|open|delete|add|remove|push|pull|install|use|run)\b/i.test(text) &&
    /不要|请勿|切勿|不能|禁止/.test(zh)
  )
    return true
  if (/\bIS\s+NULL\b/i.test(text) && /不为空|非空|IS\s+NOT\s+NULL/i.test(zh)) return true
  if (/\bIS\s+NOT\s+NULL\b/i.test(text) && /IS\s+NULL/i.test(zh)) return true
  if (text.includes('>>') && /覆盖/.test(zh)) return true
  for (const [, name] of text.matchAll(
    /\b(?:set|reset|increment|decrement)\s+([a-zA-Z_$][\w$]*)\s+(?:to|by|=)\s*[-\d]/gi,
  )) {
    if (!zh.includes(name)) return true
  }
  for (const [, unit] of text.matchAll(
    /\d\s*(ms|seconds?|milliseconds?|MB|KB|GB|px|minutes?)\b/gi,
  )) {
    const alias: Record<string, string> = {
      ms: '毫秒',
      millisecond: '毫秒',
      second: '秒',
      px: '像素',
      minute: '分钟',
      mb: '兆字节',
      kb: '千字节',
      gb: '吉字节',
    }
    const key = unit.toLowerCase().replace(/(second|minute)s$/, '$1')
    if (!zh.toLowerCase().includes(key) && !zh.includes(alias[key])) return true
  }
  if (opposites.some(([src, dst]) => src.test(text) && dst.test(zh))) return true
  if (literals(text).some((t) => !zh.includes(t.replaceAll('`', '')))) return true
  const nums = (s: string) => s.match(/\d+(?:\.\d+)?%?/g)?.join(',') || ''
  return nums(text) !== nums(zh)
}
