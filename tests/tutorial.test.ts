import { test, expect, spyOn, afterEach, mock } from 'bun:test'
import { restore, AudioTimeline } from '../src/cache'
import { clean } from '../src/core'
import { Proofreader, spokenSubject } from '../src/proofread'
import { Tutorial, lineTerms, suspicious, tutorialEvidence } from '../src/tutorial'
import { sentences } from '../src/sentences'
import { translate } from '../src/translation'
import { rangeBatch, type Batch } from '../src/core'
import { luna, deepseek } from '../src/providers'
import type { CachedLine } from '../src/cache'
import { Segmenter, sampleRate } from '../src/audio'
afterEach(() => mock.restore())

const examples = [
  [
    'JavaScript',
    'Call cache.clear() to clear the cache.',
    '调用 cache.clear() 清空缓存。',
    '清空缓存。',
  ],
  [
    'React hooks',
    'Render <Button /> with useState.',
    '用 useState 渲染 <Button />。',
    '使用状态渲染按钮。',
  ],
  ['Python', 'Keep count != 0.', '保留 count != 0。', '保留 count == 0。'],
  [
    'Unity game development',
    'Increase player.speed by 2.',
    '将 player.speed 增加 2。',
    '将 player.speed 减少 2。',
  ],
  [
    'SQL',
    'Keep rows where deleted_at IS NULL.',
    '保留 deleted_at IS NULL 的行。',
    '保留 deleted_at 不为空的行。',
  ],
  ['Git', 'Do not push before you commit.', '提交前不要推送。', '提交前推送。'],
  [
    '命令行',
    'Append with echo hello >> log.txt.',
    '用 echo hello >> log.txt 追加。',
    '用 echo hello > log.txt 覆盖。',
  ],
]
for (const [title, text, good, bad] of examples)
  test(title + ' 识别教程、保留整句、筛选疑点', () => {
    expect(tutorialEvidence(title, text)).toBeTrue()
    expect(sentences(text)).toEqual([text])
    expect(suspicious(text, good)).toBeFalse()
    expect(suspicious(text, bad)).toBeTrue()
  })
test('普通对话不触发教程模式，开关可覆盖自动判断', () => {
  const t = new Tutorial()
  t.observe('How did the audience react?', 'Move the player.')
  expect(t.active).toBeFalse()
  t.mode = 'on'
  expect(t.active).toBeTrue()
  t.mode = 'off'
  t.observe('Python', '')
  expect(t.active).toBeFalse()
  t.mode = 'auto'
  expect(t.active).toBeTrue()
})
test('代码符号、参数、数值和否定检查', () => {
  expect(sentences('Use if count != 0. Run it!')).toEqual(['Use if count != 0.', 'Run it!'])
  expect(sentences('Use echo hello >> log.txt. Then wait.')).toHaveLength(2)
  expect(suspicious('Set retries to 3.', '设为 3。')).toBeTrue()
  expect(suspicious("Don't delete it.", '删除它。')).toBeTrue()
  expect(suspicious('Real-time processing.', '实时处理。')).toBeFalse()
  expect(suspicious('Use --force.', '强制执行。')).toBeTrue()
  expect(suspicious('Wait 20 ms.', '等待 20 秒。')).toBeTrue()
  expect(suspicious('Wait 20 ms.', '等待 20 毫秒。')).toBeFalse()
  expect(suspicious('Set retries to 3.', '将 retries 设为 0。')).toBeTrue()
})
test('首个可见术语稳定显示，预译和隐藏页面不占用，播放实例独立', () => {
  const t = new Tutorial()
  t.mode = 'on'
  const line = { zh: '这个闭包会创建另一个闭包。' }
  const source = 'This closure creates a second closure.'
  expect(t.display({}, source, line, false)).toBe(line.zh)
  const key = {}
  for (let i = 0; i < 3; i++)
    expect(t.display(key, source, line, true)).toBe('这个闭包（closure）会创建另一个闭包。')
  expect(t.display({}, source, line, true)).toBe(line.zh)
  expect(t.display(key, source, line, true)).toBe(line.zh)
  const next = new Tutorial()
  next.observe('Python', '')
  expect(next.display({}, source, line, true)).toContain('闭包（closure）')
  expect(
    next.display({}, 'Call cache.clear().', { zh: '调用 cache.clear() 清空缓存。' }, true),
  ).not.toContain('（cache）')
})
test('术语只来自本句的原文与译文，异常和跨句术语不渲染', () => {
  const pair = { source: 'memoization', target: '记忆化' }
  const terms = lineTerms('Use memoization.', '使用记忆化。', [
    pair,
    { source: 'other', target: '记忆化' },
    { source: 'Use', target: '<a>' },
  ])
  expect(terms).toEqual([pair])
  const t = new Tutorial()
  t.mode = 'on'
  t.learn(terms)
  expect(t.inconsistent('Use memoization.', '使用备忘录。')).toBeTrue()
  expect(t.display({}, 'Use memoization.', { zh: '使用记忆化。', terms }, true)).toBe(
    '使用记忆化（memoization）。',
  )
})
const sample = (text: string, zh: string, start = 0) =>
  spokenSubject({ start, end: start + 1, text, zh })
test('整批疑点只复核一次，不阻塞普通句，正确结果替换对应缓存', async () => {
  const calls: Batch[] = []
  const saved: CachedLine[] = []
  const gate = Promise.withResolvers<void>()
  const proof = new Proofreader(
    async (batch) => {
      calls.push(batch)
      await gate.promise
      return {
        groups: [
          { first: 0, last: 0, zh: '不要提交。' },
          { first: 1, last: 1, zh: '等待 90 秒。' },
        ],
      }
    },
    (line) => saved.push(line),
    () => true,
  )
  proof.tutorial.mode = 'on'
  const normal = sample('Ready.', '准备好了。'),
    a = sample('Do not commit.', '提交。', 1),
    b = sample('Wait 3 seconds.', '等待 4 秒。', 2)
  await proof.check([normal], 'en', 1)
  expect(calls).toHaveLength(0)
  const task = proof.check([normal, a, b], 'en', 1)
  expect(calls).toHaveLength(1)
  expect(calls[0].rows.map((r) => r.text)).toEqual([a.text, b.text])
  expect(proof.isPending(normal.line)).toBeFalse()
  expect(proof.isPending(a.line)).toBeTrue()
  gate.resolve()
  await task
  expect(a.line.zh).toBe('不要提交。')
  expect(b.line.zh).toBe('等待 4 秒。')
  expect(proof.isPending(b.line)).toBeFalse()
  expect(saved.map((l) => [l.start, l.replace])).toEqual([[1, true]])
})
test('重译按显示对象定位，防连点、换句误操作和切 P 后写回', async () => {
  const gate = Promise.withResolvers<void>()
  const calls: Batch[] = []
  const saved: CachedLine[] = []
  const proof = new Proofreader(
    async (batch) => {
      calls.push(batch)
      await gate.promise
      return { groups: [{ first: 0, last: 0, zh: '新译文' }] }
    },
    (line) => saved.push(line),
    () => true,
  )
  const first = sample('First.', '第一句'),
    second = sample('Second.', '第二句')
  proof.display(first)
  const id = proof.info().sentence
  const one = proof.retranslate(id, 'en')
  expect(await proof.retranslate(id, 'en')).toBe('busy')
  proof.display(second)
  expect(await proof.retranslate(id, 'en')).toBe('changed')
  gate.resolve()
  expect(await one).toBe('done')
  expect(first.line.zh).toBe('新译文')
  expect(second.line.zh).toBe('第二句')
  expect(calls[0].rows.map((r) => r.text)).toEqual(['First.'])
  const two = proof.retranslate(proof.info().sentence, 'en')
  proof.reset()
  expect(await two).toBe('changed')
  expect(saved).toHaveLength(1)
})
test('服务失败保留已有译文，不挂起等待', async () => {
  const proof = new Proofreader(
    async () => {
      throw Error('network')
    },
    () => {
      throw Error()
    },
    () => true,
  )
  const item = sample('Never push.', '推送。')
  proof.tutorial.mode = 'on'
  await proof.check([item], 'en', 0)
  expect(proof.isPending(item.line)).toBeFalse()
  proof.display(item)
  expect(await proof.retranslate(proof.info().sentence, 'en')).toBe('failed')
  expect(item.line.zh).toBe('推送。')
})
test('旧缓存按句重译后相邻字幕保持不变', () => {
  const cue = { start: 0, end: 8, text: 'Open it. Close it.' }
  const cues = clean([cue])
  const revisions = [{ ...cues[1], zh: '请关闭。' }]
  const line = { ...cue, zh: '打开。关掉。', revisions }
  const audio = new AudioTimeline([line])
  expect(audio.lines.map((x) => x.zh)).toEqual(['打开。', '请关闭。'])
  const track = restore(cues, 'en', [{ ...line, cues: [cue] }])
  expect([...track.results.values()].map((x) => x.zh)).toEqual(['打开。', '请关闭。'])
})
test('首次语种探测及后续识别均限制在六秒', () => {
  const split = new Segmenter()
  const frame = new Int16Array(320).fill(700)
  const times = []
  for (let i = 0; i < 36 * 50; i++) {
    const out = split.push(frame)
    if (out) times.push(out.pcm.length / sampleRate)
  }
  expect(times).toEqual(Array(6).fill(6))
})
for (const model of [luna, deepseek] as const)
  test(model + ' 技术翻译附带术语，复核格式错误不重复计费', async () => {
    const track = [{ start: 0, end: 2, text: 'A closure.' }]
    const batch = rangeBatch(track, 0, 1, 'en')
    const content = JSON.stringify({
      groups: [{ first: 0, last: 0, zh: '一个闭包。' }],
      terms: [{ source: 'closure', target: '闭包' }],
    })
    const response = () =>
      Response.json(
        model === luna
          ? {
              status: 'completed',
              output: [{ type: 'message', content: [{ type: 'output_text', text: content }] }],
            }
          : { choices: [{ message: { content } }] },
      )
    const api = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(Response.json({}))
    const run = (review = false) =>
      translate(batch, 'test', new AbortController().signal, [], model, undefined, false, {
        technical: true,
        review,
      })
    expect((await run())[0].terms?.[0].source).toBe('closure')
    const body = JSON.parse(String(api.mock.calls[0][1]?.body))
    if (model === luna) expect(body.text.format.schema.required).toContain('terms')
    else expect(body.messages[0].content).toContain('操作符')
    await expect(run(true)).rejects.toThrow('format')
    expect(api).toHaveBeenCalledTimes(2)
  })
