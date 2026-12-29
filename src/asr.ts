import type { VideoHints } from './context'
import { openAIOrigin } from './providers'
import { openAIError } from './openai'
import { RateError } from './schedule'
import { wave } from './audio'

export async function recognize(
  pcm: string,
  key: string,
  signal: AbortSignal,
  provider = 'deepseek',
  context?: VideoHints,
) {
  const body = new FormData()
  body.append('file', wave(pcm), 'speech.wav')
  const openAI = provider === 'openai'
  if (openAI) {
    body.append('model', 'gpt-transcribe')
    if (context) {
      const prompt = [context.title, context.summary, context.recent]
        .filter(Boolean)
        .join(' ')
        .replace(/[<>\r\n]/gu, ' ')
        .slice(0, 480)
      if (prompt) body.append('prompt', prompt)
      for (const term of context.terms) body.append('keywords[]', term.source)
    }
  }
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
  if (!response.ok && openAI) {
    const code = await openAIError(response, true)
    if (code === 'rate') throw new RateError(response)
    throw Error(code)
  }
  if (response.status === 429) throw new RateError(response)
  if (!response.ok)
    throw Error(
      (
        {
          400: 'audio',
          401: 'auth',
          402: 'funds',
          403: 'speechModel',
          404: 'speechModel',
          413: 'audio',
          422: 'audio',
        } as Record<number, string>
      )[response.status] || 'network',
    )
  const data = await response.json().catch(() => null)
  if (typeof data?.text !== 'string' || data.text.length > 2500)
    throw Error(openAI ? 'speechFormat' : 'format')
  return data.text.trim() as string
}
