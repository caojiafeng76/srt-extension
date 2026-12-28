import { test, expect } from 'bun:test'
import { bilibili } from '../src/bilibili'
import { LanguageProbe, transcriptLanguage } from '../src/language'
import { playbackId, validId } from '../src/sites'
import { AudioTimeline } from '../src/cache'
const base = 'https://www.bilibili.com/video/BV1qW4y1a7fU/'
test('普通投稿隔离分 P，拒绝其他站点、直播、番剧和伪造参数', () => {
  expect(playbackId(base)).toBe('bili:BV1qW4y1a7fU:1')
  expect(playbackId(base + '?p=2&t=19')).toBe('bili:BV1qW4y1a7fU:2')
  expect(validId(playbackId('https://www.bilibili.com/video/av123'))).toBe(true)
  for (const url of [
    base + '?p=0',
    base + '?p=2a',
    base + 'extra',
    'https://live.bilibili.com/12',
    'https://www.bilibili.com/bangumi/play/ep22',
    base.replace('bilibili.com', 'bilibili.com.test'),
  ])
    expect(playbackId(url)).toBe('')
})
test('试识别只调用一次，中文和不确定结果不得启动连续上传', async () => {
  const probe = new LanguageProbe()
  let n = 0
  const request = async () => ({ text: ++n ? '中文教程第一课' : '' })
  expect(await probe.recognize(request)).toEqual({ error: 'chinese' })
  expect(await probe.recognize(request)).toEqual({ error: 'chinese' })
  expect(n).toBe(1)
  const unknown = new LanguageProbe()
  for (let i = 0; i < 2; i++)
    expect(
      await unknown.recognize(async () => {
        n++
        return { text: '' }
      }),
    ).toEqual({ error: 'probe' })
  expect(n).toBe(2)
  const foreign = new LanguageProbe()
  expect(await foreign.recognize(async (probe) => ({ text: '明日また会おう', probe }))).toEqual({
    text: '明日また会おう',
    probe: true,
  })
  expect(foreign.lang).toBe('ja')
  expect(transcriptLanguage('This is a complete sentence.', 'en')).toBe('en')
  expect(transcriptLanguage('AI')).toBe('')
  expect(transcriptLanguage('[Background music]', 'en')).toBe('')
  expect(transcriptLanguage('Applause')).toBe('')
})
test('仅原文记录可命中时间轴，不和静音或完整翻译混淆', () => {
  const audio = new AudioTimeline([
    { text: 'Hello', start: 2, end: 4, zh: '', originalOnly: true },
    { text: '', zh: '', start: 4, end: 5 },
  ])
  expect(audio.at(3)?.originalOnly).toBe(true)
  expect(audio.at(4)).toBeUndefined()
  expect(audio.gaps(0, 7)).toEqual([
    { start: 0, end: 2 },
    { start: 5, end: 7 },
  ])
})
test('优先使用当前分 P，区分登录限制、已有字幕和空轨，校验字幕来源', async () => {
  const globals = globalThis as any
  const old = {
    window: globals.window,
    location: globals.location,
    document: globals.document,
    fetch: globals.fetch,
  }
  const id = playbackId(base + '?p=2')
  let cid = 22
  const data = {
    cid: 22,
    asr_language: 'ja',
    need_login_subtitle: true,
    subtitle: { subtitles: [] as any[] },
  }
  let calls = 0
  try {
    globals.location = new URL(base + '?p=2')
    globals.window = {
      player: { getManifest: () => ({ cid, bvid: 'BV1qW4y1a7fU', p: 2 }) },
      __INITIAL_STATE__: {
        videoData: { bvid: 'BV1qW4y1a7fU', cid: 11, pages: [{ cid: 11 }, { cid: 22 }] },
      },
    }
    globals.document = {
      querySelectorAll: () => [],
      querySelector: (s: string) => (s.includes('ad-wrap') ? null : { duration: 22 }),
    }
    globals.fetch = async (url: any) => {
      calls++
      if (String(url).startsWith('https://subtitle.bilibili.com/'))
        return Response.json({ body: [{ from: 1, to: 2, content: '字幕' }] })
      expect(new URL(url).searchParams.get('cid')).toBe('22')
      return Response.json({ code: 0, data })
    }
    const load = async (track = ''): Promise<any> => bilibili(id, track)
    expect((await load()).error).toBe('biliLogin')
    data.need_login_subtitle = false
    expect((await load()).canListen).toBe(true)
    data.subtitle.subtitles.push({ id: 1, lan: 'zh-CN' })
    expect((await load()).canListen).toBe(true)
    data.asr_language = 'zh'
    expect((await load()).canListen).toBe(false)
    data.asr_language = 'ja'
    const sub = { id: 2, lan: 'ai-ja', subtitle_url: '//bad.example/track' }
    data.subtitle.subtitles.push(sub)
    expect((await load()).canListen).toBe(false)
    expect((await load('2')).error).toBe('read')
    sub.subtitle_url = '//subtitle.bilibili.com/track'
    expect((await load('2')).cues).toEqual([{ text: '字幕', start: 1, end: 2 }])
    const before = calls
    globals.document.querySelectorAll = () => [
      { dataset: { lan: 'en-US' }, textContent: 'English(US)' },
      { dataset: { lan: 'ai-en' }, textContent: 'English' },
    ]
    data.subtitle.subtitles = []
    const cc = await load()
    expect(cc.canListen).toBe(false)
    expect(cc.tracks.map((t: any) => [t.id, t.lang, t.auto])).toEqual([
      ['cc:en-us', 'en-us', false],
      ['cc:ai-en', 'en', true],
    ])
    expect(await bilibili(id, '', true)).toMatchObject({ hasEnglish: true })
    expect((await load('cc:en-us')).error).toBe('read')
    data.subtitle.subtitles = [{ id_str: '123', lan: 'en-US', subtitle_url: '' }]
    globals.window.__shuangmuBiliCaptions = async (video: string, part: number, lan: string) => {
      expect([video, part, lan]).toEqual([id, 22, 'en-us'])
      return [{ content: 'Native.', from: 2, to: 3 }]
    }
    expect((await load()).tracks.map((t: any) => t.id)).toEqual(['123', 'cc:ai-en'])
    expect((await load('123')).cues).toEqual([{ text: 'Native.', start: 2, end: 3 }])
    globals.window.__shuangmuBiliCaptions = async () => {
      cid = 33
      return [{ content: 'Previous part.', from: 2, to: 3 }]
    }
    expect((await load('123')).error).toBe('loading')
    expect(before).toBe(8)
    expect(calls).toBe(before + 5)
    expect((await load()).error).toBe('loading')
    expect(calls).toBe(before + 5)
  } finally {
    Object.assign(globals, old)
  }
})
