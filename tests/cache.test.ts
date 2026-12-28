import { expect, test } from 'bun:test'
import { youtube } from '../src/youtube'
import { AudioTimeline, lifetime, restore, type CachedLine } from '../src/cache'

const cues = Array.from({ length: 8 }, (_, i) => ({
  start: i,
  end: i + 1,
  text: 'line ' + i,
}))

function line(i: number, n = 1): CachedLine {
  return {
    start: i,
    end: i + n,
    text: 'line ' + i,
    zh: '第' + i + '行',
    cues: cues.slice(i, i + n),
  }
}

test('七天固定有效期，缺口和两侧已翻译的分组分开', () => {
  expect(lifetime).toBe(604800000)
  const { results, batches, owner } = restore(cues, 'en', [line(0, 2), line(4, 3)])
  expect(results.get(0)).toBe(results.get(1))
  expect(results.get(6)).toEqual({ first: 4, last: 6, zh: '第4行' })
  expect(owner).toEqual([0, 0, 0, 0, 1, 1, 1, 1])
  expect(batches.map((b) => b.rows.map((r) => r.id))).toEqual([[2, 3], [7]])
})

test('字幕文字或组内时间更改后只丢弃受影响的完整组，前面插入新句不影响后面的时间匹配', () => {
  const changed = cues.map((c) => ({ ...c }))
  changed[1].start += 0.2
  changed[3].text += '!'
  const { results } = restore(changed.slice(1), 'en', [line(1, 2), line(3), line(5, 2)])
  expect([...results.keys()]).toEqual([4, 5])
  expect(results.get(4)?.first).toBe(4)
})

test('同语言配音使用独立轨道，无法确认多音轨时不复用', async () => {
  const globals = globalThis as any
  const oldLocation = globals.location,
    oldDocument = globals.document
  const id = 'AAAAAAAAAAA'
  let selected = ''
  const player = {
    getPlayerResponse: () => ({
      videoDetails: { videoId: id, defaultAudioLanguage: 'en' },
      playabilityStatus: { status: 'OK' },
      streamingData: {
        adaptiveFormats: [{ audioTrack: { id: 'en.1' } }, { audioTrack: { id: 'en.2' } }],
      },
    }),
    getAudioTrack: () => ({ id: selected }),
    classList: { contains: () => false },
  }
  try {
    globals.document = { querySelector: () => player }
    globals.location = new URL('https://www.youtube.com/watch?v=' + id)
    expect((await youtube(id, '')).audioSource).toBe('')
    selected = 'en.1'
    expect((await youtube(id, '')).audioSource).toBe('en.1')
    selected = 'en.2'
    expect((await youtube(id, '')).audioSource).toBe('en.2')
  } finally {
    if (oldDocument === undefined) delete globals.document
    else globals.document = oldDocument
    if (oldLocation === undefined) delete globals.location
    else globals.location = oldLocation
  }
})

test('语音按视频时间回放，静音、跳过和过期缺口分别处理', () => {
  const timeline = new AudioTimeline([
    line(6, 2),
    line(1, 2),
    { start: 3, end: 4, text: '', zh: '' },
  ])
  expect(timeline.at(1)?.zh).toBe('第1行')
  expect(timeline.at(3)).toBeUndefined()
  expect(timeline.covered(3)).toEqual({ start: 1, end: 4 })
  expect(timeline.covered(4)).toBeUndefined()
  expect(timeline.gaps(2, 7)).toEqual([{ start: 4, end: 6 }])
  expect(timeline.gaps(0, 10)).toEqual([
    { start: 0, end: 1 },
    { start: 4, end: 6 },
    { start: 8, end: 10 },
  ])
  expect(timeline.gaps(1, 4)).toEqual([])
})
