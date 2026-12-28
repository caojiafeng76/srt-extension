import { limit, usage } from './budget'
import { service } from '../providers'
const el = (id: string) => document.getElementById(id)!
const action = el('visionAction') as HTMLButtonElement
const panel = el('visionConsent')
const tier = el('visionLimit') as HTMLSelectElement
const { local } = chrome.storage
type Playback = { id: string; instance: string; scope: string; visionStatus: string }
export function settings(tab: number | undefined, info: () => Playback | undefined) {
  let target: ReturnType<typeof current> | undefined
  let rev = 0
  let error = ''
  function current() {
    const data = info()
    return { id: data?.id, instance: data?.instance, tab }
  }
  async function update() {
    const seq = ++rev
    const p = await local.get([
      'provider',
      'openaiModel',
      'visionGrant:openai',
      'visionGrant:deepseek',
      'visionGrant:bili:deepseek',
      'visionGrant:bili:openai',
      'visionUsage',
      'visionLimit',
    ])
    if (seq !== rev) return
    const { provider, model, name } = service(p)
    const data = info()
    const always = !!p['visionGrant:' + (data?.id.startsWith('bili:') ? 'bili:' : '') + provider]
    const once = !always && data?.scope === 'once'
    const on = always || once
    const n = limit(p.visionLimit)
    let used: number
    try {
      used = usage(p.visionUsage).length
    } catch {
      used = n
      error = '用量读取失败，已暂停画面分析'
    }
    tier.value = String(n)
    el('visionUsage').textContent = '近 60 分钟 ' + used + ' / ' + n + ' 张'
    el('visionModel').textContent = name + ' · ' + model
    el('visionState').textContent =
      error ||
      (on
        ? [always ? '已记住授权' : '仅当前视频', used >= n ? '已达上限' : data?.visionStatus]
            .filter(Boolean)
            .join(' · ')
        : '已关闭，开启后发送视频画面')
    action.textContent = on ? '关闭并撤销' : '开启'
    action.disabled = !on && !data?.instance
    action.title = action.disabled ? '请先打开支持的视频' : ''
    action.onclick = () => {
      error = ''
      if (on) {
        void confirmScope('off', provider, model, current())
        return
      }
      target = current()
      panel.hidden = false
      action.hidden = true
      el('visionRecipient').textContent = name + '（' + model + '）'
      el('visionOnce').onclick = () => void confirmScope('once', provider, model, target!)
      el('visionRemember').onclick = () => void confirmScope('always', provider, model, target!)
      panel.scrollIntoView({ block: 'nearest' })
    }
    if (
      target &&
      (target.instance !== data?.instance ||
        !el('visionRecipient').textContent?.includes(model) ||
        on)
    )
      cancel()
  }
  function cancel() {
    panel.hidden = true
    action.hidden = false
    target = undefined
  }
  async function confirmScope(
    scope: string,
    provider: string,
    model: string,
    play: ReturnType<typeof current>,
  ) {
    cancel()
    action.disabled = true
    try {
      const res = await chrome.runtime.sendMessage({
        ...play,
        type: 'configureVision',
        scope,
        provider,
        model,
      })
      if (res?.error)
        el('visionState').textContent = error =
          res.error === 'missing' ? '请先保存密钥并授权接口' : '视频或模型已变化，请重新开启'
      else await update()
    } catch {
      el('visionState').textContent = error = '画面设置保存失败'
    } finally {
      action.disabled = false
    }
  }
  tier.onchange = () => void local.set({ visionLimit: limit(Number(tier.value)) }).then(update)
  el('visionCancel').onclick = cancel
  return update
}
