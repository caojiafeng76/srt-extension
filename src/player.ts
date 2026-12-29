import { Attempts, Lead, maxRechecks } from './schedule'
import { CaptionWindow, nextCaptionBatch } from './prefetch'
import { StartupPosition } from './startup'
import {
  applyNameEdits,
  choose,
  clean,
  parseJson3,
  errors,
  isChinese,
  joinText,
  locate,
  deferTail,
  rangeBatch,
  type Track,
  type Cue,
  type Mode,
  type Group,
  type Batch,
} from './core'
import { playbackId, biliOrigin } from './sites'
import { LanguageProbe } from './language'
import {
  AudioTimeline,
  captionBatches,
  compatibleCues,
  restore,
  lifetime,
  type CachedLine,
  type StoredLine,
} from './cache'
import { VideoContext } from './context'
import { display } from './display'
import { defaultFonts, type Fonts } from './fonts'
import { Speech, type Hooks } from './speech'
import { Ahead } from './ahead'
import { Vision, type Target } from './vision/player'
import { SubtitleWait } from './wait'
import { Proofreader, neighbors, spokenSubject, type Subject } from './proofread'
import type { VideoHints } from './context'

interface Pref {
  smartCache: boolean
  smartReview: boolean
  reviewRevision: string
  reviewNotified: boolean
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
  smartCache: true,
  smartReview: true,
  reviewRevision: '',
  reviewNotified: false,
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
const bili = location.origin === biliOrigin
const startup = new StartupPosition()
function bufferSetting(enabled = pref.auto) {
  if (bili) window.dispatchEvent(new CustomEvent('sm-bili-captions', { detail: enabled }))
  audioSetting(enabled)
}
function audioSetting(enabled: boolean) {
  window.dispatchEvent(
    new CustomEvent('sm-ahead-setting', {
      detail: enabled && pref.keySet && pref.asr && pref.sync,
    }),
  )
}
let current: Playback | undefined
let loaded = false
function watchId() {
  return playbackId(location.href)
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
  failed = new Map<number, string>()
  private reportedBatch = -1
  pending = -1
  private window = new CaptionWindow()
  private whole = false
  private replan = false
  private cacheCleared = false
  private cacheActivity = { writes: 0, reviews: 0 }
  private distant = -1
  private attempts = new Map<number, Attempts>()
  private flight = new Map<number, string>()
  private detached?: string
  private lead = new Lead()
  private rateUntil = 0
  private rechecks = 0
  disposed = false
  notice = false
  vision: Vision
  private cacheSource = ''
  private expires = Infinity
  private audio?: AudioTimeline
  private blocked = ''
  private cacheFailed = false
  private audioTrack = ''
  private probe = new LanguageProbe()
  private probeTrack = ''
  private lang = ''
  private avoid = false
  private filling?: CachedLine
  private fillAttempt?: CachedLine
  private checkAt = 0
  private mediaSrc = ''
  private onScreen?: Subject
  // Current-session transcripts only. Cached speech from another service is not history.
  private spokenHistory: Cue[] = []
  private proof = new Proofreader(
    (batch, action, time, background, reviewId) => {
      if (background && !pref.reviewNotified) {
        this.ui.reviewNotice()
        pref.reviewNotified = true
        void send({ type: 'reviewNotified', id: this.id })
      }
      return send({
        type: 'translate',
        [action]: true,
        reviewId,
        id: this.id,
        token: this.token,
        track: this.audio ? 'audio' : this.selected,
        audioTrack: this.audioTrack,
        batch,
        technical: this.proof.tutorial.active,
        previous: [],
        context: this.hints(this.context.hints(time, !!this.audio), batch),
      })
    },
    (line, started) => this.remember([line], started),
    () =>
      this.valid &&
      this.enabled &&
      pref.keySet &&
      !this.avoid &&
      !this.ad &&
      !this.video.seeking &&
      Date.now() < this.expires,
    (item) => (this.audio ? this.speechReference(item) : neighbors(this.cues, item)),
  )
  configureReview() {
    this.proof.setSmart(pref.smartReview)
  }
  private speechReference(item: Cue) {
    const recent = neighbors(this.spokenHistory, item)
    if (!this.audio) return recent
    // For cached transcripts (including Bilibili original-only mode) use the
    // adjacent source lines, never captions or translations from a different track.
    const cached = neighbors(this.audio.lines, item)
    return {
      before: recent.before.length ? recent.before : cached.before,
      after: recent.after.length ? recent.after : cached.after,
    }
  }
  private checkSpeech(lines: CachedLine[], started: number) {
    this.spokenHistory = [...this.spokenHistory, ...lines]
      .sort((a, b) => a.start - b.start)
      .slice(-48)
    void this.proof.check(lines.map(spokenSubject), this.language, started)
  }
  private hints(context: VideoHints | undefined, batch: Batch): VideoHints | undefined {
    if (!pref.context || (!this.proof.tutorial.active && !context)) return context
    const text = batch.rows.map((row) => row.text).join(' ')
    return {
      ...(context ?? { title: this.title, summary: '' }),
      terms: this.proof.tutorial
        .select(text, context?.terms ?? [], !!this.audio, this.proof.tutorial.active)
        .filter(
          (t) =>
            !batch.rows.some(
              (row) => row.draft && this.proof.tutorial.conflicts(row.text, row.draft, t),
            ),
        ),
    }
  }
  private get language() {
    return this.audio
      ? this.lang || this.probe.lang || 'auto'
      : this.tracks.find((t) => t.id === this.selected)?.lang || 'auto'
  }
  clearEdits() {
    this.proof.reset()
  }
  cleared() {
    if (this.cues.length) this.cacheCleared = true
    this.stopWhole()
    this.stopDistant()
    this.clearEdits()
  }
  setTutorial(value: string) {
    if (value === 'auto' || value === 'on' || value === 'off') this.proof.tutorial.mode = value
    this.tick()
  }
  async retranslate(sentence: string) {
    this.tick()
    const result = await this.proof.retranslate(sentence, this.language)
    if (this.valid) this.tick()
    return { result }
  }
  private show(item: Subject, shown?: { original: string; zh: string }) {
    const { line } = item
    const vision = this.proof.presentation(item, shown)
    const original = vision?.original || item.text
    const zh = this.proof.isPending(line) ? '' : vision?.zh || line.zh
    if (!this.avoid && item.text && line.zh && pref.keySet)
      this.onScreen = original === item.text ? item : { ...item, displayText: original }
    const translation = this.proof.tutorial.display(
      line,
      original,
      { zh, terms: line.terms },
      !document.hidden && !this.avoid,
    )
    this.ui.render(
      original,
      translation,
      pref.mode,
      true,
      !translation && (this.wait.timedOut || !line.zh),
    )
  }
  // Reload an inconsistent source without granting another startup pause.
  private recheckSource() {
    this.reset(true)
    if (++this.rechecks > maxRechecks) this.tell('read')
  }
  private async inspect() {
    this.checkAt = performance.now() + 1200
    const token = this.token
    let meta = await send({ type: 'inspect', id: this.id })
    if (!this.valid || token !== this.token) return
    // Bilibili can briefly lose the manifest while seeking or switching quality.
    // Keep a loaded caption track if the same CID and audio return immediately.
    if (meta.error && this.cues.length) {
      await sleep(400)
      if (!this.valid || token !== this.token) return
      meta = await send({ type: 'inspect', id: this.id })
      if (!this.valid || token !== this.token) return
    }
    if (
      meta.error ||
      meta.audioSource !== this.audioTrack ||
      (this.audio && meta.hasEnglish) ||
      (!this.cues.length && this.mediaSrc !== this.video.currentSrc)
    ) {
      this.selected = ''
      this.tracks = []
      this.avoid = false
      this.ui.avoid(false)
      this.invalidateContext()
      if (meta.error) this.recheckSource()
      else this.reset()
    } else if (this.cues.length) this.rechecks = 0
  }
  private get preparing() {
    return this.speech instanceof Ahead && this.speech.preparing
  }
  private get smart() {
    return pref.smartCache && !this.cacheCleared && !this.cacheFailed
  }
  private get canCache() {
    return (
      this.valid &&
      this.enabled &&
      pref.keySet &&
      !this.avoid &&
      !this.blocked &&
      !this.cacheFailed &&
      !this.cacheCleared &&
      this.cues.length > this.results.size
    )
  }
  hasCaptionRequest(token: string, captionId: string) {
    return this.valid && this.token === token && [...this.flight.values()].includes(captionId)
  }
  private stopDistant() {
    const index = this.distant
    const captionId = this.flight.get(index)
    if (!captionId) return
    void send({ type: 'stopCaption', token: this.token, captionId })
    this.flight.delete(index)
    if (!this.attempts.get(index)?.retryAt) this.attempts.delete(index)
    if (this.pending === index) this.pending = -1
    this.distant = -1
  }
  stopWhole() {
    if (!this.whole) return
    this.whole = false
    this.stopDistant()
    this.replan = true
  }
  setWhole(enabled: boolean, token: string) {
    if (token !== this.token) return
    if (!enabled) return this.stopWhole()
    if (!this.canCache || this.whole) return
    this.whole = true
    // An explicit second pass may retry missing batches, never finished ones.
    for (const index of this.failed.keys()) this.attempts.delete(index)
    this.failed.clear()
    this.replan = true
    this.tick()
  }
  cacheSetting(enabled: boolean) {
    if (!this.whole && !enabled) this.stopDistant()
    this.replan = true
  }
  private async supplement(hit: CachedLine) {
    if (
      this.filling ||
      this.fillAttempt === hit ||
      this.avoid ||
      !pref.keySet ||
      (this.video.paused && !this.preparing)
    )
      return
    this.filling = this.fillAttempt = hit
    if (pref.sync) this.wait.begin('supplement:' + hit.start, 'translate')
    const token = this.token
    const started = Date.now()
    const batch: Batch = rangeBatch([hit], 0, 1, this.lang || this.probe.lang || 'auto')
    batch.rows[0].reference = this.speechReference(hit)
    const epoch = this.context.epoch
    const response = await send({
      type: 'translate',
      id: this.id,
      token,
      track: 'audio',
      audioTrack: this.audioTrack,
      batch,
      previous: [],
      supplement: true,
      technical: this.proof.tutorial.active,
      context: this.hints(this.context.hints(hit.start, true), batch),
    })
    if (!this.valid || token !== this.token) return
    this.filling = undefined
    if (this.avoid || epoch !== this.context.epoch) {
      this.fillAttempt = undefined
      return
    }
    const visible = this.audio?.at(this.video.currentTime) === hit
    const zh = response.groups?.[0]?.zh
    if (!zh) {
      if (visible || this.preparing) this.tell(response.error || 'format')
      return
    }
    const rawText = hit.text
    hit.text = applyNameEdits(rawText, response.groups[0].edits)
    if (hit.text !== rawText) hit.rawText = rawText
    hit.terms = response.groups[0].terms
    hit.zh = zh
    hit.originalOnly = false
    this.remember([{ ...hit, rawText, upgrade: true }], started)
    this.checkSpeech([hit], started)
    if (visible && !this.preparing && !this.proof.isPending(hit)) this.wait.finish()
  }
  setAvoid(value: boolean) {
    if (!bili || value === this.avoid) return
    this.proof.reset()
    this.avoid = value
    this.ui.avoid(value)
    // Do not interrupt a first language probe (or lose the segment already
    // being transcribed) just because the display mode changed.
    if (this.speech instanceof Speech && this.speech.recognizing && !this.filling) {
      this.vision.reset()
      this.stopSummary()
      return
    }
    this.invalidateContext()
    this.vision.reset()
    this.reset()
    this.tick()
  }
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
    if (!this.cacheSource || !lines.length || this.cacheCleared) return
    this.expires = Math.min(this.expires, Date.now() + lifetime)
    const activity = this.cacheActivity
    activity.writes++
    void send({ type: 'cacheWrite', id: this.id, source: this.cacheSource, lines, started }).then(
      (reply) => {
        activity.writes--
        if (reply?.error && this.cacheActivity === activity) {
          this.cacheFailed = true
          this.stopWhole()
        }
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
      this.avoid ||
      !pref.context ||
      this.video.seeking ||
      (!this.whole && ((this.video.paused && !this.wait.holding) || this.video.ended))
    )
      return
    const answer = await send({
      type: 'summary',
      input,
      id: this.id,
      token: this.summaryToken,
      track: this.speech ? 'audio' : this.selected,
      audioTrack: this.audioTrack,
    })
    if (this.valid && !this.ad && this.enabled) return answer.data
  })

  private stopSummary() {
    void send({ type: 'stopSummary', token: this.summaryToken })
    this.summaryToken = crypto.randomUUID()
    this.context.seek()
  }

  configureContext() {
    if (this.context.enabled !== pref.context) {
      this.stopSummary()
      this.proof.tutorial.clearTerms()
      this.spokenHistory = []
      this.proof.reset()
    }
    this.context.configure(pref.context, pref.contextMinutes)
  }

  invalidateContext() {
    this.stopSummary()
    this.context.reset()
    this.spokenHistory = []
    this.proof.tutorial.clearTerms()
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
        !this.avoid &&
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
    this.configureReview()
    this.ui = display(player, () => this.toggle())
    this.ui.setFonts(pref.fonts)
    this.wait = new SubtitleWait(
      video,
      () => this.valid && !this.ad && this.player.isConnected && this.video.isConnected,
      (text) => this.ui.message(text),
      (stage) => this.ui.progress(stage),
      bili ? () => startup.allowPlay() : undefined,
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
    if (this.avoid && this.status === 'recognizing') return 'listening'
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
    this.proof.reset()
    void send({ type: 'stop', token: this.token })
    this.speech?.close()
    this.speech = undefined
    this.pending = -1
    this.token = crypto.randomUUID()
    this.distant = -1
    this.detached = undefined
    for (const index of this.flight.keys())
      if (!this.attempts.get(index)?.retryAt) this.attempts.delete(index)
    this.flight.clear()
  }
  private rewinding?: number
  seek = () => {
    if (
      this.rewinding !== undefined &&
      !startup.manual &&
      Math.abs(this.video.currentTime - this.rewinding) < 0.1
    )
      return
    this.rewinding = undefined
    this.proof.tutorial.leave()
    this.proof.cancelBackground()
    this.vision.reset()
    // Restoring a saved time fires seeking while the new part is still loading.
    const keep = bili && this.wait.holding && !startup.manual && !this.wait.sourceChanged
    if (!keep) this.wait.reset()
    if (this.audio) this.reset(keep)
    else if (this.flight.size) this.cancel()
    else {
      this.stopSummary()
      this.proof.display(undefined)
    }
    this.resultEpoch = new WeakMap()
    this.ui.render('', '', pref.mode, this.cues.length > 0 && this.enabled)
    this.replan = true
    this.window.start(this.video.currentTime)
  }
  resume = () => {
    this.rewinding = undefined
    this.tick()
  }
  reset(keepWait = false) {
    if (!keepWait) this.wait.reset()
    this.rewinding = undefined
    this.cancel()
    this.loading = false
    this.status = 'idle'
    this.started = keepWait
    this.cues = []
    this.spokenHistory = []
    this.proof.tutorial.clearTerms()
    this.batches = []
    this.owner = []
    this.results.clear()
    this.filling = this.fillAttempt = undefined
    this.audio = undefined
    this.blocked = ''
    this.cacheFailed = false
    this.cacheCleared = false
    this.cacheActivity = { writes: 0, reviews: 0 }
    this.whole = false
    this.window = new CaptionWindow()
    this.replan = false
    this.audioTrack = ''
    this.nextAudioCheck = Infinity
    this.expires = Infinity
    this.cacheSource = ''
    this.attempts.clear()
    this.failed.clear()
    this.reportedBatch = -1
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
    this.rechecks = 0
    this.enabled = force ?? !this.enabled
    if (this.enabled && bili && this.probe.attempted && !this.probe.lang)
      this.probe = new LanguageProbe()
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
      originalOnly: () => this.avoid,
      startupSeconds: bili ? 6 : undefined,
      supplement: (line) => void this.supplement(line),
      pending: (line) => this.proof.isPending(line),
      check: (lines, started) => this.checkSpeech(lines, started),
      cached: this.audio,
      save: (line, started) => {
        if (this.valid && token === this.token) {
          this.rechecks = 0
          this.remember([line], started)
        }
      },
      valid: () =>
        this.valid &&
        this.token === token &&
        this.enabled &&
        pref.asr &&
        !this.ad &&
        !this.video.seeking,
      request: (payload) => {
        if (bili && 'type' in payload && payload.type === 'recognize' && !lang) {
          return this.probe.recognize((probe) =>
            send({
              ...payload,
              ...(probe || this.avoid ? { context: undefined } : {}),
              probe,
              id: this.id,
              token,
              audioTrack: this.audioTrack,
            }),
          )
        }
        if (this.avoid)
          return send({
            ...payload,
            context: undefined,
            id: this.id,
            token,
            audioTrack: this.audioTrack,
          })
        if ('type' in payload && (payload.type === 'recognize' || payload.type === 'translate'))
          this.notifyContext()
        if ('type' in payload && payload.type === 'translate' && 'batch' in payload) {
          const batch = payload.batch as Batch
          this.proof.tutorial.observe(this.title, batch.rows.map((r) => r.text).join(' '))
          return send({
            ...payload,
            id: this.id,
            token,
            audioTrack: this.audioTrack,
            technical: this.proof.tutorial.active,
            context: this.hints((payload as { context?: VideoHints }).context, batch),
          })
        }
        return send({ ...payload, id: this.id, token, audioTrack: this.audioTrack })
      },
      notice: (code) => {
        if (this.token === token) this.ui.message(errors[code] || '字幕暂不可用')
      },
      error: (code) => {
        if (this.token !== token) return
        if (code === 'recheck') return this.recheckSource()
        this.blocked = code
        this.speech?.close()
        this.speech = undefined
        this.tell(code)
      },
    }
    if (
      !this.avoid &&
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
    if (this.speech instanceof Ahead) {
      this.wait.progress('audio')
    } else if (!this.audio?.covered(this.video.currentTime)) {
      this.tell('listening')
      this.notice = true
    }
  }
  async load() {
    this.loading = true
    this.status = 'loading'
    // Do not let network latency or a cache lookup advance the opening scene.
    if (bili) {
      const at = startup.take(this.video, this.id)
      if (pref.sync && pref.keySet && !this.avoid) {
        this.wait.begin('startup', 'source')
        if (at !== undefined && this.wait.holding && !this.wait.sourceChanged) {
          // Consume the rewind before seeking. seeked will re-enter load under the same pause.
          this.rewinding = at
          try {
            this.video.currentTime = at
            if (this.video.seeking) {
              this.loading = false
              this.status = 'idle'
              return
            }
          } catch {
            /* the seekable range may have changed */
          }
          this.rewinding = undefined
        }
      }
    }
    const token = this.token
    try {
      let meta: any
      // Seeking or changing display mode still queries fresh metadata, but
      // need not wait for the same player's menu to initialize a second time.
      let confirmedAudio = this.probeTrack
      let waitedForMenu = false
      const started = performance.now()
      for (let i = 0; ; i++) {
        meta = await send({ type: 'source', id: this.id })
        if (!this.valid || this.token !== token) return
        // A part change may deliver a successful but incomplete list before
        // the native CC menu is populated. Confirm absence on the same CID.
        if (
          bili &&
          ((meta.pendingMenu && !waitedForMenu) ||
            (meta.canListen && confirmedAudio !== meta.audioSource))
        ) {
          if (performance.now() - started >= 10000) return this.tell('read')
          confirmedAudio = meta.audioSource
          waitedForMenu = true
          for (let j = 0; j < 24; j++) {
            await sleep(100)
            if (!this.valid || this.token !== token) return
            const items = this.player.querySelectorAll<HTMLElement>(
              '.bpx-player-ctrl-subtitle-major [data-lan]',
            )
            if (Array.from(items).some((item) => /^(ai-)?en(-|$)/i.test(item.dataset.lan || '')))
              break
            if (j >= 6 && items.length) break
            if (j >= 14 && !meta.pendingMenu) break
          }
          continue
        }
        if (
          meta.error !== 'loading' &&
          meta.error !== 'read' &&
          (bili || meta.error || meta.tracks?.length || (pref.asr && meta.canListen) || i >= 2)
        )
          break
        // Wait longer for a slow part change without repeatedly hitting the API.
        const changingPart = bili && meta.error === 'loading'
        if (i >= (changingPart ? 15 : 5) || (bili && performance.now() - started >= 10000)) break
        await sleep(600)
        if (!this.valid || this.token !== token) return
      }
      if (meta.error) {
        if (bili) this.tracks = []
        return this.tell(meta.error === 'loading' ? 'read' : meta.error)
      }
      this.title = meta.title || ''
      this.proof.tutorial.observe(this.title, '')
      this.tracks = meta.tracks
      let auto = choose(this.tracks, meta.lang)
      if (bili) {
        this.audioTrack = meta.audioSource
        this.mediaSrc = this.video.currentSrc
        this.checkAt = performance.now() + 1200
        if (this.probeTrack !== this.audioTrack) {
          if (this.probeTrack) {
            this.selected = ''
            this.invalidateContext()
            this.vision.changeSource()
          }
          this.probeTrack = this.audioTrack
          this.probe = new LanguageProbe()
        }
        const english = choose(this.tracks, 'en')
        if (!isChinese(meta.lang) && this.tracks.some((t) => t.id === english)) auto = english
        else if (!meta.lang && !meta.canListen) {
          const foreign = this.tracks.filter((t) => !isChinese(t.lang))
          if (foreign.length && new Set(foreign.map((t) => t.lang.split('-')[0])).size === 1)
            auto = choose(this.tracks, foreign[0].lang)
        }
        if (meta.canListen && auto === 'noSource' && pref.asr) auto = 'none'
        if (meta.canListen && isChinese(this.probe.lang)) return this.tell('chinese')
        this.lang = meta.lang
      }
      if (auto === 'chinese') return this.tell(auto)
      if (auto === 'none' && pref.asr) {
        if (!meta.canListen) return this.tell('read')
        this.audioTrack = meta.audioSource
        if (!bili && (meta.multipleAudio || meta.audioSource !== 'default'))
          this.nextAudioCheck = performance.now() + 1000
        const source = meta.audioSource
          ? JSON.stringify([
              'audio',
              meta.audioSource,
              bili ? '' : meta.lang,
              meta.lengthSeconds || Math.round(this.video.duration) || 0,
            ])
          : ''
        const lines = await this.cached(source)
        if (!this.valid || this.token !== token) return
        this.restoreSource(source, lines)
        this.audio = new AudioTimeline(lines)
        this.proof.tutorial.observe(
          this.title,
          lines
            .slice(0, 20)
            .map((l) => l.text)
            .join(' '),
        )
        this.source = '语音识别'
        if (bili && !meta.lang && this.audio.lines.length && !this.probe.lang)
          this.probe.lang = 'auto'
        if (pref.keySet) this.startSpeech(meta.lang)
        // Transfer the same hold to Ahead. Only live capture needs immediate playback.
        if (bili && !(this.speech instanceof Ahead)) this.wait.finish()
        return
      }
      const target = this.tracks.find((t) => t.id === (this.selected || auto))
      if (!target) return this.tell(this.selected ? 'read' : auto)
      const alternate =
        bili && !this.selected && /^en(-|$)/.test(target.lang)
          ? this.tracks.find((t) => t.id !== target.id && /^en(-|$)/.test(t.lang))
          : undefined
      await this.loadCaptions(target, token, alternate)
    } catch {
      if (this.valid && token === this.token) this.tell('read')
    } finally {
      if (this.token === token) this.loading = false
    }
  }
  private async loadCaptions(target: Track, token: string, alternate?: Track): Promise<void> {
    this.selected = target.id
    if (isChinese(target.lang)) return this.tell('chinese')
    if (bili) this.wait.progress('captions')
    const source = JSON.stringify([
      'captions',
      target.id,
      target.lang,
      target.auto,
      ...(bili ? [this.audioTrack] : []),
    ])
    const lines = await this.cached(source)
    if (!this.valid || this.token !== token) return
    if (!this.avoid && !lines.length && !pref.keySet) {
      this.status = pref.permitted ? 'missing' : 'permission'
      return
    }
    // Preserve the cold-start hold while YouTube fetches the original track.
    if (!this.avoid && pref.sync && !lines.length) this.wait.begin()
    const readTrack = () => send({ type: 'source', id: this.id, track: target.id })
    let data = await readTrack()
    if (!this.valid || this.token !== token) return
    // Only retry the subtitle file, never a paid request or a login restriction.
    if (bili && (data.error === 'read' || data.error === 'loading')) {
      await sleep(600)
      if (!this.valid || this.token !== token) return
      data = await readTrack()
      if (!this.valid || this.token !== token) return
    }
    if (alternate && data.error === 'read') return this.loadCaptions(alternate, token)
    if (data.error) return this.tell(data.error === 'loading' ? 'read' : data.error)
    if (bili && data.audioSource !== this.audioTrack) return this.recheckSource()
    const cues = compatibleCues(
      data.events ? parseJson3(data.events) : clean(data.cues || []),
      lines,
    )
    if (!cues.length) return this.tell('read')
    this.restoreSource(source, lines)
    this.context.select(target.id, this.title)
    this.cues = cues
    this.proof.tutorial.observe(
      this.title,
      cues
        .slice(0, 30)
        .map((c) => c.text)
        .join(' '),
    )
    this.source = data.source
    const time = this.video.currentTime
    this.window.start(time)
    const restored = restore(cues, target.lang, lines, { time, expand: this.smart })
    this.results = restored.results
    this.owner = restored.owner
    this.batches = restored.batches
    const current = locate(cues, this.video.currentTime)
    if (bili) this.wait.bindStartup(this.waitKey(this.owner[current]))
    this.status = this.results.has(current) ? 'ready' : 'waiting'
    this.resumeReviews(lines, target.lang)
  }
  private get reviewScope() {
    const mode = this.proof.tutorial.active ? 'technical' : 'ordinary:' + pref.reviewRevision
    return JSON.stringify([pref.provider, pref.model, pref.revision, pref.context, mode])
  }
  private resumeReviews(lines: StoredLine[], lang: string) {
    if (!pref.keySet || this.avoid || (!this.proof.tutorial.active && !pref.smartReview)) return
    const pending = new Map<string, Group[]>()
    const scope = this.reviewScope
    for (const record of lines) {
      if (!record.review || record.review.scope !== scope || record.manual) continue
      const line = this.results.get(locate(this.cues, record.start))
      if (!line || line.zh !== record.zh) continue
      const { start, end, original } = this.caption(line)
      if (start !== record.start || end !== record.end || original !== record.text) continue
      const groups = pending.get(record.review.id) ?? []
      groups.push(line)
      pending.set(record.review.id, groups)
    }
    for (const [id, groups] of pending) this.checkCaptions(groups, lang, Date.now(), id, true)
  }
  private checkCaptions(
    groups: Group[],
    lang: string,
    started: number,
    id: string,
    resume = false,
  ) {
    const items = groups.map((line) => {
      const { start, end, original } = this.caption(line)
      return { line, start, end, text: original }
    })
    const activity = this.cacheActivity
    activity.reviews++
    const draft = (flagged: Subject[]) => {
      const review = { id, scope: this.reviewScope }
      this.remember(
        items.map((item) => {
          const { first, last, terms, zh } = item.line
          return {
            start: item.start,
            end: item.end,
            text: item.text,
            zh,
            terms,
            cues: this.cues.slice(first, last + 1),
            review: flagged.includes(item) ? review : undefined,
          }
        }),
        started,
      )
    }
    void this.proof
      .check(items, lang, started, resume ? { id, resume } : { id, draft })
      .finally(() => activity.reviews--)
  }
  async request(index: number, prefetch: boolean) {
    const started = Date.now()
    const batch = this.batches[index]
    const token = this.token
    const attempt = this.attempts.get(index) ?? new Attempts()
    this.attempts.set(index, attempt)
    const captionId = crypto.randomUUID()
    this.flight.set(index, captionId)
    this.pending = index
    this.distant = prefetch ? index : -1
    const first = batch.rows[0].id
    this.notifyContext()
    const epoch = this.context.epoch
    this.proof.tutorial.observe(this.title, batch.rows.map((r) => r.text).join(' '))
    const technical = this.proof.tutorial.active
    const previous = [...new Set([this.results.get(first - 2), this.results.get(first - 1)])]
      .filter((g) => g && this.resultEpoch.get(g) === epoch)
      .map((g) => g!.zh)
    const answer = await send({
      type: 'translate',
      id: this.id,
      track: this.selected,
      audioTrack: this.audioTrack,
      token,
      captionId,
      prefetch,
      whole: this.whole,
      continueId: this.detached,
      remaining: attempt.remaining,
      batch,
      previous,
      technical,
      context: this.hints(this.context.hints(this.cues[first].start), batch),
    })
    if (!this.valid || token !== this.token || this.flight.get(index) !== captionId) return
    this.flight.delete(index)
    if (this.distant === index) this.distant = -1
    const late = this.pending !== index
    if (!late) this.pending = -1
    if (this.detached === captionId) this.detached = undefined
    if (epoch !== this.context.epoch) {
      this.attempts.delete(index)
      return
    }
    const error = answer.error
    if (error) {
      if (error === 'rate') this.rateUntil = answer.retryAt || Date.now() + 12000
      if (
        late &&
        (error === 'stale' ||
          this.batches[index].rows.at(-1)!.id < locate(this.cues, this.video.currentTime))
      ) {
        this.failed.set(index, error === 'stale' ? 'network' : error)
        return
      }
      if (error === 'recheck' || error === 'stale') {
        // Keep the original track. Never fall back to uploading audio on a read error.
        if (++attempt.rechecks <= maxRechecks) {
          attempt.retryAt = Date.now() + 1200
          return
        }
        this.blocked = 'read'
        return this.tell('read')
      }
      if (
        [
          'auth',
          'funds',
          'missing',
          'model',
          'permission',
          'region',
          'request',
          'biliLogin',
        ].includes(error)
      ) {
        this.blocked = error
        return this.tell(error)
      }
      const current = this.owner[locate(this.cues, this.video.currentTime)] === index
      if (
        error !== 'format' &&
        error !== 'refused' &&
        attempt.retry(answer.calls ?? 1, error === 'rate' ? this.rateUntil - Date.now() : 3000)
      ) {
        if (error === 'rate') {
          this.status = 'rate'
          this.wait.finish()
          this.ui.message(errors.rate)
        } else if (current && this.wait.holding) this.wait.progress('retry')
        return
      }
      this.failed.set(index, error)
      return
    }
    this.attempts.delete(index)
    this.lead.sample((Date.now() - started) / 1000)
    const groups: Group[] = answer.groups
    const next = this.batches[index + 1]
    const carry =
      !late &&
      next &&
      !this.attempts.has(index + 1) &&
      !this.results.has(next.rows[0].id) &&
      !this.failed.has(index + 1)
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
    this.checkCaptions(groups, batch.lang, started, captionId)
    if (late) {
      if (this.results.has(locate(this.cues, this.video.currentTime))) this.status = 'ready'
      return
    }
    const last = groups.at(-1)?.last
    if (
      last !== undefined &&
      !this.ad &&
      !this.video.seeking &&
      (this.whole || !this.video.paused || this.wait.holding)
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
  private planCaptions(time: number) {
    const locked = new Map<number, Batch>()
    for (const index of [...this.failed.keys(), ...this.attempts.keys()]) {
      const batch = this.batches[index]
      locked.set(batch.rows[0].id, batch)
    }
    const { batches, owner } = captionBatches(this.cues, this.language, this.results, {
      time,
      expand: this.smart || this.whole,
      locked,
    })
    const remap = <T>(entries: Map<number, T>) =>
      new Map([...entries].map(([index, value]) => [owner[this.batches[index].rows[0].id], value]))
    this.attempts = remap(this.attempts)
    this.failed = remap(this.failed)
    this.batches = batches
    this.owner = owner
    this.replan = false
  }
  // Batch indices change when completed ranges are removed from the plan.
  private waitKey(index: number) {
    return bili ? 'caption:' + this.batches[index]?.rows[0].id : 'startup'
  }
  pump(i: number, time: number) {
    if (this.whole && !this.canCache) this.stopWhole()
    if (
      (!this.whole &&
        (i >= this.cues.length || this.video.ended || (this.video.paused && !this.wait.holding))) ||
      this.blocked ||
      Date.now() < this.rateUntil
    )
      return
    if (this.replan && !this.flight.size) this.planCaptions(time)
    const from = this.owner[i] ?? this.batches.length
    if (this.pending !== -1) {
      // Let a slow request finish, but stop it owning the next gap.
      const key = this.waitKey(this.pending)
      if (
        (this.pending >= from && !(this.pending === from && this.wait.expired(key))) ||
        (this.whole && (this.results.has(i) || i >= this.cues.length))
      )
        return
      this.detached = this.flight.get(this.pending)
      this.pending = -1
    }
    const j = nextCaptionBatch(
      this.batches,
      from,
      this.whole,
      this.results,
      this.failed,
      (k) => !this.flight.has(k) && Date.now() >= (this.attempts.get(k)?.retryAt ?? 0),
      (k) => this.wait.expired(this.waitKey(k)),
    )
    if (j < 0) {
      if (
        this.whole &&
        !this.flight.size &&
        ![...this.attempts.keys()].some((k) => !this.failed.has(k))
      )
        this.stopWhole()
      return
    }
    const { rows } = this.batches[j]
    const start = this.cues[rows[0].id].start
    const end = this.cues[rows.at(-1)!.id].end
    const lead = this.lead.seconds(this.video.playbackRate)
    if (!this.whole && !this.window.allows(time, this.video.duration, start, end, lead, this.smart))
      return
    const paused = this.video.paused && !this.wait.holding
    void this.request(j, j < from || paused || ((this.whole || this.smart) && start - time > lead))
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
    this.onScreen = undefined
    this.updateFrame()
    this.proof.display(this.onScreen)
  }
  private updateFrame() {
    if (!this.valid) return
    const { player, video } = this
    const ad = this.ad
    this.ui.mount(
      this.enabled,
      errors[this.label] || '',
      bili
        ? !player.classList.contains('bpx-state-no-cursor')
        : !player.classList.contains('ytp-autohide'),
    )
    if (!this.enabled) {
      if (bili && !video.paused) startup.take(video, this.id)
      return
    }
    // A reused element can receive the new media URL after the page URL changes.
    this.wait.expire()
    if (bili && this.wait.sourceChanged) this.reset()
    if (bili && this.audioTrack && performance.now() >= this.checkAt) void this.inspect()
    if (Date.now() >= this.expires) this.reset()
    if (ad || video.seeking || video.ended) this.vision.tick('')
    if (bili && video.seeking && this.wait.holding && !ad) return
    if (ad || video.seeking || (video.ended && !this.speech)) {
      if (video.ended && !ad && !video.seeking && this.whole)
        this.pump(this.cues.length, video.currentTime)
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
      if (this.preparing) {
        this.status = 'syncing'
        this.ui.render('', '', pref.mode, false)
        return
      }
      const hit = this.audio.at(time)
      if (hit?.originalOnly && !this.avoid) void this.supplement(hit)
      if (hit || this.audio.covered(time) || !line) {
        this.vision.suspend()
        this.status = hit
          ? this.filling === hit
            ? 'waiting'
            : 'speaking'
          : this.blocked || 'listening'
        if (hit && this.notice) {
          this.ui.message('')
          this.notice = false
        }
        if (hit) {
          if (this.proof.isPending(hit) && pref.sync) {
            if (this.wait.holding) this.wait.progress('review')
            else this.wait.begin('supplement:' + hit.start, 'review')
          } else if (!this.filling) this.wait.finish()
          this.show(spokenSubject(hit))
        } else this.ui.render('', '', pref.mode, false)
        return
      }
      if (!this.speech) return
      this.status =
        line.zh || (this.avoid && line.original)
          ? 'speaking'
          : line.busy
            ? 'recognizing'
            : 'listening'
      if ((line.zh || (this.avoid && line.original)) && this.notice) {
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
      if ('subject' in line && line.subject) this.show(spokenSubject(line.subject), shown)
      else
        this.ui.render(
          shown.original,
          shown.zh,
          pref.mode,
          !!line.original,
          !shown.zh && this.wait.timedOut,
        )
      return
    }
    if (!this.cues.length) {
      if (!this.loading && this.status === 'idle') void this.load()
      return
    }
    const time = video.currentTime
    const i = locate(this.cues, time)
    if (this.avoid) {
      const c = this.cues[i]
      this.wait.finish()
      this.status = 'ready'
      this.ui.render(c && c.start <= time ? c.text : '', '', pref.mode, true)
      return
    }
    if (pref.keySet) this.pump(i, time)
    const c = this.cues[i],
      group = this.results.get(i)
    // Do not interrupt a translated line for a pending prefetch. On Bilibili
    // wait again when playback actually reaches a different untranslated batch.
    const at = this.owner[i]
    const retrying = (this.attempts.get(at)?.retryAt ?? 0) > Date.now()
    const active = this.flight.has(at)
    const waiting =
      c &&
      !group &&
      !this.failed.has(this.owner[i]) &&
      !this.blocked &&
      Date.now() >= this.rateUntil &&
      (active || retrying) &&
      (bili ? this.wait.holding || c.start <= time + 0.1 : c.start <= time + 6)
    if (!pref.keySet && !group) {
      this.status = pref.permitted ? 'missing' : 'permission'
      this.ui.render('', '', pref.mode, false)
      return
    }
    if (
      group &&
      pref.sync &&
      this.proof.isPending(group) &&
      this.cues[group.first].start <= time + 0.1
    ) {
      const key = 'review:' + group.first
      if (this.wait.holding) {
        this.wait.bindStartup(key)
        this.wait.progress('review')
      } else if (!this.wait.bypassed(this.waitKey(at))) this.wait.begin(key, 'review')
    } else if (waiting && pref.sync) {
      const stage = active ? 'translate' : 'retry'
      const key = this.waitKey(at)
      if (this.wait.holding) {
        if (bili) this.wait.bindStartup(key)
        this.wait.progress(stage)
      } else this.wait.begin(key, stage)
    } else if (
      bili &&
      this.wait.holding &&
      c &&
      !group &&
      !this.blocked &&
      !this.failed.has(at) &&
      Date.now() >= this.rateUntil
    ) {
      // A long silent intro can put the first line outside the prefetch range.
      // Allow a fresh hold when playback reaches it.
      this.wait.reset()
    } else this.wait.finish()
    const failed = c && c.start <= time && !group ? this.failed.get(at) : undefined
    if (failed) {
      const first = this.batches[at].rows[0].id
      if (this.reportedBatch !== first) {
        this.reportedBatch = first
        this.tell(failed)
      }
      this.status = failed
    } else if (this.reportedBatch !== -1) {
      this.reportedBatch = -1
      this.ui.message('')
      this.status = group ? 'ready' : 'waiting'
    }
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
      const item = { line: group, text: line.original, start: line.start, end: line.end }
      if (!this.resultEpoch.has(group)) {
        this.vision.suspend()
        this.status = 'ready'
        this.show(item)
        return
      }
      const shown =
        this.vision.tick(this.selected, line, () => {
          const next = this.results.get(group.last + 1)
          if (!next || !this.resultEpoch.has(next) || this.cues[next.first].start - line.end > 1.2)
            return []
          return [this.caption(next)]
        }) ?? line
      this.show(item, shown)
    } else {
      if (this.blocked) this.status = this.blocked
      this.vision.tick(this.selected)
      this.ui.render(
        c.text,
        '',
        pref.mode,
        true,
        this.wait.timedOut || !!this.blocked || this.failed.has(at) || this.rateUntil > Date.now(),
      )
      if (
        pref.keySet &&
        pref.mode === 'only' &&
        !this.wait.holding &&
        !this.notice &&
        !this.failed.has(this.owner[i]) &&
        !retrying &&
        !this.wait.timedOut &&
        !this.blocked &&
        Date.now() >= this.rateUntil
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
      bili,
      avoid: this.avoid,
      ...this.vision.info(),
      ...this.proof.info(),
      tracks: this.tracks,
      selected: this.selected,
      source: this.source,
      cacheFailed: this.cacheFailed,
      cache: {
        token: this.token,
        available: this.canCache,
        whole: this.whole,
        cleared: this.cacheCleared,
        audio: !!this.audio,
        ready: this.results.size,
        total: this.cues.length,
        failed: this.failed.size,
        ...this.cacheActivity,
      },
      count: this.audio ? this.audio.lines.length + (this.speech?.count ?? 0) : this.cues.length,
      enabled: this.enabled,
    }
  }
}

let watched: HTMLVideoElement | undefined
function watchStart(video?: HTMLVideoElement) {
  if (video === watched) return
  watched = video
  const target = video ?? document
  target.dispatchEvent(new Event('sm-bili-watch'))
}
function cycle() {
  if (!chrome.runtime?.id) return shutdown()
  if (!loaded) return
  const id = watchId()
  const p = id
    ? document.querySelector<HTMLElement>(
        bili
          ? '#bilibili-player .bpx-player-container, #bilibili-player .bilibili-player-video-wrap'
          : '#movie_player',
      )
    : null
  const v = p?.querySelector<HTMLVideoElement>(
    bili
      ? '.bpx-player-video-wrap video, .bilibili-player-video video'
      : 'video.html5-main-video,video',
  )
  if (current && (current.id !== id || current.video !== v || current.player !== p)) {
    const previous = current
    current = bili && id && v && p && previous.video === v ? new Playback(id, p, v) : undefined
    if (current?.wait.inherit(previous.wait)) {
      if (current.enabled && pref.sync && pref.keySet) current.started = true
      else current.wait.finish()
    }
    previous.dispose()
  }
  if (id && p && v && !current) current = new Playback(id, p, v)
  current?.tick()
  if (bili)
    watchStart(
      current?.enabled && pref.sync && pref.keySet && !current.started && v?.paused ? v : undefined,
    )
}
let refreshId = 0
async function refresh() {
  const id = ++refreshId
  const next = await send({ type: 'prefs', startup: bili && !loaded })
  if (next.error || id !== refreshId) return
  const changedAuto = next.auto !== pref.auto
  audioSetting(false)
  pref = next
  loaded = true
  if (current) {
    void current.vision.configure()
    current.configureReview()
    current.configureContext()
    current.invalidateContext()
    if (changedAuto) current.enabled = next.auto
    current.reset()
    bufferSetting(current.enabled)
  } else bufferSetting()
  cycle()
}
function onMessage(m: any, _s: chrome.runtime.MessageSender, reply: (v: any) => void) {
  if (m.type === 'biliDisabled' && bili) {
    shutdown()
    return
  }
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
  if (m.type === 'captionCheck') {
    reply(current?.hasCaptionRequest(m.token, m.captionId) ?? false)
    return
  }
  if (m.type === 'cacheCleared' && current && (!m.id || current.id === m.id)) current.cleared()
  if (m.type === 'cacheSetting') {
    pref.smartCache = m.enabled
    current?.cacheSetting(m.enabled)
  }
  if (m.type === 'visionChanged') void current?.vision.configure()
  if (m.type === 'refresh') {
    current?.vision.close()
    void refresh()
  }
  // Retain completed subtitles. New requests must not use the previous model's context.
  if (m.type === 'reviewSetting') {
    pref.smartReview = m.enabled
    pref.reviewRevision = m.revision
    current?.configureReview()
  }
  if (m.type === 'contextSetting') {
    pref.context = m.enabled
    pref.contextMinutes = m.minutes
    current?.configureContext()
  }
  if (m.type === 'modelChanged' && pref.provider === 'openai') {
    current?.stopWhole()
    current?.clearEdits()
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
    if (
      current &&
      (current.audioActive || ['none', 'noSource', 'probe', 'audio'].includes(current.status))
    )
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
    if (m.type === 'cacheWhole') current.setWhole(m.enabled === true, m.token)
    if (m.type === 'tutorial') current.setTutorial(m.value)
    if (m.type === 'retranslate') {
      void current.retranslate(m.sentence).then(reply, () => reply({ result: 'failed' }))
      return true
    }
    if (m.type === 'avoid') current.setAvoid(m.value === true)
    if (m.type === 'track') {
      current.selected = m.track
      current.toggle(true)
    }
    if (m.type === 'toggle') current.toggle(m.value)
  }
  reply(current?.info() ?? null)
}
let timer: ReturnType<typeof setInterval>
const world = globalThis as typeof globalThis & { __shuangmu?: boolean }
function hide() {
  bufferSetting(false)
  watchStart()
  current?.dispose()
  current = undefined
}
// Media events do not bubble. Listen in capture phase so first playback and
// same-document part changes need not wait for the polling fallback.
const navigationEvents = (window as Window & { navigation?: EventTarget }).navigation
const startupEvents = [
  'sm-bili-start',
  'play',
  'playing',
  'loadedmetadata',
  'loadeddata',
  'seeking',
  'seeked',
]
function onMediaStart(event: Event) {
  const v = event.target
  if (!(v instanceof HTMLVideoElement) || !v.closest('#bilibili-player')) return
  const id = watchId()
  if (id) startup.observe(v, id, event.type)
  if (event.type !== 'seeking' && event.type !== 'seeked') cycle()
}
function onPlayerInput(event: Event) {
  if (!event.isTrusted || !(event.target instanceof Element)) return
  const target = event.target
  const held = !!current?.wait.holding
  if (event instanceof KeyboardEvent) {
    if (target.closest('input,textarea,[contenteditable=true]')) return
    if (['Space', 'KeyK', 'MediaPlayPause', 'Enter'].includes(event.code)) startup.input(held)
    else if (
      ['ArrowLeft', 'ArrowRight', 'KeyJ', 'KeyL', 'Home', 'End'].includes(event.code) ||
      event.code.startsWith('Digit')
    )
      startup.input(false)
  } else if (target.closest('#bilibili-player')) {
    const play = target.closest(
      'video,.bpx-player-video-wrap,.bpx-player-ctrl-play,.bpx-player-state-wrap,.bpx-player-dm-wrap,.bpx-player-video-perch,.bpx-player-video-state',
    )
    if (play || target.matches('.bpx-player-video-area')) startup.input(held)
    else if (target.closest('.bpx-player-progress,[role=slider]')) startup.input(false)
  }
}
const inputs = ['pointerdown', 'click', 'keydown']
function shutdown() {
  ++refreshId
  loaded = false
  clearInterval(timer)
  if (bili) {
    for (const type of inputs) document.removeEventListener(type, onPlayerInput, true)
    for (const type of startupEvents) document.removeEventListener(type, onMediaStart, true)
    navigationEvents?.removeEventListener('currententrychange', cycle)
  } else document.removeEventListener('yt-navigate-finish', cycle)
  hide()
  if (chrome.runtime?.id) {
    if (bili) document.dispatchEvent(new Event('sm-bili-disconnect'))
    chrome.runtime.onMessage.removeListener(onMessage)
  }
  window.removeEventListener('pagehide', hide)
  world.__shuangmu = false
}
if (!world.__shuangmu) {
  world.__shuangmu = true
  chrome.runtime.onMessage.addListener(onMessage)
  timer = setInterval(cycle, 100)
  if (bili) {
    for (const type of inputs) document.addEventListener(type, onPlayerInput, true)
    for (const type of startupEvents) document.addEventListener(type, onMediaStart, true)
    navigationEvents?.addEventListener('currententrychange', cycle)
  } else document.addEventListener('yt-navigate-finish', cycle)
  window.addEventListener('pagehide', hide)
  void refresh()
}
