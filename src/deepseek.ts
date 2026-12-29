import { deepseek } from './providers'
import { RateError } from './schedule'

export async function deepSeekTranslation(
  prompt: string,
  input: string,
  key: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  let r: Response
  try {
    r = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(22000)]),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: deepseek,
        thinking: { type: 'disabled' },
        response_format: { type: 'json_object' },
        max_tokens: 3500,
        messages: [
          { role: 'system', content: prompt },
          {
            role: 'user',
            content: input,
          },
        ],
      }),
    })
  } catch {
    throw Error('network')
  }
  if (r.status === 429) throw new RateError(r)
  if (!r.ok)
    throw Error(
      (
        {
          400: 'request',
          401: 'auth',
          402: 'funds',
          403: 'model',
          404: 'model',
          413: 'request',
          422: 'request',
        } as Record<number, string>
      )[r.status] || 'network',
    )

  const answer = (await r.json().catch(() => null))?.choices?.[0]
  return answer?.finish_reason === 'length' ? undefined : answer?.message?.content
}
