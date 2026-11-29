import { describe, it, expect } from 'vitest'
import { defaultPlaylistName, initialQuality } from '../src/renderer/src/downloadCardModel'

describe('downloadCardModel', () => {
  const now = new Date(2026, 10, 29)
  it('默认名：日推用 dirName；专辑/歌单用 name；手动用日期+下载', () => {
    expect(defaultPlaylistName({ kind: 'daily', name: '日推30首', dirName: '网易云26-11-29日推30首' }, now))
      .toBe('网易云26-11-29日推30首')
    expect(defaultPlaylistName({ kind: 'album', name: '专辑A' }, now)).toBe('专辑A')
    expect(defaultPlaylistName({ kind: 'playlist', name: '洛天依' }, now)).toBe('洛天依')
    expect(defaultPlaylistName({ kind: 'manual', name: '' }, now)).toBe('2026-11-29下载')
  })
  it('码率不在本源可见档时回退无损', () => {
    expect(initialQuality('netease', 'ape')).toBe('flac')
    expect(initialQuality('qq', 'ape')).toBe('ape')
  })
})
