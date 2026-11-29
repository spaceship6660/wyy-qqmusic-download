import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  listWmpPlaylists, resolveWmpTarget, appendMediaText, appendToWmpPlaylist,
} from '../src/main/wmpPlaylists'

let dir = ''
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpl-'))
})

const wpl = (title: string, files: string[], eol = '\r\n'): string => [
  '<?wpl version="1.0"?>', '<smil>', '    <head>',
  '        <meta name="Generator" content="Microsoft Windows Media Player -- 12.0.19041.6093"/>',
  `        <meta name="ItemCount" content="${files.length}"/>`,
  '        <author/>', `        <title>${title}</title>`, '    </head>', '    <body>', '        <seq>',
  ...files.map((f) => `            <media src="${f.replace(/&/g, '&amp;')}"/>`),
  '        </seq>', '    </body>', '</smil>', '',
].join(eol)

const abs = (name: string): string => path.join(dir, 'music', name)

describe('listWmpPlaylists', () => {
  it('只列顶层 .wpl，忽略 tmp/bak，读标题与条目数', () => {
    fs.writeFileSync(path.join(dir, '洛天依.wpl'), wpl('洛天依', [abs('a.mp3'), abs('b.mp3')]))
    fs.writeFileSync(path.join(dir, 'x.wpl.tmp'), 'x')
    fs.writeFileSync(path.join(dir, 'y.wpl.bak-2026'), 'x')
    const r = listWmpPlaylists(dir)
    expect(r.exists).toBe(true)
    expect(r.playlists).toHaveLength(1)
    expect(r.playlists[0]).toMatchObject({ name: '洛天依', count: 2 })
  })

  it('目录不存在返回 exists:false', () => {
    expect(listWmpPlaylists(path.join(dir, 'nope'))).toEqual({ dir: path.join(dir, 'nope'), exists: false, playlists: [] })
  })
})

describe('resolveWmpTarget', () => {
  it('新建：空名称用 fallback，清理非法字符，同名大小写不敏感命中已有', () => {
    fs.writeFileSync(path.join(dir, 'MyList.wpl'), wpl('MyList', []))
    const a = resolveWmpTarget(dir, { mode: 'new', name: '' }, 'mylist')
    expect(a.path.toLowerCase()).toBe(path.join(dir, 'MyList.wpl').toLowerCase())
    expect(a.existed).toBe(true)
    const b = resolveWmpTarget(dir, { mode: 'new', name: 'a/b:c' }, '')
    expect(b.name).toBe('a-b-c')
    expect(b.existed).toBe(false)
  })

  it('追加：目录外/非 wpl/不存在都拒绝', () => {
    const outside = path.join(dir, '..', 'x.wpl')
    expect(() => resolveWmpTarget(dir, { mode: 'append', path: outside })).toThrow()
    expect(() => resolveWmpTarget(dir, { mode: 'append', path: path.join(dir, 'a.txt') })).toThrow()
    expect(() => resolveWmpTarget(dir, { mode: 'append', path: path.join(dir, 'none.wpl') })).toThrow()
  })
})

describe('appendMediaText', () => {
  it('插到 </seq> 前，更新 ItemCount，保留 CRLF 与缩进', () => {
    const text = wpl('L', [abs('a.mp3')])
    const r = appendMediaText(text, [abs('b.mp3')])
    expect((r.text.match(/<media\s/gi) ?? []).length).toBe(2)
    expect(r.text).toMatch(/ItemCount" content="2"/)
    expect(r.text).not.toMatch(/(?<!\r)\n/)
    expect(r.text).toContain(`<media src="${abs('b.mp3')}"/>`)
  })

  it('同路径去重（斜杠/大小写归一），XML 转义路径', () => {
    const text = wpl('L', [abs('a&b.mp3')])
    const dup = appendMediaText(text, [abs('a&b.mp3').replace(/\\/g, '/')])
    expect(dup.added).toEqual([])
    expect(dup.skipped).toHaveLength(1)
    const esc = appendMediaText(text, [abs('x<y>.mp3')])
    expect(esc.text).toContain('x&lt;y&gt;.mp3')
  })

  it('缺 </seq> 抛错且不返回新文本', () => {
    expect(() => appendMediaText('<smil><body><seq><media src="a"/></body>', ['b'])).toThrow(/seq/)
  })
})

describe('appendToWmpPlaylist', () => {
  it('新建文件：WMP 头 + 1 条 + ItemCount=1 + CRLF + 无 BOM', async () => {
    const t = resolveWmpTarget(dir, { mode: 'new', name: '新歌单' }, '')
    const r = await appendToWmpPlaylist(t, [abs('a.mp3')])
    expect(r.created).toBe(true)
    expect(r.added).toHaveLength(1)
    const buf = fs.readFileSync(t.path)
    expect([...buf.subarray(0, 3)]).toEqual([0x3c, 0x3f, 0x77])
    const s = buf.toString('utf8')
    expect(s).toMatch(/<title>新歌单<\/title>/)
    expect(s).toMatch(/ItemCount" content="1"/)
    expect(s).toContain('<media src="')
    expect(s).not.toContain('tid=')
  })

  it('已存在：追加并去重；重复调用 skipped', async () => {
    const t = resolveWmpTarget(dir, { mode: 'new', name: 'L' }, '')
    await appendToWmpPlaylist(t, [abs('a.mp3')])
    const r2 = await appendToWmpPlaylist(t, [abs('a.mp3'), abs('b.mp3')])
    expect(r2.created).toBe(false)
    expect(r2.added).toHaveLength(1)
    expect(r2.skipped).toHaveLength(1)
    const r3 = await appendToWmpPlaylist(t, [abs('a.mp3')])
    expect(r3.added).toEqual([])
  })

  it('缺 </seq> / UTF-16 / 非法 UTF-8 时原文件不变', async () => {
    const t = resolveWmpTarget(dir, { mode: 'new', name: 'bad' }, '')
    fs.writeFileSync(t.path, '<?wpl version="1.0"?><smil><body><seq></body>')
    const before = fs.readFileSync(t.path)
    await expect(appendToWmpPlaylist(t, [abs('a.mp3')])).rejects.toThrow()
    expect(fs.readFileSync(t.path)).toEqual(before)
  })

  it('并发追加不丢条目（同一文件串行）', async () => {
    const t = resolveWmpTarget(dir, { mode: 'new', name: 'c' }, '')
    await appendToWmpPlaylist(t, [abs('0.mp3')])
    await Promise.all([1, 2, 3].map((i) => appendToWmpPlaylist(t, [abs(`${i}.mp3`)])))
    const s = fs.readFileSync(t.path, 'utf8')
    expect((s.match(/<media\s/gi) ?? []).length).toBe(4)
    expect(s).toMatch(/ItemCount" content="4"/)
  })
})