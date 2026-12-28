import { expect, test } from 'bun:test'
import { AudioTimeline, restore } from '../src/cache'
import { barriers, clean, makeBatch, parseJson3, validGroups } from '../src/core'
import { sentences, splitCue } from '../src/sentences'
import { translateSpeech } from '../src/speech'
import { youtube } from '../src/youtube'

test('一个字幕片段有多句话，保留引号、短回答、缩写、小数和代码', () => {
  expect(sentences('Dr. Chen uses Node.js 3.14. "Ready?" No. Try again!')).toEqual([
    'Dr. Chen uses Node.js 3.14.',
    '"Ready?"',
    'No.',
    'Try again!',
  ])
  expect(sentences('Use e.g. a small model. See fig. 3.')).toEqual([
    'Use e.g. a small model.',
    'See fig. 3.',
  ])
  expect(sentences('「始めよう！」次に進みます。')).toEqual(['「始めよう！」', '次に進みます。'])
  expect(sentences('>> start here >> over there')).toEqual(['>> start here', '>> over there'])
  expect(sentences('aVeryLongVariableName'.repeat(8))).toHaveLength(1)
})

test('YouTube 词级时间优先，同一行的多句话只在该行内估时', () => {
  const cues = parseJson3([
    {
      tStartMs: 10000,
      dDurationMs: 9000,
      segs: [{ utf8: 'Open the file. Save the file.' }, { utf8: ' Run it!', tOffsetMs: 6800 }],
    },
  ])
  expect(cues.map((c) => c.text)).toEqual(['Open the file.', 'Save the file.', 'Run it!'])
  expect(cues[0].start).toBe(10)
  expect(cues[0].end).toBeCloseTo(13.4)
  expect(cues[1].end).toBe(16.8)
  expect(cues[2].start).toBe(16.8)
  expect(cues[2].end).toBe(19)
  const rows = makeBatch(cues, 0, 'en').rows
  expect(barriers(rows)).toEqual([1, 2])
  expect(() =>
    validGroups({ groups: [{ first: 0, last: 2, zh: '打开，保存，运行。' }] }, rows),
  ).toThrow('format')
})

test('普通陈述、感叹、引语、换人和明显停顿都要断开，半句可以接起来', () => {
  const cues = [
    'One.',
    'Two!',
    'He said “Go.”',
    'I’m looking',
    'forward to it',
    'OK',
    '>> Yes',
  ].map((text, i) => ({
    text,
    start: i,
    end: i === 4 ? i + 0.2 : i + 1,
  }))
  expect(barriers(makeBatch(cues, 0, 'en').rows)).toEqual([1, 2, 3, 5, 6])
  expect(
    barriers(
      makeBatch(
        [
          { start: 0, end: 2, text: 'Dr.' },
          { start: 2, end: 4, text: 'Lee' },
        ],
        0,
        'en',
      ).rows,
    ),
  ).toEqual([])
})

test('没有标点的连续解说优先在意群间断开，保留每个单词和整段时长', () => {
  const text =
    'this is how we load the initial level into the game and then we can add a second sprite to our scene so it will move with the player'
  const cues = splitCue({ start: 0, end: 12, text })
  expect(cues.map((c) => c.text)).toEqual([
    'this is how we load the initial level into the game',
    'and then we can add a second sprite to our scene',
    'so it will move with the player',
  ])
  expect(cues.map((c) => c.text).join(' ')).toBe(text)
  expect(cues[0].start).toBe(0)
  expect(cues.at(-1)?.end).toBe(12)
  expect(cues.slice(1).every((c, i) => c.start === cues[i].end)).toBeTrue()
  const rows = makeBatch(cues, 0, 'en').rows
  expect(barriers(rows)).toEqual([1, 2])
  const timed = parseJson3([
    {
      tStartMs: 0,
      dDurationMs: 8000,
      segs: [
        { utf8: 'we load the initial level' },
        { utf8: ' and', tOffsetMs: 2600 },
        { utf8: ' then we play', tOffsetMs: 2800 },
      ],
    },
  ])
  expect(timed.map((c) => c.start)).toEqual([0, 2.6])
})

test('旧的长段缓存按句拆开，不请求新翻译、不改变原始记录、保留静音区间', () => {
  const raw = { start: 1, end: 7, text: 'Open the file. Save the file.' }
  const line = { ...raw, zh: '打开文件。保存文件。' }
  for (const source of [[raw], splitCue(raw)]) {
    const { batches, results } = restore(clean([raw]), 'en', [{ ...line, cues: source }])
    expect(batches).toHaveLength(0)
    expect(results.get(0)).toEqual({ first: 0, last: 0, zh: '打开文件。' })
    expect(results.get(1)).toEqual({ first: 1, last: 1, zh: '保存文件。' })
  }
  const timeline = new AudioTimeline([line, { start: 7, end: 9, text: '', zh: '' }])
  expect(timeline.at(1)?.zh).toBe('打开文件。')
  expect(timeline.at(4)?.zh).toBe('保存文件。')
  expect(timeline.at(7)).toBeUndefined()
  expect(timeline.gaps(1, 9)).toEqual([])
  expect(line.zh).toBe('打开文件。保存文件。')
})

test('大量短句仍遵守 24 行限制，保留顺序，不截掉后面的句子', async () => {
  const rows = splitCue({ text: 'One! '.repeat(26).trim(), start: 0, end: 30 })
  const calls: number[] = []
  const result = await translateSpeech(rows, [], 'en', async (batch) => {
    calls.push(batch.rows.length)
    return { groups: batch.rows.map((r) => ({ zh: '句' + r.id })) }
  })
  expect(calls).toEqual([24, 2])
  expect(result.lines?.length).toBe(26)
  expect(result.lines?.at(-1)?.zh).toBe('句25')
})

test('缺时长仍按词级时间换句，不把 12 秒对白截成 6 秒', () => {
  const next = { tStartMs: 12000, dDurationMs: 2000, segs: [{ utf8: 'Next.' }] }
  for (const duration of [undefined, 0, -1]) {
    const cues = parseJson3([
      {
        tStartMs: 0,
        dDurationMs: duration,
        segs: [{ utf8: 'Open it.' }, { utf8: ' Save it.', tOffsetMs: 8000 }],
      },
      next,
    ])
    expect(cues.slice(0, 2)).toEqual([
      { start: 0, end: 8, text: 'Open it.' },
      { start: 8, end: 12, text: 'Save it.' },
    ])
  }
  const transcript = clean([
    { text: 'Open it. Save it.', start: 0, end: 0 },
    { text: 'Next.', start: 12, end: 14 },
  ])
  expect(transcript[1].end).toBe(12)
  expect(
    clean([
      { text: 'Hello.', start: 1, end: 0 },
      { text: 'Later.', start: 45, end: 46 },
    ])[0].end,
  ).toBeLessThan(10)
  expect(clean([{ text: 'One line.', start: 1, end: 13 }])[0].end).toBe(13)
})

test('短停顿前后两条独立字幕不能合并提前显示，旧缓存也要分开', () => {
  const cues = [
    { text: 'open it', start: 0, end: 2 },
    { text: 'save it', start: 2.3, end: 4.8 },
  ]
  const rows = makeBatch(cues, 0, 'en').rows
  expect(barriers(rows)).toEqual([1])
  expect(() => validGroups({ groups: [{ first: 0, last: 1, zh: '打开。保存。' }] }, rows)).toThrow()
  const saved = { start: 0, end: 4.8, text: 'open it save it', cues, zh: '打开。保存。' }
  const { results, batches } = restore(cues, 'en', [saved])
  expect(batches).toHaveLength(0)
  expect(results.get(0)?.zh).toBe('打开。')
  expect(results.get(1)?.zh).toBe('保存。')
  expect(restore(cues, 'en', [{ ...saved, zh: '好' }]).results.size).toBe(0)
})

test('YouTube 转写文稿优先使用精确起止时间，缺少毫秒值时保留跳转时间', async () => {
  const id = 'timing12345'
  const env = globalThis as any
  const original = {
    window: env.window,
    document: env.document,
    location: env.location,
    fetch: env.fetch,
  }
  const command = {
    showEngagementPanelEndpoint: {
      identifier: { tag: 'PAmodern_transcript_view' },
      globalConfiguration: { params: id },
    },
  }
  const section = {
    data: { primaryButton: { buttonRenderer: { command } } },
    querySelector: () => null,
  }
  const player = {
    getPlayerResponse: () => ({
      videoDetails: { videoId: id },
      captions: {
        playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', vssId: 'en' }] },
      },
    }),
  }
  function marker(seconds: number, fields: object) {
    return {
      macroMarkersPanelItemViewModel: {
        onTap: { innertubeCommand: { watchEndpoint: { videoId: id, startTimeSeconds: seconds } } },
        item: {
          timelineItemViewModel: {
            contentItems: [{ transcriptSegmentViewModel: { simpleText: 'Test.', ...fields } }],
          },
        },
      },
    }
  }
  try {
    env.location = new URL('https://www.youtube.com/watch?v=' + id)
    env.document = { querySelector: (q: string) => (q === '#movie_player' ? player : section) }
    env.window = { ytcfg: { get: () => 'test' } }
    env.fetch = async () =>
      Response.json([marker(10, { startMs: '10750', endMs: '18125' }), marker(20, {})])
    const track = await youtube(id, 'en')
    expect(track.cues).toEqual([
      { start: 10.75, end: 18.125, text: 'Test.' },
      { start: 20, end: 0, text: 'Test.' },
    ])
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
  }
})

test('首词偏移不抢先，异常偏移不侵入下一条字幕', () => {
  const cues = parseJson3([
    {
      tStartMs: 1000,
      segs: [
        { utf8: 'Open it.', tOffsetMs: 500 },
        { utf8: ' Save it.', tOffsetMs: 22000 },
      ],
    },
    { tStartMs: 4000, segs: [{ utf8: 'Next.' }], dDurationMs: 3000 },
  ])
  expect(cues[0].start).toBe(1.5)
  expect(cues[1].end).toBe(4)
  expect(cues[2]).toEqual({ text: 'Next.', start: 4, end: 7 })
})
