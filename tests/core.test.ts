import { describe, test, expect, spyOn, afterEach, mock } from 'bun:test'
import {
  clean,
  parseJson3,
  choose,
  locate,
  makeBatch,
  rangeBatch,
  deferTail,
  joinText,
  validGroups,
  barriers,
  type Cue,
} from '../src/core'
import { translate } from '../src/translation'
import { CallBudget } from '../src/schedule'
import { readFonts, defaultColors, defaultFamilies, mergeStyle } from '../src/fonts'

test('升级时保留原字号并使用现有字幕颜色', () => {
  expect(readFonts({ zh: 23, original: 15 })).toEqual({
    zh: 23,
    original: 15,
    colors: defaultColors,
    families: defaultFamilies,
  })
})

test('分别合并字体、字号和颜色，拒绝异常字体名', () => {
  const custom = mergeStyle(
    { zh: 31, families: { original: 'Georgia' } },
    { families: { zh: '  霞鹜文楷 ' } },
  )
  expect(mergeStyle(custom, { original: 24, colors: { zh: '#ffaabb' } })).toEqual({
    zh: 31,
    original: 24,
    colors: { zh: '#ffaabb', original: defaultColors.original },
    families: { zh: '霞鹜文楷', original: 'Georgia' },
  })
  for (const original of [123, ' ', 'x'.repeat(161), 'Arial", serif', 'a\nb']) {
    expect(readFonts({ families: { zh: 'SimSun', original } }).families).toEqual({
      zh: 'SimSun',
      original: 'Arial',
    })
  }
})

test('中英文颜色分别校验，支持省略井号', () => {
  expect(readFonts({ colors: { zh: 'FFCC00', original: 'invalid' } }).colors).toEqual({
    zh: '#ffcc00',
    original: '#f2f6fa',
  })
  expect(readFonts({ colors: { zh: '#00', original: '#000000' } }).colors).toEqual({
    zh: '#719ea0',
    original: '#000000',
  })
})

const cue = (start: number, text: string, end = start + 1): Cue => ({ start, text, end })
const lines = [cue(10, 'I’m looking'), cue(11, 'forward to seeing you.', 13), cue(15.5, 'Me too.', 16.7)]
const batch = makeBatch(lines, 0, 'en')
const result = [
  { first: 0, last: 1, zh: '我很期待见到你。' },
  { first: 2, last: 2, zh: '我也是。' },
]
describe('字幕来源', () => {
  const tracks = [
    { lang: 'zh-CN', id: '.zh', auto: false, name: '中文' },
    { lang: 'en', id: 'a.en', auto: true, name: '自动' },
    { lang: 'en', id: '.en', auto: false, name: '英语' },
  ]
  test('原声优先，不能被中文字幕覆盖', () => expect(choose(tracks, 'en-US')).toBe('.en'))
  test('能从自动字幕翻译', () => expect(choose(tracks.slice(0, 2), 'en')).toBe('a.en'))
  test('中文原声跳过', () => expect(choose(tracks, 'zh-Hant')).toBe('chinese'))
  test('无字幕与语言不明分开处理', () => {
    expect(choose([], 'es')).toBe('none')
    expect(choose(tracks, '')).toBe('choose')
    expect(choose(tracks.slice(0, 1), 'en')).toBe('noSource')
  })
})
describe('保留时间信息', () => {
  test('滚动更新合并，真实重复保留', () => {
    const cues = clean([
      cue(2, 'No!'),
      cue(0, 'We need'),
      { ...cue(0.3, 'We need more time.', 2), update: true },
      cue(3, 'No!'),
    ])
    expect(cues.map((c) => c.text)).toEqual(['We need more time.', 'No!', 'No!'])
    expect(cues[0]).toEqual(cue(0, 'We need more time.', 2))
  })
  test('同一时间的更新与空行', () =>
    expect(clean([cue(0, 'A'), cue(0, 'ABC'), cue(2, ' ')])).toEqual([cue(0, 'ABC')]))
  test('JSON3 词级时间和长句', () => {
    const cues = parseJson3([
      {
        tStartMs: 3000,
        dDurationMs: 6000,
        segs: [
          { utf8: 'This is it.' },
          { utf8: ' Next', tOffsetMs: 2000 },
          { utf8: ' up', tOffsetMs: 2110 },
        ],
      },
    ])
    expect(cues).toEqual([cue(3, 'This is it.', 5), cue(5, 'Next up', 9)])
  })
  test('缺少结束时间时限制停留时间，避免覆盖后一条', () => {
    expect(clean([cue(1, 'A', 0), cue(10, 'B', 16), cue(13, 'C', 14)]).map((c) => c.end)).toEqual([
      7, 13, 14,
    ])
  })
  test('左闭右开，跳转可回看', () =>
    expect([10, 11, 13, 16, 17, 10].map((t) => locate(lines, t))).toEqual([0, 1, 2, 2, 3, 0]))
  test('拼回英文和日文', () => {
    expect(joinText(lines[0].text, lines[1].text)).toBe('I’m looking forward to seeing you.')
    expect(joinText('おはよう', 'ございます')).toBe('おはようございます')
  })
})
describe('语义分组', () => {
  test('优先延伸批次至句末', () => {
    const cues = [cue(0, 'We ran out', 2), cue(2, 'of time.', 3), cue(3, 'So what?')]
    expect(makeBatch(cues, 0, 'en', 2).rows.map((r) => r.id)).toEqual([0, 1])
  })
  test('无标点尾句顺延且不改变已显示内容', () => {
    const cues = ['well', 'we ran out', 'of time', 'so'].map((s, i) => cue(i, s))
    const a = rangeBatch(cues, 0, 2, 'en'),
      b = rangeBatch(cues, 2, 4, 'en')
    const groups = [
      { first: 0, last: 0, zh: '好' },
      { first: 1, last: 1, zh: '我们用完了' },
    ]
    const r = deferTail(cues, groups, a, b, 0)!
    expect(r.left.rows.map((x) => x.id)).toEqual([0])
    expect(r.right.rows.map((x) => x.id)).toEqual([1, 2, 3])
    expect(deferTail(cues, groups, a, b, 1)).toBeUndefined()
  })
  test('同一条不得越过问答和换人', () => {
    const b = makeBatch([cue(0, 'Ready?'), cue(1, 'Not yet.'), cue(2, 'BO: Later.')], 0, 'en')
    expect(barriers(b.rows)).toEqual([1, 2])
  })
  test('长视频分批连续覆盖所有条目', () => {
    const cues = Array.from({ length: 2056 }, (_, i) => cue(i * 2.1, 'a sentence without punctuation'))
    let start = 0
    while (start < cues.length) {
      const b = makeBatch(cues, start, 'en')
      expect(b.rows.length).toBeGreaterThan(0)
      expect(b.rows.length).toBeLessThanOrEqual(24)
      expect(b.rows[0].id).toBe(start)
      start += b.rows.length
    }
    expect(start).toBe(2056)
  })
  test('阻止越界、乱序、漏号、重复、空译文与跨停顿', () => {
    expect(validGroups({ groups: result }, batch.rows)).toEqual(result)
    for (const groups of [
      [result[0]],
      [...result].reverse(),
      [...result, result[1]],
      [{ ...result[0], last: 2 }],
      [{ ...result[0], zh: ' ' }, result[1]],
      [{ first: 0, last: 4, zh: '测试' }],
    ]) {
      expect(() => validGroups({ groups }, batch.rows)).toThrow('format')
    }
  })
})
afterEach(() => mock.restore())
describe('DeepSeek 合约（离线）', () => {
  const reply = (groups: unknown) =>
    Response.json({
      choices: [{ message: { content: JSON.stringify({ groups }) }, finish_reason: 'stop' }],
    })
  test('密钥只在授权头，使用非思考 JSON 输出', async () => {
    const api = spyOn(globalThis, 'fetch').mockResolvedValue(reply(result))
    expect(await translate(batch, 'SECRET', new AbortController().signal)).toEqual(result)
    const [url, options] = api.mock.calls[0]!
    expect(url).toBe('https://api.deepseek.com/chat/completions')
    expect(options!.body).not.toContain('SECRET')
    expect(new Headers(options!.headers).get('Authorization')).toBe('Bearer SECRET')
    const body = JSON.parse(String(options!.body))
    expect(body.thinking.type).toBe('disabled')
    expect(body.response_format.type).toBe('json_object')
  })
  test('异常结果按停顿分成两批重试', async () => {
    const api = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(reply([]))
      .mockResolvedValueOnce(reply([result[0]]))
      .mockResolvedValueOnce(reply([result[1]]))
    expect(await translate(batch, 'SECRET', new AbortController().signal)).toEqual(result)
    expect(api).toHaveBeenCalledTimes(3)
  })
  test('仅余两次调用时，异常结果拆分不能额外请求或返回半批译文', async () => {
    const api = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(reply([]))
      .mockResolvedValueOnce(reply([result[0]]))
    const budget = new CallBudget(2)
    await expect(
      translate(batch, 'SECRET', new AbortController().signal, [], undefined, undefined, false, {
        beforeCall: () => budget.consume(),
      }),
    ).rejects.toThrow('format')
    expect(api).toHaveBeenCalledTimes(2)
    expect(budget.calls).toBe(2)
  })
  for (const [status, code] of [
    [400, 'request'],
    [401, 'auth'],
    [403, 'model'],
    [422, 'request'],
    [402, 'funds'],
    [429, 'rate'],
    [503, 'network'],
  ] as const) {
    test('服务状态 ' + status, async () => {
      const api = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status }))
      await expect(translate(batch, 'SECRET', new AbortController().signal)).rejects.toThrow(code)
      expect(api).toHaveBeenCalledTimes(1)
    })
  }
})
