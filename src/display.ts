import type { Mode } from './core'
import { applyStyle, type Fonts } from './fonts'
import { waitStages, type WaitStage } from './wait'

export function display(player: HTMLElement, toggle: () => void) {
  const bili = location.hostname === 'www.bilibili.com'
  let raised = false
  const button = document.createElement('button')
  button.className = 'ytp-button sm-translate'
  if (bili) button.className = 'bpx-player-ctrl-btn sm-translate'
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
 .sm-progress{box-sizing:border-box;width:248px;max-width:92%;text-align:left;border:1px solid #ffffff24;box-shadow:0 4px 16px #0003;padding:11px 15px;direction:ltr}
 .sm-progress:not([hidden]){display:grid;grid-template-columns:1fr auto;align-items:center;gap:7px 8px}
 .sm-progress strong{font-size:14px;font-weight:600}
 .sm-progress b{color:#94e3df;font-variant-numeric:tabular-nums}
 .sm-progress progress{grid-column:1/-1;appearance:none;border:0;width:100%;height:4px;border-radius:4px;overflow:hidden}
 .sm-progress progress::-webkit-progress-bar{background:#334758}
 .sm-progress progress::-webkit-progress-value{background:#82d8d2;border-radius:4px;transition:width .2s}
 .sm-progress small{grid-column:1/-1;color:#cdd8df;font:12px/1.4 system-ui}
 @container (height<300px){.sm-progress{top:5%;padding:6px 12px;row-gap:4px}}
 @container (height<260px){:host(.controls) section{bottom:46px}}
 :host(.raised) section,:host(.controls.raised) section{bottom:27%}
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
  // The wait belongs to the player hold, independent of transient notices.
  const panel = document.createElement('aside')
  panel.className = 'sm-progress'
  panel.hidden = true
  panel.role = 'status'
  const stageLabel = document.createElement('strong')
  const percent = document.createElement('b')
  const bar = document.createElement('progress')
  bar.max = 100
  bar.setAttribute('aria-label', '当前字幕处理进度')
  const hint = document.createElement('small')
  panel.append(stageLabel, percent, bar, hint)
  root.append(style, section, toast, note, panel)
  const sheet = document.createElement('style')
  sheet.textContent = `
 #movie_player.sm-using .ytp-caption-window-container{visibility:hidden!important}
 #movie_player .sm-translate{display:inline-flex!important;align-items:center;justify-content:center;width:42px!important;min-width:32px;vertical-align:top}
 #movie_player .sm-translate span{display:inline-block;padding:2px 6px;border:1px solid #ffffffa8;color:white;font:bold 15px/1.2 system-ui;border-radius:5px}
 #movie_player .sm-translate[aria-pressed=true] span{color:#102c37;background:#fff;border-color:white;box-shadow:0 3px #ff4359}
 #movie_player .sm-translate:focus-visible{outline:2px solid white}
 #movie_player.ad-showing .sm-translate,#movie_player.ad-showing .sm-layer{display:none!important}
 `
  if (bili)
    sheet.textContent = `
 .bpx-player-container.sm-using .bpx-player-subtitle-wrap{visibility:hidden!important}
 .bpx-player-container button.sm-translate{background:none;border:0;padding:0;cursor:pointer;color:white;display:flex;align-items:center;justify-content:center;width:34px}
 .bpx-player-container .sm-translate span{font:bold 14px/1.3 system-ui;border:1px solid currentColor;border-radius:4px;padding:0 4px}
 .bpx-player-container .sm-translate[aria-pressed=true] span{background:white;color:#133545;box-shadow:0 2px #00aeec}
 `
  player.append(sheet, layer)
  button.addEventListener('click', (e) => {
    e.stopPropagation()
    if (e.isTrusted) toggle()
  })
  let last = '',
    timeout = 0
  return {
    avoid(value: boolean) {
      raised = value
      last = ''
      layer.classList.toggle('raised', raised)
    },
    setFonts(fonts: Fonts) {
      applyStyle(zh, fonts, 'zh')
      applyStyle(orig, fonts, 'original')
    },
    mount(on: boolean, status: string, controls: boolean) {
      const cc = player.querySelector(bili ? '.bpx-player-ctrl-subtitle' : '.ytp-subtitles-button')
      if (!button.isConnected || (cc && cc.parentNode !== button.parentNode)) {
        if (cc) cc.before(button)
        else
          player
            .querySelector(bili ? '.bpx-player-control-bottom-right' : '.ytp-right-controls')
            ?.prepend(button)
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
    reviewNotice() {
      const msg =
        '智能翻译校对已开启。疑似错译会连同初译和邻句发给当前服务商，可能额外计费，可在设置中关闭。'
      note.textContent = msg
      setTimeout(() => {
        if (note.textContent === msg) note.textContent = ''
      }, 6000)
    },
    contextNotice() {
      note.textContent =
        '上下文感知已开启。视频标题和部分字幕或转写将发给所选服务商生成摘要和术语表，可能额外计费。可在双幕设置中关闭。'
      setTimeout(() => {
        if (note.textContent?.startsWith('上下文感知')) note.textContent = ''
      }, 6000)
    },
    progress(stage?: WaitStage) {
      panel.hidden = !stage
      if (!stage) return
      clearTimeout(timeout)
      toast.textContent = ''
      const { label, done, total } = waitStages[stage]
      stageLabel.textContent = label
      bar.value = Math.round((done / total) * 100)
      percent.textContent = bar.value + '%'
      hint.textContent = '最多等待 5 秒，点击播放可跳过等待'
    },
    message(text: string) {
      if (!panel.hidden) return
      clearTimeout(timeout)
      toast.textContent = text
      if (text) timeout = window.setTimeout(() => (toast.textContent = ''), 3200)
    },
    render(source: string, translation: string, mode: Mode, active: boolean, fallback = false) {
      player.classList.toggle('sm-using', active && (!bili || !!source || !!translation))
      const sig = JSON.stringify([source, translation, mode, fallback])
      if (last === sig) return
      last = sig
      orig.textContent = !raised && mode === 'only' && !fallback ? '' : source
      zh.textContent = raised ? '' : translation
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
