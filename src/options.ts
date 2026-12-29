import { biliPermission } from './sites'
import { contextMinutes } from './context'
import { openAIPermission, service } from './providers'
import { el, result, clearCache, setupAppearance } from './appearance'
import { setupLocalFonts } from './localFonts'

const key = el<HTMLInputElement>('key'),
  auto = el<HTMLInputElement>('auto'),
  smartCache = el<HTMLInputElement>('smartCache')
const local = chrome.storage.local
const provider = el<HTMLSelectElement>('provider')
const model = el<HTMLSelectElement>('model')
const grant = el<HTMLButtonElement>('grant')
let selected = service({})
function mask(set: boolean) {
  key.value = ''
  key.placeholder = set ? '已保存 · 输入新密钥可替换' : '输入 sk- 开头的密钥'
  el('remove').hidden = !set
}
async function showService() {
  const prefs = await local.get(['provider', 'openaiModel', 'key', 'openaiKey'])
  selected = service({ provider: prefs.provider, openaiModel: prefs.openaiModel })
  const openAI = selected.provider === 'openai'
  provider.value = selected.provider
  el('modelRow').hidden = !openAI
  if (openAI) model.value = selected.model
  el('keyLabel').textContent = selected.name + ' API Key'
  el('destination').textContent = selected.name
  el<HTMLAnchorElement>('getKey').href = openAI
    ? 'https://platform.openai.com/api-keys'
    : 'https://platform.deepseek.com/api_keys'
  mask(!!prefs[selected.field])
  grant.hidden = !openAI || (await chrome.permissions.contains(openAIPermission))
}

function busy(value: boolean) {
  for (const control of [
    provider,
    model,
    grant,
    key,
    el<HTMLButtonElement>('save'),
    el<HTMLButtonElement>('remove'),
  ])
    control.disabled = value
}

async function switchProvider() {
  const next = provider.value
  key.value = ''
  busy(true)
  try {
    if (next === 'openai' && !(await chrome.permissions.request(openAIPermission))) {
      result('未授权', true)
      return
    }
    if (next !== selected.provider)
      await local.set({ provider: next, revision: crypto.randomUUID() })
    result('')
  } catch {
    result('授权或切换失败', true)
  } finally {
    await showService().finally(() => busy(false))
  }
}

async function init() {
  await local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })

  const navigation = document.querySelectorAll<HTMLButtonElement>('nav [data-panel]')
  for (const button of navigation)
    button.onclick = () => {
      for (const item of navigation) {
        const active = item === button
        el(item.dataset.panel!).hidden = !active
        if (active) item.setAttribute('aria-current', 'page')
        else item.removeAttribute('aria-current')
      }
      result('')
      window.scrollTo(0, 0)
    }
  await setupAppearance(true)
  setupLocalFonts()
  const prefs = await local.get([
    'auto',
    'asr',
    'sync',
    'context',
    'contextMinutes',
    'smartReview',
    'smartCache',
  ])
  const bili = el<HTMLInputElement>('bili')
  async function checkBili() {
    bili.checked = await chrome.permissions.contains(biliPermission)
  }
  await checkBili()
  chrome.permissions.onRemoved.addListener(() => void checkBili())
  bili.onchange = async () => {
    bili.disabled = true
    try {
      const ok = bili.checked
        ? await chrome.permissions.request(biliPermission)
        : await chrome.permissions.remove(biliPermission)
      if (!ok) result('网站权限未变更', true)
      const res = await chrome.runtime.sendMessage({ type: 'biliPermission' })
      if (res?.error) throw Error()
    } catch {
      result('B 站设置失败，请重试', true)
    } finally {
      await checkBili()
      bili.disabled = false
    }
  }

  const sync = el<HTMLInputElement>('sync')
  sync.checked = prefs.sync !== false
  sync.onchange = () => void local.set({ sync: sync.checked })
  const asr = el<HTMLInputElement>('asr')
  asr.checked = prefs.asr !== false
  asr.onchange = () => void local.set({ asr: asr.checked })
  const smart = el<HTMLInputElement>('smartReview')
  smart.checked = prefs.smartReview !== false
  // Re-enabling applies to new drafts only, even after a reload.
  smart.onchange = () =>
    void local.set({ smartReview: smart.checked, reviewRevision: crypto.randomUUID() })
  smartCache.checked = prefs.smartCache !== false
  smartCache.onchange = () =>
    void local.set({ smartCache: smartCache.checked }).catch(() => {
      smartCache.checked = !smartCache.checked
      result('预缓存设置保存失败', true)
    })
  const context = el<HTMLInputElement>('context')
  const minutes = el<HTMLSelectElement>('contextMinutes')
  function showContext() {
    el('intervalRow').hidden = el('contextHint').hidden = !context.checked
  }
  context.checked = prefs.context !== false
  minutes.value = String(contextMinutes(prefs.contextMinutes))
  showContext()
  context.onchange = () => {
    showContext()
    void local.set({ context: context.checked })
  }
  minutes.onchange = () => void local.set({ contextMinutes: Number(minutes.value) })
  auto.checked = prefs.auto !== false
  await showService()
  busy(false)
  provider.onchange = grant.onclick = () =>
    void switchProvider().catch(() => result('设置读取失败', true))
  model.onchange = async () => {
    try {
      await local.set({ openaiModel: model.value })
      result('已保存')
    } catch {
      await showService()
      result('模型保存失败', true)
    }
  }
  chrome.permissions.onRemoved.addListener(() => void showService())

  auto.onchange = async () => {
    await local.set({ auto: auto.checked })
  }
  document.querySelector('form')!.onsubmit = async (e) => {
    e.preventDefault()
    const value = key.value.trim()
    if (!/^sk-[\x21-\x7e]{8,}$/.test(value)) return result('请检查密钥格式', true)
    busy(true)
    try {
      const { fatal, field } = selected
      await chrome.storage.session.remove(fatal)
      await local.set({ [field]: value, revision: crypto.randomUUID() })
      mask(true)
      result('已保存')
    } catch {
      result('保存失败', true)
    } finally {
      busy(false)
    }
  }
  el('remove').onclick = async () => {
    if (!confirm('删除本机保存的 ' + selected.name + ' 密钥？')) return
    await local.remove(selected.field)
    mask(false)
    result('密钥已删除')
  }

  el('clear').onclick = () => void clearCache()
}
void init().catch(() => result('设置读取失败', true))
