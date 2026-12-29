import { mkdir, copyFile } from 'node:fs/promises'
import { Resvg } from '@resvg/resvg-js'
await mkdir('dist', { recursive: true })
for (const path of [
  'manifest.json',
  'popup.html',
  'popup.css',
  'options.html',
  'settings.css',
  'coast.svg',
])
  await copyFile('public/' + path, 'dist/' + path)
const logo = `<svg width="128" height="128" xmlns="http://www.w3.org/2000/svg"><rect x="3" y="3" width="122" height="122" rx="33" fill="#122b38"/><path d="M24 36H104V55H24Z M24 70H59V89H24Z" fill="#98d5d2"/><path d="M70 70H104V89H89L76 102V89H70Z" fill="#ffe5a9"/></svg>`
for (const width of [16, 32, 48, 128])
  await Bun.write(
    'dist/' + width + '.png',
    new Resvg(logo, { fitTo: { mode: 'width', value: width } }).render().asPng(),
  )
const result = await Bun.build({
  entrypoints: [
    'src/background.ts',
    'src/player.ts',
    'src/popup.ts',
    'src/options.ts',
    'src/preload.ts',
    'src/biliPreload.ts',
  ],
  outdir: 'dist',
  format: 'iife',
  target: 'browser',
})
if (!result.success) throw new AggregateError(result.logs)
console.log('Chrome extension ready in dist/')
