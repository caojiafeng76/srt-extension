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
  clearTerms() {
    this.known.clear()
  }
  // Prefer exact hits rather than the last entries inserted. Keep a few
  // unattested names for ASR, where a misspelling won't match literally.
  select(text: string, summary: Term[], speech = false, includeLearned = true) {
    const candidates = new Map(summary.map((t) => [t.source.toLowerCase(), t]))
    if (includeLearned) for (const [key, pair] of this.known) candidates.set(key, pair)
    const hits = [...candidates.values()]
      .filter((t) => contains(text, t.source))
      .sort((a, b) => b.source.length - a.source.length)
    const selected = hits.slice(0, speech ? 12 : 16)
    const used = new Set(selected.map((t) => t.source.toLowerCase()))
    for (const t of [...summary, ...hits]) {
      if (selected.length === 16) break
      const key = t.source.toLowerCase()
      if (!used.has(key)) {
        selected.push(candidates.get(key)!)
        used.add(key)
      }
    }
    return selected
  }
  learn(terms: Term[] = []) {
    for (const pair of terms) {
      const key = pair.source.toLowerCase()
      this.known.delete(key)
      if (this.known.size >= 256) this.known.delete(this.known.keys().next().value!)
      this.known.set(key, pair)
    }
  }
  conflicts(text: string, zh: string, { source, target }: Term) {
    return !zh.includes(target) && contains(text, source)
  }
  reconcile(text: string, result: Translated) {
    // An accepted revision can invalidate a hint even if the model did not
    // supply a replacement glossary entry.
    for (const [key, pair] of this.known)
      if (this.conflicts(text, result.zh, pair)) this.known.delete(key)
    this.learn(result.terms)
  }
  inconsistent(text: string, zh: string) {
    return [...this.known.values()].some((term) => this.conflicts(text, zh, term))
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

export { suspicious } from './quality'
