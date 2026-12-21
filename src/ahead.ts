import { encodePCM, mono16, sampleRate, Segmenter } from './audio'
import { rangeBatch, type Cue } from './core'
import type { Hooks } from './speech'

export interface TimedLine extends Cue {
  zh: string
}

export function splitAhead(channels: Float32Array[], start: number, from: number) {
  const split = new Segmenter()
  const list: Array<{ start: number; end: number; pcm: Int16Array }> = []
  const samples = mono16(channels, sampleRate)
  const offset = Math.max(0, Math.floor((from - start) * sampleRate))
  function add(pcm: Int16Array | undefined, at: number) {
    if (!pcm) return
    const end = start + at / sampleRate
    list.push({ pcm, start: end - pcm.length / sampleRate, end })
  }
  for (let i = offset; i < samples.length; i += 320) {
    const end = Math.min(samples.length, i + 320)
    add(split.push(samples.subarray(i, end)), end)
  }
  add(split.flush(), samples.length)
  return list
}

// Work in the YouTube media clock. Network completion only adds lines to
// the timeline; it never advances the active subtitle or changes playback.
export class Ahead {
  private cursor: number
  private covered: number
  private busy = false
  private closed = false
  private lines: TimedLine[] = []
  private queue: ReturnType<typeof splitAhead> = []
  private retryAt = 0
  private missingSince = 0
  private lastStart = -1
  private decoder?: OfflineAudioContext
  count = 0
  constructor(
    private video: HTMLVideoElement,
    private hooks: Hooks,
    private lang: string,
    private fallback: () => void,
  ) {
    this.cursor = this.covered = video.currentTime
  }
  close() {
    this.closed = true
    this.queue = []
    this.lines = []
    this.decoder = undefined
  }
  private active() {
    return !this.closed && this.hooks.valid()
  }
  private retry() {
    const gap = this.cursor - this.video.currentTime
    const now = performance.now()
    this.retryAt = now + (gap > 2 ? 900 : 200)
    this.missingSince ||= now
    if (gap <= 0.2 && now - this.missingSince > 1550) this.fallback()
  }
  private async load() {
    const data = await this.hooks.request({ type: 'ahead', time: this.cursor, last: this.lastStart })
    if (!this.active()) return
    if (
      typeof data?.buffer !== 'string' ||
      data.buffer.length > 1100000 ||
      !Number.isFinite(data.start) ||
      data.start > this.cursor + 0.05 ||
      data.start < this.cursor - 16
    ) {
      return this.retry()
    }
    const raw = atob(data.buffer)
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    this.decoder ??= new OfflineAudioContext(1, 1, sampleRate)
    const audio = await this.decoder.decodeAudioData(bytes.buffer)
    if (!this.active()) return
    const end = data.start + audio.duration
    if (end <= this.cursor + 0.04 || audio.duration > 16 || audio.numberOfChannels > 2) {
      return this.retry()
    }
    this.missingSince = 0
    const planes = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i))
    this.queue = splitAhead(
      planes,
      data.start,
      this.lastStart < 0 ? Math.max(0, this.cursor - 0.8) : this.cursor,
    )
    this.lastStart = data.start
    this.cursor = end
    this.covered = this.queue[0]?.start ?? end
  }
  private async pump() {
    if (this.busy || !this.active() || performance.now() < this.retryAt) return
    this.busy = true
    try {
      if (!this.queue.length) {
        try {
          await this.load()
        } catch {
          if (this.active()) this.fallback()
        }
        return
      }
      const { pcm, start, end } = this.queue[0]
      if (end > this.video.currentTime) {
        const reply = await this.hooks.request({ type: 'recognize', pcm: encodePCM(pcm) })
        if (!this.active()) return
        if (reply.error) return this.hooks.error(reply.error)
        if (reply.text) {
          const cue = { start, end, text: reply.text }
          const before = this.lines.slice(-2).filter((c) => start - c.end < 12)
          const batch = rangeBatch(
            [...before, cue],
            before.length,
            before.length + 1,
            this.lang || 'auto',
          )
          const result = await this.hooks.request({
            type: 'translate',
            track: 'audio',
            batch,
            previous: before.map((c) => c.zh),
          })
          if (!this.active()) return
          if (result.error) return this.hooks.error(result.error)
          this.lines.push({ ...cue, zh: result.groups[0].zh })
          this.lines = this.lines.slice(-14)
          this.count++
        }
      }
      this.queue.shift()
      this.covered = this.queue[0]?.start ?? this.cursor
    } catch {
      if (this.active()) this.hooks.error('network')
    } finally {
      this.busy = false
    }
  }
  tick(holding: boolean) {
    const v = this.video,
      time = v.currentTime
    const more = !v.ended && (!Number.isFinite(v.duration) || this.covered < v.duration - 0.06)
    if (more && (!v.paused || holding) && this.covered - time < 12) void this.pump()
    const line = this.lines.find((l) => l.start <= time && time < l.end)
    return {
      original: line?.text || '',
      zh: line?.zh || '',
      busy: this.busy,
      wait: more && !line && time + 1.5 >= this.covered,
    }
  }
}
