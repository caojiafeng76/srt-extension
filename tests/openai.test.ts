import { test, expect, spyOn, afterEach, mock } from 'bun:test'
import { makeBatch } from '../src/core'
import { recognize } from '../src/asr'
import { encodePCM } from '../src/audio'
import { translate } from '../src/translation'
import { service, luna, sol, deepseek } from '../src/providers'

afterEach(() => mock.restore())
const batch = makeBatch(
  [
    { text: 'Ready?', start: 0, end: 1 },
    { text: 'Not yet.', start: 6, end: 7 },
  ],
  0,
  'en',
)
const groups = [
  { first: 0, last: 0, zh: '准备好了吗？' },
  { first: 1, last: 1, zh: '还没有。' },
]
const signal = new AbortController().signal
const pcm = encodePCM(new Int16Array(320))
const reply = (rows = groups, status = 'completed') =>
  Response.json({
    status,
    output: [
      { type: 'reasoning', summary: [] },
      {
        type: 'message',
        content: [{ type: 'output_text', text: JSON.stringify({ groups: rows }) }],
      },
    ],
  })

test('旧设置仍归 DeepSeek，OpenAI 不借用其他密钥', () => {
  const old = { key: 'old' }
  expect(service(old)).toMatchObject({ provider: 'deepseek', key: 'old', model: deepseek })
  const prefs = { ...old, provider: 'openai', openaiModel: 'unrecognized' }
  expect(service(prefs)).toMatchObject({ provider: 'openai', key: '', model: luna })
  expect(service({ ...prefs, openaiModel: sol, openaiKey: 'new' })).toMatchObject({
    key: 'new',
    model: sol,
  })
  expect(service({ ...prefs, provider: 'deepseek', openaiKey: 'new' }).key).toBe('old')
  expect(service(old).fatal).not.toBe(service(prefs).fatal)
})
for (const model of [luna, sol] as const)
  test(model + ' 使用 Responses 和严格字幕格式', async () => {
    const api = spyOn(globalThis, 'fetch').mockResolvedValue(reply())
    expect(await translate(batch, 'SECRET', signal, ['前文'], model)).toEqual(groups)
    const [url, options] = api.mock.calls[0]!
    expect(url).toBe('https://api.openai.com/v1/responses')
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' })
    expect(new Headers(options!.headers).get('Authorization')).toBe('Bearer SECRET')
    expect(options!.body).not.toContain('SECRET')
    const body = JSON.parse(String(options!.body))
    expect(body).toMatchObject({
      model,
      store: false,
      reasoning: { effort: model === luna ? 'none' : 'low' },
      text: { format: { type: 'json_schema', strict: true } },
    })
    expect(body.text.format.schema.properties.groups.items.required).toEqual([
      'first',
      'last',
      'zh',
    ])
    expect(body.thinking).toBeUndefined()
    expect(JSON.parse(body.input)).toMatchObject({
      rows: batch.rows,
      previous: ['前文'],
      cutBefore: [1],
    })
  })
test('无字幕时仅提交 WAV 和转写模型，语音与翻译分开', async () => {
  const api = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ text: ' Hello ' }))
  expect(await recognize(pcm, 'SECRET', signal, 'openai')).toBe('Hello')
  const [url, options] = api.mock.calls[0]!
  expect(url).toBe('https://api.openai.com/v1/audio/transcriptions')
  const form = options!.body as FormData
  expect([...form.keys()].sort()).toEqual(['file', 'model'])
  expect(form.get('model')).toBe('gpt-transcribe')
  expect((form.get('file') as File).type).toBe('audio/wav')
  expect(new Headers(options!.headers).get('Authorization')).toBe('Bearer SECRET')
  expect(new Headers(options!.headers).has('Content-Type')).toBeFalse()
})
test('不接受截断输出，分批重试仍沿用所选模型', async () => {
  const api = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(reply(groups, 'incomplete'))
    .mockResolvedValueOnce(reply([groups[0]]))
    .mockResolvedValueOnce(reply([groups[1]]))
  expect(await translate(batch, 'SECRET', signal, [], sol)).toEqual(groups)
  expect(api.mock.calls.map(([, o]) => JSON.parse(String(o!.body)).model)).toEqual([sol, sol, sol])
})
test('拒答不重试，取消后不继续拆批', async () => {
  const api = spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'refusal' }] }],
    }),
  )
  await expect(translate(batch, 'SECRET', signal, [], luna)).rejects.toThrow('refused')
  const ac = new AbortController()
  api.mockResolvedValueOnce(reply([]))
  const pending = translate(batch, 'SECRET', ac.signal, [], luna)
  ac.abort()
  await expect(pending).rejects.toThrow()
  expect(api).toHaveBeenCalledTimes(2)
})
for (const [status, code, reason] of [
  [401, 'invalid_api_key', 'auth'],
  [403, 'permission_denied', 'model'],
  [404, 'model_not_found', 'model'],
  [429, 'insufficient_quota', 'funds'],
  [429, 'credit_balance_exhausted', 'funds'],
  [429, 'project_spend_limit_exceeded', 'funds'],
  [429, 'rate_limit_exceeded', 'rate'],
  [503, 'server_error', 'network'],
  [403, 'unsupported_country_region_territory', 'region'],
] as const)
  test('不自动换模型或服务商 ' + code, async () => {
    const error = () => Response.json({ error: { code, message: 'SECRET' } }, { status })
    const api = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(error())
      .mockResolvedValueOnce(error())
    await expect(translate(batch, 'SECRET', signal, [], luna)).rejects.toThrow(reason)
    await expect(recognize(pcm, 'SECRET', signal, 'openai')).rejects.toThrow(
      reason === 'model' ? 'speechModel' : reason,
    )
    expect(api).toHaveBeenCalledTimes(2)
  })
