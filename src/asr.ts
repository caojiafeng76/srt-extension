import { openAIOrigin } from './providers'
import { openAIError } from './openai'
import { wave } from './audio'

export async function recognize(
  pcm: string,
  key: string,
  signal: AbortSignal,
  provider = 'deepseek',
) {
  const body = new FormData()
  body.append('file', wave(pcm), 'speech.wav')
  const openAI = provider === 'openai'
  if (openAI) body.append('model', 'gpt-transcribe')
  signal.throwIfAborted()
  let response: Response
  try {
    response = await fetch(
      openAI ? openAIOrigin + '/v1/audio/transcriptions' : 'https://api.deepseek.com/v1/tools/asr',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key },
        body,
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(18000)]),
      },
    )
  } catch {
    throw Error('network')
  }
  if (!response.ok && openAI) throw Error(await openAIError(response, true))
  if (!response.ok)
    throw Error(
      (
        { 400: 'audio', 401: 'auth', 402: 'funds', 413: 'audio', 429: 'rate' } as Record<
          number,
          string
        >
      )[response.status] || 'network',
    )
  const data = await response.json().catch(() => null)
  if (typeof data?.text !== 'string' || data.text.length > 2500)
    throw Error(openAI ? 'speechFormat' : 'format')
  return data.text.trim() as string
}
