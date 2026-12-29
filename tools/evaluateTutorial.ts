// Compare the two production text paths on original, non-private examples.
// The offline default never reads a key or calls a service.
import { applyNameEdits, rangeBatch, type Group } from '../src/core'
import { deepseek, luna, sol } from '../src/providers'
import { translate } from '../src/translation'
import { Proofreader } from '../src/proofread'
import { suspicious } from '../src/quality'

const samples = [
  [
    'JavaScript closures',
    'A closure captures count.',
    "Don't reset count to 0 inside the closure.",
  ],
  ['React components', 'Render <Button /> with useState.', "Don't mutate its state directly."],
  ['Python', 'Check if count != 0.', "Don't divide by it otherwise."],
  ['Unity game development', 'Move the player to the left.', 'Increase player.speed by 2.'],
  ['SQL', 'Keep the rows where deleted_at IS NULL.', "Don't remove them."],
  ['Git', "Don't push yet.", 'Commit it locally first.'],
  ['命令行', 'Append with echo hello >> log.txt.', "Don't overwrite the file."],
]
// Pair each initial translation with its own checked version. This isolates
// proofreading from random differences between two independent translations.
const blind = process.argv.includes('--blind')
const tutorialCount = samples.length
if (blind)
  samples.push(
    ['普通对白', 'Wait 20 seconds.', 'Do not leave before I call you.'],
    ['普通对白', 'Turn left.', 'Wait 2 minutes before you go.'],
    ['平台自动字幕模拟', 'I’m looking', 'forward to seeing you.'],
    ['平台自动字幕模拟', 'if it is not ready', 'do not press the button'],
    ['语音转写模拟', 'We use pie torch.', 'Do not use pie torch here.'],
  )
const requested = process.argv.slice(2).find((arg) => arg !== '--blind')
const model = ([deepseek, luna, sol] as const).find((value) => value === requested)
if (!requested) {
  console.table(samples.map(([title, ...lines]) => ({ title, lines: lines.join(' ') })))
  console.log('仅预览样本。指定模型后将提交这些文本进行付费对照。')
  process.exit(0)
}
if (!model) throw Error('请指定 ' + [deepseek, luna, sol].join('、'))
const key = process.env[model === deepseek ? 'DEEPSEEK_API_KEY' : 'OPENAI_API_KEY']
if (!key) throw Error('缺少对应模型的环境变量，未发送请求。')
const signal = new AbortController().signal
const answers: object[] = []
const waits: number[] = []
let requests = 0,
  tokens = 0,
  missingUsage = 0,
  duration = 0
const fetchModel = globalThis.fetch
if (blind)
  globalThis.fetch = Object.assign(
    async (...args: Parameters<typeof fetchModel>) => {
      requests++
      const response = await fetchModel(...args)
      const data = (await response
        .clone()
        .json()
        .catch(() => null)) as { usage?: { total_tokens?: number } } | null
      if (typeof data?.usage?.total_tokens === 'number') tokens += data.usage.total_tokens
      else missingUsage++
      return response
    },
    { ...fetchModel },
  )
for (const [index, [title, ...lines]] of samples.entries()) {
  const speech = title === '语音转写模拟'
  const cues = lines.map((text, i) => ({ text, start: i * 3, end: i * 3 + 3 }))
  const batch = rangeBatch(cues, 0, cues.length, 'en')
  const hints = {
    title,
    summary: '',
    terms: speech ? [{ source: 'PyTorch', target: 'PyTorch' }] : [],
  }
  const modes = []
  duration += cues.at(-1)!.end
  for (const technical of blind ? [index < tutorialCount] : [false, true]) {
    let checks = 0,
      failed = false
    const proof = new Proofreader(
      async (part) => {
        checks++
        try {
          return {
            groups: await translate(part, key, signal, [], model, hints, speech, {
              technical,
              review: true,
            }),
          }
        } catch {
          failed = true
          return {}
        }
      },
      () => {},
      () => true,
    )
    proof.tutorial.mode = technical ? 'on' : 'off'
    const started = performance.now()
    const groups = await translate(batch, key, signal, [], model, hints, speech, { technical })
    const initialMs = Math.round(performance.now() - started)
    const draft = groups.map((g) => g.zh)
    const items = groups.map((line: Group) => ({
      start: cues[line.first].start,
      end: cues[line.last].end,
      text: applyNameEdits(lines.slice(line.first, line.last + 1).join(' '), line.edits),
      line,
    }))
    if (technical || blind) await proof.check(items, 'en', Date.now())
    const elapsedMs = Math.round(performance.now() - started)
    if (blind) {
      const after = groups.map((g) => g.zh)
      const reverse = Math.random() < 0.5
      console.log(
        JSON.stringify({
          index,
          title,
          lines,
          originals: items.map((i) => i.text),
          A: reverse ? after : draft,
          B: reverse ? draft : after,
        }),
      )
      answers.push({ index, checked: reverse ? 'A' : 'B', initialMs, elapsedMs, checks, failed })
      for (const [i, item] of items.entries())
        waits.push(technical && suspicious(item.text, draft[i]) ? elapsedMs : initialMs)
      continue
    }
    modes.push({
      technical,
      draft,
      checks,
      failed,
      elapsedMs,
      flagged: items.filter((i) => suspicious(i.text, i.line.zh)).length,
      subtitles: items.map((i) => proof.tutorial.display(i.line, i.text, i.line, true)),
    })
  }
  if (!blind) console.log(JSON.stringify({ title, lines, model, modes }))
}
if (blind) {
  globalThis.fetch = fetchModel
  const firstMs = waits[0]
  waits.sort((a, b) => a - b)
  console.error(
    JSON.stringify({
      model,
      answers,
      firstMs,
      p95Ms: waits[Math.ceil(waits.length * 0.95) - 1],
      requests,
      tokens,
      missingUsage,
      syntheticSeconds: duration,
      requestsPer10Min: (requests * 600) / duration,
      tokensPer10Min: missingUsage ? null : (tokens * 600) / duration,
    }),
  )
}
