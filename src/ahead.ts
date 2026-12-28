import { encodePCM, mono16, sampleRate, Segmenter } from './audio'
import { applyNameEdits, rangeBatch, type Cue } from './core'
import { Speech, type Hooks } from './speech'
import type { SubtitleWait } from './wait'

export interface TimedLine extends Cue {
  zh: string
  epoch?: number
}

export function splitAhead(channels: Float32Array[], start: number, from: number) {
  const split = new Segmenter()
  const list: Array<{ start: number; end: number; pcm: Int16Array }> = []
  const samples = mono16(channels, sampleRate)
  const offset = Math.max(0, Math.floor((from - start) * sampleRate))
  function add(pcm: Int16Array | undefined, at: number) {
    if (!pcm) return
    const end = start + at / sampleRate
    list.push({ pcm, start: start + (at - pcm.length) / sampleRate, end })
  }
  for (let i = offset; i < samples.length; i += 320) {
    const end = Math.min(samples.length, i + 320)
    add(split.push(samples.subarray(i, end))?.pcm, end)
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
  private stalledAt?: number
  private lastStart = -1
  private decoder?: OfflineAudioContext
  private live?: Speech
  private completed = 0
  get count() {
    return this.completed + (this.live?.count ?? 0)
  }
  constructor(
    private video: HTMLVideoElement,
    private hooks: Hooks,
    private lang: string,
    private wait: SubtitleWait,
    private onMode: (live: boolean) => void,
  ) {
    this.cursor = this.covered = video.currentTime
  }
  close() {
    this.closed = true
    this.live?.close()
    this.queue = []
    this.lines = []
    this.decoder = undefined
  }
  private active() {
    return !this.closed && this.hooks.valid()
  }
  private retry() {
    const now = performance.now()
    if (this.live) {
      this.retryAt = now + 1800
      return
    }
    const gap = this.cursor - this.video.currentTime
    this.retryAt = now + (gap > 2 ? 900 : 200)
    this.missingSince ||= now
    // Keep playing the translated tail even if the next block is unavailable.
    if (gap <= 0.01 && now - this.missingSince > 1550) {
      this.wait.finish()
      this.stalledAt = undefined
      this.live = new Speech(this.video, this.hooks, this.lang, this.wait)
      this.onMode(true)
      this.retryAt = now + 1800
    }
  }
  private async load() {
    const started = Date.now()
    const time = this.live ? this.video.currentTime : this.cursor
    const data = await this.hooks.request({ type: 'ahead', time, last: this.lastStart })
    if (!this.active()) return
    if (
      typeof data?.buffer !== 'string' ||
      data.buffer.length > 1100000 ||
      !Number.isFinite(data.start) ||
      data.start > time + 0.05 ||
      data.start < time - 16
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
    if (end <= time + 0.04 || audio.duration > 16 || audio.numberOfChannels > 2) {
      return this.retry()
    }
    let from = this.lastStart < 0 ? Math.max(0, this.cursor - 0.8) : this.cursor
    if (this.live) {
      // A sentence may have finished during the asynchronous probe. Never
      // preempt its request or replay audio already sent for recognition.
      const tail = this.live.resumeFrom
      if (tail === undefined || this.video.paused || end < this.video.currentTime + 0.25)
        return this.retry()
      from = tail
    }
    const planes = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i))
    const gaps = this.hooks.cached?.gaps(Math.max(data.start, from), end) ?? [
      { start: Math.max(data.start, from), end },
    ]
    this.queue = gaps.flatMap((gap) => {
      const lo = Math.ceil((gap.start - data.start) * sampleRate)
      const hi = Math.floor((gap.end - data.start) * sampleRate)
      const base = data.start + lo / sampleRate
      const segments = splitAhead(
        planes.map((p) => p.subarray(lo, hi)),
        base,
        base,
      )
      // Only the decoded portions outside voiced segments are known quiet.
      // A segment still queued or skipped on seek must remain a cache miss.
      let quiet = base
      const saveSilence = (until: number) => {
        if (until - quiet >= 1 / sampleRate)
          this.hooks.save?.({ start: quiet, end: until, text: '', zh: '' }, started)
      }
      for (const segment of segments) {
        saveSilence(segment.start)
        quiet = segment.end
      }
      saveSilence(data.start + hi / sampleRate)
      return segments
    })
    if (this.live) {
      this.completed += this.live.count
      this.live.close()
      this.live = undefined
      this.onMode(false)
    }
    this.missingSince = 0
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
          if (this.active()) this.retry()
        }
        return
      }
      const { pcm, start, end } = this.queue[0]
      if (end > this.video.currentTime) {
        const context = this.hooks.context
        const epoch = context?.epoch
        const started = Date.now()
        const reply = await this.hooks.request({
          type: 'recognize',
          pcm: encodePCM(pcm),
          context: context?.hints(start, true),
        })
        if (!this.active()) return
        if (reply.error === 'stale' || context?.epoch !== epoch) {
          this.queue.shift()
          this.covered = this.queue[0]?.start ?? this.cursor
          return
        }
        if (reply.error) return this.hooks.error(reply.error)
        if (!reply.text) this.hooks.save?.({ start, end, text: '', zh: '' }, started)
        if (reply.text && end > this.video.currentTime) {
          const cue = { start, end, text: reply.text }
          const before = this.lines.slice(-2).filter((c) => c.epoch === epoch && start - c.end < 12)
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
            context: context?.hints(start, true),
          })
          if (!this.active()) return
          if (result.error !== 'stale' && context?.epoch === epoch) {
            if (result.error) return this.hooks.error(result.error)
            if (end > this.video.currentTime) {
              const { zh, edits } = result.groups[0]
              cue.text = applyNameEdits(cue.text, edits)
              this.hooks.save?.({ ...cue, zh }, started)
              context?.record({ ...cue, zh })
              this.lines.push({ ...cue, zh, epoch })
              this.lines = this.lines.slice(-14)
              this.completed++
            }
          }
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
  tick() {
    const v = this.video,
      time = v.currentTime
    const hit = this.hooks.cached?.covered(time)
    if (hit) {
      this.wait.finish()
      if (this.live) this.live.tick()
      if (!this.queue.length && !this.busy && this.cursor < hit.end)
        this.cursor = this.covered = hit.end
      return { original: '', zh: '', busy: false }
    }
    if (this.live) {
      const line = this.live.tick()
      if (!v.ended && !v.paused && this.live.resumeFrom !== undefined) void this.pump()
      return line
    }
    const more = !v.ended && (!Number.isFinite(v.duration) || this.covered < v.duration - 0.06)
    if (more && (!v.paused || this.wait.holding) && this.covered - time < 12) void this.pump()
    const line = this.lines.find((l) => l.start <= time && time < l.end)
    // covered stops at the first untranslated utterance, not at the end
    // of the downloaded audio. Wait at that boundary, including mid-video.
    const lead = this.queue.length ? 0.1 * v.playbackRate : 0
    if (more && !line && time + lead >= this.covered) {
      // Loading a block refines covered from a cursor to an exact onset.
      // Keep the same hold across that change, even after skip or timeout.
      this.stalledAt ??= time
      this.wait.begin('ahead:' + this.stalledAt)
    } else {
      this.stalledAt = undefined
      this.wait.finish()
    }
    return {
      target: line,
      original: line?.text || '',
      zh: line?.zh || '',
      busy: this.busy,
    }
  }
}
