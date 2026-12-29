import { familyName } from './fonts'
import { addFamily, el } from './appearance'

// Access only family names, after a click in the visible options tab.
type LocalFontWindow = Window & { queryLocalFonts?: () => Promise<{ family: string }[]> }

export function setupLocalFonts() {
  const button = el<HTMLButtonElement>('localFonts')
  const panel = el('fontSearch')
  const query = el<HTMLInputElement>('fontQuery')
  const target = el<HTMLSelectElement>('fontTarget')
  const hint = el('fontHint')
  const list = el('fontList')
  let names: string[] = []
  function render() {
    const term = query.value.trim().toLowerCase()
    const matches = names.filter((f) => f.toLowerCase().includes(term))
    list.replaceChildren()
    hint.textContent = matches.length
      ? '找到 ' +
        matches.length +
        ' 种字体，点击应用到' +
        target.selectedOptions[0].textContent +
        '。'
      : '没有匹配的字体，请更换关键词。'
    const fragment = document.createDocumentFragment()
    for (const name of matches) {
      const item = document.createElement('button')
      item.type = 'button'
      item.style.fontFamily = '"' + name + '", system-ui'
      item.textContent = name
      item.onclick = () => {
        const select = el<HTMLSelectElement>(target.value + 'Family')
        addFamily(select, name)
        select.value = name
        select.dispatchEvent(new Event('change'))
        close()
        select.focus()
      }
      fragment.append(item)
    }
    list.append(fragment)
  }
  function close() {
    panel.hidden = true
    button.setAttribute('aria-expanded', 'false')
    hint.textContent = '仅在本机搜索，不上传字体。'
    names = []
    list.replaceChildren()
    button.focus()
  }
  query.oninput = target.onchange = render
  panel.onkeydown = (e) => {
    if (e.key === 'Escape') close()
  }
  button.onclick = async () => {
    if (!panel.hidden) return close()
    const browser = window as LocalFontWindow
    if (!browser.queryLocalFonts) {
      hint.textContent = '浏览器不支持本机字体搜索，仍可使用预设。'
      return
    }
    button.disabled = true
    hint.textContent = '正在读取本机字体名称…'
    try {
      const faces = await browser.queryLocalFonts()
      const unique = new Set<string>()
      for (const face of faces) {
        const name = familyName(face.family)
        if (name) unique.add(name)
      }
      names = Array.from(unique).sort(new Intl.Collator('zh-CN').compare)
      if (!names.length) {
        hint.textContent = '未读取到本机字体。可继续使用预设，或检查浏览器的字体访问权限。'
        return
      }
      query.value = ''
      panel.hidden = false
      button.setAttribute('aria-expanded', 'true')
      render()
      query.focus()
    } catch {
      hint.textContent = '未获得本机字体列表。可继续使用预设，或检查浏览器的字体访问权限。'
    } finally {
      button.disabled = false
    }
  }
}
