import { youtube } from './youtube'
import { model, translate } from './deepseek'
import { type Batch, type Group, isChinese } from './core'
import { readFonts } from './fonts'
import { recognize } from './asr'

const local = chrome.storage.local,
  session = chrome.storage.session
const restricted = local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
const jobs = new Map<number, { token: string; controller: AbortController; speech: boolean }>()
function cancel(id: number) {
  jobs.get(id)?.controller.abort()
  jobs.delete(id)
}
chrome.tabs.onRemoved.addListener(cancel)
async function broadcast(message: object) {
  for (const tab of await chrome.tabs.query({ url: 'https://www.youtube.com/*' }))
    if (tab.id) void chrome.tabs.sendMessage(tab.id, message).catch(() => {})
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  if (changes.key) void session.remove('fatal')
  if (changes.key || changes.auto) {
    for (const id of jobs.keys()) cancel(id)
    void broadcast({ type: 'refresh' })
  } else {
    if (changes.sync) void broadcast({ type: 'syncSetting', enabled: changes.sync.newValue !== false })
    if (changes.asr) {
      if (changes.asr.newValue === false) for (const [id, job] of jobs) if (job.speech) cancel(id)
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
async function slot<T>(run: () => Promise<T>) {
  if (active >= 2) await new Promise<void>((resolve) => queue.push(resolve))
  else active++
  try {
    return await run()
  } finally {
    const next = queue.shift()
    if (next) next()
    else active--
  }
}
async function handle(m: any, sender: chrome.runtime.MessageSender) {
  await restricted
  const tabId = sender.tab?.id
  const u = new URL(sender.url || 'about:blank')
  if (
    sender.id !== chrome.runtime.id ||
    sender.frameId !== 0 ||
    tabId == null ||
    u.origin !== 'https://www.youtube.com'
  )
    throw Error('read')
  if (m.type === 'stop') {
    if (jobs.get(tabId)?.token === m.token) cancel(tabId)
    return {}
  }
  const pref = await local.get(['key', 'mode', 'auto', 'fonts', 'asr', 'sync'])
  if (m.type === 'prefs')
    return {
      keySet: !!pref.key,
      mode: pref.mode ?? 'zh',
      auto: pref.auto !== false,
      asr: pref.asr !== false,
      sync: pref.sync !== false,
      fonts: readFonts(pref.fonts),
    }
  if (!pref.key) throw Error('missing')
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
  if (!audio && m.type !== 'translate') throw Error('read')
  const speech = audio || m.track === 'audio'
  if (speech && pref.asr === false) throw Error('audio')
  if (audio && (typeof m.pcm !== 'string' || m.pcm.length > 256000)) throw Error('audio')
  const batch: Batch = m.batch
  if (
    !audio &&
    (!batch.rows.length ||
      batch.rows.length > 24 ||
      isChinese(batch.lang) ||
      JSON.stringify(m).length > 25000)
  )
    throw Error('format')
  const job = { token: m.token, controller: new AbortController(), speech }
  cancel(tabId)
  jobs.set(tabId, job)
  const signal = job.controller.signal
  try {
    if (audio)
      return await slot(async () => {
        signal.throwIfAborted()
        // Recheck late caption tracks and ad transitions before sending any audio.
        const meta = await source('')
        if (meta.error || meta.tracks?.length !== 0 || !meta.canListen) throw Error('recheck')
        const latest = await local.get(['key', 'asr'])
        if (!latest.key || latest.key !== pref.key || latest.asr === false) throw Error('missing')
        const { fatal } = await session.get('fatal')
        if (fatal === 'auth' || fatal === 'funds') throw Error(fatal)
        signal.throwIfAborted()
        return { text: await recognize(m.pcm, String(latest.key), signal) }
      })
    const signature = JSON.stringify([m.id, m.track, model, 2, batch])
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signature))
    const name = 'cc:' + btoa(String.fromCharCode(...new Uint8Array(hash)))
    const data = (await session.get(name))[name] as { groups: Group[] } | undefined
    if (data?.groups) {
      void save(name, data.groups)
      return { groups: data.groups }
    }
    return await slot(async () => {
      signal.throwIfAborted()
      const latest = await local.get('key')
      if (!latest.key || pref.key !== latest.key) throw Error('missing')
      const { fatal } = await session.get('fatal')
      if (fatal === 'auth' || fatal === 'funds') throw Error(fatal)
      const groups = await translate(batch, String(latest.key), signal, m.previous)
      if (!signal.aborted) await save(name, groups)
      return { groups }
    })
  } catch (err) {
    if (!signal.aborted && err instanceof Error && ['auth', 'funds'].includes(err.message))
      await session.set({ fatal: err.message })
    throw err
  } finally {
    if (jobs.get(tabId) === job) jobs.delete(tabId)
  }
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  void handle(message, sender).then(reply, (err) =>
    reply({
      error: ['format', 'auth', 'funds', 'rate', 'network', 'missing', 'audio', 'recheck'].includes(
        err.message,
      )
        ? err.message
        : 'read',
    }),
  )
  return true
})
