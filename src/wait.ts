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
}
export type WaitStage = keyof typeof waitStages

export const waitLimit = 5000
type Release = 'ready' | 'timeout' | 'skip'

// Each key can pause once, including when the user overrides the wait.
export class SubtitleWait {
  private used?: string
  private opening = false
  private onRelease?: (reason: Release) => void
  private timer?: ReturnType<typeof setTimeout>
  private deadline = 0
  private released = new Set<string>()
  private skipped = false
  timedOut = false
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
    this.finish(false, 'skip')
  }
  bindStartup(key: string) {
    // A restored position can change the first batch while the video is held.
    if (this.used === 'startup' || this.holding) {
      this.used = key
      this.released.add(key)
    }
  }
  begin(key = 'startup', stage: WaitStage = 'captions', onRelease?: (reason: Release) => void) {
    const v = this.video
    if (this.released.has(key) || this.holding || v.paused || v.ended || v.seeking || !this.valid())
      return false
    v.pause()
    if (!v.paused) return false
    this.hold(key, stage, onRelease)
    return true
  }
  private hold(
    key: string,
    stage: WaitStage,
    onRelease?: (reason: Release) => void,
    deadline = performance.now() + waitLimit,
  ) {
    this.released.add(key)
    this.skipped = false
    this.timedOut = false
    this.deadline = deadline
    const timer = setTimeout(
      () => {
        if (this.timer === timer) this.finish(true, 'timeout')
      },
      Math.max(0, Math.ceil(deadline - performance.now())),
    )
    this.timer = timer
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
    previous.finish(false, 'skip')
    this.hold('startup', 'source', undefined, previous.deadline)
    return true
  }
  progress(stage: WaitStage) {
    if (!this.holding || this.stage === stage) return
    this.stage = stage
    this.report?.(stage)
  }
  bypassed(key: string) {
    return (this.timedOut || this.skipped) && this.used === key
  }
  expired(key: string) {
    return this.timedOut && this.used === key
  }
  expire() {
    if (this.holding && performance.now() >= this.deadline) this.finish(true, 'timeout')
  }
  finish(resume = true, reason: Release = 'ready') {
    if (!this.holding) return
    clearTimeout(this.timer)
    this.timer = undefined
    this.skipped = reason === 'skip'
    this.timedOut = reason === 'timeout'
    this.opening = false
    this.stage = undefined
    const release = this.onRelease
    this.onRelease = undefined
    release?.(reason)
    this.report?.()
    const v = this.video
    if (resume && this.valid() && v.currentSrc === this.src && v.paused && !v.ended)
      void v.play().catch(() => this.notice('请点击播放继续观看'))
  }
  reset() {
    this.finish(true, 'skip')
    this.released.clear()
    this.timedOut = false
    this.used = undefined
  }
  dispose() {
    this.finish()
    this.video.removeEventListener('play', this.override)
  }
}
