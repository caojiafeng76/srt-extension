import { test, expect, spyOn, mock, afterEach } from 'bun:test'
import { wave, encodePCM, encodedAudioLimit, mono16, Segmenter, sampleRate } from '../src/audio'
import { recognize } from '../src/asr'
afterEach(() => mock.restore())
const sound = new Int16Array(320).fill(6000)
const quiet = new Int16Array(320)
test('左右声道混合，48 kHz 重采样至单声道 16 kHz', () => {
  const mono = mono16([new Float32Array(960).fill(1), new Float32Array(960)], 48000)
  expect(mono.length).toBe(320)
  expect(mono[0]).toBe(16384)
  expect(mono16([new Float32Array(882).fill(-1)], 44100)[10]).toBe(-32767)
})
test('音频传输使用 16 位 PCM WAV，拒绝空白或超长数据', async () => {
  const file = wave(encodePCM(sound)),
    header = new DataView(await file.arrayBuffer())
  expect(file.type).toBe('audio/wav')
  expect(await file.slice(0, 4).text()).toBe('RIFF')
  expect(await file.slice(8, 12).text()).toBe('WAVE')
  expect(header.getUint32(24, true)).toBe(sampleRate)
  expect(header.getUint16(22, true)).toBe(1)
  expect(header.getUint16(34, true)).toBe(16)
  expect(header.getUint32(40, true)).toBe(sound.byteLength)
  expect(header.getInt16(44, true)).toBe(sound[0])
  expect(() => wave('')).toThrow('audio')
  const full = encodePCM(new Int16Array(sampleRate * 6).fill(1000))
  expect(full.length).toBe(encodedAudioLimit)
  expect(wave(full).size).toBe(192044)
  expect(() => wave(encodePCM(new Int16Array(sampleRate * 6 + 1)))).toThrow('audio')
  expect(encodedAudioLimit).toBe(256000)
})
test('静音和短促噪音不上传，停顿切分并保留末尾语音', () => {
  const s = new Segmenter()
  const feed = (frame: Int16Array, count: number) =>
    Array.from({ length: count }, () => s.push(frame)).filter(Boolean)
  expect(feed(quiet, 400)).toHaveLength(0)
  feed(sound, 3)
  expect(feed(quiet, 45)).toHaveLength(0)
  feed(sound, 148)
  expect(feed(quiet, 15).map((chunk) => chunk?.reason)).toEqual(['silence'])
  feed(sound, 20)
  expect(s.flush()!.length).toBeGreaterThanOrEqual(6400)
  expect(s.flush()).toBeUndefined()
})
test('连续语音最长六秒，跨帧剩余样本留给下一段', () => {
  const s = new Segmenter()
  const sizes: number[] = []
  const input = new Int16Array(510).fill(200)
  for (let i = 0; i < 1900; i++) {
    const out = s.push(input)
    if (out) {
      expect(out.reason).toBe('limit')
      sizes.push(out.pcm.length)
    }
  }
  expect(sizes).toEqual(Array(10).fill(96000))
  expect(s.flush()?.length).toBe(9000)
})
test('ASR 只发送音频，自动语种，无手工 multipart 边界', async () => {
  const api = spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ text: ' Hello ', duration_ms: 20 }),
  )
  expect(await recognize(encodePCM(sound), 'test-key', new AbortController().signal)).toBe('Hello')
  const [url, options] = api.mock.calls[0]!
  expect(url).toBe('https://api.deepseek.com/v1/tools/asr')
  expect(new Headers(options!.headers).get('Authorization')).toBe('Bearer test-key')
  expect(new Headers(options!.headers).has('Content-Type')).toBeFalse()
  const body = options!.body as FormData
  expect([...body.keys()]).toEqual(['file'])
  expect((body.get('file') as File).name).toBe('speech.wav')
})
test('取消后不再提交音频，空转写不会生成虚构对白', async () => {
  const api = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ text: '   ' }))
  const ac = new AbortController()
  expect(await recognize(encodePCM(sound), 'test-key', ac.signal)).toBe('')
  ac.abort()
  await expect(recognize(encodePCM(sound), 'test-key', ac.signal)).rejects.toThrow()
  expect(api).toHaveBeenCalledTimes(1)
})
for (const [status, code] of [
  [400, 'audio'],
  [401, 'auth'],
  [402, 'funds'],
  [429, 'rate'],
  [504, 'network'],
] as const)
  test('语音识别失败不重复上传 ' + status, async () => {
    const api = spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status }))
    await expect(
      recognize(encodePCM(sound), 'test-key', new AbortController().signal),
    ).rejects.toThrow(code)
    expect(api).toHaveBeenCalledTimes(1)
  })

test('实时收音硬切后不足 160 毫秒的连续尾音不会被噪声过滤', () => {
  const s = new Segmenter()
  for (let i = 0; i < 299; i++) s.push(sound)
  expect(s.push(sound)?.reason).toBe('limit')
  for (let i = 0; i < 6; i++) s.push(sound)
  expect(s.flush()?.length).toBe(1920)
})
