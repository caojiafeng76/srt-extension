import { playbackId, biliPermission } from '../sites'
import { service, openAIPermission, type Model } from '../providers'
import { Budget, limit, usage, hour } from './budget'
import { validate, type Analysis } from './review'
import { analyze } from './api'

const { local, session } = chrome.storage
const budget = new Budget(local)
const work = new Map<number, { token: string; controller: AbortController }>()
const once = (tab: number) => 'visionOnce:' + tab
const saved = (provider: string, id?: string) =>
  'visionGrant:' + (id?.startsWith('bili:') ? 'bili:' : '') + provider
export function stopVision(tab: number, token?: string) {
  const current = work.get(tab)
  if (current && (!token || token === current.token)) {
    current.controller.abort()
    work.delete(tab)
  }
}
export function cancelVision() {
  for (const tab of work.keys()) stopVision(tab)
}
export function forgetVideo(tab: number) {
  stopVision(tab)
  void session.remove(once(tab))
}
export async function authorization(tab: number, m: any) {
  const field = saved(m.provider, m.id)
  const [p, s] = await Promise.all([
    local.get([field, 'visionLimit', 'visionUsage']),
    session.get(once(tab)),
  ])
  const temp = s[once(tab)] as { instance: string; provider: string; grant: string } | undefined
  const single = temp && temp.instance === m.instance && temp.provider === m.provider
  const times = usage(p.visionUsage)
  const cap = limit(p.visionLimit)
  return {
    grant: p[field] || (single ? temp.grant : ''),
    scope: p[field] ? 'always' : single ? 'once' : '',
    limit: cap,
    resumeAt: times.length >= cap ? times[times.length - cap] + hour : 0,
  }
}
async function checkPage(tab: number, m: any, token?: string) {
  const t = await chrome.tabs.get(tab)
  const url = new URL(t.url || 'about:blank')
  if (
    !t.active ||
    !m.id ||
    playbackId(url.href) !== m.id ||
    (m.id.startsWith('bili:') && !(await chrome.permissions.contains(biliPermission)))
  )
    throw Error('stale')
  const info = await chrome.tabs.sendMessage(tab, { type: 'visionCheck', token }, { frameId: 0 })
  if (!info || !m.instance || info.instance !== m.instance || info.id !== m.id || !info.ok)
    throw Error('stale')
}
// This route is never available to a message from a YouTube content script.
export async function configure(m: any, sender: chrome.runtime.MessageSender) {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html'))
    throw Error('permission')
  const p = await local.get(['provider', 'openaiModel', 'key', 'openaiKey'])
  const { provider, model, key } = service(p)
  if (m.provider !== provider || m.model !== model) throw Error('stale')
  if (m.scope === 'off') {
    await local.remove(saved(provider, m.id))
    if (m.tab) await session.remove(once(m.tab))
    return {}
  }
  if (!key || (provider === 'openai' && !(await chrome.permissions.contains(openAIPermission))))
    throw Error('missing')
  await checkPage(m.tab, m)
  const grant = crypto.randomUUID()
  if (m.scope === 'once')
    await session.set({
      [once(m.tab)]: { grant, instance: m.instance, provider, site: saved(provider, m.id) },
    })
  else if (m.scope === 'always') {
    const all = await session.get(null)
    await session.remove(
      Object.keys(all).filter(
        (k) =>
          k.startsWith('visionOnce:') &&
          ((all[k] as any)?.site ?? saved((all[k] as any)?.provider)) === saved(provider, m.id),
      ),
    )
    await local.set({ [saved(provider, m.id)]: grant })
  } else throw Error('format')
  return {}
}
export async function review(
  tab: number,
  m: any,
  model: Model,
  key: string,
  slot: <T>(fn: () => Promise<T>, low?: boolean, signal?: AbortSignal) => Promise<T>,
  source: () => Promise<any>,
) {
  validate(m.input)
  if (m.model !== model || !m.grant || !m.token || m.input.speech !== (m.track === 'audio'))
    throw Error('stale')
  const controller = new AbortController(),
    signal = controller.signal
  stopVision(tab)
  work.set(tab, { controller, token: m.token })
  async function check() {
    signal.throwIfAborted()
    const [pref, auth] = await Promise.all([
      local.get(['provider', 'openaiModel', 'revision', 'key', 'openaiKey', 'asr']),
      authorization(tab, m),
    ])
    const current = service(pref)
    if (
      auth.grant !== m.grant ||
      current.model !== model ||
      current.key !== key ||
      (pref.revision ?? '') !== m.revision ||
      (m.input.speech && pref.asr === false)
    )
      throw Error('stale')
    if (m.provider === 'openai' && !(await chrome.permissions.contains(openAIPermission)))
      throw Error('permission')
    await checkPage(tab, m, m.token)
    signal.throwIfAborted()
  }
  try {
    return await slot(
      async () => {
        await check()
        const meta = await source()
        if (
          meta.error ||
          meta.blocked ||
          (m.input.speech ? !meta.canListen : !meta.tracks?.some((t: any) => t.id === m.track))
        )
          throw Error('stale')
        let result!: Promise<Analysis>
        await budget.reserve(m.input.photos.length, check, (n) => {
          const input = { ...m.input, photos: m.input.photos.slice(-n) }
          result = analyze(model, key, input, signal)
          // Attach immediately, including when a mock provider rejects synchronously.
          void result.catch(() => {})
        })
        const data = await result
        await check()
        return { data }
      },
      true,
      signal,
    )
  } finally {
    if (work.get(tab)?.controller === controller) work.delete(tab)
  }
}
