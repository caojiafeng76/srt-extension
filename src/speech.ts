import { Segmenter, encodePCM, mono16, sampleRate } from './audio'
import { rangeBatch, type Cue } from './core'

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
type Chunk = { pcm: Int16Array; end: number; seconds: number; created: number }
export interface Hooks {
  valid: () => boolean
  request: (payload: object) => Promise<any>
  error: (code: string) => void
}
export class Speech {
  private track?: MediaStreamTrack
  private reader?: ReadableStreamDefaultReader<Frame>
  private split = new Segmenter()
  private queue: Chunk[] = []
  private history: Cue[] = []
  private previous: string[] = []
  private busy = false
  private closed = false
  private pending = ''
  private shown?: { original: string; zh: string; until: number }
  private framesAt = 0
  private startedAt = 0
  private pausedAt = 0
  count = 0
  constructor(
    private video: HTMLVideoElement,
    private hooks: Hooks,
    private lang: string,
  ) {}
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
      const stream = (this.video as HTMLVideoElement & { captureStream(): MediaStream }).captureStream()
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
          if (this.reader !== reader || !this.active() || this.video.paused || this.video.readyState < 2)
            continue
          this.framesAt = performance.now()
          const planes = Array.from({ length: Math.min(2, value.numberOfChannels) }, (_, planeIndex) => {
            const channel = new Float32Array(value.numberOfFrames)
            value.copyTo(channel, { planeIndex, format: 'f32-planar' })
            return channel
          })
          this.enqueue(this.split.push(mono16(planes, value.sampleRate)))
        } finally {
          value.close()
        }
      }
      if (this.reader === reader && this.active() && !this.video.ended) throw Error()
    } catch {
      if (this.active() && !this.video.ended) this.hooks.error('audio')
    }
  }
  private enqueue(pcm?: Int16Array) {
    if (!pcm || !this.active()) return
    const seconds = pcm.length / sampleRate
    this.queue.push({ pcm, seconds, created: performance.now(), end: this.video.currentTime })
    // Avoid unbounded audio backlog when a connection slows down.
    if (this.queue.length > 3) this.queue.shift()
    void this.pump()
  }
  private async pump() {
    if (this.busy || !this.active()) return
    this.busy = true
    try {
      while (this.queue.length && this.active()) {
        const { pcm, seconds, end, created } = this.queue.shift()!
        if (performance.now() - created > 12000) continue
        const response = await this.hooks.request({ type: 'recognize', pcm: encodePCM(pcm) })
        if (!this.active()) return
        if (response.error) return this.hooks.error(response.error)
        const text: string = response.text
        if (!text) continue
        this.pending = text
        const cue = { text, start: Math.max(0, end - seconds * this.video.playbackRate), end }
        if (this.history.length && cue.start - this.history.at(-1)!.end > 5) {
          this.history = []
          this.previous = []
        }
        const batch = rangeBatch(
          [...this.history, cue],
          this.history.length,
          this.history.length + 1,
          this.lang || 'auto',
        )
        const result = await this.hooks.request({
          type: 'translate',
          track: 'audio',
          batch,
          previous: this.previous,
        })
        if (!this.active()) return
        if (result.error) return this.hooks.error(result.error)
        const zh = result.groups[0].zh
        this.history = [...this.history, cue].slice(-2)
        this.previous = [...this.previous, zh].slice(-2)
        this.pending = ''
        this.count++
        this.shown = { original: text, zh, until: performance.now() + Math.max(2500, seconds * 1000) }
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
        this.enqueue(this.split.flush())
        this.release()
      }
    } else if (!v.paused && v.readyState >= 2) {
      this.pausedAt = 0
      if (!this.track) void this.listen()
      else if (performance.now() - (this.framesAt || this.startedAt) > 9000) this.hooks.error('audio')
    } else {
      this.startedAt = this.framesAt = performance.now()
      if (!this.pausedAt) this.pausedAt = this.framesAt
      if (v.paused && this.reader && this.framesAt - this.pausedAt > 500) {
        this.enqueue(this.split.flush())
        this.release()
      }
    }
    if (this.shown && (!v.paused || v.ended) && this.shown.until <= performance.now())
      this.shown = undefined
    return { original: this.shown?.original || this.pending, zh: this.shown?.zh || '', busy: this.busy }
  }
}
