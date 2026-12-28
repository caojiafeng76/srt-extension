import type { AudioTimeline, CachedLine } from './cache'
import { Segmenter, encodePCM, mono16, sampleRate, speechResumptions } from './audio'
import { applyNameEdits, rangeBatch, type Batch, type Cue } from './core'
import { splitCue } from './sentences'
import type { VideoContext } from './context'
import type { Line } from './vision/review'
import type { SubtitleWait } from './wait'

// Chromium exposes decoded audio frames in the window's isolated script world.
interface Frame {
  numberOfFrames: number
  numberOfChannels: number
  sampleRate: number
  copyTo(destination: Float32Array, options: { planeIndex: number; format: 'f32-planar' }): void
  close(): void
}
declare const MediaStreamTrackProcessor: new (options: { track: MediaStreamTrack }) => {
  readable: ReadableStream<Frame>
}
type Chunk = {
  start: number
  started: number
  id: number
  pcm: Int16Array
  end: number
  seconds: number
  created: number
}
export interface Hooks {
  context?: VideoContext
  originalOnly?: () => boolean
  pauseAtLimit?: boolean
  startupSeconds?: number
  supplement?: (line: CachedLine) => void
  cached?: AudioTimeline
  check?: (lines: CachedLine[], started: number) => void
  pending?: (line: CachedLine) => boolean
  save?: (line: CachedLine, started: number) => void
  valid: () => boolean
  request: (payload: object) => Promise<any>
  error: (code: string) => void
}
// Translate the sentences together, with
// exactly one reply per sentence, while retaining the normal request limit.
export async function translateSpeech(
  cues: Cue[],
  before: Cue[],
  lang: string,
  request: (batch: Batch) => Promise<any>,
): Promise<{ lines: CachedLine[]; error?: never } | { error: string; lines?: never }> {
  const all = [...before, ...cues]
  const lines: CachedLine[] = []
  for (let i = before.length; i < all.length; i += 24) {
    const end = Math.min(i + 24, all.length)
    const result = await request(rangeBatch(all, i, end, lang || 'auto'))
    if (result.error) return { error: result.error }
    if (result.groups?.length !== end - i) return { error: 'format' }
    for (let j = i; j < end; j++) {
      const { zh, edits, terms } = result.groups[j - i]
      const cue = all[j]
      lines.push({
        ...cue,
        text: applyNameEdits(cue.text, edits),
        zh,
        ...(terms?.length ? { terms } : {}),
      })
    }
  }
  return { lines }
}

// Map short pauses onto the media clock, including playback-rate changes.
// Only adjust a boundary within its two neighbours. Without acoustic evidence
// the relative text length remains an estimate.
export function speechCues(cue: Cue, pcm: Int16Array) {
  const lines = splitCue(cue)
  if (lines.length < 2) return lines
  const secondsPerSample = (cue.end - cue.start) / pcm.length
  const starts = speechResumptions(pcm).map((offset) => cue.start + offset * secondsPerSample)
  for (let i = 1; i < lines.length; i++) {
    const left = lines[i - 1],
      right = lines[i]
    const margin = 0.2 * sampleRate * secondsPerSample
    let distance = Math.min(1.5 * sampleRate * secondsPerSample, (right.end - left.start) / 3)
    let boundary = right.start
    for (const at of starts) {
      if (at < left.start + margin || at > right.end - margin) continue
      if (Math.abs(at - right.start) < distance) {
        distance = Math.abs(at - right.start)
        boundary = at
      }
    }
    left.end = right.start = boundary
  }
  return lines
}

type Screen = Line & { until: number; line?: CachedLine }

export class Speech {
  private track?: MediaStreamTrack
  private reader?: ReadableStreamDefaultReader<Frame>
  private split: Segmenter
  private queue: Chunk[] = []
  private historyEpoch = 0
  private history: Cue[] = []
  private previous: string[] = []
  private busy = false
  recognizing = false
  private closed = false
  private pending = ''
  private screens: Screen[] = []
  private reviewing?: Screen
  private rate = 0
  private framesAt = 0
  private startedAt = 0
  private pausedAt = 0
  private lastId = 0
  private skippedThrough = 0
  private cacheOnlyThrough = 0
  private holdReady = false
  private reviewAt?: number
  private reviewHold = false
  private clearOnVoice = false
  private waiting?: Chunk
  private lastEnd: number
  count = 0
  constructor(
    private video: HTMLVideoElement,
    private hooks: Hooks,
    private lang: string,
    private wait?: SubtitleWait,
  ) {
    this.split = new Segmenter()
    this.lastEnd = video.currentTime
  }
  // When buffered audio becomes available, only re-read the unfinished tail.
  get resumeFrom() {
    return this.busy || this.waiting || this.screens.length ? undefined : this.lastEnd
  }
  private active() {
    return !this.closed && this.hooks.valid()
  }
  private release() {
    void this.reader?.cancel().catch(() => {})
    this.reader = undefined
    this.track?.stop()
    this.track = undefined
  }
  close() {
    this.closed = true
    this.release()
    this.queue = []
    this.split.flush()
  }
  private async listen() {
    this.startedAt = performance.now()
    this.framesAt = 0
    try {
      // Accept only the actual media resource. Never capture a page-supplied live stream or microphone.
      if (this.video.mediaKeys || this.video.srcObject || !this.video.currentSrc) throw Error()
      const stream = (
        this.video as HTMLVideoElement & { captureStream(): MediaStream }
      ).captureStream()
      const track = stream.getAudioTracks()[0]
      for (const t of stream.getTracks()) if (t !== track) t.stop()
      if (!track) throw Error()
      this.track = track
      const reader = new MediaStreamTrackProcessor({ track }).readable.getReader()
      this.reader = reader
      while (this.reader === reader) {
        const { value, done } = await reader.read()
        if (done) break
        try {
          if (
            this.reader !== reader ||
            !this.active() ||
            this.video.paused ||
            this.video.readyState < 2
          )
            continue
          if (track.muted) continue
          this.framesAt = performance.now()
          const time = this.video.currentTime
          if (this.hooks.cached?.covered(time)) {
            this.finishGap(time)
            continue
          }
          if (this.rate && this.rate !== this.video.playbackRate)
            this.enqueue(this.split.flush(), 'pause', time, this.rate)
          this.rate = this.video.playbackRate
          const planes = Array.from(
            { length: Math.min(2, value.numberOfChannels) },
            (_, planeIndex) => {
              const channel = new Float32Array(value.numberOfFrames)
              value.copyTo(channel, { planeIndex, format: 'f32-planar' })
              return channel
            },
          )
          const cut = this.split.push(mono16(planes, value.sampleRate))
          if (this.clearOnVoice && this.split.voiced) {
            this.skippedThrough = this.lastId
            this.screens = []
            this.clearOnVoice = false
          }
          if (cut)
            this.enqueue(cut.pcm, cut.reason, time - (cut.remainder / sampleRate) * this.rate)
        } finally {
          value.close()
        }
      }
      if (this.reader === reader && this.active() && !this.video.ended) throw Error()
    } catch {
      if (this.active() && !this.video.ended) this.hooks.error('audio')
    }
  }
  private finishGap(time: number) {
    const span = this.hooks.cached?.covered(time)
    if (!span) return
    this.enqueue(this.split.flush(), 'pause', span.start)
    this.lastEnd = span.end
    this.cacheOnlyThrough = this.lastId
    this.clearOnVoice = false
    this.screens = []
    this.pending = ''
  }
  private enqueue(
    pcm: Int16Array | undefined,
    reason: 'silence' | 'limit' | 'pause' | 'end',
    end = this.video.currentTime,
    rate = this.video.playbackRate,
  ) {
    if (!pcm || !this.active()) return
    const start = Math.max(this.lastEnd, end - (pcm.length / sampleRate) * rate, 0)
    if (end <= start) return
    if (this.hooks.cached?.coverage.length) {
      // Media time can drift from the frame clock. Never upload the cached prefix.
      const size = Math.round(((end - start) / rate) * sampleRate)
      if (size < 160) return
      if (size < pcm.length) pcm = pcm.slice(-size)
    }
    const seconds = pcm.length / sampleRate
    this.lastEnd = end
    const chunk = {
      id: ++this.lastId,
      start,
      started: Date.now(),
      pcm,
      seconds,
      created: performance.now(),
      end: this.lastEnd,
    }
    this.clearOnVoice = !!this.wait && reason === 'pause'
    if (this.wait && (reason === 'silence' || (this.hooks.pauseAtLimit && reason === 'limit'))) {
      // Pause at capture time. A late response must never pause a later scene.
      if (
        this.wait.begin(
          'speech:' + chunk.id,
          this.hooks.originalOnly?.() ? 'original' : 'recognize',
          () => {
            this.waiting = undefined
            this.reviewing = undefined
            this.skippedThrough = chunk.id
            this.holdReady = false
            this.reviewAt = undefined
            this.screens = []
            this.framesAt = performance.now()
          },
        )
      )
        this.waiting = chunk
    }
    this.queue.push(chunk)
    // Avoid unbounded audio backlog when a connection slows down.
    if (this.queue.length > 3) this.queue.shift()
    void this.pump()
  }
  private stale(chunk: Chunk) {
    // A later chunk arriving normally does not invalidate a pending translation.
    return chunk.id <= this.skippedThrough
  }
  private canDisplay(chunk: Chunk) {
    return (
      chunk.id > this.cacheOnlyThrough &&
      (chunk === this.waiting || this.video.currentTime - chunk.end < 6 * this.video.playbackRate)
    )
  }
  private show(lines: CachedLine[], chunk: Chunk, review?: Screen) {
    this.count += lines.length
    for (const line of lines) this.hooks.save?.(line, chunk.started)
    if (lines.some((l) => l.zh)) this.hooks.check?.(lines, chunk.started)
    if (!this.canDisplay(chunk)) return
    if (this.waiting === chunk) {
      this.holdReady = true
      if (this.hooks.pending?.(lines[0])) this.wait?.progress('review')
      else this.wait?.reading()
    }
    const now = performance.now()
    // Preserve pending sentences during a hold. During playback, bound the
    // reading backlog when several requests finish in quick succession.
    this.screens = this.screens.filter((s) => s.until > now)
    if (!this.waiting && this.screens.length) {
      const remaining = this.screens.at(-1)!.until - now
      if (remaining > 3000) {
        for (const screen of this.screens)
          screen.until = now + ((screen.until - now) * 3000) / remaining
      }
    }
    let until = this.screens.at(-1)?.until ?? now
    const duration = Math.max(2500, Math.min(6000, chunk.seconds * 1000))
    const next = lines.map(({ start, end, text, zh }, i) => {
      const ms = zh ? zh.length * 160 : text.length * 80
      until += this.waiting
        ? Math.min(3000, Math.max(1000, ms))
        : Math.max(900, (duration * (end - start)) / (chunk.end - chunk.start))
      // Keep the first screen's identity if a visual check is already in flight.
      const target = !i && review?.original === text ? review : { start, end }
      return Object.assign(target, { original: text, zh, until, line: lines[i] })
    })
    this.screens.push(...next)
  }
  private async pump() {
    if (this.busy || !this.active()) return
    this.busy = true
    try {
      while (this.queue.length && this.active()) {
        const chunk = this.queue.shift()!
        const { pcm, end, created } = chunk
        // Only discard old audio when playback has moved on. A paused segment
        // can still be queued behind a request the user skipped.
        if (this.stale(chunk) || (this.waiting !== chunk && performance.now() - created > 12000))
          continue
        const context = this.hooks.context
        const epoch = context?.epoch ?? 0
        const start = chunk.start
        this.recognizing = true
        const response = await this.hooks.request({
          type: 'recognize',
          pcm: encodePCM(pcm),
          context: context?.hints(start, true),
        })
        this.recognizing = false
        if (!this.active()) return
        if (this.stale(chunk)) continue
        if (response.error === 'stale' || epoch !== (context?.epoch ?? 0)) {
          if (this.waiting === chunk) this.wait?.finish()
          continue
        }
        if (response.error) return this.hooks.error(response.error)
        const text: string = response.text
        if (!text) {
          this.hooks.save?.({ start, end, text: '', zh: '' }, chunk.started)
          if (this.waiting === chunk) {
            if (this.screens.length) this.holdReady = true
            else this.wait?.finish()
          }
          continue
        }
        const cues = speechCues({ text, start, end }, pcm)
        if (this.hooks.originalOnly?.()) {
          this.show(
            cues.map((cue) => ({ ...cue, zh: '', originalOnly: true })),
            chunk,
          )
          continue
        }
        const first = cues[0]
        if (!this.wait && this.canDisplay(chunk)) this.pending = first.text
        if (
          this.historyEpoch !== epoch ||
          (this.history.length && start - this.history.at(-1)!.end > 5)
        ) {
          if (this.historyEpoch !== epoch) this.screens = []
          this.historyEpoch = epoch
          this.history = []
          this.previous = []
        }
        const review = (this.reviewing = {
          original: first.text,
          zh: '',
          start,
          end: first.end,
          until: Infinity,
        })
        if (this.waiting === chunk) this.wait?.progress('translate')
        const result = await translateSpeech(cues, this.history, this.lang, (batch) => {
          if (!this.active() || this.stale(chunk) || epoch !== (context?.epoch ?? 0))
            return Promise.resolve({ error: 'stale' })
          return this.hooks.request({
            type: 'translate',
            track: 'audio',
            batch,
            previous: this.previous,
            context: context?.hints(start, true),
          })
        })
        if (!this.active()) return
        this.reviewing = undefined
        if (this.stale(chunk)) continue
        if (result.error === 'stale' || epoch !== (context?.epoch ?? 0)) {
          this.pending = ''
          if (this.waiting === chunk) this.wait?.finish()
          continue
        }
        if (!result.lines) return this.hooks.error(result.error)
        this.pending = ''
        this.show(result.lines, chunk, review)
        for (const line of result.lines) context?.record(line)
        this.history = [...this.history, ...result.lines].slice(-2)
        this.previous = [...this.previous, ...result.lines.map((l) => l.zh)].slice(-2)
      }
    } catch {
      if (this.active()) this.hooks.error('network')
    } finally {
      this.recognizing = false
      this.busy = false
    }
  }
  tick(): { target?: Screen; subject?: CachedLine; original: string; zh: string; busy: boolean } {
    const v = this.video
    if (this.hooks.cached?.covered(v.currentTime)) {
      this.finishGap(v.currentTime)
      if (this.reader) this.release()
      if (this.waiting) this.wait?.finish()
      return { original: '', zh: '', busy: false }
    }
    if (v.ended) {
      if (this.reader) {
        this.enqueue(this.split.flush(), 'end')
        this.release()
      }
    } else if (this.waiting || this.reviewHold) {
      // A sync hold must not flush the segmenter or disconnect the track.
      this.framesAt = performance.now()
      this.pausedAt = 0
    } else if (!v.paused && v.readyState >= 2) {
      this.pausedAt = 0
      if (!this.track) void this.listen()
      else if (performance.now() - (this.framesAt || this.startedAt) > 9000)
        this.hooks.error('audio')
    } else {
      this.startedAt = this.framesAt = performance.now()
      if (!this.pausedAt) this.pausedAt = this.framesAt
      if (v.paused && this.reader && this.framesAt - this.pausedAt > 500) {
        this.enqueue(this.split.flush(), 'pause')
        this.release()
      }
    }
    const now = performance.now()
    if (this.reviewAt !== undefined) {
      const elapsed = now - this.reviewAt
      for (const screen of this.screens) screen.until += elapsed
      this.reviewAt = undefined
    }
    if (this.screens.length && (this.waiting || !v.paused || v.ended)) {
      while (this.screens[0]?.until <= now) this.screens.shift()
      if (this.holdReady && !this.screens.length) this.wait?.finish()
    }
    const shown = this.screens[0]
    const line = shown?.line
    const pending = line && this.hooks.pending?.(line)
    if (pending && this.wait) {
      if (this.waiting) this.wait.progress('review')
      else if (!this.reviewHold)
        this.reviewHold = this.wait.begin('live-review:' + line.start, 'review', () => {
          this.reviewHold = false
        })
      if (this.wait.holding) this.reviewAt = now
    } else if (this.reviewHold) this.wait?.finish()
    else if (this.waiting && this.holdReady && shown) this.wait?.reading()
    if (line) shown.zh = line.zh
    return {
      ...(shown || this.reviewing ? { target: shown ?? this.reviewing } : {}),
      subject: line,
      original: shown?.original || this.pending,
      zh: shown?.zh || '',
      busy: this.busy,
    }
  }
}
