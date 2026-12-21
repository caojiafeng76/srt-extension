import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { version } from '../public/manifest.json'

const name = `shuangmu-${version}.zip`
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const expected = sha256(readFileSync(`release/${name}`))
const repos = [
  'https://github.com/caojiafeng76/srt-extension',
  'https://gitee.com/caojiafeng/srt-extension',
]

console.log(`${name} SHA-256 ${expected}`)
for (const repo of repos) {
  const url = `${repo}/releases/download/v${version}/${name}`
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const actual = sha256(new Uint8Array(await response.arrayBuffer()))
    if (actual !== expected) throw new Error(`SHA-256 不一致，下载值为 ${actual}`)
    console.log(`校验通过 ${url}`)
  } catch (error) {
    console.error(`校验失败 ${url}`, error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
