import {
  choose,
  clean,
  parseJson3,
  errors,
  isChinese,
  joinText,
  locate,
  deferTail,
  type Track,
  type Cue,
  type Mode,
  type Group,
  type Batch,
} from './core'
import { AudioTimeline, restore, lifetime, type CachedLine, type StoredLine } from './cache'
import { VideoContext } from './context'
import { display } from './display'
import { defaultFonts, type Fonts } from './fonts'
import { Speech, type Hooks } from './speech'
import { Ahead } from './ahead'
import { Vision, type Target } from './vision/player'
import { SubtitleWait } from './wait'

interface Pref {
  context: boolean
  contextMinutes: number
  notified: boolean
  model: string
  provider: string
  revision: string
  permitted: boolean
  auto: boolean
  mode: Mode
  keySet: boolean
  asr: boolean
  sync: boolean
  fonts: Fonts
}
async function send(message: object) {
  try {
    return await chrome.runtime.sendMessage({
      ...message,
      contextEnabled: pref.context,
      model: pref.model,
      provider: pref.provider,
      revision: pref.revision,
    })
  } catch {
    return { error: 'read' }
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
let pref: Pref = {
  context: true,
  contextMinutes: 3,
  notified: false,
  model: '',
  auto: false,
  provider: 'deepseek',
  revision: '',
  permitted: true,
  mode: 'zh',
  keySet: false,
  fonts: defaultFonts,
  asr: true,
  sync: true,
}
function bufferSetting(enabled = pref.auto) {
  window.dispatchEvent(
    new CustomEvent('sm-ahead-setting', {
      detail: enabled && pref.keySet && pref.asr && pref.sync,
    }),
  )
}
let current: Playback | undefined
let loaded = false
function watchId() {
  const u = new URL(location.href)
  return u.pathname === '/watch' ? u.searchParams.get('v') || '' : ''
}

class Playback {
  ui: ReturnType<typeof display>
  enabled = pref.auto
  tracks: Track[] = []
  selected = ''
  source = ''
  status = 'idle'
  token = crypto.randomUUID()
  loading = false
  started = false
  cues: Cue[] = []
  batches: Batch[] = []
  owner: number[] = []
  results = new Map<number, Group>()
  failed = new Set<number>()
  pending = -1
  fill = true
  backoff = 0
  retries = 0
  disposed = false
  notice = false
  vision: Vision
  private cacheSource = ''
  private expires = Infinity
  private audio?: AudioTimeline
  private blocked = ''
  private cacheFailed = false
  private audioTrack = ''
  private nextAudioCheck = Infinity
  private async checkAudioTrack() {
    const token = this.token
    this.nextAudioCheck = Infinity
    const meta = await send({ type: 'source', id: this.id })
    if (!this.valid || token !== this.token) return
    if (!meta.error && (meta.tracks?.length || this.audioTrack !== meta.audioSource)) {
      this.reset()
      return
    }
    this.nextAudioCheck = performance.now() + 1000
  }
  private title = ''
  private async cached(source: string) {
    if (!source) return []
    const data = await send({ type: 'cacheRead', id: this.id, source })
    if (data.error) this.cacheFailed = true
    return (data.lines ?? []) as StoredLine[]
  }
  private remember(lines: CachedLine[], started: number) {
    if (!this.cacheSource || !lines.length) return
    this.expires = Math.min(this.expires, Date.now() + lifetime)
    void send({ type: 'cacheWrite', id: this.id, source: this.cacheSource, lines, started }).then(
      (reply) => {
        if (reply.error) this.cacheFailed = true
      },
    )
  }
  private restoreSource(source: string, lines: StoredLine[]) {
    this.cacheSource = source
    for (const line of lines) this.expires = Math.min(this.expires, line.expires)
  }
  private resultEpoch = new WeakMap<Group, number>()
  private summaryToken = crypto.randomUUID()
  private context = new VideoContext(async (input) => {
    if (
      !this.valid ||
      this.ad ||
      !this.enabled ||
      !pref.context ||
      this.video.seeking ||
      (this.video.paused && !this.wait.holding) ||
      this.video.ended
    )
      return
    const answer = await send({
      type: 'summary',
      input,
      id: this.id,
      token: this.summaryToken,
      track: this.speech ? 'audio' : this.selected,
    })
    if (this.valid && !this.ad && this.enabled) return answer.data
  })

  private stopSummary() {
    void send({ type: 'stopSummary', token: this.summaryToken })
    this.summaryToken = crypto.randomUUID()
    this.context.seek()
  }

  configureContext() {
    if (this.context.enabled !== pref.context) this.stopSummary()
    this.context.configure(pref.context, pref.contextMinutes)
  }

  invalidateContext() {
    this.stopSummary()
    this.context.reset()
    this.resultEpoch = new WeakMap()
  }

  private notifyContext() {
    if (!pref.context || pref.notified) return
    this.ui.contextNotice()
    pref.notified = true
    void send({ type: 'contextNotified', id: this.id })
  }
  speech?: Speech | Ahead
  wait: SubtitleWait
  constructor(
    public id: string,
    public player: HTMLElement,
    public video: HTMLVideoElement,
  ) {
    this.vision = new Vision(
      video,
      id,
      send,
      () =>
        this.valid &&
        this.enabled &&
        pref.keySet &&
        !this.ad &&
        !video.seeking &&
        !video.ended &&
        !video.mediaKeys &&
        !video.srcObject &&
        !document.hidden &&
        video.isConnected &&
        !!(this.speech || this.cues.length),
    )
    void this.vision.configure()
    this.configureContext()
    this.ui = display(player, () => this.toggle())
    this.ui.setFonts(pref.fonts)
    this.wait = new SubtitleWait(
      video,
      () => this.valid && !this.ad && this.player.isConnected && this.video.isConnected,
      (text) => this.ui.message(text),
    )
    bufferSetting(this.enabled)
    video.addEventListener('seeking', this.seek)
    video.addEventListener('seeked', this.resume)
  }
  get audioActive() {
    return !!this.audio
  }
  get valid() {
    return !this.disposed && this.id === watchId()
  }
  get label() {
    if (this.wait.holding && this.status !== 'speaking') return 'syncing'
    if (this.enabled && (this.status === 'ready' || this.status === 'speaking')) return this.status
    return this.enabled
      ? !pref.permitted
        ? 'permission'
        : !pref.keySet
          ? 'missing'
          : this.status
      : 'off'
  }
  tell(code: string) {
    this.wait.finish()
    this.status = code
    this.ui.message(errors[code] || '字幕暂不可用')
  }
  cancel() {
    this.vision.reset()
    this.stopSummary()
    if (this.pending !== -1 || this.speech) void send({ type: 'stop', token: this.token })
    this.speech?.close()
    this.speech = undefined
    this.pending = -1
    this.token = crypto.randomUUID()
    this.fill = true
    this.retries = 0
    this.backoff = 0
  }
  seek = () => {
    this.vision.reset()
    this.wait.reset()
    if (this.audio) this.reset()
    else if (this.pending >= 0) this.cancel()
    else this.stopSummary()
    this.resultEpoch = new WeakMap()
    this.ui.render('', '', pref.mode, this.cues.length > 0 && this.enabled)
    this.fill = true
  }
  resume = () => {
    this.tick()
  }
  reset() {
    this.wait.reset()
    this.cancel()
    this.loading = false
    this.status = 'idle'
    this.started = false
    this.cues = []
    this.batches = []
    this.owner = []
    this.results.clear()
    this.audio = undefined
    this.blocked = ''
    this.cacheFailed = false
    this.audioTrack = ''
    this.nextAudioCheck = Infinity
    this.expires = Infinity
    this.cacheSource = ''
    this.failed.clear()
    this.source = ''
    this.notice = false
    this.ui.render('', '', pref.mode, false)
    this.ui.message('')
  }
  dispose() {
    this.wait.dispose()
    this.disposed = true
    this.vision.close()
    this.cancel()
    this.video.removeEventListener('seeking', this.seek)
    this.video.removeEventListener('seeked', this.resume)
    this.ui.remove()
  }
  toggle(force?: boolean) {
    this.enabled = force ?? !this.enabled
    bufferSetting(this.enabled)
    this.reset()
    if (!this.enabled) this.tell('off')
    else this.started = true
    this.tick()
  }
  get ad() {
    return (
      this.player.classList.contains('ad-showing') ||
      this.player.classList.contains('ad-interrupting')
    )
  }
  startSpeech(lang: string) {
    this.context.select('audio', this.title)
    const token = this.token
    const hooks: Hooks = {
      context: this.context,
      cached: this.audio,
      save: (line, started) => {
        if (this.valid && token === this.token) this.remember([line], started)
      },
      valid: () =>
        this.valid &&
        this.token === token &&
        this.enabled &&
        pref.asr &&
        !this.ad &&
        !this.video.seeking,
      request: (payload) => {
        if ('type' in payload && (payload.type === 'recognize' || payload.type === 'translate'))
          this.notifyContext()
        return send({ ...payload, id: this.id, token, audioTrack: this.audioTrack })
      },
      error: (code) => {
        if (this.token !== token) return
        if (code === 'recheck') return this.reset()
        this.blocked = code
        this.speech?.close()
        this.speech = undefined
        this.tell(code)
      },
    }
    if (
      pref.sync &&
      this.video.currentSrc.startsWith('blob:') &&
      !this.video.mediaKeys &&
      !this.video.srcObject
    ) {
      this.source = '语音识别（预读）'
      this.speech = new Ahead(this.video, hooks, lang, this.wait, (live) => {
        this.vision.reset()
        this.source = live ? '语音识别（实时）' : '语音识别（预读）'
        this.ui.message(live ? errors.realtime : '已恢复音频预读')
      })
    } else {
      this.source = '语音识别（实时）'
      this.speech = new Speech(this.video, hooks, lang, pref.sync ? this.wait : undefined)
    }
    if (!this.audio?.covered(this.video.currentTime)) {
      this.tell('listening')
      this.notice = true
    }
  }
  async load() {
    this.loading = true
    this.status = 'loading'
    const token = this.token
    try {
      let meta: any
      for (let i = 0; i < 6; i++) {
        meta = await send({ type: 'source', id: this.id })
        if (!this.valid || this.token !== token) return
        if (
          meta.error !== 'loading' &&
          meta.error !== 'read' &&
          (meta.error || meta.tracks?.length || (pref.asr && meta.canListen) || i >= 2)
        )
          break
        await sleep(600)
        if (!this.valid || this.token !== token) return
      }
      if (meta.error) return this.tell(meta.error === 'loading' ? 'read' : meta.error)
      this.title = meta.title || ''
      this.tracks = meta.tracks
      const auto = choose(this.tracks, meta.lang)
      if (auto === 'chinese') return this.tell(auto)
      if (auto === 'none' && pref.asr) {
        if (!meta.canListen) return this.tell('read')
        this.audioTrack = meta.audioSource
        if (meta.multipleAudio || meta.audioSource !== 'default')
          this.nextAudioCheck = performance.now() + 1000
        const source = meta.audioSource
          ? JSON.stringify([
              'audio',
              meta.audioSource,
              meta.lang,
              meta.lengthSeconds || Math.round(this.video.duration) || 0,
            ])
          : ''
        const lines = await this.cached(source)
        if (!this.valid || this.token !== token) return
        this.restoreSource(source, lines)
        this.audio = new AudioTimeline(lines)
        this.source = '语音识别'
        if (pref.keySet) this.startSpeech(meta.lang)
        return
      }
      const target = this.tracks.find((t) => t.id === (this.selected || auto))
      if (!target) return this.tell(this.selected ? 'read' : auto)
      this.selected = target.id
      if (isChinese(target.lang)) return this.tell('chinese')
      const source = JSON.stringify(['captions', target.id, target.lang, target.auto])
      const lines = await this.cached(source)
      if (!this.valid || this.token !== token) return
      if (!lines.length && !pref.keySet) {
        this.status = pref.permitted ? 'missing' : 'permission'
        return
      }
      // Preserve the cold-start hold while YouTube fetches the original track.
      if (pref.sync && !lines.length) this.wait.begin()
      const data = await send({ type: 'source', id: this.id, track: target.id })
      if (!this.valid || this.token !== token) return
      if (data.error) return this.tell(data.error)
      const cues = data.events ? parseJson3(data.events) : clean(data.cues || [])
      if (!cues.length) return this.tell('read')
      this.restoreSource(source, lines)
      this.context.select(target.id, this.title)
      this.cues = cues
      this.source = data.source
      const restored = restore(cues, target.lang, lines)
      this.results = restored.results
      this.owner = restored.owner
      this.batches = restored.batches
      this.status = this.results.has(locate(cues, this.video.currentTime)) ? 'ready' : 'waiting'
    } catch {
      if (this.valid && token === this.token) this.tell('read')
    } finally {
      if (this.token === token) this.loading = false
    }
  }
  async request(index: number) {
    const started = Date.now()
    const batch = this.batches[index]
    const token = this.token
    this.pending = index
    const first = batch.rows[0].id
    this.notifyContext()
    const epoch = this.context.epoch
    const previous = [...new Set([this.results.get(first - 2), this.results.get(first - 1)])]
      .filter((g) => g && this.resultEpoch.get(g) === epoch)
      .map((g) => g!.zh)
    const answer = await send({
      type: 'translate',
      id: this.id,
      track: this.selected,
      token,
      batch,
      previous,
      context: this.context.hints(this.cues[first].start),
    })
    if (!this.valid || token !== this.token) return
    this.pending = -1
    if (answer.error === 'stale' || epoch !== this.context.epoch) return
    const error = answer.error
    if (error) {
      if (
        ['auth', 'funds', 'missing', 'model', 'permission', 'region', 'request'].includes(error)
      ) {
        this.blocked = error
        this.backoff = Infinity
        this.tell(error)
        return
      }
      if (error === 'format' || error === 'refused') {
        this.failed.add(index)
        this.tell(error)
      } else {
        this.backoff = Date.now() + (error === 'rate' ? 12000 : 3000)
        if (++this.retries >= 3) this.backoff = Infinity
        this.tell(error === 'rate' ? 'rate' : 'network')
      }
      return
    }
    this.backoff = this.retries = 0
    const groups: Group[] = answer.groups
    const next = this.batches[index + 1]
    const carry =
      next && !this.results.has(next.rows[0].id) && !this.failed.has(index + 1)
        ? deferTail(this.cues, groups, batch, next, locate(this.cues, this.video.currentTime))
        : undefined
    if (carry) {
      this.batches[index] = carry.left
      this.batches[index + 1] = carry.right
      groups.pop()
      this.owner.fill(index + 1, carry.last.first, carry.last.last + 1)
    }
    for (const g of groups) {
      this.resultEpoch.set(g, epoch)
      for (let k = g.first; k <= g.last; k++) this.results.set(k, g)
    }
    this.remember(
      groups.map((g) => {
        const { start, end, original, zh } = this.caption(g)
        return { start, end, text: original, zh, cues: this.cues.slice(g.first, g.last + 1) }
      }),
      started,
    )
    const last = groups.at(-1)?.last
    if (
      last !== undefined &&
      !this.ad &&
      !this.video.seeking &&
      (!this.video.paused || this.wait.holding)
    ) {
      this.context.record({
        start: this.cues[first].start,
        end: this.cues[last].end,
        text: this.cues
          .slice(first, last + 1)
          .map((c) => c.text)
          .join(' '),
        zh: groups.map((g) => g.zh).join(' '),
      })
    }
    this.status = 'ready'
  }
  pump(i: number, time: number) {
    if (
      i >= this.cues.length ||
      this.pending !== -1 ||
      Date.now() < this.backoff ||
      (this.video.paused && !this.wait.holding) ||
      this.video.ended
    )
      return
    let j = this.owner[i]
    while (
      j < this.batches.length &&
      (this.failed.has(j) || this.results.has(this.batches[j].rows[0].id))
    )
      j++
    if (j === this.batches.length) return
    const ahead = this.cues[this.batches[j].rows[0].id].start - time
    if (ahead <= 20) this.fill = true
    if (ahead > 60) this.fill = false
    if (this.fill) void this.request(j)
  }
  private caption(group: Group): Target {
    return {
      key: group,
      start: this.cues[group.first].start,
      end: this.cues[group.last].end,
      zh: group.zh,
      original: this.cues
        .slice(group.first, group.last + 1)
        .reduce((a, c) => joinText(a, c.text), ''),
    }
  }
  tick() {
    if (!this.valid) return
    const { player, video } = this
    const ad = this.ad
    this.ui.mount(
      this.enabled,
      errors[this.label] || '',
      !player.classList.contains('ytp-autohide'),
    )
    if (!this.enabled) return
    if (Date.now() >= this.expires) this.reset()
    if (ad || video.seeking || video.ended) this.vision.tick('')
    if (ad || video.seeking || (video.ended && !this.speech)) {
      if (ad || video.ended) this.wait.finish(false)
      if (this.audio) this.reset()
      this.ui.render('', '', pref.mode, false)
      return
    }
    if (!video.paused && video.readyState >= 2) this.started = true
    if (!this.started) return
    if (this.audio) {
      if (!video.paused && performance.now() >= this.nextAudioCheck) void this.checkAudioTrack()
      const time = video.currentTime
      const line = this.speech?.tick()
      if (!this.audio) return
      const hit = this.audio.at(time)
      if (hit || this.audio.covered(time) || !line) {
        this.vision.suspend()
        this.status = hit ? 'speaking' : this.blocked || 'listening'
        if (hit && this.notice) {
          this.ui.message('')
          this.notice = false
        }
        this.ui.render(hit?.text ?? '', hit?.zh ?? '', pref.mode, !!hit)
        return
      }
      if (!this.speech) return
      this.status = line.zh ? 'speaking' : line.busy ? 'recognizing' : 'listening'
      if (line.zh && this.notice) {
        this.ui.message('')
        this.notice = false
      }
      const target = line.target
      const reviewed = this.vision.tick(
        'audio',
        target
          ? {
              key: target,
              start: target.start,
              end: target.end,
              until: 'until' in target ? target.until : undefined,
              original: 'original' in target ? target.original : line.original,
              zh: line.zh,
            }
          : undefined,
      )
      const shown = line.zh && reviewed ? reviewed : line
      this.ui.render(shown.original, shown.zh, pref.mode, !!line.original)
      return
    }
    if (!this.cues.length) {
      if (!this.loading && this.status === 'idle') void this.load()
      return
    }
    const time = video.currentTime
    const i = locate(this.cues, time)
    if (pref.keySet) this.pump(i, time)
    const c = this.cues[i],
      group = this.results.get(i)
    const waiting =
      c && !group && !this.failed.has(this.owner[i]) && this.pending >= 0 && c.start <= time + 6
    if (!pref.keySet && !group) {
      this.status = pref.permitted ? 'missing' : 'permission'
      this.ui.render('', '', pref.mode, false)
      return
    }
    if (waiting && pref.sync) this.wait.begin()
    else this.wait.finish()
    if (!c || (c.start > time && (!group || this.cues[group.first].start > time))) {
      if (this.results.size && (!group || !this.resultEpoch.has(group))) this.vision.suspend()
      else this.vision.tick(this.selected)
      this.ui.render('', '', pref.mode, true)
      return
    }
    if (group) {
      if (this.notice) this.ui.message('')
      this.notice = false
      const line = this.caption(group)
      if (!this.resultEpoch.has(group)) {
        this.vision.suspend()
        this.status = 'ready'
        this.ui.render(line.original, line.zh, pref.mode, true)
        return
      }
      const shown =
        this.vision.tick(this.selected, line, () => {
          const next = this.results.get(group.last + 1)
          if (!next || !this.resultEpoch.has(next) || this.cues[next.first].start - line.end > 1.2)
            return []
          return [this.caption(next)]
        }) ?? line
      this.ui.render(shown.original, shown.zh, pref.mode, true)
    } else {
      if (this.blocked) this.status = this.blocked
      this.vision.tick(this.selected)
      this.ui.render(c.text, '', pref.mode, true)
      if (
        pref.keySet &&
        pref.mode === 'only' &&
        !this.notice &&
        !this.failed.has(this.owner[i]) &&
        this.backoff === 0
      ) {
        this.notice = true
        this.ui.message('翻译中…')
      }
    }
  }
  info() {
    return {
      id: this.id,
      status: this.label,
      ...this.vision.info(),
      tracks: this.tracks,
      selected: this.selected,
      source: this.source,
      cacheFailed: this.cacheFailed,
      count: this.audio ? this.audio.lines.length + (this.speech?.count ?? 0) : this.cues.length,
      enabled: this.enabled,
    }
  }
}

function cycle() {
  if (!chrome.runtime?.id) {
    bufferSetting(false)
    current?.dispose()
    clearInterval(timer)
    return
  }
  if (!loaded) return
  const id = watchId()
  const p = id ? document.querySelector<HTMLElement>('#movie_player') : null
  const v = p?.querySelector<HTMLVideoElement>('video.html5-main-video,video')
  if (current && (current.id !== id || current.video !== v || current.player !== p)) {
    current.dispose()
    current = undefined
  }
  if (id && p && v && !current) current = new Playback(id, p, v)
  current?.tick()
}
let refreshId = 0
async function refresh() {
  const id = ++refreshId
  const next = await send({ type: 'prefs' })
  if (next.error || id !== refreshId) return
  const changedAuto = next.auto !== pref.auto
  bufferSetting(false)
  pref = next
  loaded = true
  if (current) {
    void current.vision.configure()
    current.configureContext()
    current.invalidateContext()
    if (changedAuto) current.enabled = next.auto
    current.reset()
    bufferSetting(current.enabled)
  } else bufferSetting()
  cycle()
}
chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m.type === 'visionCheck') {
    reply(
      current && current.valid
        ? {
            id: current.id,
            instance: current.vision.instance,
            ok: !m.token || current.vision.canSend(m.token),
          }
        : null,
    )
    return
  }
  if (m.type === 'visionChanged') void current?.vision.configure()
  if (m.type === 'refresh') {
    current?.vision.close()
    void refresh()
  }
  // Retain completed subtitles. New requests must not use the previous model's context.
  if (m.type === 'contextSetting') {
    pref.context = m.enabled
    pref.contextMinutes = m.minutes
    current?.configureContext()
  }
  if (m.type === 'modelChanged' && pref.provider === 'openai') {
    pref.model = m.model
    void current?.vision.configure()
    current?.invalidateContext()
    if (current?.status === 'model') current.reset()
  }
  if (m.type === 'syncSetting') {
    pref.sync = m.enabled
    bufferSetting(current?.enabled)
    if (current?.audioActive) current.reset()
    else if (!pref.sync) current?.wait.finish()
  }
  if (m.type === 'asrSetting') {
    pref.asr = m.enabled
    bufferSetting(current?.enabled)
    if (current && (current.audioActive || ['none', 'audio'].includes(current.status)))
      current.reset()
  }
  if (m.type === 'fonts') {
    pref.fonts = m.fonts
    current?.ui.setFonts(pref.fonts)
  }
  if (m.type === 'mode') {
    pref.mode = m.mode
    cycle()
  }
  if (current && current.id === m.id) {
    if (m.type === 'track') {
      current.selected = m.track
      current.toggle(true)
    }
    if (m.type === 'toggle') current.toggle(m.value)
  }
  reply(current?.info() ?? null)
})
const timer = setInterval(cycle, 100)
document.addEventListener('yt-navigate-finish', cycle)
window.addEventListener('pagehide', () => {
  bufferSetting(false)
  current?.dispose()
  current = undefined
})
void refresh()
