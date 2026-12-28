import { biliPermission, sites } from './sites'
import { settings } from './vision/settings'
import { contextMinutes } from './context'
import { openAIPermission, service } from './providers'
import { errors, isChinese, type Track } from './core'
import {
  defaultFonts,
  defaultColors,
  hexColor,
  minFont,
  maxFont,
  readFonts,
  type Fonts,
} from './fonts'
const el = <T extends HTMLElement = HTMLElement>(s: string) => document.getElementById(s) as T
const key = el<HTMLInputElement>('key'),
  auto = el<HTMLInputElement>('auto'),
  track = el<HTMLSelectElement>('track')
const modes = [...document.querySelectorAll<HTMLButtonElement>('[data-mode]')]
const local = chrome.storage.local
const provider = el<HTMLSelectElement>('provider')
const model = el<HTMLSelectElement>('model')
const grant = el<HTMLButtonElement>('grant')
let selected = service({})
let tab: number | undefined
let info: any
let vision: ReturnType<typeof settings>
function result(text: string, fail = false) {
  el('result').textContent = text
  el('result').className = fail ? 'err' : ''
}
function update(mode: string) {
  el('sample').className = mode
  for (const b of modes) b.setAttribute('aria-pressed', String(mode === b.dataset.mode))
}
function setupFonts(saved: unknown) {
  let fonts = readFonts(saved)
  const chinese = document.querySelector<HTMLElement>('#sample .cn')!
  const original = document.querySelector<HTMLElement>('#sample .en')!
  const sample = [chinese.textContent, original.textContent]
  const controls = (['zh', 'original'] as const).map((name) => ({
    name,
    range: el<HTMLInputElement>(name + 'Range'),
    number: el<HTMLInputElement>(name + 'Size'),
    picker: el<HTMLInputElement>(name + 'Color'),
    hex: el<HTMLInputElement>(name + 'Hex'),
  }))
  function paint() {
    el('sample').parentElement!.classList.toggle('large', fonts.zh + fonts.original > 61)
    const short = fonts.original > 20 || fonts.zh > 35
    chinese.textContent = short ? '回头见。' : sample[0]
    original.textContent = short ? 'See you.' : sample[1]
    chinese.style.fontSize = fonts.zh + 'px'
    original.style.fontSize = fonts.original + 'px'
    chinese.style.color = fonts.colors.zh
    original.style.color = fonts.colors.original
    for (const { name, range, number, picker, hex } of controls) {
      const color = fonts.colors[name]
      if (picker.value !== color) picker.value = color
      if (document.activeElement !== hex) hex.value = color
      range.value = String(fonts[name])
      range.setAttribute('aria-valuetext', fonts[name] + ' 像素')
      if (number.valueAsNumber !== fonts[name]) number.value = range.value
    }
  }
  function save(next: Fonts) {
    fonts = next
    paint()
    void local.set({ fonts }).catch(() => result('字幕样式保存失败', true))
  }
  for (const { name, range, number, picker, hex } of controls) {
    for (const input of [picker, hex]) {
      input.oninput = () => {
        const color = hexColor(input.value)
        if (color && color !== fonts.colors[name])
          save({ ...fonts, colors: { ...fonts.colors, [name]: color } })
      }
    }
    hex.onfocus = () => hex.select()
    hex.onblur = () => {
      hex.value = fonts.colors[name]
    }
    hex.onkeydown = (e) => {
      if (e.key === 'Enter') hex.blur()
    }
    for (const input of [range, number]) {
      input.min = String(minFont)
      input.max = String(maxFont)
      input.step = '1'
      input.oninput = () => {
        if (input.validity.valid && Number.isInteger(input.valueAsNumber))
          save({ ...fonts, [name]: input.valueAsNumber })
      }
    }
    number.onblur = () => {
      number.value = String(fonts[name])
    }
    number.onkeydown = (e) => {
      if (e.key === 'Enter') number.blur()
    }
  }
  el('resetFonts').onclick = () => save({ ...defaultFonts, colors: fonts.colors })
  el('resetColors').onclick = () => save({ ...fonts, colors: defaultColors })
  paint()
}
async function tell(msg: object) {
  if (!tab) return null
  return chrome.tabs.sendMessage(tab, { ...msg, id: info?.id }).catch(() => null)
}
function mask(set: boolean) {
  key.value = ''
  key.placeholder = set ? '已保存 · 输入新密钥可替换' : '输入 sk- 开头的密钥'
  el('remove').hidden = !set
}
const tutorial = el<HTMLSelectElement>('tutorial')
const retranslate = el<HTMLButtonElement>('retranslate')
const translationResult = el('translationResult')
let busySentence = false
let previewId = ''
tutorial.onchange = async () => {
  await tell({ type: 'tutorial', value: tutorial.value })
  await refresh()
}
retranslate.onclick = async () => {
  if (!previewId || busySentence) return
  busySentence = true
  retranslate.disabled = true
  translationResult.textContent = '正在重译…'
  const data = await tell({ type: 'retranslate', sentence: previewId })
  busySentence = false
  await refresh()
  translationResult.textContent =
    data?.result === 'done'
      ? '已更新选中的字幕'
      : data?.result === 'changed'
        ? '字幕已切换，请核对原文后再点一次'
        : '未能重译，已保留原译文'
}
function showTutorial(data: any) {
  el('tutorialPanel').hidden = !data
  if (!data) return
  if (document.activeElement !== tutorial) tutorial.value = data.tutorial || 'auto'
  el('tutorialState').textContent = data.avoid
    ? '避让中'
    : data.tutorial === 'auto'
      ? data.technical
        ? '已识别为教程'
        : '普通模式'
      : ''
  const preview = el('preview')
  if (previewId !== data.sentence && !busySentence) translationResult.textContent = ''
  previewId = data.sentence
  preview.title = data.preview || ''
  preview.textContent = data.avoid ? '硬字幕避让期间暂停翻译' : data.preview || '等待当前字幕'
  retranslate.disabled =
    !data.sentence || data.avoid || data.checking || data.retranslating || busySentence
  retranslate.textContent = data.checking
    ? '校对中…'
    : data.retranslating
      ? '重译中…'
      : '重译当前句'
}
async function refresh() {
  const data = await tell({ type: 'info' })
  info = data ?? undefined
  showTutorial(data)
  el<HTMLButtonElement>('clearVideo').disabled = !info?.id
  await vision()
  el('avoidRow').hidden = !data?.bili
  el<HTMLInputElement>('avoid').checked = !!data?.avoid
  if (!data) {
    el('toggle').hidden = el('trackRow').hidden = true
    el('details').textContent = ''
    el('status').textContent = '打开 YouTube 或已启用的 B 站普通视频'
    el('status').parentElement!.className = 'now'
    return
  }
  el('status').textContent = errors[data.status] || '正在准备字幕'
  el('status').parentElement!.className =
    'now ' +
    (['ready', 'waiting', 'listening', 'recognizing', 'speaking'].includes(data.status)
      ? 'active'
      : ['off', 'idle', 'chinese'].includes(data.status)
        ? ''
        : 'error')
  const retry = [
    'read',
    'rate',
    'auth',
    'network',
    'funds',
    'format',
    'language',
    'probe',
    'biliLogin',
    'audio',
    'model',
    'speechModel',
    'speechFormat',
    'refused',
    'request',
    'region',
  ].includes(data.status)
  const btn = el('toggle')
  btn.hidden = ['live', 'none', 'missing', 'permission', 'chinese', 'noSource'].includes(
    data.status,
  )
  btn.textContent = retry ? '重试' : data.enabled ? '关闭本片翻译' : '开启本片翻译'
  btn.onclick = async () => {
    if (['auth', 'funds'].includes(data.status)) await chrome.storage.session.remove(selected.fatal)
    await tell({ type: 'toggle', value: retry || !data.enabled })
    await refresh()
  }
  const choices = data.tracks.filter((t: Track) => !isChinese(t.lang))
  el('trackRow').hidden = !choices.length || data.status === 'chinese'
  if (
    document.activeElement !== track &&
    track.dataset.version !== JSON.stringify([choices, data.selected])
  ) {
    track.dataset.version = JSON.stringify([choices, data.selected])
    track.replaceChildren(...choices.map((t: Track) => new Option(t.name, t.id)))
    if (!data.selected) track.prepend(new Option('请选择原字幕', ''))
    track.value = data.selected
  }
  el('details').textContent = data.cacheFailed
    ? '缓存读写失败，重看可能需要重新翻译'
    : data.count
      ? data.source + ' · ' + data.count + ' 条字幕'
      : ''
}
async function showService() {
  const prefs = await local.get(['provider', 'openaiModel', 'key', 'openaiKey'])
  selected = service({ provider: prefs.provider, openaiModel: prefs.openaiModel })
  const openAI = selected.provider === 'openai'
  provider.value = selected.provider
  el('modelRow').hidden = !openAI
  if (openAI) model.value = selected.model
  el('keyLabel').textContent = selected.name + ' API Key'
  el('destination').textContent = selected.name
  el<HTMLAnchorElement>('getKey').href = openAI
    ? 'https://platform.openai.com/api-keys'
    : 'https://platform.deepseek.com/api_keys'
  mask(!!prefs[selected.field])
  grant.hidden = !openAI || (await chrome.permissions.contains(openAIPermission))
}

function busy(value: boolean) {
  for (const control of [
    provider,
    model,
    grant,
    key,
    el<HTMLButtonElement>('save'),
    el<HTMLButtonElement>('remove'),
  ])
    control.disabled = value
}

async function switchProvider() {
  const next = provider.value
  key.value = ''
  busy(true)
  try {
    if (next === 'openai' && !(await chrome.permissions.request(openAIPermission))) {
      result('未授权', true)
      return
    }
    if (next !== selected.provider)
      await local.set({ provider: next, revision: crypto.randomUUID() })
    result('')
  } catch {
    result('授权或切换失败', true)
  } finally {
    await vision()
    await showService().finally(() => busy(false))
  }
}

async function init() {
  await local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id
  vision = settings(tab, () => info)
  const prefs = await local.get([
    'auto',
    'mode',
    'fonts',
    'asr',
    'sync',
    'context',
    'contextMinutes',
  ])
  const bili = el<HTMLInputElement>('bili')
  async function checkBili() {
    bili.checked = await chrome.permissions.contains(biliPermission)
  }
  await checkBili()
  chrome.permissions.onRemoved.addListener(() => void checkBili())
  bili.onchange = async () => {
    bili.disabled = true
    try {
      const ok = bili.checked
        ? await chrome.permissions.request(biliPermission)
        : await chrome.permissions.remove(biliPermission)
      if (!ok) result('网站权限未变更', true)
      const res = await chrome.runtime.sendMessage({ type: 'biliPermission' })
      if (res?.error) throw Error()
      await refresh()
    } catch {
      result('B 站设置失败，请重试', true)
    } finally {
      await checkBili()
      bili.disabled = false
    }
  }
  const avoid = el<HTMLInputElement>('avoid')
  avoid.onchange = () => void tell({ type: 'avoid', value: avoid.checked }).then(refresh)
  const sync = el<HTMLInputElement>('sync')
  sync.checked = prefs.sync !== false
  sync.onchange = () => void local.set({ sync: sync.checked })
  const asr = el<HTMLInputElement>('asr')
  asr.checked = prefs.asr !== false
  asr.onchange = () => void local.set({ asr: asr.checked })
  const context = el<HTMLInputElement>('context')
  const minutes = el<HTMLSelectElement>('contextMinutes')
  function showContext() {
    el('intervalRow').hidden = el('contextHint').hidden = !context.checked
  }
  context.checked = prefs.context !== false
  minutes.value = String(contextMinutes(prefs.contextMinutes))
  showContext()
  context.onchange = () => {
    showContext()
    void local.set({ context: context.checked })
  }
  minutes.onchange = () => void local.set({ contextMinutes: Number(minutes.value) })
  setupFonts(prefs.fonts)
  auto.checked = prefs.auto !== false
  await showService()
  busy(false)
  provider.onchange = grant.onclick = () =>
    void switchProvider().catch(() => result('设置读取失败', true))
  model.onchange = async () => {
    try {
      await local.set({ openaiModel: model.value })
      await vision()
      result('已保存')
    } catch {
      await showService()
      result('模型保存失败', true)
    }
  }
  chrome.permissions.onRemoved.addListener(() => void showService())
  update(String(prefs.mode || 'zh'))
  for (const button of modes)
    button.onclick = async () => {
      const mode = button.dataset.mode!
      update(mode)
      await local.set({ mode })
      for (const t of await chrome.tabs.query({ url: sites }))
        if (t.id) void chrome.tabs.sendMessage(t.id, { type: 'mode', mode }).catch(() => {})
    }
  track.onchange = () => {
    if (track.value) void tell({ type: 'track', track: track.value }).then(refresh)
  }
  auto.onchange = async () => {
    await local.set({ auto: auto.checked })
  }
  document.querySelector('form')!.onsubmit = async (e) => {
    e.preventDefault()
    const value = key.value.trim()
    if (!/^sk-[\x21-\x7e]{8,}$/.test(value)) return result('请检查密钥格式', true)
    busy(true)
    try {
      const { fatal, field } = selected
      await chrome.storage.session.remove(fatal)
      await local.set({ [field]: value, revision: crypto.randomUUID() })
      mask(true)
      result('已保存')
    } catch {
      result('保存失败', true)
    } finally {
      busy(false)
    }
  }
  el('remove').onclick = async () => {
    if (!confirm('删除本机保存的 ' + selected.name + ' 密钥？')) return
    await local.remove(selected.field)
    mask(false)
    result('密钥已删除')
  }
  async function clearCache(all: boolean) {
    const id = all ? undefined : info?.id
    if (!all && !id) return
    if (!confirm(all ? '清除所有视频的字幕缓存？' : '清除当前视频的全部字幕缓存？')) return
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'cacheClear', id })
      if (!reply || reply.error) throw Error()
      result('已清除，刷新视频后生效')
    } catch {
      result('清除失败，请重试', true)
    }
  }
  el('clearVideo').onclick = () => clearCache(false)
  el('clear').onclick = () => clearCache(true)
  await refresh()
  setInterval(refresh, 800)
}
void init().catch(() => result('设置读取失败', true))
