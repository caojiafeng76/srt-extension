import type { Track, Cue } from './core'

// Serialized by chrome.scripting. Never pass extension secrets to this function.
export async function youtube(id: string, trackId: string) {
  const player: any = document.querySelector('#movie_player')
  const response = player?.getPlayerResponse?.() ?? (window as any).ytInitialPlayerResponse
  const video = response?.videoDetails
  const current = () =>
    location.pathname === '/watch' &&
    new URL(location.href).searchParams.get('v') === id &&
    (!player.getVideoData?.()?.video_id || player.getVideoData().video_id === id)
  if (video?.videoId !== id || !player || !current()) return { error: 'loading' }
  if (
    video.isLive ||
    player.getVideoData?.()?.isLive ||
    response.microformat?.playerMicroformatRenderer?.liveBroadcastDetails?.isLiveNow
  )
    return { error: 'live' }
  const cc = response.captions?.playerCaptionsTracklistRenderer
  const source: any[] = cc?.captionTracks ?? []
  const tracks: Track[] = source.map((t, i) => ({
    id: String(t.vssId || i),
    lang: t.languageCode,
    name: t.name?.simpleText || t.name?.runs?.[0]?.text || t.languageCode,
    auto: t.kind === 'asr',
  }))
  const audio = cc?.audioTracks ?? []
  const original = audio
    .find((a: any) => a.audioTrackId?.endsWith('.4'))
    ?.audioTrackId?.split('.')[0]
  const defaultLang =
    source[audio[cc?.defaultAudioTrackIndex ?? 0]?.defaultCaptionTrackIndex]?.languageCode
  const asr = tracks.filter((t) => t.auto)
  const lang =
    original ||
    (asr.length === 1 ? asr[0].lang : '') ||
    video.defaultAudioLanguage ||
    (new Set(tracks.map((t) => t.lang.split('-')[0])).size === 1 ? tracks[0].lang : '') ||
    (!asr.length && audio.length === 1 ? defaultLang : '') ||
    ''
  if (!trackId) {
    // Do not use an inferred language to identify different dubbed tracks.
    let audioId = ''
    try {
      const track = player.getAudioTrack?.()
      const selected = track?.id ?? track?.audioTrackId
      if (typeof selected === 'string') audioId = selected
    } catch {}
    const choices = new Set(
      (response.streamingData?.adaptiveFormats ?? [])
        .map((f: any) => f.audioTrack?.id)
        .filter(Boolean),
    )
    const multipleAudio = audio.length > 1 || choices.size > 1
    const audioSource = audioId || (multipleAudio ? '' : 'default')
    const canListen =
      !tracks.length &&
      (!response.captions || Array.isArray(cc?.captionTracks)) &&
      response.playabilityStatus?.status === 'OK' &&
      !player.classList.contains('ad-showing') &&
      !player.classList.contains('ad-interrupting')
    const title =
      typeof video.title === 'string' ? video.title.replace(/\s+/gu, ' ').trim().slice(0, 160) : ''
    return {
      tracks,
      lang,
      canListen,
      audioSource,
      multipleAudio,
      lengthSeconds: Number(video.lengthSeconds) || 0,
      title,
      blocked:
        response.playabilityStatus?.status !== 'OK' ||
        player.classList.contains('ad-showing') ||
        player.classList.contains('ad-interrupting'),
    }
  }
  const index = tracks.findIndex((t) => t.id === trackId)
  const track = source[index]
  if (!track) return { error: 'read' }
  const selected = tracks[index]
  try {
    const url = new URL(track.baseUrl)
    if (
      url.origin === location.origin &&
      url.pathname === '/api/timedtext' &&
      url.searchParams.get('v') === id
    ) {
      url.searchParams.set('fmt', 'json3')
      const res = await fetch(url, { signal: AbortSignal.timeout(3500), redirect: 'error' })
      if (res.ok) {
        const data = await res.json()
        if (data?.events?.some((e: any) => e.segs?.length))
          return { events: data.events, source: '字幕轨' }
      }
    }
  } catch {
    /* Some videos only expose a readable transcript through the watch UI. */
  }
  if (!current()) return { error: 'read' }
  // Playback can start before the description (and its transcript command) hydrates.
  const findSection = () =>
    document.querySelector<any>(
      'ytd-watch-flexy:not([hidden]) ytd-video-description-transcript-section-renderer',
    ) ?? document.querySelector<any>('ytd-video-description-transcript-section-renderer')
  for (let i = 0; i < 50 && current() && !findSection()?.data?.primaryButton; i++)
    await new Promise((r) => setTimeout(r, 160))
  if (!current()) return { error: 'read' }
  const section = findSection()
  const button = section?.querySelector('button')
  // Ask for the viewer's own transcript panel in the original language, even on a Chinese UI.
  const matches = (lines: Cue[]) => {
    const sample = lines
      .slice(0, 18)
      .map((c) => c.text)
      .join(' ')
    if (!sample.trim()) return false
    const han = (sample.match(/\p{Script=Han}/gu) || []).length
    if (han > sample.length * 0.12 && !/^(ja|ko)/.test(selected.lang)) return false
    return true
  }
  function readMarker(marker: any, lines: Cue[]) {
    const endpoint = marker?.onTap?.innertubeCommand?.watchEndpoint
    const item = marker?.item?.timelineItemViewModel?.contentItems?.find(
      (v: any) => v.transcriptSegmentViewModel,
    )?.transcriptSegmentViewModel
    if (endpoint?.videoId !== id || !item?.simpleText) return
    // The watch link can be rounded to seconds. Prefer the transcript's media clock.
    const startMs = Number(item.startMs ?? NaN)
    const start =
      Number.isFinite(startMs) && startMs >= 0
        ? startMs / 1000
        : Number(endpoint.startTimeSeconds ?? NaN)
    if (Number.isFinite(start) && start >= 0)
      lines.push({ text: item.simpleText, start, end: Number(item.endMs ?? 0) / 1000 })
  }
  try {
    const command = section?.data?.primaryButton?.buttonRenderer?.command
    const commands = command?.commandExecutorCommand?.commands ?? [command]
    // YouTube serves both panel layouts for the same watch page.
    const panelCommand = commands
      .map((c: any) => c?.updateEngagementPanelContentCommand ?? c?.showEngagementPanelEndpoint)
      .find(
        (c: any) =>
          (c?.contentSourcePanelIdentifier?.tag ?? c?.identifier?.tag) ===
          'PAmodern_transcript_view',
      )
    const params = panelCommand?.globalConfiguration?.params
    const version = (window as any).ytcfg?.get('INNERTUBE_CLIENT_VERSION')
    if (params && version) {
      const res = await fetch('/youtubei/v1/get_panel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          context: { client: { clientName: 'WEB', clientVersion: version, hl: selected.lang } },
          panelId: 'PAmodern_transcript_view',
          params,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(9000),
      })
      const lines: Cue[] = []
      function visit(obj: any) {
        if (!obj || typeof obj !== 'object') return
        if (obj.macroMarkersPanelItemViewModel)
          readMarker(obj.macroMarkersPanelItemViewModel, lines)
        else for (const child of Object.values(obj)) visit(child)
      }
      if (res.ok) visit(await res.json())
      if (current() && matches(lines)) return { cues: lines, source: '转写文稿' }
    }
  } catch {
    /* Fall back to the rendered panel when the viewer API changes. */
  }
  if (!current()) return { error: 'read' }
  const selector = 'transcript-segment-view-model,ytd-transcript-segment-renderer'
  const activePanel = () =>
    Array.from(
      document.querySelectorAll<HTMLElement>(
        'ytd-engagement-panel-section-list-renderer[visibility*="EXPANDED"]',
      ),
    ).find((p) => p.querySelector(selector))
  const wasOpen = !!activePanel()
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  if (!wasOpen) {
    if (
      !button ||
      document.querySelector('ytd-engagement-panel-section-list-renderer[visibility*="EXPANDED"]')
    )
      return { error: 'read' }
    button.click()
  }
  let panel = activePanel()
  try {
    for (let i = 0; i < 40 && current() && !panel; i++) {
      await wait(180)
      panel = activePanel()
    }
    if (!panel || !current()) return { error: 'read' }
    await wait(240)
    const cues: Cue[] = []
    for (const list of panel.querySelectorAll('yt-item-section-renderer')) {
      for (const entry of (list as any).data?.contents ?? []) {
        readMarker(entry.macroMarkersPanelItemViewModel, cues)
      }
    }
    if (!cues.length) {
      for (const el of panel.querySelectorAll(selector)) {
        const d = (el as any).data
        const stamp = el
          .querySelector('.segment-timestamp,.ytwTranscriptSegmentViewModelTimestamp')
          ?.textContent?.trim()
        const start =
          d?.startMs != null
            ? Number(d.startMs) / 1000
            : stamp?.split(':').reduce((a, n) => a * 60 + Number(n), 0)
        const text = el.querySelector('.segment-text,span[role=text]')?.textContent?.trim()
        if (start != null && text) cues.push({ start, end: Number(d?.endMs ?? 0) / 1000, text })
      }
    }
    if (!cues.length || !current()) return { error: 'read' }
    if (!matches(cues)) return { error: 'language' }
    if (
      defaultLang &&
      defaultLang.split('-')[0] !== selected.lang.split('-')[0] &&
      !/^zh/.test(defaultLang)
    )
      return { error: 'language' }
    return { cues, source: '转写文稿' }
  } finally {
    if (!wasOpen && current() && panel?.isConnected && activePanel() === panel) {
      const close = panel.querySelector<HTMLElement>(
        '#visibility-button button, #close-button button,button[aria-label="关闭"],button[aria-label="Close"],button[aria-label^="关闭转写"],button[aria-label="Close transcript"]',
      )
      close?.click()
    }
  }
}
