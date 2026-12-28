import { playbackId } from './sites'
import { observeBiliCaptions } from './biliCaptions'
import { maxBufferSeconds } from './audio'

// MAIN world. Observe only clear audio already appended by the active player.
// Use the SourceBuffer's actual media ranges, including timestamp offsets.
type Range = { start: number; end: number }
function ranges(buffer: SourceBuffer): Range[] {
  const r = buffer.buffered
  return Array.from({ length: r.length }, (_, i) => ({ start: r.start(i), end: r.end(i) }))
}
function appended(before: Range[], after: Range[]) {
  const added: Range[] = []
  for (const span of after) {
    let start = span.start
    for (const prev of before) {
      if (prev.end <= start || prev.start >= span.end) continue
      if (prev.start > start) added.push({ start, end: prev.start })
      start = Math.max(start, prev.end)
    }
    if (start < span.end) added.push({ start, end: span.end })
  }
  if (added.length === 1 && added[0].end - added[0].start <= maxBufferSeconds) return added[0]
}
function install() {
  const page = window as any
  if (page.__shuangmuBiliAudio) return
  const urls = new WeakMap<MediaSource, string>()
  const create = URL.createObjectURL
  URL.createObjectURL = function (item) {
    const url = create.call(URL, item)
    if (item instanceof MediaSource) urls.set(item, url)
    return url
  }
  let enabled = false,
    generation = 0,
    owner = ''
  let items: (Range & { bytes: Uint8Array })[] = []
  function clear() {
    generation++
    owner = ''
    items = []
  }
  window.addEventListener('sm-ahead-setting', (e) => {
    enabled = (e as CustomEvent).detail === true
    if (!enabled) clear()
  })
  window.addEventListener('pagehide', clear)
  document.addEventListener(
    'emptied',
    (event) => {
      if (event.target instanceof HTMLVideoElement && event.target.closest('#bilibili-player'))
        clear()
    },
    true,
  )
  function current() {
    if (!enabled) return
    const id = playbackId(location.href)
    const v = document.querySelector<HTMLVideoElement>(
      '#bilibili-player .bpx-player-video-wrap video,#bilibili-player .bilibili-player-video video',
    )
    if (
      !id ||
      !v ||
      !v.currentSrc ||
      v.srcObject ||
      v.mediaKeys ||
      document.querySelector('.bpx-player-ad-wrap video,.bpx-player-ad-video video')
    )
      return
    const [, bv, p] = id.split(':')
    const m = page.player?.getManifest?.()
    if (!m?.cid || (m.bvid !== bv && 'av' + m.aid !== bv) || String(m.p ?? 1) !== p || m.episodeId)
      return
    const track = m.cid + ':' + String(page.player?.track?.getAudioId?.() ?? 'default').slice(0, 64)
    return { id, track, v, key: JSON.stringify([id, track, v.currentSrc]) }
  }
  const add = MediaSource.prototype.addSourceBuffer
  MediaSource.prototype.addSourceBuffer = function (mime) {
    const buffer = add.call(this, mime)
    if (!/^audio\/mp4\b.*mp4a\.40\./i.test(mime)) return buffer
    const media = this
    const append = buffer.appendBuffer
    let init: Uint8Array | undefined
    let pending: (() => void) | undefined
    buffer.addEventListener('update', () => {
      try {
        pending?.()
      } catch {
        /* interrupted append or detached buffer */
      }
      pending = undefined
    })
    function observe(data: BufferSource) {
      pending = undefined
      const bytes = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data)
      const tag = String.fromCharCode(...bytes.subarray(4, 8))
      if (tag === 'ftyp') {
        init = undefined
        if (bytes.length > 65536) return
        const header = new TextDecoder('latin1').decode(bytes)
        if (header.includes('moov') && !/pssh|enca|tenc|sinf|moof/.test(header))
          init = bytes.slice()
        return
      }
      if (!enabled || !init || !['moof', 'styp'].includes(tag) || bytes.length > 750000) return
      const now = current()
      if (!now || now.v.currentSrc !== urls.get(media)) return
      const before = ranges(buffer)
      const piece = new Uint8Array(init.length + bytes.length)
      piece.set(init)
      piece.set(bytes, init.length)
      const epoch = generation
      pending = () => {
        if (epoch !== generation || now.key !== current()?.key) return
        const span = appended(before, ranges(buffer))
        if (!span) return
        if (owner !== now.key) {
          items = []
          owner = now.key
        }
        items = items.filter((i) => i.start !== span.start)
        items.push({ ...span, bytes: piece })
        while (items.length > 16 || items.reduce((n, i) => n + i.bytes.length, 0) > 4194304)
          items.shift()
      }
    }
    buffer.appendBuffer = function (data) {
      try {
        observe(data)
      } catch {
        pending = undefined
      }
      try {
        return append.call(this, data)
      } catch (error) {
        pending = undefined
        throw error
      }
    }
    return buffer
  }
  page.__shuangmuBiliAudio = (id: string, track: string, time: number, last: number) => {
    const now = current()
    if (
      !now ||
      now.key !== owner ||
      now.id !== id ||
      now.track !== track ||
      Math.abs(time - now.v.currentTime) > 35
    )
      return
    const item = items.find(
      (i) => i.start > last && i.start <= time + 0.002 && i.end > time + 0.002,
    )
    if (!item) return
    let raw = ''
    for (let i = 0; i < item.bytes.length; i += 8192)
      raw += String.fromCharCode(...item.bytes.subarray(i, i + 8192))
    return { start: item.start, end: item.end, buffer: btoa(raw) }
  }
}
observeBiliCaptions()
install()
