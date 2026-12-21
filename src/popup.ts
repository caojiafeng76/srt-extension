import { errors, isChinese, type Track } from './core'
import { defaultFonts, defaultColors, hexColor, minFont, maxFont, readFonts, type Fonts } from './fonts'
const el = <T extends HTMLElement = HTMLElement>(s: string) => document.getElementById(s) as T
const key = el<HTMLInputElement>('key'),
  auto = el<HTMLInputElement>('auto'),
  track = el<HTMLSelectElement>('track')
const modes = [...document.querySelectorAll<HTMLButtonElement>('[data-mode]')]
const local = chrome.storage.local
let tab: number | undefined
let info: any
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
async function refresh() {
  const data = await tell({ type: 'info' })
  if (!data) return
  info = data
  el('status').textContent = errors[data.status] || '正在准备字幕'
  el('status').parentElement!.className =
    'now ' +
    (['ready', 'waiting', 'listening', 'recognizing', 'speaking'].includes(data.status)
      ? 'active'
      : ['off', 'idle', 'chinese'].includes(data.status)
        ? ''
        : 'error')
  const retry = ['read', 'rate', 'auth', 'network', 'funds', 'format', 'language', 'audio'].includes(
    data.status,
  )
  const btn = el('toggle')
  btn.hidden = ['live', 'none', 'missing', 'chinese', 'noSource'].includes(data.status)
  btn.textContent = retry ? '重试' : data.enabled ? '关闭本片翻译' : '开启本片翻译'
  btn.onclick = async () => {
    if (['auth', 'funds'].includes(data.status)) await chrome.storage.session.remove('fatal')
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
  el('details').textContent = data.count ? data.source + ' · ' + data.count + ' 条字幕' : ''
}
async function init() {
  await local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id
  const prefs = await local.get(['auto', 'key', 'mode', 'fonts', 'asr', 'sync'])
  const sync = el<HTMLInputElement>('sync')
  sync.checked = prefs.sync !== false
  sync.onchange = () => void local.set({ sync: sync.checked })
  const asr = el<HTMLInputElement>('asr')
  asr.checked = prefs.asr !== false
  asr.onchange = () => void local.set({ asr: asr.checked })
  setupFonts(prefs.fonts)
  auto.checked = prefs.auto !== false
  mask(!!prefs.key)
  update(String(prefs.mode || 'zh'))
  for (const button of modes)
    button.onclick = async () => {
      const mode = button.dataset.mode!
      update(mode)
      await local.set({ mode })
      for (const t of await chrome.tabs.query({ url: 'https://www.youtube.com/*' }))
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
    if (!/^sk-[\x21-\x7e]{8,250}$/.test(value)) return result('请检查密钥格式', true)
    await chrome.storage.session.remove('fatal')
    await local.set({ key: value })
    mask(true)
    result('已保存')
  }
  el('remove').onclick = async () => {
    if (!confirm('删除本机保存的 DeepSeek 密钥？')) return
    await local.remove('key')
    mask(false)
    result('密钥已删除')
  }
  el('clear').onclick = async () => {
    const names = Object.keys(await chrome.storage.session.get(null))
    await chrome.storage.session.remove(names.filter((name) => name.startsWith('cc:')))
    result('已清除')
  }
  await refresh()
  setInterval(refresh, 800)
}
void init().catch(() => result('设置读取失败', true))
