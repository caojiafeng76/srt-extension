import {
  applyStyle,
  defaultFonts,
  hexColor,
  minFont,
  maxFont,
  mergeStyle,
  readFonts,
  type StyleChange,
} from './fonts'

export const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T
let noticeTimer = 0
export function result(text: string, fail = false) {
  clearTimeout(noticeTimer)
  if (text) noticeTimer = window.setTimeout(() => result(''), fail ? 6500 : 3500)
  el('result').textContent = text
  el('result').classList.toggle('err', fail)
}
export async function clearCache(id?: string) {
  const all = !id
  if (!confirm(all ? '清除所有视频的字幕缓存？' : '清除当前视频的全部字幕缓存？')) return
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'cacheClear', id })
    if (!reply || reply.error) throw Error()
    result('已清除，刷新视频后生效')
  } catch {
    result('清除失败，请重试', true)
  }
}

export function addFamily(select: HTMLSelectElement, name: string, label = name) {
  if (Array.from(select.options).some((o) => o.value === name)) return
  const option = new Option(label, name)
  option.style.fontFamily = '"' + name + '"'
  select.add(option)
}

export async function setupAppearance(full = false) {
  const local = chrome.storage.local
  const sample = document.getElementById('sample')
  const modes = document.querySelectorAll<HTMLButtonElement>('[data-mode]')
  function displayMode(value: unknown) {
    const mode = value === 'only' || value === 'original' ? value : 'zh'
    if (sample) sample.className = mode
    for (const b of modes) b.setAttribute('aria-pressed', String(b.dataset.mode === mode))
  }
  const initial = await local.get(['fonts', 'mode'])
  let fonts = readFonts(initial.fonts)
  const rows = (['zh', 'original'] as const).map((role) => {
    const family = document.getElementById(role + 'Family') as HTMLSelectElement | null
    if (family) {
      const chinese = [
        ['Microsoft YaHei', '微软雅黑'],
        ['SimSun', '宋体'],
        ['KaiTi', '楷体'],
        ['SimHei', '黑体'],
        ['FangSong', '仿宋'],
        ['PingFang SC', '苹方'],
        ['Source Han Sans SC', '思源黑体'],
        ['Noto Sans CJK SC', 'Noto Sans CJK SC'],
      ]
      const latin = [
        'Arial',
        'Georgia',
        'Verdana',
        'Times New Roman',
        'Consolas',
        'Helvetica Neue',
      ].map((name) => [name, name])
      for (const [name, label] of role === 'zh' ? [...chinese, ...latin] : [...latin, ...chinese])
        addFamily(family, name, label)
      family.onchange = () => save({ families: { [role]: family.value } })
    }
    const range = el<HTMLInputElement>(role + 'Range')
    const number = el<HTMLInputElement>(role + 'Size')
    const picker = el<HTMLInputElement>(role + 'Color')
    const hex = document.getElementById(role + 'Hex') as HTMLInputElement | null
    for (const input of [picker, hex]) {
      if (!input) continue
      input.oninput = () => {
        const color = hexColor(input.value)
        if (color && color !== fonts.colors[role]) save({ colors: { [role]: color } })
      }
    }
    if (hex) {
      hex.onfocus = () => hex.select()
      hex.onblur = () => {
        hex.value = fonts.colors[role]
      }
      hex.onkeydown = (e) => {
        if (e.key === 'Enter') hex.blur()
      }
    }
    for (const input of [range, number]) {
      input.min = String(minFont)
      input.max = String(maxFont)
      input.oninput = () => {
        if (input.validity.valid && Number.isInteger(input.valueAsNumber))
          save({ [role]: input.valueAsNumber })
      }
    }
    number.onblur = () => {
      number.value = String(fonts[role])
    }
    number.onkeydown = (e) => {
      if (e.key === 'Enter') number.blur()
    }
    return { role, range, number, picker, hex, family }
  })
  function paint() {
    for (const { role, range, number, picker, hex, family } of rows) {
      if (sample) applyStyle(sample.querySelector(role === 'zh' ? '.cn' : '.en')!, fonts, role)
      if (family) {
        const name = fonts.families[role]
        addFamily(family, name)
        family.value = name
        family.style.fontFamily = '"' + name + '", system-ui'
      }
      const color = fonts.colors[role]
      if (picker.value !== color) picker.value = color
      if (hex && document.activeElement !== hex) hex.value = color
      range.value = String(fonts[role])
      range.setAttribute('aria-valuetext', fonts[role] + ' 像素')
      if (number.valueAsNumber !== fonts[role] && document.activeElement !== number)
        number.value = range.value
    }
  }
  // While dragging, ignore echoes of earlier slider positions. Reconcile other tabs at the end.
  let pending = 0
  let revision = 0
  function save(change: StyleChange) {
    fonts = mergeStyle(fonts, change)
    paint()
    pending++
    const failed = () => result('字幕样式保存失败', true)
    void chrome.runtime
      .sendMessage({ type: 'updateStyle', change })
      .then((reply) => {
        if (!reply || reply.error) failed()
      }, failed)
      .finally(async () => {
        if (--pending) return
        const seq = ++revision
        const stored = await local.get('fonts')
        if (!pending && seq === revision) {
          fonts = readFonts(stored.fonts)
          paint()
        }
      })
      .catch(failed)
  }
  local.onChanged.addListener((changes) => {
    if (changes.fonts && !pending) {
      revision++
      fonts = readFonts(changes.fonts.newValue)
      paint()
    }
    if (changes.mode) displayMode(changes.mode.newValue ?? 'zh')
  })
  if (full) {
    const reset = el<HTMLDetailsElement>('reset')
    document.addEventListener('click', (event) => {
      if (
        event.target instanceof Element &&
        (!reset.contains(event.target) || event.target.closest('button'))
      )
        reset.open = false
    })
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') reset.open = false
    })
    el('resetFonts').onclick = () => save({ zh: defaultFonts.zh, original: defaultFonts.original })
    el('resetColors').onclick = () => save({ colors: defaultFonts.colors })
    el('resetFamilies').onclick = () => save({ families: defaultFonts.families })
  }
  for (const b of modes)
    b.onclick = () =>
      void local.set({ mode: b.dataset.mode }).catch(() => result('显示方式保存失败', true))
  displayMode(initial.mode ?? 'zh')
  paint()
}
