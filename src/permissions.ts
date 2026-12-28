import { biliPermission, playbackId } from './sites'

const script = 'shuangmu-bilibili'
const audioScript = 'shuangmu-bilibili-audio'
export function manageBili(stop: (id: number) => void) {
  let chain = Promise.resolve()
  async function sync() {
    const enabled = await chrome.permissions.contains(biliPermission)
    const registered = (
      await chrome.scripting.getRegisteredContentScripts({ ids: [script, audioScript] })
    ).map((x) => x.id)
    if (!enabled) {
      if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: registered })
      // Tab URLs may already be inaccessible after external revocation.
      for (const { id } of await chrome.tabs.query({}))
        if (id != null) {
          stop(id)
          void chrome.tabs.sendMessage(id, { type: 'biliDisabled' }).catch(() => {})
        }
      return
    }
    const common = {
      matches: ['https://www.bilibili.com/video/*'],
      runAt: 'document_start' as const,
    }
    const missing: chrome.scripting.RegisteredContentScript[] = []
    if (!registered.includes(audioScript))
      missing.push({ ...common, id: audioScript, world: 'MAIN', js: ['biliPreload.js'] })
    if (!registered.includes(script)) missing.push({ ...common, id: script, js: ['player.js'] })
    if (missing.length) await chrome.scripting.registerContentScripts(missing)
    for (const tab of await chrome.tabs.query({ url: biliPermission.origins })) {
      if (!tab.id || !tab.url || !playbackId(tab.url)) continue
      await chrome.scripting
        .executeScript({ target: { tabId: tab.id }, world: 'MAIN', files: ['biliPreload.js'] })
        .catch(() => {})
      await chrome.scripting
        .executeScript({ target: { tabId: tab.id }, files: ['player.js'] })
        .catch(() => {})
    }
  }
  function update() {
    chain = chain.catch(() => {}).then(sync)
    return chain
  }
  chrome.runtime.onInstalled.addListener(() => void update())
  chrome.runtime.onStartup.addListener(() => void update())
  function changed(p: chrome.permissions.Permissions) {
    if (p.origins?.some((o) => biliPermission.origins.includes(o))) void update()
  }
  chrome.permissions.onAdded.addListener(changed)
  chrome.permissions.onRemoved.addListener(changed)
  return update
}
