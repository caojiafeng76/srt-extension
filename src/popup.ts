import { settings } from './vision/settings'
import { service } from './providers'
import { errors, isChinese, type Track } from './core'
import { el, result, clearCache, setupAppearance } from './appearance'

const track = el<HTMLSelectElement>('track')
let tab: number | undefined
let info: any
let vision: ReturnType<typeof settings>
async function tell(msg: object) {
  if (!tab) return null
  return chrome.tabs.sendMessage(tab, { ...msg, id: info?.id }).catch(() => null)
}
const tutorial = el<HTMLSelectElement>('tutorial')
const retranslate = el<HTMLButtonElement>('retranslate')
const translationResult = el('translationResult')
const cacheWhole = el<HTMLButtonElement>('cacheWhole')
let changingCache = false
cacheWhole.onclick = async () => {
  const cache = info?.cache
  if (changingCache || !cache || (!cache.whole && !cache.available)) return
  changingCache = cacheWhole.disabled = true
  const reply = await tell({ type: 'cacheWhole', enabled: !cache.whole, token: cache.token })
  changingCache = false
  if (reply?.cache?.token !== cache.token) result('视频已变化，请重新选择', true)
  await refresh()
}
function showCache(data: any) {
  const cache = data?.cache
  const complete = cache?.total > 0 && cache.ready === cache.total
  const pending = cache?.reviews ? '校对中' : cache?.writes ? '保存中' : ''
  cacheWhole.disabled = changingCache || (!cache?.whole && !cache?.available)
  if (cache?.whole) cacheWhole.textContent = '停止整片缓存'
  else if (complete && !cache.cleared && !data.cacheFailed)
    cacheWhole.textContent = pending || '已缓存整片'
  else cacheWhole.textContent = cache?.failed ? '补齐缺失字幕' : '缓存整片'

  const hint = el('cacheHint')
  if (cache?.cleared) hint.textContent = '缓存已清除，刷新视频后可重新缓存。'
  else if (cache?.audio) hint.textContent = '语音识别按播放进度处理，暂不支持缓存整片。'
  else if (data?.avoid) hint.textContent = '硬字幕避让期间暂停翻译和预缓存。'
  else if (cache?.whole) hint.textContent = '暂停视频时仍会继续。停止后保留已缓存的字幕。'
  else hint.textContent = '仅限有原字幕的视频，提前翻译未观看部分也会计费。'
  const progress = el('cacheProgress')
  progress.hidden = !cache?.total || cache.cleared || data.avoid || data.cacheFailed
  if (progress.hidden) return
  const meter = el<HTMLProgressElement>('cacheMeter')
  meter.max = cache.total
  meter.value = cache.ready
  let state = complete ? '已缓存' : cache.whole ? '缓存整片中' : '已翻译'
  if (pending) state = pending
  if (cache.failed && !cache.whole) state = '部分失败'
  const label = state + ' · ' + cache.ready + ' / ' + cache.total + ' 条'
  if (el('cacheState').textContent !== label) el('cacheState').textContent = label
}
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
  el('videoTools').hidden = !data
  showTutorial(data)
  showCache(data)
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
    if (['auth', 'funds'].includes(data.status))
      await chrome.storage.session.remove(service(await chrome.storage.local.get('provider')).fatal)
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

async function init() {
  el('openOptions').onclick = () => void chrome.runtime.openOptionsPage()
  tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id
  vision = settings(tab, () => info)
  const avoid = el<HTMLInputElement>('avoid')
  avoid.onchange = () => void tell({ type: 'avoid', value: avoid.checked }).then(refresh)
  track.onchange = () => {
    if (track.value) void tell({ type: 'track', track: track.value }).then(refresh)
  }

  el('clearVideo').onclick = () => {
    if (info?.id) void clearCache(info.id)
  }
  await setupAppearance()
  await refresh()
  setInterval(refresh, 800)
}
void init().catch(() => result('设置读取失败', true))
