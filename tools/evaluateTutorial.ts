// Compare the two production text paths on original, non-private examples.
// The offline default never reads a key or calls a service.
import { rangeBatch, type Group } from '../src/core'
import { deepseek, luna, sol } from '../src/providers'
import { translate } from '../src/translation'
import { Proofreader } from '../src/proofread'
import { suspicious } from '../src/tutorial'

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
const requested = process.argv[2]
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
for (const [title, ...lines] of samples) {
  const cues = lines.map((text, i) => ({ text, start: i * 3, end: i * 3 + 3 }))
  const batch = rangeBatch(cues, 0, cues.length, 'en')
  const hints = { title, summary: '', terms: [] }
  const modes = []
  for (const technical of [false, true]) {
    let checks = 0,
      failed = false
    const proof = new Proofreader(
      async (part) => {
        checks++
        try {
          return {
            groups: await translate(part, key, signal, [], model, hints, false, {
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
    const groups = await translate(batch, key, signal, [], model, hints, false, { technical })
    const draft = groups.map((g) => g.zh)
    const items = groups.map((line: Group) => ({ ...cues[line.first], line }))
    if (technical) await proof.check(items, 'en', Date.now())
    const elapsedMs = Math.round(performance.now() - started)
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
  console.log(JSON.stringify({ title, lines, model, modes }))
}
