// The APIs return a complete reply, so measure completed steps for the current
// segment, not elapsed time. Captions use track selection, reading and translation.
// Speech uses capture, recognition and (unless original-only) translation.
export const waitStages = {
  source: { label: '正在检查字幕', done: 0, total: 3 },
  captions: { label: '正在读取字幕', done: 1, total: 3 },
  audio: { label: '正在读取音频', done: 0, total: 3 },
  recognize: { label: '正在识别语音', done: 1, total: 3 },
  original: { label: '正在识别原文', done: 1, total: 2 },
  translate: { label: '正在翻译字幕', done: 2, total: 3 },
  review: { label: '正在校对字幕', done: 3, total: 4 },
  retry: { label: '等待自动重试', done: 2, total: 3 },
  ready: { label: '字幕已就绪', done: 1, total: 1 },
}
export type WaitStage = keyof typeof waitStages

// Each key can pause once, including when the user overrides the wait.
export class SubtitleWait {
  private used?: string
  private opening = false
  private onRelease?: () => void
  private stage?: WaitStage
  private src = ''
  get holding() {
    return this.stage !== undefined
  }
  constructor(
    private video: HTMLVideoElement,
    private valid: () => boolean,
    private notice: (text: string) => void,
    private report?: (stage?: WaitStage) => void,
    private userPlay?: () => boolean,
  ) {
    video.addEventListener('play', this.override)
  }
  private override = () => {
    if (!this.holding || this.video.paused) return
    if (this.opening && this.userPlay && !this.sourceChanged && this.valid() && !this.userPlay()) {
      // A site-initiated autoplay retry does not skip the startup wait.
      this.video.pause()
      return
    }
    this.finish(false)
  }
  bindStartup(key: string) {
    // A restored position can change the first batch while the video is held.
    if (this.used === 'startup' || this.holding) this.used = key
  }
  begin(key = 'startup', stage: WaitStage = 'captions', onRelease?: () => void) {
    const v = this.video
    if (this.used === key || this.holding || v.paused || v.ended || v.seeking || !this.valid())
      return false
    v.pause()
    if (!v.paused) return false
    this.hold(key, stage, onRelease)
    return true
  }
  private hold(key: string, stage: WaitStage, onRelease?: () => void) {
    this.used = key
    this.opening = key === 'startup'
    this.src = this.video.currentSrc
    this.onRelease = onRelease
    this.stage = stage
    this.report?.(stage)
  }
  get sourceChanged() {
    return this.holding && this.video.currentSrc !== this.src
  }
  // A part change may reuse a video paused by the previous playback. Transfer
  // that pause without calling play() or taking ownership of a manual pause.
  inherit(previous: SubtitleWait) {
    if (
      !previous.holding ||
      previous.video !== this.video ||
      previous.sourceChanged ||
      !this.video.paused ||
      this.video.ended ||
      !this.valid()
    )
      return false
    previous.finish(false)
    this.hold('startup', 'source')
    return true
  }
  progress(stage: WaitStage) {
    if (!this.holding || this.stage === stage) return
    this.stage = stage
    this.report?.(stage)
  }
  reading() {
    this.progress('ready')
  }
  finish(resume = true) {
    if (!this.holding) return
    this.opening = false
    this.stage = undefined
    const release = this.onRelease
    this.onRelease = undefined
    release?.()
    this.report?.()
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
