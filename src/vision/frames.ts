import type { Line, Photo } from './review'

type Sample = Photo & { scene: number; serial: number }
export function difference(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  let n = 0,
    light = 0
  for (let i = 0; i < a.length; i += 4) {
    const y = a[i] + 2 * a[i + 1] + a[i + 2]
    if (y > 60) light++
    if (Math.abs(y - b[i] - 2 * b[i + 1] - b[i + 2]) > 108) n++
  }
  return { black: light < 4, change: (n * 4) / a.length }
}
async function encode(v: HTMLVideoElement) {
  const factor = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight))
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.round(v.videoWidth * factor)),
    Math.max(1, Math.round(v.videoHeight * factor)),
  )
  canvas.getContext('2d')!.drawImage(v, 0, 0, canvas.width, canvas.height)
  for (const quality of [0.8, 0.56]) {
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality })
    if (blob.size > 300 * 1024) continue
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(blob)
    })
  }
}
export class Frames {
  private images: Sample[] = []
  private last?: Uint8ClampedArray
  private next = 0
  private callback?: number
  private generation = 0
  private serial = 0
  private busy = false
  private small?: OffscreenCanvas
  scene = 0
  error = ''
  constructor(private video: HTMLVideoElement) {}
  clear() {
    this.generation++
    this.scene++
    if (this.callback !== undefined) this.video.cancelVideoFrameCallback(this.callback)
    this.callback = undefined
    this.images = []
    this.small = this.last = undefined
    this.error = ''
    this.next = 0
  }
  sample(allowed: () => boolean) {
    const v = this.video
    if (
      this.error ||
      this.busy ||
      this.callback !== undefined ||
      performance.now() < this.next ||
      v.paused ||
      v.ended ||
      !v.videoWidth ||
      v.readyState < 2
    )
      return
    if (v.mediaKeys || v.srcObject || !v.requestVideoFrameCallback) {
      this.error = '当前视频不支持读取画面'
      return
    }
    const gen = this.generation
    this.callback = v.requestVideoFrameCallback((_, meta) => {
      this.callback = undefined
      if (
        gen !== this.generation ||
        !allowed() ||
        v.paused ||
        v.ended ||
        v.mediaKeys ||
        v.srcObject
      )
        return
      this.next = performance.now() + 480
      this.busy = true
      void this.capture(meta.mediaTime, gen, allowed)
        .catch(() => {
          if (gen === this.generation) {
            this.clear()
            this.error = '浏览器限制画面读取，继续普通字幕'
          }
        })
        .finally(() => {
          this.busy = false
        })
    })
  }
  private async capture(time: number, gen: number, allowed: () => boolean) {
    const canvas = (this.small ??= new OffscreenCanvas(96, 54))
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    ctx.drawImage(this.video, 0, 0, 96, 54)
    const pixels = ctx.getImageData(0, 0, 96, 54).data
    const { black, change } = difference(pixels, this.last ?? pixels)
    if (black) {
      if (this.last) this.scene++
      this.last = undefined
      return
    }
    const last = this.images.at(-1)
    if (last && this.last && change < 0.002) {
      // Keep a timestamp for static slides without encoding another JPEG.
      this.images = [...this.images.slice(-19), { ...last, time }]
      return
    }
    if (!this.last || change > 0.58) this.scene++
    this.last = pixels
    const url = await encode(this.video)
    if (!url || gen !== this.generation || !allowed()) {
      if (gen === this.generation) this.last = undefined
      return
    }
    this.images = [
      ...this.images.slice(-19),
      { time, url, scene: this.scene, serial: ++this.serial },
    ]
  }
  pick(line: Line) {
    const frames = this.images.filter(
      (f) =>
        f.time >= line.start - 2 &&
        f.time < line.end &&
        (line.until !== undefined || this.scene === f.scene),
    )
    const end = frames.at(-1)
    if (!end || (line.until === undefined && this.video.currentTime - end.time > 2)) return
    const before = frames.findLast(
      (f) =>
        f.scene === end.scene &&
        f.serial !== end.serial &&
        end.time - f.time >= 0.45 &&
        end.time - f.time <= 2,
    )
    return { end, before }
  }
}
