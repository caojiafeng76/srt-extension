import { Lead } from './schedule'
import { encodePCM, mono16, sampleRate, Segmenter, maxBufferSeconds } from './audio'
import type { CachedLine } from './cache'
import { Speech, speechCues, translateSpeech, transientSpeechError, type Hooks } from './speech'
import type { SubtitleWait } from './wait'

export interface TimedLine extends CachedLine {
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
    const cut = split.push(samples.subarray(i, end))
    if (!cut) continue
    const at = end - cut.remainder
    const tail = samples.length - at
    if (cut.reason === 'limit' && tail > 0 && tail < sampleRate * 0.25) {
      // Avoid a separate request for a fraction of a word, or treating a tail
      // shorter than the WAV minimum as silence. The whole block is available.
      const boundary = at - sampleRate
      add(cut.pcm.slice(0, -sampleRate), boundary)
      add(samples.slice(boundary), samples.length)
      return list
    }
    add(cut.pcm, at)
  }
  add(split.flush(), samples.length)
  return list
}

// Work in the media clock. Network completion only adds lines to
// the timeline; it never advances the active subtitle or changes playback.
export class Ahead {
  private cursor: number
  private covered: number
  private busy = false
  private translating = false
  private lead = new Lead()
  private original: CachedLine[] = []
  private tail: ReturnType<Speech['takeScreens']> = []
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
  private target?: number
  get preparing() {
    return this.target !== undefined && this.wait.holding
  }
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
    if (hooks.startupSeconds) {
      this.stalledAt = video.currentTime
      this.wait.bindStartup('ahead:' + this.stalledAt)
      if (this.wait.holding) this.target = video.currentTime + hooks.startupSeconds
    }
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
    if (now - this.missingSince <= 1550) return
    // Some players stop appending while paused. Let the prepared prefix play.
    if (this.target !== undefined && gap > 0.01) this.target = Math.min(this.target, this.cursor)
    if (gap <= 0.01) {
      this.target = undefined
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
      data.start < time - maxBufferSeconds
    ) {
      return this.retry()
    }
    const raw = atob(data.buffer)
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    this.decoder ??= new OfflineAudioContext(1, 1, sampleRate)
    const audio = await this.decoder.decodeAudioData(bytes.buffer)
    if (!this.active()) return
    const decodedEnd = data.start + audio.duration
    // A decoded sample can differ from the end of an MSE range by a fraction of a millisecond.
    // A truncated or overlapping append cannot be aligned reliably.
    if (
      data.end !== undefined &&
      (!Number.isFinite(data.end) || Math.abs(decodedEnd - data.end) > 0.002)
    )
      return this.retry()
    const end = data.end ?? decodedEnd
    if (end <= time + 0.04 || audio.duration > maxBufferSeconds || audio.numberOfChannels > 2) {
      return this.retry()
    }
    let from = this.lastStart < 0 ? Math.max(0, this.cursor - 0.8) : this.cursor
    if (this.live) {
      // A sentence may have finished during the asynchronous probe. Never
      // preempt its request or replay audio already sent for recognition.
      const tail = this.live.resumeFrom
      if (
        tail === undefined ||
        data.start > tail + 0.002 ||
        this.video.paused ||
        end < this.video.currentTime + 0.25
      )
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
      this.tail = this.live.takeScreens()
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
          if (this.preparing) return this.hooks.error('recheck')
          this.queue.shift()
          this.covered = this.queue[0]?.start ?? this.cursor
          return
        }
        if (reply.error) {
          if (!transientSpeechError(reply.error)) return this.hooks.error(reply.error)
          this.hooks.notice?.(reply.error)
        } else if (!reply.text) this.hooks.save?.({ start, end, text: '', zh: '' }, started)
        if (reply.text) {
          const cues = speechCues({ start, end, text: reply.text }, pcm)
          const before = this.lines.slice(-2).filter((c) => c.epoch === epoch && start - c.end < 12)
          this.original = cues.map((c) => ({ ...c, zh: '' }))
          this.translating = true
          const result = await translateSpeech(cues, before, this.lang, (batch) => {
            if (!this.active() || context?.epoch !== epoch)
              return Promise.resolve({ error: 'stale' })
            return this.hooks.request({
              type: 'translate',
              track: 'audio',
              batch,
              previous: before.map((c) => c.zh),
              context: context?.hints(start, true),
            })
          })
          if (!this.active()) return
          if (this.preparing && (result.error === 'stale' || context?.epoch !== epoch))
            return this.hooks.error('recheck')
          if (result.error !== 'stale' && context?.epoch === epoch) {
            if (!result.lines) {
              if (!transientSpeechError(result.error)) return this.hooks.error(result.error)
              this.hooks.notice?.(result.error)
              this.lines.push(...this.original.map((c) => ({ ...c, epoch })))
              this.queue.shift()
              this.covered = this.queue[0]?.start ?? this.cursor
              return
            }
            this.lead.sample((Date.now() - started) / 1000)
            if (end <= this.video.currentTime) {
              for (const line of result.lines) this.hooks.save?.(line, started)
            } else {
              // Keep all upcoming sentences, even in a single dense audio block.
              this.lines = this.lines.filter(
                (l, i) => i >= this.lines.length - 2 || l.end > this.video.currentTime,
              )
              for (const line of result.lines) {
                this.hooks.save?.(line, started)
                context?.record(line)
                this.lines.push(Object.assign(line, { epoch }))
              }
              this.hooks.check?.(result.lines, started)
              this.completed += result.lines.length
            }
          }
        }
      }
      this.queue.shift()
      this.covered = this.queue[0]?.start ?? this.cursor
    } catch {
      if (this.active()) this.hooks.error('network')
    } finally {
      this.original = []
      this.translating = false
      this.busy = false
    }
  }
  tick():
    | ReturnType<Speech['tick']>
    | { target?: TimedLine; subject?: CachedLine; original: string; zh: string; busy: boolean } {
    this.wait.expire()
    const v = this.video,
      time = v.currentTime
    const hit = this.hooks.cached?.covered(time)
    if (hit && (!this.hooks.startupSeconds || this.live)) {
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
    // Move across contiguous cache hits only. A later hit cannot bridge a missing line.
    if (!this.queue.length && !this.busy) {
      const span = this.hooks.cached?.covered(this.cursor)
      if (span && span.end > this.cursor) this.cursor = this.covered = span.end
    }
    const more = !v.ended && (!Number.isFinite(v.duration) || this.covered < v.duration - 0.06)
    if (
      more &&
      (!v.paused || this.wait.holding) &&
      this.covered - time < this.lead.seconds(v.playbackRate, true)
    )
      void this.pump()
    const line = this.lines.find((l) => l.start <= time && time < l.end)
    // covered stops at the first untranslated utterance, not at the end
    // of the downloaded audio. Wait at that boundary, including mid-video.
    const lead = this.queue.length ? 0.1 * v.playbackRate : 0
    const stage = this.translating ? 'translate' : this.queue.length ? 'recognize' : 'audio'
    if (line || hit) this.tail = []
    while (this.tail[0]?.until <= performance.now()) this.tail.shift()
    if (this.tail.length) {
      const target = this.tail[0]
      return {
        target,
        subject: target.line,
        original: target.original,
        zh: target.line?.zh ?? target.zh,
        busy: this.busy,
      }
    }
    if (this.target !== undefined) {
      const until = Math.min(this.target, Number.isFinite(v.duration) ? v.duration : Infinity)
      const needsCheck = (c: CachedLine) =>
        c.end > time && c.start < until && this.hooks.pending?.(c)
      const cached = this.hooks.cached?.lines
      const original = cached?.find((c) => c.originalOnly && c.end > time && c.start <= time)
      if (!this.wait.holding) this.target = undefined
      else if (original && this.hooks.supplement) {
        this.wait.progress('translate')
        this.hooks.supplement(original)
      } else if (
        (line && needsCheck(line)) ||
        cached?.some((c) => c.start <= time && needsCheck(c))
      )
        this.wait.progress('review')
      else if (!line && !this.hooks.cached?.at(time)?.zh && this.covered + 0.002 < until && more)
        this.wait.progress(stage)
      else {
        this.target = undefined
        this.stalledAt = undefined
        this.wait.finish()
      }
      if (this.target !== undefined) return { original: '', zh: '', busy: true }
    }
    if (line && this.hooks.pending?.(line)) {
      const key = this.stalledAt == null ? 'ahead-review:' + line.start : 'ahead:' + this.stalledAt
      if (this.wait.holding) {
        this.wait.bindStartup(key)
        this.wait.progress('review')
      } else this.wait.begin(key, 'review')
    } else if (more && !line && time + lead >= this.covered) {
      // Loading a block refines covered from a cursor to an exact onset.
      // Keep the same hold across that change, even after a manual skip.
      this.stalledAt ??= time
      if (this.wait.holding) this.wait.progress(stage)
      else this.wait.begin('ahead:' + this.stalledAt, stage)
    } else {
      this.stalledAt = undefined
      this.wait.finish()
    }
    return {
      target: line,
      subject: line,
      original:
        line?.text ||
        (this.wait.timedOut && this.original.find((c) => c.start <= time && time < c.end)?.text) ||
        '',
      zh: line?.zh || '',
      busy: this.busy,
    }
  }
}
