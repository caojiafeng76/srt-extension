import { hour } from './budget'
import { Frames } from './frames'
import { active, type Analysis, type Evidence, type Line, type Revision } from './review'
export interface Target extends Line {
  key: object
}
type Request = (msg: object) => Promise<any>

// Revisions are display-only. Never mutate Groups, ASR history or text caches.
export class Overlay {
  private pending = new WeakMap<object, { scene: number; change: Revision }>()
  private shown = new WeakMap<object, Revision>()
  offer(key: object, change: Revision, scene: number) {
    if (!this.shown.has(key)) this.pending.set(key, { scene, change })
  }
  render(line: Target, scene: number, valid: boolean) {
    const fixed = this.shown.get(line.key)
    if (fixed) return fixed
    const entry = this.pending.get(line.key)
    if (entry && valid && entry.scene === scene) {
      this.shown.set(line.key, entry.change)
      this.pending.delete(line.key)
      return entry.change
    }
    return line
  }
  clear() {
    this.pending = new WeakMap()
    this.shown = new WeakMap()
  }
}
export class Vision {
  instance = crypto.randomUUID()
  private frames: Frames
  private overlay = new Overlay()
  private grant = ''
  scope = ''
  status = ''
  private version = 0
  private token = ''
  private next = 0
  private lastFrame = 0
  private lastKey?: object
  private reviewScene = -1
  private prior?: Evidence & { time: number; sceneId: number }
  private current?: Target
  private targets: Target[] = []
  private capturing = false
  private displayed?: { key: object; change: Revision }
  private exhaustedUntil = 0
  private limit = 360
  constructor(
    private video: HTMLVideoElement,
    private id: string,
    private send: Request,
    private allowed: () => boolean,
  ) {
    this.frames = new Frames(video)
  }
  info() {
    const protectedSource = this.video.mediaKeys || this.video.srcObject
    return {
      instance: this.instance,
      scope: this.scope,
      visionStatus: protectedSource ? '当前视频不支持读取画面' : this.frames.error || this.status,
    }
  }
  changeSource() {
    // A different audio track requires a fresh one-video grant.
    this.instance = crypto.randomUUID()
    void this.configure()
  }
  async configure() {
    const version = ++this.version
    this.reset(true)
    this.scope = this.grant = ''
    const state = await this.send({ type: 'visionState', id: this.id, instance: this.instance })
    if (version !== this.version || !state.grant) return
    this.grant = state.grant
    this.scope = state.scope
    this.limit = state.limit
    this.exhaustedUntil = state.resumeAt || 0
  }
  reset(preserve = false) {
    if (!preserve) this.displayed = undefined
    if (this.token) void this.send({ type: 'stopVision', token: this.token })
    this.token = ''
    this.prior = this.current = this.lastKey = undefined
    this.targets = []
    this.frames.clear()
    this.overlay.clear()
    this.next = this.lastFrame = 0
    this.status = ''
    this.capturing = false
  }
  suspend() {
    if (this.capturing || this.current || this.token) this.reset()
  }
  close() {
    this.version++
    this.reset()
    this.grant = this.scope = ''
  }
  canSend(token: string) {
    if (!this.grant || !this.allowed() || !token || token !== this.token || !this.current)
      return false
    if (this.reviewScene !== this.frames.scene) return false
    return this.targets.some((l) => l.key === this.current!.key) && this.valid(this.current)
  }
  private valid(line: Line) {
    return active(line, this.video.currentTime, performance.now())
  }
  tick(track: string, line?: Target, following?: () => Target[]) {
    if (this.displayed?.key !== line?.key) this.displayed = undefined
    const priorDisplay = this.displayed?.change
    if (!this.grant || Date.now() < this.exhaustedUntil) return priorDisplay ?? line
    if (!this.allowed()) {
      if (this.capturing) this.reset(true)
      return priorDisplay ?? line
    }
    this.capturing = true
    this.frames.sample(() => !!this.grant && this.allowed())
    this.current = line
    if (this.token && (!line || !this.canSend(this.token))) {
      void this.send({ type: 'stopVision', token: this.token })
      this.token = ''
      this.targets = []
      this.status = '等待匹配画面'
    }
    if (priorDisplay) return priorDisplay
    if (!line || !this.valid(line)) return line
    const fixed = this.overlay.render(line, this.frames.scene, !!line.zh)
    if ('index' in fixed) {
      this.displayed = { key: line.key, change: fixed }
      return fixed
    }
    if (this.token || performance.now() < this.next || this.frames.error) return fixed
    const choice = this.frames.pick(line)
    if (!choice) return fixed
    const { end, before } = choice
    const points =
      /\b(this|that|there|these|those|here|it|click|select|enable|open)\b|[这那此]|これ|それ|ここ/iu.test(
        line.original,
      )
    if (end.serial === this.lastFrame && (!points || line.key === this.lastKey)) return fixed
    if (this.video.paused && line.until === undefined) return fixed
    const pair = before && before.serial !== this.lastFrame
    const photos = (pair ? [before, end] : [end]).map(({ time, url }) => ({ time, url }))
    const targets = [line, ...(following?.() ?? [])]
      .filter((l) => l.start <= line.end + 3)
      .slice(0, 3)
    const prior = this.prior
    const evidence =
      prior && end.time >= prior.time && end.time - prior.time < 30
        ? { scene: prior.sceneId === end.scene ? prior.scene : '', terms: prior.terms }
        : undefined
    const input = {
      lines: targets.map(({ start, end, original, zh }) => ({ start, end, original, zh })),
      speech: track === 'audio',
      photos,
      prior: evidence,
    }
    this.lastFrame = end.serial
    this.lastKey = line.key
    const token = (this.token = crypto.randomUUID())
    this.targets = targets
    const scene = (this.reviewScene = this.frames.scene)
    this.status = '正在分析画面'
    // Allow a short burst for screen changes, then pace analysis by the selected budget.
    this.next = performance.now() + (hour / this.limit) * photos.length * (points ? 0.45 : 0.85)
    void this.send({
      type: 'vision',
      id: this.id,
      track,
      input,
      token,
      instance: this.instance,
      grant: this.grant,
    })
      .then((reply) => {
        if (token !== this.token) return
        if (reply.error) {
          if (reply.error === 'stale') {
            this.status = '等待匹配画面'
            this.next = performance.now() + 1200
            return
          }
          if (reply.error === 'budget') void this.configure()
          this.status =
            reply.error === 'budget'
              ? '已达图片上限，稍后自动恢复'
              : '画面分析暂不可用，普通字幕继续'
          this.next = performance.now() + (reply.error === 'budget' ? 15000 : 30000)
          this.lastFrame = 0
          return
        }
        this.status = '等待匹配画面'
        const data: Analysis = reply.data
        if (!data || !this.canSend(token) || this.frames.scene !== scene) return
        this.prior = { scene: data.scene, terms: data.terms, time: end.time, sceneId: end.scene }
        for (const change of data.revisions) {
          const target = targets[change.index]
          if (!target || (target.until === undefined && target.end <= this.video.currentTime))
            continue
          if (target.key === this.current?.key && !this.valid(target)) continue
          this.overlay.offer(target.key, change, scene)
        }
        this.status = '已分析当前画面'
      })
      .finally(() => {
        if (token === this.token) {
          this.token = ''
          this.targets = []
        }
      })
    return fixed
  }
}
