import { zipSync } from 'fflate'
import { readFileSync } from 'node:fs'
import { version } from '../public/manifest.json'
const files = [
  'manifest.json',
  '16.png',
  '32.png',
  '48.png',
  '128.png',
  'background.js',
  'player.js',
  'preload.js',
  'biliPreload.js',
  'popup.js',
  'settings.css',
  'popup.css',
  'coast.svg',
  'options.js',
  'options.html',
  'popup.html',
]
await Bun.write(
  'release/shuangmu-' + version + '.zip',
  zipSync(Object.fromEntries(files.map((f) => [f, readFileSync('dist/' + f)]))),
)
