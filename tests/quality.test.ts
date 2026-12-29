import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { compatibleCues, restore, type CachedLine } from '../src/cache'
import { applyNameEdits, nameEdits, makeBatch, type Batch, type Group } from '../src/core'
import { Proofreader, neighbors, spokenSubject } from '../src/proofread'
import { deepseek, luna } from '../src/providers'
import { sentences, splitCue } from '../src/sentences'
import { translate } from '../src/translation'
import { translateSpeech } from '../src/speech'
import { suspicious, Tutorial } from '../src/tutorial'

afterEach(() => mock.restore())
const sample = (text: string, zh: string, start = 0) =>
  spokenSubject({ text, zh, start, end: start + 1 })
const draft = () => sample('Wait 20 seconds.', '等待 20 毫秒。', 1)
const response = (zh = '等待 20 秒。') => ({ groups: [{ first: 0, last: 0, zh }] })

const pairs = [
  ['Wait 20 seconds.', '等待二十秒。', '等待 20 毫秒。'],
  ['Wait 20 milliseconds.', '等待 20 毫秒。', '等待 20 秒。'],
  ['Wait 2 seconds.', '等待 2000 毫秒。', '等待 2000 秒。'],
  ['Wait 1.25 seconds.', '等待 1,250 毫秒。', '等待 125 毫秒。'],
  ['Change from 10 to 12.', '从 10 改为 12。', '从 12 改为 10。'],
  ['Run git push --no-verify.', '执行 git push --no-verify。', '执行 git push。'],
  ['Turn left.', '向左转。', '向右转。'],
  ['I love you.', '我爱你。', 'I love you'],
  ['Wait 1 second.', '等待一秒钟。', '等待两秒。'],
  ['Do not disable it.', '请勿禁用它。', '请禁用它。'],
  ['If x > 3, return false.', '如果 x > 3，返回 false。', '如果 x < 3，返回 false。'],
  ['Use name?.trim() now.', '现在使用 name?.trim()。', '现在使用 name.trim()。'],
  ['Use --mode=fast.', '使用 --mode=fast。', '使用 --mode=safe。'],
  ['Use --force.', '请使用 --force。', '请使用 --force-with-lease。'],
  ['The meeting starts at 7.', '会议七点开始。', 'The meeting starts at 7.'],
  ['We are going home.', '我们要回家了。', '……'],
  ['Turn on the light.', '打开灯。', '关闭灯。'],
]
for (const [text, good, bad] of pairs)
  test('普通视频和教程校验 ' + text, () => {
    for (const technical of [true, false]) {
      expect(suspicious(text, good, technical)).toBeFalse()
      expect(suspicious(text, bad, technical)).toBeTrue()
    }
  })
test('合理的多动作、原样代码和专名不会触发校对', () => {
  for (const [a, b] of [
    ['Remove A, then add B.', '移除 A，然后添加 B。'],
    ['git push --force origin main', 'git push --force origin main'],
    ['New York City', 'New York City'],
    ['const ready = isReady();', 'const ready = isReady();'],
  ])
    expect(suspicious(a, b)).toBeFalse()
})
test('按真实时间提供邻句，普通校对不等待，每批只检查一次', async () => {
  const rows = [
    sample('First.', '第一。'),
    draft(),
    sample('Middle.', '中间。', 2),
    sample('Never leave.', '离开。', 3),
    sample('Last.', '最后。', 4),
  ]
  const calls: Batch[] = [],
    saved: CachedLine[] = []
  const proof = new Proofreader(
    async (batch, action, at, background) => {
      if (action === 'review' && background && at === 1) calls.push(batch)
      return { groups: [...response().groups, { first: 1, last: 1, zh: '不要离开。' }] }
    },
    (line) => saved.push(line),
    () => true,
  )
  const work = proof.check(rows, 'en', 1)
  expect(proof.isPending(rows[1].line)).toBeFalse()
  await work
  await proof.check(rows, 'en', 1)
  expect(calls).toHaveLength(1)
  expect(calls[0].rows.map((r) => r.text)).toEqual(['Wait 20 seconds.', 'Never leave.'])
  expect(calls[0].rows[0].reference?.after).toEqual(['Middle.', 'Never leave.'])
  expect(calls[0].rows[1].reference?.before).toEqual(['Wait 20 seconds.', 'Middle.'])
  expect(saved.map((s) => s.automaticFrom)).toEqual(['等待 20 毫秒。', '离开。'])
  expect(neighbors(rows, sample('Future.', '未来。', 25)).before).toEqual([])
})
for (const state of ['off', 'reset', 'seek', 'manual', 'vision', 'next', 'text'])
  test('迟到的校对与播放状态 ' + state, async () => {
    const item = draft(),
      next = sample('Next.', '下一句。', 2)
    const pending = Promise.withResolvers<{ groups: Group[] }>()
    const writes: CachedLine[] = []
    const proof = new Proofreader(
      async (_, action) => (action === 'review' ? pending.promise : response('请等 20 秒。')),
      (line) => writes.push(line),
      () => true,
    )
    proof.display(item)
    const work = proof.check([item], 'en', 1)
    const shown = { original: item.text, zh: '等候 20 秒。' }
    if (state === 'off') {
      proof.setSmart(false)
      proof.setSmart(true)
    }
    if (state === 'reset') proof.reset()
    if (state === 'seek') proof.cancelBackground()
    if (state === 'manual')
      expect(await proof.retranslate(proof.info().sentence, 'en')).toBe('done')
    if (state === 'vision') expect(proof.presentation(item, shown)?.zh).toBe(shown.zh)
    if (state === 'next') proof.display(next)
    pending.resolve(response())
    await work
    if (['off', 'reset', 'seek'].includes(state)) {
      expect(writes).toHaveLength(0)
      expect(item.line.zh).toBe('等待 20 毫秒。')
    } else {
      expect(writes).toHaveLength(1)
      expect(item.line.zh).toBe(state === 'manual' ? '请等 20 秒。' : '等待 20 秒。')
      if (state === 'vision') expect(proof.presentation(item)?.zh).toBe(shown.zh)
      if (state === 'text') expect(proof.presentation(item, shown)).toBeUndefined()
      if (state === 'manual') expect(writes[0].manual).toBeTrue()
      if (state === 'next') expect(proof.info().preview).toBe('Next.')
    }
  })
test('普通校对失败、错行或引入错误时只保留初译', async () => {
  for (const result of [
    null,
    response('等待 2 秒。'),
    { groups: [{ first: 1, last: 1, zh: '等待 20 秒。' }] },
  ]) {
    let calls = 0,
      writes = 0
    const proof = new Proofreader(
      async () => {
        calls++
        if (!result) throw Error('network')
        return result
      },
      () => writes++,
      () => true,
    )
    const row = draft()
    await proof.check([row], 'en', 0)
    await proof.check([row], 'en', 0)
    expect(calls).toBe(1)
    expect(writes).toBe(0)
    expect(row.line.zh).toBe('等待 20 毫秒。')
  }
})
test('普通关闭不取消技术校对，手动重译有邻句且不能引入新错误', async () => {
  const item = sample('Wait 20 seconds.', '等待 20 秒。', 1)
  const calls: Batch[] = []
  const proof = new Proofreader(
    async (batch) => {
      calls.push(batch)
      return response('等待 2 毫秒。')
    },
    () => {},
    () => true,
    () => ({ before: ['Stop.'], after: [] }),
  )
  proof.setSmart(false)
  const historical = draft()
  await proof.check([historical], 'en', 1)
  proof.setSmart(true)
  await proof.check([historical], 'en', 1)
  proof.setSmart(false)
  expect(calls).toHaveLength(0)
  proof.display(item)
  expect(await proof.retranslate(proof.info().sentence, 'en')).toBe('failed')
  expect(item.line.zh).toBe('等待 20 秒。')
  expect(calls[0].rows[0].reference?.before).toEqual(['Stop.'])
  proof.tutorial.mode = 'on'
  await proof.check([draft()], 'en', 1)
  expect(calls).toHaveLength(2)
})
test('术语优先匹配整词，保留语音专名，校对可推翻首次误译', async () => {
  const t = new Tutorial()
  const old = { source: 'closure', target: '关闭' },
    name = { source: 'PyTorch', target: 'PyTorch' }
  const many = Array.from({ length: 20 }, (_, i) => ({ source: 'Word' + i, target: '词' }))
  t.learn([
    old,
    ...many,
    { source: 'dependency', target: '依赖' },
    { source: 'dependency injection', target: '依赖注入' },
  ])
  expect(t.select('Use dependency injection with closure.', []).map((t) => t.source)).toEqual([
    'dependency injection',
    'dependency',
    'closure',
  ])
  expect(t.select('enclosure obj.closure closure()', [])).toEqual([])
  expect(t.select(many.map((t) => t.source).join(' '), [name], true)).toContainEqual(name)
  const proof = new Proofreader(
    async () => ({
      groups: [
        { ...response('这是闭包。').groups[0], terms: [{ source: 'closure', target: '闭包' }] },
      ],
    }),
    () => {},
    () => true,
  )
  proof.tutorial = t
  t.mode = 'on'
  const item = sample('A closure.', '这是封闭。')
  await proof.check([item], 'en', 0)
  expect(item.line.zh).toBe('这是闭包。')
  expect(t.select(item.text, [])[0].target).toBe('闭包')
  t.clearTerms()
  expect(t.select(item.text, [])).toEqual([])
})
test('保护操作符、命令和网址，不影响问句与换人', () => {
  for (const text of [
    'Use name?.trim() now.',
    'Check if (!ready) first.',
    'Use foo ?? bar in this case.',
    'Open https://example.com/docs?x=123 today.',
    'Run git push --force now.',
  ])
    expect(sentences(text)).toEqual([text])
  expect(sentences('Ready?? Yes!')).toEqual(['Ready??', 'Yes!'])
  expect(sentences('Ready? Yes!')).toEqual(['Ready?', 'Yes!'])
  expect(sentences('Hello >> Alice')).toEqual(['Hello', '>> Alice'])
})
test('旧版断句仅复用原文和时间都匹配的字幕', () => {
  const cue = { start: 1, end: 5, text: 'Use name?.trim() now.' }
  const parts = splitCue(cue, sentences(cue.text, true))
  expect(parts.length).toBeGreaterThan(1)
  const saved = parts.map((c) => ({ ...c, cues: [c], zh: '缓存' }))
  const restored = compatibleCues([cue], saved)
  expect(restore(restored, 'en', saved).batches).toHaveLength(0)
  const partial = restore(compatibleCues([cue], saved.slice(0, 1)), 'en', saved.slice(0, 1))
  expect(partial.results.size).toBe(1)
  expect(partial.batches[0].rows[0].id).toBe(1)
  const tail = restore(compatibleCues([cue], saved.slice(1)), 'en', saved.slice(1))
  expect(tail.results.size).toBe(1)
  expect(tail.batches[0].rows.map((row) => row.id)).toEqual([0])
  expect(
    compatibleCues(
      [cue],
      saved.map((s) => ({ ...s, start: s.start + 20 })),
    ),
  ).toEqual([cue])
  expect(compatibleCues([{ ...cue, end: 6 }], saved)).toEqual([{ ...cue, end: 6 }])
  expect(compatibleCues([{ ...cue, text: 'Use name?.test() now.' }], saved)).toHaveLength(1)
})
const hints = { title: 'PyTorch', terms: [{ source: 'PyTorch', target: 'PyTorch' }], summary: '' }
test('只纠正已确认的专名，保留否定、动作、数量与原转写', async () => {
  for (const from of ['Do not use pie torch', 'use pie torch', '3 pie torch', 'never pie torch'])
    expect(nameEdits(from, [{ from, to: 'PyTorch' }], hints.terms)).toBeUndefined()
  const text = 'Do not use pie torch.'
  const edits = nameEdits(text, [{ from: 'pie torch', to: 'PyTorch' }], hints.terms)
  const result = await translateSpeech([{ text, start: 1, end: 2 }], [], 'en', async () => ({
    groups: [{ zh: '不要使用 PyTorch。', edits }],
  }))
  expect(result.lines?.[0].text).toBe('Do not use PyTorch.')
  expect(result.lines?.[0].rawText).toBe(text)
})
for (const model of [deepseek, luna] as const)
  test(model + ' 按行 id 纠正相同误听词，旧格式歧义时跳过', async () => {
    const batch = makeBatch(
      [0, 1].map((start) => ({ start, end: start + 1, text: 'Use pie torch.' })),
      0,
      'en',
    )
    const api = spyOn(globalThis, 'fetch')
    for (const id of [1, undefined, 4]) {
      const content = JSON.stringify({
        groups: [0, 1].map((first) => ({ first, last: first, zh: '使用 PyTorch。' })),
        corrections: [{ id, from: 'pie torch', to: 'PyTorch' }],
      })
      api.mockResolvedValueOnce(
        Response.json(
          model === deepseek
            ? { choices: [{ message: { content }, finish_reason: 'stop' }] }
            : {
                status: 'completed',
                output: [{ type: 'message', content: [{ type: 'output_text', text: content }] }],
              },
        ),
      )
      const result = await translate(
        batch,
        'k',
        new AbortController().signal,
        [],
        model,
        hints,
        true,
      )
      expect(result[0].edits).toBeUndefined()
      expect(applyNameEdits(batch.rows[1].text, result[1].edits)).toBe(
        id === 1 ? 'Use PyTorch.' : 'Use pie torch.',
      )
    }
    expect(api).toHaveBeenCalledTimes(3)
  })
