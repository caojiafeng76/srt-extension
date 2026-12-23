// Existing captions share one startup key. Audio can wait once per segment.
export class SubtitleWait {
  private used?: string
  private onRelease?: () => void
  private timer?: ReturnType<typeof setTimeout>
  private src = ''
  get holding() {
    return this.timer !== undefined
  }
  constructor(
    private video: HTMLVideoElement,
    private valid: () => boolean,
    private notice: (text: string) => void,
  ) {
    video.addEventListener('play', this.override)
  }
  private override = () => {
    if (this.holding) this.finish(false)
  }
  begin(key = 'startup', onRelease?: () => void) {
    const v = this.video
    if (this.used === key || this.holding || v.paused || v.ended || v.seeking || !this.valid())
      return false
    this.used = key
    this.src = v.currentSrc
    v.pause()
    if (!v.paused) return false
    this.onRelease = onRelease
    this.timer = setTimeout(() => this.finish(), 6000)
    this.notice('正在准备字幕，最多等 6 秒。点击播放可跳过')
    return true
  }
  reading() {
    if (this.holding) this.notice('')
  }
  finish(resume = true) {
    if (!this.holding) return
    clearTimeout(this.timer)
    this.timer = undefined
    const release = this.onRelease
    this.onRelease = undefined
    release?.()
    this.notice('')
    const v = this.video
    if (resume && this.valid() && v.currentSrc === this.src && v.paused && !v.ended)
      void v.play().catch(() => this.notice('请点击播放继续观看'))
  }
  reset() {
    this.finish()
    this.used = undefined
  }
  dispose() {
    this.finish()
    this.video.removeEventListener('play', this.override)
  }
}
