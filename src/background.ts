import {
  authorization,
  configure,
  review,
  cancelVision,
  stopVision,
  forgetVideo,
} from './vision/access'
import { youtube } from './youtube'
import { contextMinutes, readHints } from './context'
import { summarize, translate } from './translation'
import { openAIPermission, service } from './providers'
import { type Batch, type Group, isChinese } from './core'
import { readFonts } from './fonts'
import { recognize } from './asr'

const local = chrome.storage.local,
  session = chrome.storage.session
const restricted = local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
type Job = { token: string; controller: AbortController; speech: boolean }
const jobs = new Map<number, Job>()
const summaries = new Map<number, Job>()
function stopSummary(id: number) {
  summaries.get(id)?.controller.abort()
  summaries.delete(id)
}
function cancel(id: number) {
  jobs.get(id)?.controller.abort()
  jobs.delete(id)
}
chrome.tabs.onRemoved.addListener((id) => {
  cancel(id)
  forgetVideo(id)
  stopSummary(id)
})
async function broadcast(message: object) {
  for (const tab of await chrome.tabs.query({ url: 'https://www.youtube.com/*' }))
    if (tab.id) void chrome.tabs.sendMessage(tab.id, message).catch(() => {})
}
function restart() {
  cancelVision()
  for (const id of jobs.keys()) cancel(id)
  for (const id of summaries.keys()) stopSummary(id)
  void broadcast({ type: 'refresh' })
}
async function permissionChanged(change: chrome.permissions.Permissions) {
  if (change.origins?.length && (await local.get('provider')).provider === 'openai') restart()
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
      if (changes.asr.newValue === false) for (const [id, job] of jobs) if (job.speech) cancel(id)
      if (changes.asr.newValue === false)
        for (const [id, job] of summaries) if (job.speech) stopSummary(id)
      void broadcast({ type: 'asrSetting', enabled: changes.asr.newValue !== false })
    }
    if (changes.fonts) void broadcast({ type: 'fonts', fonts: readFonts(changes.fonts.newValue) })
  }
})
let write = Promise.resolve()
function save(name: string, groups: Group[]) {
  write = write
    .then(async () => {
      const saved = await session.get(null)
      const entries = Object.entries(saved)
        .filter(([k]) => k.startsWith('cc:'))
        .sort((a, b) => (a[1] as any).at - (b[1] as any).at)
      let bytes = await session.getBytesInUse(null)
      const drop: string[] = []
      for (const [k, v] of entries) {
        if (bytes < 4 * 1024 * 1024 - 64000) break
        drop.push(k)
        bytes -= new TextEncoder().encode(JSON.stringify(v)).length + k.length
      }
      if (drop.length) await session.remove(drop)
      await session.set({ [name]: { groups, at: Date.now() } })
    })
    .catch(() => {})
  return write
}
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
  if (m.type === 'configureVision') return configure(m, sender)
  const tabId = sender.tab?.id
  const u = new URL(sender.url || 'about:blank')
  if (
    sender.id !== chrome.runtime.id ||
    sender.frameId !== 0 ||
    tabId == null ||
    u.origin !== 'https://www.youtube.com'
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
    if (jobs.get(tabId)?.token === m.token) cancel(tabId)
    return {}
  }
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
  if (!key || m.provider !== provider || m.revision !== revision) throw Error('missing')
  if (!/^[a-zA-Z0-9_-]{11}$/.test(m.id)) throw Error('read')
  // Use the current tab, not sender.url, which can predate SPA navigation.
  const tab = await chrome.tabs.get(tabId)
  if (
    !tab.url ||
    new URL(tab.url).pathname !== '/watch' ||
    new URL(tab.url).searchParams.get('v') !== m.id
  )
    throw Error('read')
  async function source(track: string) {
    const result = await chrome.scripting.executeScript({
      target: { tabId: tab.id!, frameIds: [0] },
      world: 'MAIN',
      func: youtube,
      args: [m.id, track],
    })
    return result[0]?.result || { error: 'read' }
  }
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
  if (m.type === 'source') return source(m.track || '')
  if (m.type === 'ahead' && pref.sync !== false && pref.asr !== false && Number.isFinite(m.time)) {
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
  if (audio && (typeof m.pcm !== 'string' || m.pcm.length > 256000)) throw Error('audio')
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
        if (!current.url || new URL(current.url).searchParams.get('v') !== m.id) return {}
        const meta = await source('')
        if (meta.error || (speech ? !meta.canListen : !meta.tracks?.some((t) => t.id === m.track)))
          return {}
        signal.throwIfAborted()
        const data = await summarize(m.input, key, signal, model)
        return { data }
      }, true)
    } finally {
      if (summaries.get(tabId) === job) summaries.delete(tabId)
    }
  }
  cancel(tabId)
  jobs.set(tabId, job)
  try {
    if (audio)
      return await slot(async () => {
        signal.throwIfAborted()
        // Recheck late caption tracks and ad transitions before sending any audio.
        const meta = await source('')
        if (meta.error || meta.tracks?.length !== 0 || !meta.canListen) throw Error('recheck')
        await beforeSend()
        const text = await recognize(m.pcm, key, signal, provider, context)
        signal.throwIfAborted()
        return { text }
      })
    const signature = JSON.stringify([
      m.id,
      m.track,
      provider,
      model,
      3,
      enabled,
      batch,
      m.previous,
      context,
    ])
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signature))
    const name = 'cc:' + btoa(String.fromCharCode(...new Uint8Array(hash)))
    const data = (await session.get(name))[name] as { groups: Group[] } | undefined
    signal.throwIfAborted()
    if (data?.groups) {
      void save(name, data.groups)
      return { groups: data.groups }
    }
    return await slot(async () => {
      signal.throwIfAborted()
      await beforeSend()
      const groups = await translate(batch, key, signal, m.previous, model, context, speech)
      if (!signal.aborted) await save(name, groups)
      return { groups }
    })
  } catch (err) {
    if (signal.aborted) throw Error('stale')
    if (err instanceof Error && ['auth', 'funds'].includes(err.message))
      await session.set({ [fatalKey]: err.message })
    throw err
  } finally {
    if (jobs.get(tabId) === job) jobs.delete(tabId)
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
