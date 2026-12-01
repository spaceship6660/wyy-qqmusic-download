import { describe, it, expect, vi } from 'vitest'
import { getFavPlaylistsPage, getUserPlaylists, getDissTracksPage } from '../src/main/qqapi/playlists'
import type { QqClient } from '../src/main/qqapi/client'

// 最小 client mock：只实现被测函数用到的 postMusicu
function mockClient(data: unknown): QqClient {
  return { postMusicu: vi.fn(async () => data) } as unknown as QqClient
}

describe('getFavPlaylistsPage 封面兼容与分页', () => {
  it('diss_cover 完整 URL 直用；pic_mid 按 T002 拼；旧 picUrl 照旧', async () => {
    const client = mockClient({
      v_list: [
        { dissid: 11, dissname: 'A', diss_cover: 'http://cover/a.jpg', song_cnt: 30 },
        { dissid: 22, dissname: 'B', pic_mid: 'PMID123', songnum: 10 },
        { dissid: 33, dissname: 'C', picUrl: 'https://cover/c.jpg', song_cnt: 5 },
        { dissid: 44, dissname: 'D', songnum: 7 },
      ],
    })
    const page = await getFavPlaylistsPage(client, 'EUX')
    const list = page.playlists
    expect(list.length).toBe(4)
    expect(list[0].cover).toBe('http://cover/a.jpg')
    expect(list[1].cover).toBe('https://y.gtimg.cn/music/photo_new/T002R300x300M000PMID123.jpg')
    expect(list[2].cover).toBe('https://cover/c.jpg')
    expect(list[3].cover).toBe('')
    expect(list[0].trackCount).toBe(30)
    expect(page.more).toBe(false)
    expect(page.nextOffset).toBe(4)
  })

  it('真实 v_list 形态：albumPicUrl 为空串时回退 logo；name 字段作标题', async () => {
    // 2026-12-01 实机响应：除首条外 albumPicUrl 均为 ""，封面在 logo；标题在 name
    const client = mockClient({
      v_list: [
        { tid: 1, dirId: 202, name: '火箭的每日30首', songnum: 30, albumPicUrl: 'http://y.gtimg.cn/a.jpg', logo: 'http://y.qq.com/cal.jpg' },
        { tid: 2, dirId: 6, name: '镇站盘点', songnum: 1324, albumPicUrl: '', logo: 'http://qpic.y.qq.com/music_cover/x/600?n=1' },
        { tid: 3, dirId: 2, name: '妄想症系列', songnum: 10, albumPicUrl: '', logo: 'https://music-file.y.qq.com/songlist/u/x.jpg' },
      ],
    })
    const list = (await getFavPlaylistsPage(client, 'EUX')).playlists
    expect(list[0].cover).toBe('http://y.gtimg.cn/a.jpg')
    expect(list[1].cover).toBe('http://qpic.y.qq.com/music_cover/x/600?n=1')
    expect(list[2].cover).toBe('https://music-file.y.qq.com/songlist/u/x.jpg')
    expect(list.map((p) => p.name)).toEqual(['火箭的每日30首', '镇站盘点', '妄想症系列'])
  })

  it('页游标：请求 offset 透传，nextOffset 按原始条数推进，more 取 hasmore', async () => {
    const raw = Array.from({ length: 50 }, (_, i) => ({
      tid: 100 + i, name: `P${i}`, songnum: 1, dirShow: 1, albumPicUrl: '', logo: `http://cover/${i}.jpg`,
    }))
    const calls: any[] = []
    const client = {
      postMusicu: vi.fn(async (req: any) => {
        calls.push(req.req.param)
        return { v_list: raw, hasmore: 1, total: 198 }
      }),
    } as unknown as QqClient
    const page = await getFavPlaylistsPage(client, 'EUX', { offset: 50 })
    expect(calls[0].offset).toBe(50)
    expect(page.playlists.length).toBe(50)
    expect(page.more).toBe(true)
    expect(page.nextOffset).toBe(100)
  })

  it('dirShow=0 隐藏项不展示，但游标仍按原始条数推进', async () => {
    const client = mockClient({
      v_list: [
        { tid: 1, name: '可见', songnum: 1, dirShow: 1, logo: 'http://cover/1.jpg' },
        { tid: 2, name: '已隐藏', songnum: 1, dirShow: 0, logo: 'http://cover/2.jpg' },
        { tid: 3, name: '无标记', songnum: 1, logo: 'http://cover/3.jpg' },
      ],
      hasmore: 0,
    })
    const page = await getFavPlaylistsPage(client, 'EUX')
    expect(page.playlists.map((p) => p.id)).toEqual(['1', '3'])
    expect(page.nextOffset).toBe(3)
  })

  it('debug 回调收到首条 keys 与页游标（仅 keys/数字，无隐私）', async () => {
    const client = mockClient({ v_list: [{ dissid: 1, dissname: 'X', foo_bar: 1 }] })
    const lines: string[] = []
    await getFavPlaylistsPage(client, 'EUX', {}, (l) => lines.push(l))
    expect(lines.length).toBe(2)
    expect(lines[0]).toContain('offset=0')
    expect(lines[1]).toContain('dissid')
    expect(lines[1]).toContain('foo_bar')
  })
})

describe('getUserPlaylists', () => {
  it('v_playlist 大写字段解析', async () => {
    const client = mockClient({
      v_playlist: [{ dirId: 201, dirName: '我喜欢', songNum: 50, picUrl: 'http://cover/like.jpg' }],
    })
    const list = await getUserPlaylists(client, '123')
    expect(list.length).toBe(1)
    expect(list[0].id).toBe('201')
    expect(list[0].cover).toBe('http://cover/like.jpg')
    expect(list[0].trackCount).toBe(50)
  })
})

describe('getDissTracksPage 分页诊断', () => {
  const song = (mid: string) => ({ mid, name: `歌${mid}`, singer: [{ name: '歌手' }], album: { name: '专辑' }, file: {}, interval: 200 })
  it('正常页：more 计算 + debug 记录 begin/条数/total', async () => {
    const client = mockClient({ songlist: [song('m1'), song('m2')], total: 500 })
    const lines: string[] = []
    const page = await getDissTracksPage(client, { dirid: 201, songBegin: 200 }, (l) => lines.push(l))
    expect(page?.tracks.length).toBe(2)
    expect(page?.total).toBe(500)
    expect(page?.more).toBe(true)
    expect(page?.nextBegin).toBe(202)
    expect(page?.totalSource).toBe('total')
    expect(lines.join('')).toContain('begin=200')
    expect(lines.join('')).toContain('raw=2')
  })
  it('无 total 兜底：拿满一页视为还有（more=true），短页视为到底', async () => {
    const full = await getDissTracksPage(mockClient({ songlist: Array.from({ length: 200 }, (_, i) => song(`m${i}`)) }), { dirid: 201, songBegin: 0 })
    expect(full?.more).toBe(true)
    expect(full?.nextBegin).toBe(200)
    expect(full?.totalSource).toBe('fallback')
    const short = await getDissTracksPage(mockClient({ songlist: [song('m1')] }), { dirid: 201, songBegin: 200 })
    expect(short?.more).toBe(false)
  })
  it('total=0 视为缺失（不可信）→ 按原始条数兜底判定，不提前停止翻页', async () => {
    const full = await getDissTracksPage(
      mockClient({ songlist: Array.from({ length: 200 }, (_, i) => song(`m${i}`)), total: 0 }),
      { dirid: 201, songBegin: 0 },
    )
    expect(full?.more).toBe(true)
    expect(full?.totalSource).toBe('fallback')
  })
  it('总数候选字段：total_song_num 可用；过滤掉无 mid 条目但游标按原始推进', async () => {
    const list = Array.from({ length: 200 }, (_, i) => (i === 5 ? { name: '坏条目' } : song(`m${i}`)))
    const page = await getDissTracksPage(mockClient({ songlist: list, total_song_num: 1500 }), { dirid: 201, songBegin: 0 })
    expect(page?.tracks.length).toBe(199) // 渲染数
    expect(page?.more).toBe(true) // 按原始 200 判定，不断流
    expect(page?.nextBegin).toBe(200) // 游标按原始推进，不重叠
    expect(page?.total).toBe(1500)
    expect(page?.totalSource).toBe('total_song_num')
  })
})
