import { maxBufferSeconds } from './audio'
import { clusterInfo } from './webm'

// Only observe unencrypted WebM audio that the watch player has already
// buffered. No network calls, extension credentials or playback controls here.
const urls = new WeakMap<MediaSource, string>()
const create = URL.createObjectURL
URL.createObjectURL = function (item) {
  const url = create.call(URL, item)
  if (item instanceof MediaSource) urls.set(item, url)
  return url
}
type Piece = { at: number; bytes: Uint8Array }
let enabled = false,
  src = '',
  videoId = '',
  items: Piece[] = []
let generation = 0
function clear() {
  generation++
  src = ''
  videoId = ''
  items = []
}
window.addEventListener('sm-ahead-setting', (e) => {
  enabled = (e as CustomEvent).detail === true
  if (!enabled) clear()
})
window.addEventListener('pagehide', clear)
function current() {
  const p = document.getElementById('movie_player')
  const v = p?.querySelector<HTMLVideoElement>('video.html5-main-video,video')
  if (
    !enabled ||
    !p ||
    !v ||
    v.mediaKeys ||
    v.srcObject ||
    p.classList.contains('ad-showing') ||
    p.classList.contains('ad-interrupting') ||
    location.pathname !== '/watch'
  )
    return
  const id = new URL(location.href).searchParams.get('v')
  if (!id) return
  return { v, p, id }
}
const add = MediaSource.prototype.addSourceBuffer
MediaSource.prototype.addSourceBuffer = function (mime) {
  const buffer = add.call(this, mime)
  if (!/^audio\/webm/i.test(mime) || !/opus/i.test(mime)) return buffer
  const media = this
  const append = buffer.appendBuffer
  let init: Uint8Array | undefined,
    pending = new Uint8Array(0)
  let seen = generation
  function remember(bytes: Uint8Array) {
    if (bytes.length < 1 || bytes.length > 1048576) return
    if (bytes[0] === 26 && bytes[1] === 69 && bytes[2] === 223 && bytes[3] === 163) {
      init = bytes.length < 16384 ? bytes.slice() : undefined
      pending = new Uint8Array(0)
      return
    }
    const page = current()
    if (!page || !init || page.v.currentSrc !== urls.get(media)) {
      pending = new Uint8Array(0)
      return
    }
    const response = (page.p as any).getPlayerResponse?.()
    if (
      response?.videoDetails?.videoId !== page.id ||
      response.videoDetails.isLive ||
      response.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length
    )
      return
    if (src !== page.v.currentSrc || videoId !== page.id) {
      clear()
      src = page.v.currentSrc
      videoId = page.id
    }
    if (seen !== generation) {
      pending = new Uint8Array(0)
      seen = generation
    }
    if (!pending.length || clusterInfo(bytes)) pending = bytes.slice()
    else {
      const merged = new Uint8Array(pending.length + bytes.length)
      merged.set(pending)
      merged.set(bytes, pending.length)
      pending = merged
    }
    while (pending.length >= 20) {
      const cluster = clusterInfo(pending)
      if (!cluster) {
        pending = new Uint8Array(0)
        return
      }
      if (pending.length < cluster.length) return
      const at = cluster.start + buffer.timestampOffset
      const piece = new Uint8Array(init.length + cluster.length)
      piece.set(init)
      piece.set(pending.subarray(0, cluster.length), init.length)
      pending = pending.slice(cluster.length)
      items = items.filter((i) => i.at !== at)
      items.push({ at, bytes: piece })
      while (items.length > 16 || items.reduce((n, i) => n + i.bytes.length, 0) > 4194304)
        items.shift()
    }
  }
  buffer.appendBuffer = function (data: BufferSource) {
    const result = append.call(this, data)
    try {
      remember(
        ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data),
      )
    } catch {
      pending = new Uint8Array(0)
    }
    return result
  }
  return buffer
}
;(window as any).__shuangmuBufferedAudio = (id: string, time: number, last: number) => {
  const page = current()
  if (
    !page ||
    page.id !== id ||
    id !== videoId ||
    src !== page.v.currentSrc ||
    Math.abs(time - page.v.currentTime) > 35
  )
    return
  const item = items
    .filter((i) => i.at <= time + 0.04 && i.at > time - maxBufferSeconds)
    .sort((a, b) => b.at - a.at)[0]
  if (!item || item.at <= last) return
  let raw = ''
  for (let i = 0; i < item.bytes.length; i += 8192)
    raw += String.fromCharCode(...item.bytes.subarray(i, i + 8192))
  return { start: item.at, buffer: btoa(raw) }
}
