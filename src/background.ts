import { cacheCommand } from './cacheStore'
import {
  authorization,
  configure,
  review,
  cancelVision,
  stopVision,
  forgetVideo,
} from './vision/access'
import { manageBili } from './permissions'
import { bilibili, observeBiliStart } from './bilibili'
import { biliPermission, biliOrigin, playbackId, sites, validId } from './sites'
import { youtube } from './youtube'
import { contextMinutes, readHints } from './context'
import { summarize, translate } from './translation'
import { openAIPermission, service } from './providers'
import { type Track, type Batch, isChinese } from './core'
import { readFonts } from './fonts'
import { recognize } from './asr'
import { encodedAudioLimit } from './audio'

const local = chrome.storage.local,
  session = chrome.storage.session
const restricted = local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
type Job = { token: string; controller: AbortController; speech: boolean }
const jobs = new Map<number, Job>()
const supplements = new Map<number, Job>()
// Text-only checks may run alongside prefetch and must never abort it.
const checks = new Map<number, Set<Job>>()
function stopChecks(id: number, token?: string) {
  for (const job of checks.get(id) ?? []) if (!token || token === job.token) job.controller.abort()
}
const summaries = new Map<number, Job>()
function stopSummary(id: number) {
  summaries.get(id)?.controller.abort()
  summaries.delete(id)
}
function cancel(id: number) {
  stopChecks(id)
  supplements.get(id)?.controller.abort()
  supplements.delete(id)
  jobs.get(id)?.controller.abort()
  jobs.delete(id)
}
// Keep the last verified track list briefly. Always re-read the active
// player identity before sending audio, even on a metadata cache hit.
type SourceInfo = {
  hasEnglish?: boolean
  error?: string
  tracks?: Track[]
  paths?: string[]
  canListen?: boolean
  blocked?: boolean
  audioSource?: string
  lang?: string
}
const biliMetadata = new Map<
  number,
  { id: string; until: number; info: SourceInfo; audioChecked: boolean }
>()
const biliTabs = new Set<number>()
const updateBili = manageBili((id) => {
  biliMetadata.delete(id)
  if (!biliTabs.delete(id)) return
  cancel(id)
  stopSummary(id)
  forgetVideo(id)
})
chrome.tabs.onRemoved.addListener((id) => {
  biliTabs.delete(id)
  biliMetadata.delete(id)
  cancel(id)
  forgetVideo(id)
  stopSummary(id)
})
async function broadcast(message: object) {
  for (const tab of await chrome.tabs.query({ url: sites }))
    if (tab.id) void chrome.tabs.sendMessage(tab.id, message).catch(() => {})
}
function restart() {
  cancelVision()
  for (const id of checks.keys()) stopChecks(id)
  for (const id of supplements.keys()) cancel(id)
  for (const id of jobs.keys()) cancel(id)
  for (const id of summaries.keys()) stopSummary(id)
  void broadcast({ type: 'refresh' })
}
async function permissionChanged(change: chrome.permissions.Permissions) {
  if (
    change.origins?.includes(openAIPermission.origins[0]) &&
    (await local.get('provider')).provider === 'openai'
  )
    restart()
}
chrome.permissions.onRemoved.addListener(permissionChanged)
chrome.permissions.onAdded.addListener(permissionChanged)

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session') {
    for (const name of Object.keys(changes))
      if (name.startsWith('visionOnce:')) {
        const tab = Number(name.split(':')[1])
        stopVision(tab)
        void chrome.tabs.sendMessage(tab, { type: 'visionChanged' }).catch(() => {})
      }
    return
  }
  if (area !== 'local') return
  if (Object.keys(changes).some((k) => k.startsWith('visionGrant:')) || changes.visionLimit) {
    cancelVision()
    void broadcast({ type: 'visionChanged' })
  }
  if (changes.openaiModel || changes.asr) cancelVision()
  if (changes.openaiModel || changes.asr || changes.context)
    for (const id of checks.keys()) stopChecks(id)
  if (changes.context || changes.contextMinutes) {
    if (changes.context) {
      for (const id of summaries.keys()) stopSummary(id)
      for (const id of jobs.keys()) cancel(id)
    }
    void local.get(['context', 'contextMinutes']).then((p) =>
      broadcast({
        type: 'contextSetting',
        enabled: p.context !== false,
        minutes: contextMinutes(p.contextMinutes),
      }),
    )
  }
  if (changes.key) void session.remove('fatal')
  if (changes.openaiKey) void session.remove('fatal:openai')
  if (changes.provider || changes.revision || changes.auto) {
    restart()
  } else if (changes.key || changes.openaiKey) {
    void local.get('provider').then((p) => {
      if (changes[service(p).field]) restart()
    })
  } else if (changes.openaiModel) {
    for (const id of summaries.keys()) stopSummary(id)
    void broadcast({
      type: 'modelChanged',
      model: service({ provider: 'openai', openaiModel: changes.openaiModel.newValue }).model,
    })
  } else {
    if (changes.sync)
      void broadcast({ type: 'syncSetting', enabled: changes.sync.newValue !== false })
    if (changes.asr) {
      if (changes.asr.newValue === false) for (const id of supplements.keys()) cancel(id)
      if (changes.asr.newValue === false) for (const [id, job] of jobs) if (job.speech) cancel(id)
      if (changes.asr.newValue === false)
        for (const [id, job] of summaries) if (job.speech) stopSummary(id)
      void broadcast({ type: 'asrSetting', enabled: changes.asr.newValue !== false })
    }
    if (changes.fonts) void broadcast({ type: 'fonts', fonts: readFonts(changes.fonts.newValue) })
  }
})
void cacheCommand({ type: 'prune' }).catch(() => {})
let active = 0
const queue: Array<() => void> = []
const idle: Array<() => void> = []
let generating = false

// Keep one of the two slots available for foreground work across tabs.
function dispatch() {
  while (active < 2) {
    const next = queue.shift() ?? (!generating && idle.shift())
    if (!next) break
    next()
  }
}
async function slot<T>(run: () => Promise<T>, low = false, signal?: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted()
    const waiting = low ? idle : queue
    // A cancelled image request must not keep its JPEGs alive in the queue.
    const remove = () => {
      const index = waiting.indexOf(start)
      if (index !== -1) waiting.splice(index, 1)
      reject(Error('stale'))
    }
    function start() {
      signal?.removeEventListener('abort', remove)
      active++
      if (low) generating = true
      resolve()
    }
    signal?.addEventListener('abort', remove, { once: true })
    waiting.push(start)
    dispatch()
  })
  try {
    return await run()
  } finally {
    active--
    if (low) generating = false
    dispatch()
  }
}
async function handle(m: any, sender: chrome.runtime.MessageSender) {
  await restricted
  if (m.type === 'biliPermission' && sender.url === chrome.runtime.getURL('popup.html')) {
    await updateBili()
    return {}
  }
  if (m.type === 'cacheClear') {
    if (
      sender.id !== chrome.runtime.id ||
      sender.url !== chrome.runtime.getURL('popup.html') ||
      (m.id !== undefined && !validId(m.id))
    )
      throw Error('read')
    const result = await cacheCommand(m)
    await broadcast({ type: 'cacheCleared', id: m.id })
    return result
  }
  if (m.type === 'configureVision') return configure(m, sender)
  const tabId = sender.tab?.id
  const u = new URL(sender.url || 'about:blank')
  const bili = u.origin === biliOrigin
  if (
    sender.id !== chrome.runtime.id ||
    sender.frameId !== 0 ||
    tabId == null ||
    (!bili && u.origin !== 'https://www.youtube.com')
  )
    throw Error('read')
  if (m.type === 'stopVision') {
    stopVision(tabId, m.token)
    return {}
  }
  if (m.type === 'stopSummary') {
    if (summaries.get(tabId)?.token === m.token) stopSummary(tabId)
    return {}
  }
  if (m.type === 'stop') {
    stopChecks(tabId, m.token)
    if (jobs.get(tabId)?.token === m.token || supplements.get(tabId)?.token === m.token)
      cancel(tabId)
    return {}
  }
  if (bili) {
    if (!(await chrome.permissions.contains(biliPermission))) throw Error('permission')
    biliTabs.add(tabId)
  } else biliTabs.delete(tabId)
  const pref = await local.get([
    'key',
    'openaiKey',
    'provider',
    'openaiModel',
    'revision',
    'mode',
    'auto',
    'fonts',
    'context',
    'contextMinutes',
    'contextNotified',
    'asr',
    'sync',
  ])
  const { provider, model, key, field, fatal: fatalKey } = service(pref)
  const revision = pref.revision ?? ''
  if (m.type === 'prefs') {
    const permitted = provider !== 'openai' || (await chrome.permissions.contains(openAIPermission))
    if (bili && m.startup && sender.documentId)
      await chrome.scripting
        .executeScript({
          target: { tabId, documentIds: [sender.documentId] },
          world: 'MAIN',
          injectImmediately: true,
          func: observeBiliStart,
        })
        .catch(() => {}) // Native media events remain available without the early notification.
    return {
      revision,
      provider,
      permitted,
      context: pref.context !== false,
      contextMinutes: contextMinutes(pref.contextMinutes),
      notified: pref.contextNotified === true,
      model,
      keySet: !!key && permitted,
      mode: pref.mode ?? 'zh',
      auto: pref.auto !== false,
      asr: pref.asr !== false,
      sync: pref.sync !== false,
      fonts: readFonts(pref.fonts),
    }
  }
  if (m.provider !== provider || m.revision !== revision) throw Error('missing')
  if (!validId(m.id) || bili !== m.id.startsWith('bili:')) throw Error('read')
  // Use the current tab, not sender.url, which can predate SPA navigation.
  const tab = await chrome.tabs.get(tabId)
  if (!tab.url || playbackId(tab.url) !== m.id) throw Error('read')
  async function readBili(
    track: string,
    inspectOnly: boolean,
    cached: Parameters<typeof bilibili>[3] = null,
  ): Promise<SourceInfo> {
    const result = await chrome.scripting.executeScript({
      target: { tabId: tab.id!, frameIds: [0] },
      world: 'MAIN',
      func: bilibili,
      args: [m.id, track, inspectOnly, cached],
    })
    return result[0]?.result || { error: 'read' }
  }
  async function source(track: string): Promise<SourceInfo> {
    if (bili) {
      const cached = biliMetadata.get(tab.id!)
      if (m.type === 'inspect') return readBili('', true)
      const fresh = cached && cached.id === m.id && cached.until > Date.now()
      // Consume the signed URL from the track list once. Retrying fetches a fresh list.
      if (fresh && track && cached.info.paths) {
        const { tracks, paths, audioSource } = cached.info
        const index = tracks?.findIndex((t) => t.id === track) ?? -1
        const path = paths[index]
        const source = tracks?.[index]?.name
        if (audioSource && path && source) {
          delete cached.info.paths
          return readBili(track, false, { audioSource, path, source })
        }
      }
      // The first audio upload must not rely on a negative result cached at
      // startup. Subsequent chunks still check the live menu and CID.
      const firstAudio =
        m.type === 'recognize' && fresh && cached.info.canListen && !cached.audioChecked
      if (m.type !== 'source' && fresh && !firstAudio) {
        const now = await readBili('', true)
        if (
          now.error ||
          (cached.info.canListen && now.hasEnglish) ||
          now.audioSource !== cached.info.audioSource ||
          (now.lang && isChinese(now.lang))
        )
          return { error: 'stale' }
        return cached.info
      }
      const info = await readBili(track, false)
      if (!track && !info.error)
        biliMetadata.set(tab.id!, {
          id: m.id,
          until: Date.now() + 30000,
          info,
          audioChecked: m.type === 'recognize',
        })
      return info
    }
    const result = await chrome.scripting.executeScript({
      target: { tabId: tab.id!, frameIds: [0] },
      world: 'MAIN',
      func: youtube,
      args: [m.id, track],
    })
    return result[0]?.result || { error: 'read' }
  }
  if (m.type === 'source' || (bili && m.type === 'inspect')) {
    const { paths, ...info } = await source(m.track || '')
    return info
  }
  if (m.type === 'cacheRead' || m.type === 'cacheWrite') return cacheCommand(m)
  if (!key) throw Error('missing')
  if (m.type === 'visionState') {
    if (
      m.model !== model ||
      (provider === 'openai' && !(await chrome.permissions.contains(openAIPermission)))
    )
      throw Error('permission')
    return authorization(tabId, m)
  }
  if (m.type === 'vision') return review(tabId, m, model, key, slot, () => source(''))
  if (m.type === 'contextNotified') {
    await local.set({ contextNotified: true })
    return {}
  }
  if (m.type === 'ahead' && pref.sync !== false && pref.asr !== false && Number.isFinite(m.time)) {
    if (bili) {
      const meta = await source('')
      if (meta.error || !meta.canListen || meta.audioSource !== m.audioTrack) return {}
      const result = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        world: 'MAIN',
        func: (id: string, track: string, time: number, last: number) =>
          (window as any).__shuangmuBiliAudio?.(id, track, time, last) ?? null,
        args: [m.id, m.audioTrack, m.time, m.last],
      })
      return result[0]?.result ?? {}
    }
    const result = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'MAIN',
      func: (id: string, time: number, last: number) =>
        (window as any).__shuangmuBufferedAudio?.(id, time, last) ?? null,
      args: [m.id, m.time, m.last],
    })
    return result[0]?.result ?? {}
  }
  const audio = m.type === 'recognize'
  const summary = m.type === 'summary'
  if (!audio && !summary && m.type !== 'translate') throw Error('read')
  const enabled = pref.context !== false
  if (m.contextEnabled !== enabled) throw Error('stale')
  if (
    summary &&
    (!enabled ||
      m.model !== model ||
      typeof m.input?.excerpt !== 'string' ||
      !m.input.excerpt.trim() ||
      m.input.excerpt.length > 3000 ||
      JSON.stringify(m.input).length > 20000)
  )
    throw Error('format')
  let context = enabled && m.model === model ? readHints(m.context) : undefined
  const speech = audio || m.track === 'audio'
  if (speech && pref.asr === false) throw Error('audio')
  if (audio && (typeof m.pcm !== 'string' || m.pcm.length > encodedAudioLimit)) throw Error('audio')
  const batch: Batch = m.batch
  if (!audio && !summary) {
    if (!batch?.rows?.length || batch.rows.length > 24 || isChinese(batch.lang))
      throw Error('format')
    if (JSON.stringify(m).length > 25000) {
      if (JSON.stringify({ ...m, context: undefined }).length > 25000) throw Error('format')
      context = undefined
    }
  }
  // A tab can still have an older request queued when a settings change arrives.
  async function checkAccess() {
    if (
      bili &&
      (!(await chrome.permissions.contains(biliPermission)) ||
        playbackId((await chrome.tabs.get(tabId!)).url || 'about:blank') !== m.id)
    )
      throw Error('stale')
    const latest = await local.get(['provider', field, 'revision', 'asr', 'context', 'openaiModel'])
    if ((latest.context !== false) !== enabled || (summary && service(latest).model !== model))
      throw Error('stale')
    if (
      service(latest).provider !== provider ||
      (latest.revision ?? '') !== revision ||
      latest[field] !== key
    )
      throw Error('missing')
    if (speech && latest.asr === false) throw Error('audio')
    if (provider === 'openai' && !(await chrome.permissions.contains(openAIPermission)))
      throw Error('permission')
  }
  async function beforeSend() {
    const fatal = (await session.get(fatalKey))[fatalKey]
    if (fatal === 'auth' || fatal === 'funds') throw Error(fatal)
    await checkAccess()
    signal.throwIfAborted()
  }
  await checkAccess()
  const job = { token: m.token, controller: new AbortController(), speech }
  const signal = job.controller.signal
  if (summary) {
    stopSummary(tabId)
    summaries.set(tabId, job)
    try {
      return await slot(async () => {
        await beforeSend()
        const current = await chrome.tabs.get(tab.id!)
        if (!current.url || playbackId(current.url) !== m.id) return {}
        const meta = await source('')
        if (
          meta.error ||
          (bili && meta.audioSource !== m.audioTrack) ||
          (speech ? !meta.canListen : !meta.tracks?.some((t) => t.id === m.track))
        )
          return {}
        signal.throwIfAborted()
        const data = await summarize(m.input, key, signal, model)
        return { data }
      }, true)
    } finally {
      if (summaries.get(tabId) === job) summaries.delete(tabId)
    }
  }
  const queue = bili && m.supplement && speech && !audio ? supplements : jobs
  const independent = !audio && (m.manual === true || m.review === true)
  if (independent) {
    const set = checks.get(tabId) ?? new Set<Job>()
    set.add(job)
    checks.set(tabId, set)
  } else {
    queue.get(tabId)?.controller.abort()
    queue.set(tabId, job)
  }
  try {
    if (audio)
      return await slot(async () => {
        signal.throwIfAborted()
        // Recheck late caption tracks and ad transitions before sending any audio.
        const meta = await source('')
        if (
          meta.error ||
          (!bili && meta.tracks?.length !== 0) ||
          !meta.canListen ||
          meta.audioSource !== m.audioTrack
        )
          throw Error('recheck')
        await beforeSend()
        const text = await recognize(m.pcm, key, signal, provider, context)
        signal.throwIfAborted()
        if (bili && m.probe) {
          const detection = await chrome.i18n.detectLanguage(text).catch(() => null)
          const lang = detection?.isReliable ? detection.languages[0]?.language : undefined
          return { text, lang }
        }
        return { text }
      })
    return await slot(async () => {
      signal.throwIfAborted()
      await beforeSend()
      if (bili) {
        const meta = await source('')
        if (
          meta.error ||
          meta.audioSource !== m.audioTrack ||
          (speech ? !meta.canListen : !meta.tracks?.some((t) => t.id === m.track))
        )
          throw Error('stale')
        signal.throwIfAborted()
      }
      const groups = await translate(batch, key, signal, m.previous, model, context, speech, {
        technical: m.technical === true,
        review: m.review === true,
        manual: m.manual === true,
      })
      signal.throwIfAborted()
      return { groups }
    })
  } catch (err) {
    if (signal.aborted) throw Error('stale')
    if (err instanceof Error && ['auth', 'funds'].includes(err.message))
      await session.set({ [fatalKey]: err.message })
    throw err
  } finally {
    if (independent) {
      const set = checks.get(tabId)
      set?.delete(job)
      if (!set?.size) checks.delete(tabId)
    }
    if (queue.get(tabId) === job) queue.delete(tabId)
  }
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  void handle(message, sender).then(reply, (err) =>
    reply({
      error: [
        'budget',
        'format',
        'auth',
        'funds',
        'rate',
        'network',
        'missing',
        'audio',
        'recheck',
        'stale',
        'model',
        'speechModel',
        'speechFormat',
        'permission',
        'request',
        'region',
        'refused',
      ].includes(err.message)
        ? err.message
        : 'read',
    }),
  )
  return true
})
