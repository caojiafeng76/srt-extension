import { RateError } from './schedule'
import { luna, openAIOrigin, type sol } from './providers'

const format = {
  type: 'json_schema',
  name: 'subtitles',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['groups'],
    properties: {
      groups: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['first', 'last', 'zh'],
          properties: {
            first: { type: 'integer' },
            last: { type: 'integer' },
            zh: { type: 'string' },
          },
        },
      },
    },
  },
}

function pairs(first: string, second: string) {
  return {
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      required: [first, second],
      properties: { [first]: { type: 'string' }, [second]: { type: 'string' } },
    },
  }
}
const formats = {
  subtitles: format,
  speech: {
    ...format,
    name: 'speech_subtitles',
    schema: {
      ...format.schema,
      required: ['groups', 'corrections'],
      properties: {
        ...format.schema.properties,
        corrections: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'from', 'to'],
            properties: {
              id: { type: 'integer' },
              from: { type: 'string' },
              to: { type: 'string' },
            },
          },
        },
      },
    },
  },
  summary: {
    ...format,
    name: 'video_summary',
    schema: {
      ...format.schema,
      required: ['summary', 'terms'],
      properties: { summary: { type: 'string' }, terms: pairs('source', 'target') },
    },
  },
}

// Never surface arbitrary server error text (it may include credentials).
export async function openAIError(response: Response, audio = false) {
  const { status } = response
  const detail = (await response.json().catch(() => null))?.error
  const model = audio ? 'speechModel' : 'model'
  if (status === 401) return 'auth'
  if (status === 402) return 'funds'
  if (status === 429) {
    return [detail?.code, detail?.type].some(
      (code) =>
        typeof code === 'string' &&
        /insufficient_quota|credit_balance_exhausted|spend_limit_exceeded|usage_limit_exceeded|billing_hard_limit/.test(
          code,
        ),
    )
      ? 'funds'
      : 'rate'
  }
  if (detail?.code === 'unsupported_country_region_territory') return 'region'
  if (
    status === 403 ||
    status === 404 ||
    detail?.param === 'model' ||
    detail?.code === 'model_not_found'
  )
    return model
  if (status === 400 || status === 413) return audio ? 'audio' : 'request'
  return 'network'
}

export async function openAITranslation(
  model: typeof luna | typeof sol,
  instructions: string,
  input: string,
  key: string,
  signal: AbortSignal,
  kind: keyof typeof formats = 'subtitles',
  tutorial = false,
): Promise<string | undefined> {
  const base = formats[kind]
  const schema = base.schema
  const output = tutorial
    ? {
        ...base,
        name: 'technical_' + base.name,
        schema: {
          ...schema,
          required: [...schema.required, 'terms'],
          properties: { ...schema.properties, terms: pairs('source', 'target') },
        },
      }
    : base
  const response = await fetch(openAIOrigin + '/v1/responses', {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(22000)]),
    body: JSON.stringify({
      model,
      instructions,
      input,
      store: false,
      reasoning: { effort: model === luna ? 'none' : 'low' },
      text: { format: output },
      max_output_tokens: 3500,
    }),
  }).catch(() => {
    throw Error('network')
  })
  if (!response.ok) {
    const code = await openAIError(response)
    if (code === 'rate') throw new RateError(response)
    throw Error(code)
  }
  const data = await response.json().catch(() => null)
  if (data?.status !== 'completed' || !Array.isArray(data.output)) return
  const texts: string[] = []
  for (const item of data.output) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue
    for (const part of item.content) {
      if (part?.type === 'refusal') throw Error('refused')
      if (part?.type === 'output_text' && typeof part.text === 'string') texts.push(part.text)
    }
  }
  return texts.join('')
}
