export const sampleRate = 16000
const maxSamples = sampleRate * 6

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

// Keep a short lead-in so low-energy consonants are not clipped. Bound audio held in memory.
export class Segmenter {
  private pcm = new Int16Array(maxSamples)
  private used = 0
  private speech = 0
  private quiet = 0
  private lead = new Int16Array(0)
  get voiced() {
    return this.speech > 0
  }
  // A full buffer can end in the middle of a word. Only a detected gap
  // after speech is a safe opportunity to pause playback.
  push(frame: Int16Array): { pcm: Int16Array; reason: 'limit' | 'silence' } | undefined {
    let energy = 0
    for (const sample of frame) energy += sample * sample
    const voiced = energy > frame.length * 100 * 100
    if (!this.used && !voiced) {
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
      const part = this.flush()
      if (n < frame.length) this.push(frame.subarray(n))
      if (part) return { pcm: part, reason: 'limit' }
      return
    }
    const pause = this.used >= sampleRate * 2.4 ? 0.28 : 0.65
    if (this.quiet >= sampleRate * pause) {
      const part = this.flush()
      if (part) return { pcm: part, reason: 'silence' }
    }
  }
  flush() {
    const part = this.speech >= sampleRate * 0.16 ? this.pcm.slice(0, this.used) : undefined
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
  if (typeof encoded !== 'string' || !encoded.length || encoded.length > (maxSamples * 8) / 3)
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
