export const sampleRate = 16000
// A buffered media block can contain several recognition requests.
export const maxBufferSeconds = 30
export const maxSegmentSeconds = 6
const maxSamples = sampleRate * maxSegmentSeconds
// Mono 16-bit PCM encoded as base64.
export const encodedAudioLimit = 4 * Math.ceil((maxSamples * 2) / 3)

// Downmix and resample each short decoded frame, independent of the speaker output volume.
export function mono16(planes: Float32Array[], hz: number) {
  const input = planes[0].length
  const count = Math.round((input * sampleRate) / hz)
  const out = new Int16Array(count)
  for (let i = 0; i < count; i++) {
    const from = Math.floor((i * input) / count)
    const to = Math.max(from + 1, Math.floor(((i + 1) * input) / count))
    let sum = 0
    for (const channel of planes) for (let j = from; j < to; j++) sum += channel[j]
    out[i] = Math.round(Math.min(1, Math.max(-1, sum / (planes.length * (to - from)))) * 32767)
  }
  return out
}

function hasVoice(frame: Int16Array) {
  let energy = 0
  for (const sample of frame) energy += sample * sample
  return energy > frame.length * 100 * 100
}

// A short pause inside a request can anchor a sentence without another API call.
// Ignore lead-in and trailing silence. Return sample positions, not wall time.
export function speechResumptions(pcm: Int16Array) {
  const step = sampleRate / 100
  const starts: number[] = []
  let lastVoice = -1
  for (let at = 0; at < pcm.length; at += step) {
    if (!hasVoice(pcm.subarray(at, at + step))) continue
    if (lastVoice >= 0 && at - lastVoice >= sampleRate * 0.12) starts.push(at)
    lastVoice = at + step
  }
  return starts
}

// Keep a short lead-in so low-energy consonants are not clipped. Bound audio held in memory.
export class Segmenter {
  private pcm = new Int16Array(maxSamples)
  private continuation = false
  private used = 0
  private speech = 0
  private quiet = 0
  private lead = new Int16Array(0)
  get voiced() {
    return this.speech > 0
  }
  // A full buffer can end in the middle of a word. Let the player
  // distinguish that boundary from a detected pause.
  push(
    frame: Int16Array,
  ): { pcm: Int16Array; reason: 'limit' | 'silence'; remainder: number } | undefined {
    const voiced = hasVoice(frame)
    if (!this.used && !voiced) {
      this.continuation = false
      const buffer = new Int16Array(this.lead.length + frame.length)
      buffer.set(this.lead)
      buffer.set(frame, this.lead.length)
      this.lead = buffer.slice(-2400)
      return
    }
    if (!this.used) {
      this.pcm.set(this.lead)
      this.used = this.lead.length
      this.lead = new Int16Array(0)
    }
    const n = Math.min(maxSamples - this.used, frame.length)
    this.pcm.set(frame.subarray(0, n), this.used)
    this.used += n
    if (voiced) {
      this.speech += n
      this.quiet = 0
    } else this.quiet += n
    if (this.used === maxSamples) {
      // A word split by the cap may finish in a fragment shorter than the noise gate.
      const part = this.flush()
      this.continuation = voiced
      if (n < frame.length) this.push(frame.subarray(n))
      if (part) return { pcm: part, reason: 'limit', remainder: frame.length - n }
      return
    }
    const pause = this.used >= sampleRate * 2.4 ? 0.2 : 0.65
    if (this.quiet >= sampleRate * pause) {
      const part = this.flush()
      if (part) return { pcm: part, reason: 'silence', remainder: 0 }
    }
  }
  flush() {
    const minSpeech = this.continuation ? 1 : sampleRate * 0.16
    const part =
      this.speech >= minSpeech && this.used >= 160 ? this.pcm.slice(0, this.used) : undefined
    this.continuation = false
    this.pcm.fill(0, 0, this.used)
    this.speech = this.quiet = this.used = 0
    this.lead = new Int16Array(0)
    return part
  }
}

export function encodePCM(pcm: Int16Array) {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  let raw = ''
  for (let i = 0; i < bytes.length; i += 8192)
    raw += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(raw)
}

export function wave(encoded: string) {
  if (typeof encoded !== 'string' || !encoded.length || encoded.length > encodedAudioLimit)
    throw Error('audio')
  const raw = atob(encoded)
  if (raw.length % 2 || raw.length < 320 || raw.length > maxSamples * 2) throw Error('audio')
  const bytes = new Uint8Array(44 + raw.length)
  const header = new DataView(bytes.buffer)
  const tag = (offset: number, text: string) => bytes.set(new TextEncoder().encode(text), offset)
  tag(0, 'RIFF')
  header.setUint32(4, 36 + raw.length, true)
  tag(8, 'WAVEfmt ')
  header.setUint32(16, 16, true)
  header.setUint16(20, 1, true)
  header.setUint16(22, 1, true)
  header.setUint32(24, sampleRate, true)
  header.setUint32(28, sampleRate * 2, true)
  header.setUint16(32, 2, true)
  header.setUint16(34, 16, true)
  tag(36, 'data')
  header.setUint32(40, raw.length, true)
  for (let i = 0; i < raw.length; i++) bytes[44 + i] = raw.charCodeAt(i)
  return new Blob([bytes], { type: 'audio/wav' })
}
