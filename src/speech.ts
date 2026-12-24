import { Segmenter, encodePCM, mono16, sampleRate } from './audio'
import { applyNameEdits, rangeBatch, type Cue } from './core'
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
type Chunk = { id: number; pcm: Int16Array; end: number; seconds: number; created: number }
export interface Hooks {
  context?: VideoContext
  valid: () => boolean
  request: (payload: object) => Promise<any>
  error: (code: string) => void
}
export class Speech {
  private track?: MediaStreamTrack
  private reader?: ReadableStreamDefaultReader<Frame>
  private split = new Segmenter()
  private queue: Chunk[] = []
  private historyEpoch = 0
  private history: Cue[] = []
  private previous: string[] = []
  private busy = false
  private closed = false
  private pending = ''
  private shown?: Line & { until: number }
  private reviewing?: Line & { until: number }
  private framesAt = 0
  private startedAt = 0
  private pausedAt = 0
  private generation = 0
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
    this.lastEnd = video.currentTime
  }
  // When buffered audio becomes available, only re-read the unfinished tail.
  get resumeFrom() {
    return this.busy || this.waiting ? undefined : this.lastEnd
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
          this.framesAt = performance.now()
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
            this.generation++
            this.shown = undefined
            this.clearOnVoice = false
          }
          if (cut) this.enqueue(cut.pcm, cut.reason)
        } finally {
          value.close()
        }
      }
      if (this.reader === reader && this.active() && !this.video.ended) throw Error()
    } catch {
      if (this.active() && !this.video.ended) this.hooks.error('audio')
    }
  }
  private enqueue(pcm: Int16Array | undefined, reason: 'silence' | 'limit' | 'pause' | 'end') {
    if (!pcm || !this.active()) return
    const seconds = pcm.length / sampleRate
    this.lastEnd = this.video.currentTime
    const chunk = {
      id: ++this.generation,
      pcm,
      seconds,
      created: performance.now(),
      end: this.lastEnd,
    }
    this.clearOnVoice = !!this.wait && reason === 'pause'
    if (this.wait && reason === 'silence') {
      this.shown = undefined
      // Pause at the gap itself. A late network response must never pause
      // whatever is playing when it arrives.
      if (
        this.wait.begin('speech:' + chunk.id, () => {
          this.waiting = undefined
          this.reviewing = undefined
          this.generation++
          this.shown = undefined
          this.framesAt = performance.now()
        })
      )
        this.waiting = chunk
    }
    this.queue.push(chunk)
    // Avoid unbounded audio backlog when a connection slows down.
    if (this.queue.length > 3) this.queue.shift()
    void this.pump()
  }
  private stale(chunk: Chunk) {
    return !!this.wait && chunk.id !== this.generation
  }
  private async pump() {
    if (this.busy || !this.active()) return
    this.busy = true
    try {
      while (this.queue.length && this.active()) {
        const chunk = this.queue.shift()!
        const { pcm, seconds, end, created } = chunk
        if (this.stale(chunk) || performance.now() - created > 12000) continue
        const context = this.hooks.context
        const epoch = context?.epoch ?? 0
        const start = Math.max(0, end - seconds * this.video.playbackRate)
        const response = await this.hooks.request({
          type: 'recognize',
          pcm: encodePCM(pcm),
          context: context?.hints(start, true),
        })
        if (!this.active()) return
        if (this.stale(chunk)) continue
        if (response.error === 'stale' || epoch !== (context?.epoch ?? 0)) {
          if (this.waiting === chunk) this.wait?.finish()
          continue
        }
        if (response.error) return this.hooks.error(response.error)
        const text: string = response.text
        if (!text) {
          if (this.waiting === chunk) this.wait?.finish()
          continue
        }
        if (!this.wait) this.pending = text
        const cue = { text, start, end }
        if (
          this.historyEpoch !== epoch ||
          (this.history.length && cue.start - this.history.at(-1)!.end > 5)
        ) {
          this.historyEpoch = epoch
          this.history = []
          this.previous = []
        }
        const batch = rangeBatch(
          [...this.history, cue],
          this.history.length,
          this.history.length + 1,
          this.lang || 'auto',
        )
        // Start the visual check as soon as the transcript exists. The usual
        // translation owns the first display and its reading deadline.
        const review = (this.reviewing = { original: text, zh: '', start, end, until: Infinity })
        const result = await this.hooks.request({
          type: 'translate',
          track: 'audio',
          batch,
          previous: this.previous,
          context: context?.hints(start, true),
        })
        if (!this.active()) return
        this.reviewing = undefined
        if (this.stale(chunk)) continue
        if (result.error === 'stale' || epoch !== (context?.epoch ?? 0)) {
          this.pending = ''
          if (this.waiting === chunk) this.wait?.finish()
          continue
        }
        if (result.error) return this.hooks.error(result.error)
        const zh = result.groups[0].zh
        cue.text = applyNameEdits(text, result.groups[0].edits)
        context?.record({ ...cue, zh })
        this.history = [...this.history, cue].slice(-2)
        this.previous = [...this.previous, zh].slice(-2)
        this.pending = ''
        this.count++
        const reading = this.waiting === chunk
        if (reading) this.wait?.reading()
        const duration = reading
          ? Math.min(3000, Math.max(1000, zh.length * 160))
          : Math.max(2500, seconds * 1000)
        this.shown = Object.assign(cue.text === text ? review : { start, end }, {
          original: cue.text,
          zh,
          until: performance.now() + duration,
        })
      }
    } catch {
      if (this.active()) this.hooks.error('network')
    } finally {
      this.busy = false
    }
  }
  tick() {
    const v = this.video
    if (v.ended) {
      if (this.reader) {
        this.enqueue(this.split.flush(), 'end')
        this.release()
      }
    } else if (this.waiting) {
      // A sync hold must not flush the segmenter or disconnect the track.
      this.framesAt = performance.now()
      this.pausedAt = 0
      if (this.shown && this.shown.until <= this.framesAt) this.wait?.finish()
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
    if (this.shown && (!v.paused || v.ended) && this.shown.until <= performance.now())
      this.shown = undefined
    return {
      ...(this.shown || this.reviewing ? { target: this.shown ?? this.reviewing } : {}),
      original: this.shown?.original || this.pending,
      zh: this.shown?.zh || '',
      busy: this.busy,
    }
  }
}
