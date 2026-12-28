export const biliOrigin = 'https://www.bilibili.com'
export const biliPermission = { origins: [biliOrigin + '/*'] }
export const sites = ['https://www.youtube.com/*', ...biliPermission.origins]

export function playbackId(url: string) {
  const u = new URL(url)
  if (u.origin === 'https://www.youtube.com' && u.pathname === '/watch') {
    const id = u.searchParams.get('v') || ''
    return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : ''
  }
  if (u.origin !== biliOrigin) return ''
  const video = /^\/video\/(BV[\da-zA-Z]{10}|av\d{1,18})\/?$/.exec(u.pathname)
  const part = u.searchParams.get('p') ?? '1'
  return video && /^[1-9]\d{0,5}$/.test(part) ? 'bili:' + video[1] + ':' + part : ''
}
export function validId(id: unknown) {
  return (
    typeof id === 'string' &&
    /^(?:[\w-]{11}|bili:(?:BV[\da-zA-Z]{10}|av\d{1,18}):[1-9]\d{0,5})$/.test(id)
  )
}
