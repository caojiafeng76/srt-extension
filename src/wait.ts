// Only the pause we initiated may be released. A manual play immediately
// overrides the hold for this startup/seek, even if the network is still busy.
export class SubtitleWait {
  private used = false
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
  begin() {
    const v = this.video
    if (this.used || v.paused || v.ended || v.seeking || !this.valid()) return
    this.used = true
    this.src = v.currentSrc
    v.pause()
    if (!v.paused) return
    this.timer = setTimeout(() => this.finish(), 6000)
    this.notice('正在准备字幕，最多等 6 秒。点击播放可跳过')
  }
  finish(resume = true) {
    if (!this.holding) return
    clearTimeout(this.timer)
    this.timer = undefined
    this.notice('')
    const v = this.video
    if (resume && this.valid() && v.currentSrc === this.src && v.paused && !v.ended)
      void v.play().catch(() => this.notice('请点击播放继续观看'))
  }
  reset() {
    this.finish()
    this.used = false
  }
  dispose() {
    this.finish()
    this.video.removeEventListener('play', this.override)
  }
}
