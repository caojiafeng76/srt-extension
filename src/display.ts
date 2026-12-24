import type { Mode } from './core'
import type { Fonts } from './fonts'

export function display(player: HTMLElement, toggle: () => void) {
  const button = document.createElement('button')
  button.className = 'ytp-button sm-translate'
  button.type = 'button'
  const glyph = document.createElement('span')
  glyph.textContent = '译'
  button.appendChild(glyph)
  const layer = document.createElement('div')
  layer.className = 'sm-layer'
  const root = layer.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = `
 :host{position:absolute;inset:0;display:block;pointer-events:none;z-index:48;container-type:size}
 section{position:absolute;left:4%;right:4%;bottom:6%;display:flex;flex-direction:column;align-items:center;gap:3px;text-align:center;direction:ltr}
 :host(.controls) section{bottom:max(16%,68px)}
 div{box-sizing:border-box;max-width:100%;padding:.095em .42em;border-radius:5px;background:#020812dc;white-space:pre-line;overflow-wrap:anywhere;text-wrap:balance;line-height:1.32}
 .zh{color:#719ea0;font-family:"Microsoft YaHei",system-ui,sans-serif;font-weight:700}
 .orig{color:#f2f6fa;font-family:Arial,sans-serif;background:#020812c9}
 aside{position:absolute;top:12%;left:50%;transform:translateX(-50%);border-radius:8px;background:#081724ed;color:#f7fafb;padding:9px 15px;font:14px/1.5 system-ui;max-width:75%;text-align:center}
 aside:empty,div:empty{display:none}
 @container (height<260px){:host(.controls) section{bottom:46px}}
 `
  const section = document.createElement('section')
  const toast = document.createElement('aside')
  toast.role = 'status'
  const orig = document.createElement('div'),
    zh = document.createElement('div')
  orig.className = 'orig'
  orig.dir = 'auto'
  zh.className = 'zh'
  zh.lang = 'zh-Hans'
  const note = document.createElement('aside')
  note.style.cssText = 'top:auto;bottom:32%;font-size:13px'
  note.role = 'status'
  root.append(style, section, toast, note)
  const sheet = document.createElement('style')
  sheet.textContent = `
 #movie_player.sm-using .ytp-caption-window-container{visibility:hidden!important}
 #movie_player .sm-translate{display:inline-flex!important;align-items:center;justify-content:center;width:42px!important;min-width:32px;vertical-align:top}
 #movie_player .sm-translate span{display:inline-block;padding:2px 6px;border:1px solid #ffffffa8;color:white;font:bold 15px/1.2 system-ui;border-radius:5px}
 #movie_player .sm-translate[aria-pressed=true] span{color:#102c37;background:#fff;border-color:white;box-shadow:0 3px #ff4359}
 #movie_player .sm-translate:focus-visible{outline:2px solid white}
 #movie_player.ad-showing .sm-translate,#movie_player.ad-showing .sm-layer{display:none!important}
 `
  player.append(sheet, layer)
  button.addEventListener('click', (e) => {
    e.stopPropagation()
    if (e.isTrusted) toggle()
  })
  let last = '',
    timeout = 0
  return {
    setFonts(fonts: Fonts) {
      zh.style.fontSize = fonts.zh + 'px'
      orig.style.fontSize = fonts.original + 'px'
      zh.style.color = fonts.colors.zh
      orig.style.color = fonts.colors.original
    },
    mount(on: boolean, status: string, controls: boolean) {
      const cc = player.querySelector('.ytp-subtitles-button')
      if (!button.isConnected || (cc && cc.parentNode !== button.parentNode)) {
        if (cc) cc.before(button)
        else player.querySelector('.ytp-right-controls')?.prepend(button)
      }
      if (!layer.isConnected) player.append(layer)
      layer.classList.toggle('controls', controls)
      const label = (on ? '关闭双幕' : '开启双幕') + ' · ' + status
      if (label !== button.title) {
        button.title = label
        button.ariaLabel = label
        button.setAttribute('aria-pressed', String(on))
      }
    },
    contextNotice() {
      note.textContent =
        '上下文感知已开启。视频标题和部分字幕或转写将发给所选服务商生成摘要和术语表，可能额外计费。可在双幕设置中关闭。'
      setTimeout(() => {
        note.textContent = ''
      }, 6000)
    },
    message(text: string) {
      clearTimeout(timeout)
      toast.textContent = text
      if (text) timeout = window.setTimeout(() => (toast.textContent = ''), 3200)
    },
    render(source: string, translation: string, mode: Mode, active: boolean) {
      player.classList.toggle('sm-using', active)
      const sig = JSON.stringify([source, translation, mode])
      if (last === sig) return
      last = sig
      orig.textContent = mode === 'only' ? '' : source
      zh.textContent = translation
      section.replaceChildren(...(mode === 'original' ? [orig, zh] : [zh, orig]))
    },
    remove() {
      clearTimeout(timeout)
      button.remove()
      layer.remove()
      sheet.remove()
      player.classList.remove('sm-using')
    },
  }
}
