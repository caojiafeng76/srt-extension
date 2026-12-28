import { playbackId } from './sites'

// The CC menu can load a complete timed track even when /x/player/v2 only
// advertises its language. Keep the player's own clear JSON, never its URL.
export function observeBiliCaptions() {
  const page = window as any
  if (page.__shuangmuBiliCaptions || typeof XMLHttpRequest === 'undefined') return
  const major =
    '#bilibili-player .bpx-player-ctrl-subtitle-major .bpx-player-ctrl-subtitle-language-item'
  const active = () => document.querySelector<HTMLElement>(major + '.bpx-state-active')
  const language = (item?: HTMLElement | null) => item?.dataset.lan?.toLowerCase()
  let owner = ''
  const files = new Map<string, unknown[]>()
  // With bilingual CC enabled both files can arrive while the primary
  // menu item is English. Do not mistake the Chinese secondary for it.
  function englishBody(body: unknown): body is unknown[] {
    if (!Array.isArray(body) || !body.length) return false
    const sample = body
      .slice(0, 30)
      .map((c) => c?.content)
      .join(' ')
    return (sample.match(/[a-z]/gi)?.length ?? 0) > (sample.match(/\p{Script=Han}/gu)?.length ?? 0)
  }
  const subtitleURL =
    /^(?:https:)?\/\/(?:aisubtitle\.hdslb\.com|subtitle\.bilibili\.com|i[012]\.hdslb\.com|s1\.hdslb\.com)\/bfs\/subtitle\//i
  let part = playbackId(performance.getEntriesByType('navigation')[0]?.name || location.href)
  let since = 0
  page.navigation?.addEventListener('currententrychange', () => {
    const next = playbackId(location.href)
    if (part === next) return
    part = next
    since = performance.now()
    clear()
  })
  let enabled = false
  let epoch = 0
  function clear() {
    epoch++
    owner = ''
    files.clear()
  }
  window.addEventListener('pagehide', clear)
  window.addEventListener('sm-bili-captions', (event) => {
    enabled = (event as CustomEvent).detail === true
    if (!enabled) clear()
  })
  function current() {
    const id = playbackId(location.href)
    const m = page.player?.getManifest?.()
    if (!id || !m?.cid || m.episodeId) return
    const [, bv, part] = id.split(':')
    if ((m.bvid !== bv && 'av' + m.aid !== bv) || String(m.p ?? 1) !== part) return
    return id + ':' + m.cid
  }

  const open = XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.open = new Proxy(open, {
    apply(fn, xhr: XMLHttpRequest, args) {
      const result = Reflect.apply(fn, xhr, args)
      try {
        if (!enabled || typeof args[1] !== 'string' || !subtitleURL.test(args[1])) return result
        const key = current()
        const lan = language(active())
        if (!key || !lan || !/^(ai-)?en(-|$)/.test(lan)) return result
        const generation = epoch
        xhr.addEventListener(
          'loadend',
          () => {
            try {
              if (
                generation !== epoch ||
                key !== current() ||
                xhr.status !== 200 ||
                language(active()) !== lan
              )
                return
              const file = xhr.responseType === 'json' ? xhr.response : JSON.parse(xhr.responseText)
              if (!englishBody(file?.body)) return
              if (owner !== key) files.clear()
              owner = key
              files.set(lan, file.body)
            } catch {
              /* not a plain JSON track */
            }
          },
          { once: true },
        )
      } catch {
        /* never interrupt the player */
      }
      return result
    },
  })

  page.__shuangmuBiliCaptions = async (id: string, cid: number, lan: string) => {
    const key = id + ':' + cid
    const generation = epoch
    const valid = () => enabled && generation === epoch && key === current()
    if (!/^(ai-)?en(-|$)/.test(lan) || !valid()) return
    const saved = () => (owner === key ? files.get(lan) : undefined)
    if (saved()) return saved()
    const find = () =>
      Array.from(document.querySelectorAll<HTMLElement>(major)).find((e) => language(e) === lan)
    for (let i = 0; i < 20 && valid() && !find(); i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    if (!valid()) return
    if (saved()) return saved()
    const item = find()
    if (!item) return
    const before = active()
    // When the user enabled CC first, the player may already have the file
    // in memory. Reuse only an unambiguous resource from this part.
    if (before === item && part === id) {
      const urls = new Set(
        performance
          .getEntriesByType('resource')
          .filter((e) => e.startTime >= since && subtitleURL.test(e.name))
          .map((e) => e.name),
      )
      if (urls.size === 1) {
        try {
          const file = await fetch([...urls][0], {
            credentials: 'omit',
            redirect: 'error',
            signal: AbortSignal.timeout(3500),
          })
          if (file.ok) {
            const { body } = await file.json()
            if (valid() && active() === item && englishBody(body)) return body
          }
        } catch {
          /* the player's own request may still be finishing */
        }
      }
      if (!valid() || active() !== item) return
    }
    const close = document.querySelector<HTMLElement>(
      '#bilibili-player .bpx-player-ctrl-subtitle-close-switch',
    )
    const restore = before ?? close
    if (!restore) return
    // Let Bilibili handle access, choice of CDN and loading. Never undo a
    // subsequent user choice or apply the old part's setting to the new one.
    try {
      if (before !== item) item.click()
      for (let i = 0; i < 40 && valid(); i++) {
        if (saved()) return saved()
        if (i > 2 && language(active()) !== lan) return
        await new Promise((resolve) => setTimeout(resolve, 75))
      }
    } finally {
      if (before !== item && restore.isConnected && active() === item && current() === key)
        restore.click()
    }
  }
}
