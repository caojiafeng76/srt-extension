import { wave } from './audio'

export async function recognize(pcm: string, key: string, signal: AbortSignal) {
  const body = new FormData()
  body.append('file', wave(pcm), 'speech.wav')
  signal.throwIfAborted()
  let response: Response
  try {
    response = await fetch('https://api.deepseek.com/v1/tools/asr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key },
      body,
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(18000)]),
    })
  } catch {
    throw Error('network')
  }
  if (!response.ok)
    throw Error(
      ({ 400: 'audio', 401: 'auth', 402: 'funds', 413: 'audio', 429: 'rate' } as Record<number, string>)[
        response.status
      ] || 'network',
    )
  const data = await response.json().catch(() => null)
  if (typeof data?.text !== 'string' || data.text.length > 2500) throw Error('format')
  return data.text.trim() as string
}
