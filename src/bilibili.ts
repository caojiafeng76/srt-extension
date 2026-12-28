import type { Track } from './core'

// Runs in the page. A busy player can delay the queued 'play' event by a
// second or more. Notify the content script in the same task as play() for
// the next start of this one video, leaving the native promise untouched.
export function observeBiliStart() {
  document.dispatchEvent(new Event('sm-bili-disconnect'))
  let restore: (() => void) | undefined
  function watch(event: Event) {
    restore?.()
    const v = event.target
    if (
      !(v instanceof HTMLVideoElement) ||
      !v.closest('#bilibili-player') ||
      !v.paused ||
      Object.hasOwn(v, 'play')
    )
      return
    const play = v.play
    function start(this: HTMLVideoElement) {
      const result = play.call(this)
      if (this === v && this.play === start) {
        restore?.()
        // With less data, let loadeddata / playing wake up the extension.
        // A synchronous pause then could reject the pending play() promise.
        if (!this.paused && this.readyState >= 3) this.dispatchEvent(new Event('sm-bili-start'))
      }
      return result
    }
    Object.defineProperty(v, 'play', { configurable: true, writable: true, value: start })
    restore = () => {
      if (v.play === start) Reflect.deleteProperty(v, 'play')
      restore = undefined
    }
  }
  document.addEventListener('sm-bili-watch', watch, true)
  document.addEventListener(
    'sm-bili-disconnect',
    () => {
      restore?.()
      document.removeEventListener('sm-bili-watch', watch, true)
    },
    { once: true },
  )
}

// Runs in the page, serialized by chrome.scripting. Only read public player state
// and subtitle resources available to the current session. Never pass a key here.
export async function bilibili(
  id: string,
  trackId: string,
  inspectOnly = false,
  cached: { audioSource: string; path: string; source: string } | null = null,
) {
  const [, video, part] = id.split(':')
  const page = window as any
  function snapshot() {
    const url = new URL(location.href)
    if (
      url.origin !== 'https://www.bilibili.com' ||
      url.pathname.replace(/\/$/, '') !== '/video/' + video ||
      (url.searchParams.get('p') ?? '1') !== part
    )
      return
    const player = page.player
    const media = player?.getManifest?.()
    const state = page.__INITIAL_STATE__?.videoData
    const matches = (v: any) => v && (video === v.bvid || video === 'av' + v.aid)
    const info = matches(state) ? state : undefined
    const item = info?.pages?.[Number(part) - 1]
    if (
      media &&
      (!matches(media) || media.episodeId || (media.p && Number(media.p) !== Number(part)))
    )
      return
    const cid = Number(media?.cid ?? item?.cid ?? (part === '1' ? info?.cid : undefined))
    if (!Number.isSafeInteger(cid) || cid <= 0 || (item && Number(item.cid) !== cid)) return
    const track = player?.track
    const list = track?.getAudioList?.() ?? []
    const selected = track?.getAudioId?.()
    const audio = Array.isArray(list)
      ? list.find((t) => String(t.id ?? t.audio_id) === String(selected))
      : undefined
    if (list.length > 1 && (selected == null || !audio)) return
    const mediaElement = document.querySelector<HTMLVideoElement>(
      '.bpx-player-video-wrap video,#bilibili-player video',
    )
    if (
      !mediaElement ||
      mediaElement.srcObject ||
      document.querySelector('.bpx-player-ad-wrap video,.bpx-player-ad-video video')
    )
      return
    const audioSource = cid + ':' + String(selected ?? 'default').slice(0, 64)
    return {
      cid,
      audioSource,
      lang: audio?.language || audio?.lang || media?.audioLanguage || '',
      multipleAudio: list.length > 1,
      title:
        [
          ...new Set(
            [String(info?.title || '').slice(0, 95), String(item?.part || '').slice(0, 62)].filter(
              Boolean,
            ),
          ),
        ].join(' · ') || String(document.title || '').slice(0, 160),
      lengthSeconds: Math.round(mediaElement.duration) || item?.duration || 0,
    }
  }
  try {
    const state = snapshot()
    if (!state) return { error: 'loading' }
    const menu = () =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '#bilibili-player .bpx-player-ctrl-subtitle-major .bpx-player-ctrl-subtitle-language-item[data-lan]',
        ),
      ).filter((e) => /^(ai-)?en(-|$)/i.test(e.dataset.lan || ''))
    if (inspectOnly) return { ...state, hasEnglish: !!menu().length, error: undefined }
    const current = () => snapshot()?.audioSource === state.audioSource
    async function download(path: string, source: string) {
      const link = new URL(path, location.href)
      if (
        link.protocol !== 'https:' ||
        ![
          'subtitle.bilibili.com',
          'aisubtitle.hdslb.com',
          'i0.hdslb.com',
          'i1.hdslb.com',
          'i2.hdslb.com',
          's1.hdslb.com',
        ].includes(link.hostname)
      )
        return { error: 'read' }
      const file = await fetch(link, {
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      })
      if (!file.ok) return { error: 'read' }
      return parse((await file.json()).body, source)
    }
    function parse(body: unknown, source: string) {
      if (!current()) return { error: 'loading' }
      if (!Array.isArray(body)) return { error: 'read' }
      const cues = body
        .filter(
          (c) =>
            typeof c.content === 'string' &&
            Number.isFinite(c.from) &&
            Number.isFinite(c.to) &&
            c.to > c.from,
        )
        .map((c) => ({ text: c.content, start: c.from, end: c.to }))
      if (!cues.length) return { error: 'read' }
      return { audioSource: state!.audioSource, cues, source }
    }
    if (trackId && cached) {
      if (state.audioSource !== cached.audioSource) return { error: 'loading' }
      return await download(cached.path, cached.source)
    }
    const query = new URLSearchParams({ cid: String(state.cid) })
    if (video.startsWith('BV')) query.set('bvid', video)
    else query.set('aid', video.slice(2))
    const response = await fetch('https://api.bilibili.com/x/player/v2?' + query, {
      credentials: 'include',
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    })
    if (response.status === 401 || response.status === 403) return { error: 'biliLogin' }
    if (!response.ok) return { error: 'read' }
    const { code, data } = await response.json()
    if (!current()) return { error: 'loading' }
    if (code === -101) return { error: 'biliLogin' }
    if (
      code !== 0 ||
      !data ||
      Number(data.cid) !== state.cid ||
      (data.bvid && video.startsWith('BV') && video !== data.bvid)
    )
      return { error: 'read' }
    const list = data.subtitle?.subtitles
    if (!Array.isArray(list)) return { error: data.need_login_subtitle ? 'biliLogin' : 'read' }
    const raw = [...list]
    // New players may publish the actual tracks only in the native CC menu.
    // Retain API IDs where available so existing caches remain usable.
    for (const item of menu()) {
      const lan = item.dataset.lan!.toLowerCase()
      if (!raw.some((t) => String(t.lan).toLowerCase() === lan))
        raw.push({ lan, id_str: 'cc:' + lan, lan_doc: item.textContent?.trim() || lan })
    }
    if (data.need_login_subtitle && !raw.length) return { error: 'biliLogin', pendingMenu: true }
    const norm = (l: string) => {
      const lang = String(l || '')
        .toLowerCase()
        .replace(/^ai-/, '')
        .replaceAll('_', '-')
      return /^(und|unknown|auto|none)$/.test(lang) ? '' : lang
    }
    const tracks: Track[] = raw.map((t) => ({
      id: String(t.id_str || t.id || t.lan),
      lang: norm(t.lan),
      name: String(t.lan_doc || t.lan).slice(0, 80),
      auto: t.type === 1 || /^ai-/i.test(t.lan),
    }))
    if (tracks.some((t) => !t.lang || !t.id)) return { error: 'read' }
    const lang = norm(state.lang || (!state.multipleAudio && data.asr_language) || '')
    const chinese = (l: string) => /^(zh|yue|cmn|wuu|nan|hak)(-|$)/.test(l)
    const meta = {
      ...state,
      lang,
      tracks,
      canListen: !chinese(lang) && tracks.every((t) => chinese(t.lang)),
    }
    if (!trackId) return { ...meta, paths: raw.map((t) => String(t.subtitle_url || '')) }
    const index = tracks.findIndex((t) => t.id === trackId)
    const path = raw[index]?.subtitle_url
    if (path) {
      const result = await download(path, tracks[index].name).catch(() => ({ error: 'read' }))
      if (!('error' in result) || result.error !== 'read' || !current()) return result
    }
    const lan = String(raw[index]?.lan || '').toLowerCase()
    if (/^(ai-)?en(-|$)/.test(lan)) {
      const body = await page.__shuangmuBiliCaptions?.(id, state.cid, lan)
      if (body) return parse(body, tracks[index].name)
    }
    return { error: data.need_login_subtitle ? 'biliLogin' : 'read' }
  } catch {
    return { error: 'read' }
  }
}
