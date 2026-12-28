import { test, expect } from 'bun:test'

// A simulated MSE append records actual buffered ranges, not the append wall clock.
test('B 站 MP4 预读只读取已追加到当前分 P 和音轨的明文音频，关闭后清空', async () => {
  const scope = globalThis as any
  const old = {
    window: scope.window,
    document: scope.document,
    location: scope.location,
    MediaSource: scope.MediaSource,
  }
  const oldURL = URL.createObjectURL
  const bvid = 'BV1qW4y1a7fU'
  const id = 'bili:' + bvid + ':1'
  const media = { currentSrc: 'blob:one', currentTime: 8, mediaKeys: null as unknown }
  let end = 0
  class MockBuffer extends EventTarget {
    get buffered() {
      return { length: end ? 1 : 0, start: () => 0, end: () => end }
    }
    appendBuffer(data: Uint8Array) {
      if (data[4] === 109) end += 5
      this.dispatchEvent(new Event('update'))
    }
  }
  class MockSource {
    addSourceBuffer(_mime: string) {
      return new MockBuffer()
    }
  }
  const page = Object.assign(new EventTarget(), {
    player: { getManifest: () => ({ cid: 10, bvid, p: 1 }), track: { getAudioId: () => 1 } },
  })
  const doc = Object.assign(new EventTarget(), {
    querySelector: (s: string) => (s.startsWith('#') ? media : null),
  })
  const set = (detail: boolean) =>
    page.dispatchEvent(new CustomEvent('sm-ahead-setting', { detail }))
  const data = (s: string) => new TextEncoder().encode('0000' + s)
  try {
    Object.assign(scope, {
      window: page,
      document: doc,
      location: { href: 'https://www.bilibili.com/video/' + bvid + '/' },
      MediaSource: MockSource,
    })
    URL.createObjectURL = () => media.currentSrc
    await import('../src/biliPreload')
    const source = new MockSource()
    URL.createObjectURL(source as unknown as MediaSource)
    const buffer = source.addSourceBuffer('audio/mp4;codecs="mp4a.40.2"')
    const get = (t = 8, track = '10:1', last = -1) =>
      (page as any).__shuangmuBiliAudio(id, track, t, last)
    set(true)
    buffer.appendBuffer(data('ftypmoov'))
    buffer.appendBuffer(data('moofone'))
    buffer.appendBuffer(data('mooftwo'))
    expect(get().start).toBe(5)
    expect(get().end).toBe(10)
    expect(atob(get().buffer)).toBe('0000ftypmoov0000mooftwo')
    expect(get(8, '10:1', 5)).toBeUndefined()
    expect(get(8, '10:2')).toBeUndefined()
    media.mediaKeys = {}
    expect(get()).toBeUndefined()
    media.mediaKeys = null
    media.currentSrc = 'blob:two'
    expect(get()).toBeUndefined()
    media.currentSrc = 'blob:one'
    scope.location.href += '?p=2'
    expect(get()).toBeUndefined()
    scope.location.href = scope.location.href.split('?')[0]
    set(false)
    set(true)
    expect(get()).toBeUndefined()
    buffer.appendBuffer(data('ftypmoovenca'))
    buffer.appendBuffer(data('moofprotected'))
    expect(get(12)).toBeUndefined()
  } finally {
    URL.createObjectURL = oldURL
    for (const [key, value] of Object.entries(old))
      if (value === undefined) delete scope[key]
      else scope[key] = value
  }
})
