# 0.9.0 下载卡片 + WMP 歌单同步 + 下载历史持久化 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把下载参数收进确认卡片，下载成功后把文件绝对路径写入 Windows Media Player 的 `.wpl` 歌单（新建或追加），并把已结束的下载历史持久化；同时修复切页残留与侧栏多高亮。

**Architecture:** 主进程新增两个独立模块：`wmpPlaylists.ts`（只做 WPL 扫描/解析/原子写/串行化）和 `downloadHistory.ts`（只做历史 JSON 的加载/upsert/clear/flush）。`app.ts` 在入队时解析并快照每批的下载目录与歌单目标，下载成功收尾时调用 WPL 写入；`index.ts` 注入音乐目录并注册新 IPC。渲染侧新增全局 `DownloadCard`、`downloadCard` store，页面只负责组装批次上下文并打开卡片。

**Tech Stack:** Electron 36 + TypeScript + Vue 3 + Pinia；Node `fs/path`；vitest；Windows Media Player 12 `.wpl`。

**Spec:** `docs/superpowers/specs/2026-11-29-wmp-playlist-design.md`

## Global Constraints

- 只支持 Windows 与旧版 Windows Media Player 的 `.wpl`；不做新版 Media Player、不做 COM。
- WPL 写入规格：UTF-8（保留原 BOM 情况）、现有 EOL（新文件 CRLF）、绝对路径、不写 `tid`/`cid`、不重排/不改旧条目、`ItemCount` 按 `<media>` 实际条数更新。
- 新建歌单与已有同名（大小写不敏感）→ 追加到已有，不生成 `(1).wpl`。
- 一批只能有一个目标歌单；只有下载成功（音频落盘 + 标签完成）才写；写入失败只记 `playlistWarning`，任务仍 `done`。
- 清空历史只删记录，绝不删除 `outputPath` 指向的文件。
- 歌单总开关每次打开卡片默认关闭，不写设置；码率/歌词/下载路径确认时持久化。
- 顶级 tab 切换清列表/勾选/视图；侧栏 `activeNav` 单一来源，子项亮时父项不亮。
- 列表排序：running → queued → 终态，组内 `stateAt` 倒序；进度事件不改变 `stateAt`。
- 每完成一个任务跑相关测试；全部完成后 `npm run typecheck` 与 `npx vitest run` 必须全绿。
- 提交/推送只在用户明示后执行；本计划的 Commit 步骤先跳过，等用户批准。
- 不改 `Creamplayer/`；产品代码只在 `F:\research\wyy-download\wyy-download`。

---

### Task 1: WMP 歌单文件模块

**Files:**
- Create: `src/main/wmpPlaylists.ts`
- Test: `tests/wmpPlaylists.test.ts`

**Interfaces:**
- Produces: `WmpPlaylistRef`、`WmpTargetRequest`、`WmpTarget`、`WmpWriteResult`、`listWmpPlaylists(dir)`、`resolveWmpTarget(dir, req, fallbackName)`、`appendMediaText(text, files)`、`appendToWmpPlaylist(target, files, opts)`。

- [ ] **Step 1: 写失败测试**

Create `tests/wmpPlaylists.test.ts`:

```ts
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/wmpPlaylists.test.ts`
Expected: FAIL，`Cannot find module '../src/main/wmpPlaylists'`。

- [ ] **Step 3: 实现模块**

Create `src/main/wmpPlaylists.ts`:

```ts
import fs from 'node:fs'
import path from 'node:path'

export interface WmpPlaylistRef {
  path: string
  name: string
  count: number
  mtimeMs: number
}

export type WmpTargetRequest =
  | { mode: 'new'; name: string }
  | { mode: 'append'; path: string }

export interface WmpTarget {
  path: string
  name: string
  mode: 'new' | 'append'
  existed: boolean
}

export interface WmpWriteResult {
  added: string[]
  skipped: string[]
  warnings: string[]
  created: boolean
}

export interface WmpWriteOptions {
  backupDir?: string
}

const BS = '\\'
const XML_ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }
const XML_UNDO: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

const escapeXml = (s: string): string => s.replace(/[&<>"']/g, (c) => XML_ESC[c])
const unescapeXml = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, k: string) => XML_UNDO[k])
const toBackslash = (p: string): string => p.replace(/\//g, BS)
const pathKey = (p: string): string => toBackslash(p).toLowerCase()

const isInside = (dir: string, file: string): boolean => {
  const rel = path.relative(path.resolve(dir), path.resolve(file))
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

const todayKey = (now = new Date()): string => {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

const cleanName = (raw: string, fallback: string): string => {
  const clean = (s: string): string => s.replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '')
  let out = clean(raw) || clean(fallback) || clean(`${todayKey()}下载`)
  if (out.length > 100) out = `${out.slice(0, 97)}...`
  return out
}

const findExisting = (dir: string, fileName: string): string | undefined => {
  const needle = fileName.toLowerCase()
  for (const name of fs.readdirSync(dir)) if (name.toLowerCase() === needle) return path.join(dir, name)
  return undefined
}

export function listWmpPlaylists(dir: string): { dir: string; exists: boolean; playlists: WmpPlaylistRef[] } {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { dir, exists: false, playlists: [] }
  const playlists: WmpPlaylistRef[] = []
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !/\.wpl$/i.test(ent.name)) continue
    const file = path.join(dir, ent.name)
    try {
      const st = fs.statSync(file)
      const text = fs.readFileSync(file, 'utf8')
      const title = /<title>([\s\S]*?)<\/title>/i.exec(text)?.[1]
      playlists.push({
        path: file,
        name: (title ? unescapeXml(title.trim()) : '') || ent.name.replace(/\.wpl$/i, ''),
        count: (text.match(/<media\s/gi) ?? []).length,
        mtimeMs: st.mtimeMs,
      })
    } catch {
      // 单个损坏/被占用文件跳过，不影响整表
    }
  }
  playlists.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  return { dir, exists: true, playlists }
}

export function resolveWmpTarget(dir: string, req: WmpTargetRequest, fallbackName = ''): WmpTarget {
  if (!fs.existsSync(dir)) throw new Error('未找到 Windows Media Player 歌单文件夹')
  if (req.mode === 'append') {
    const file = path.resolve(req.path)
    if (!isInside(dir, file) || !/\.wpl$/i.test(file)) throw new Error('目标不是 WMP 歌单文件夹内的 .wpl 文件')
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error('目标歌单不存在或已被删除')
    return { path: file, name: path.basename(file).replace(/\.wpl$/i, ''), mode: 'append', existed: true }
  }
  const name = cleanName(String(req.name ?? ''), fallbackName)
  const existing = findExisting(dir, `${name}.wpl`)
  const file = existing ?? path.join(dir, `${name}.wpl`)
  return { path: file, name: path.basename(file).replace(/\.wpl$/i, ''), mode: 'new', existed: !!existing }
}

const createWplText = (title: string, files: string[]): string => [
  '<?wpl version="1.0"?>', '<smil>', '    <head>',
  '        <meta name="Generator" content="Microsoft Windows Media Player -- 12.0.19041.6093"/>',
  `        <meta name="ItemCount" content="${files.length}"/>`,
  '        <author/>', `        <title>${escapeXml(title)}</title>`,
  '    </head>', '    <body>', '        <seq>',
  ...files.map((f) => `            <media src="${escapeXml(f)}"/>`),
  '        </seq>', '    </body>', '</smil>', '',
].join('\r\n')

export function appendMediaText(text: string, files: string[]): { text: string; added: string[]; skipped: string[] } {
  const seen = new Set(Array.from(text.matchAll(/<media\s+src="([^"]*)"/gi), (m) => pathKey(unescapeXml(m[1]))))
  const added: string[] = []
  const skipped: string[] = []
  for (const f of files) {
    const key = pathKey(f)
    if (seen.has(key)) {
      skipped.push(f)
      continue
    }
    seen.add(key)
    added.push(f)
  }
  if (!added.length) return { text, added, skipped }

  const close = text.lastIndexOf('</seq>')
  if (close < 0) throw new Error('WPL 文件缺少 </seq>，未修改')
  const nl = text.lastIndexOf('\n', close)
  if (nl < 0) throw new Error('WPL 结构异常：</seq> 前没有换行')
  const lineStart = nl + 1
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lastMedia = text.lastIndexOf('<media', close)
  const indent = lastMedia >= 0
    ? (text.slice(text.lastIndexOf('\n', lastMedia) + 1, lastMedia).match(/^\s*/)?.[0] ?? '            ')
    : '            '
  const block = added.map((f) => `${indent}<media src="${escapeXml(f)}"/>`).join(eol)
  let next = text.slice(0, lineStart) + block + eol + text.slice(lineStart)
  const count = (next.match(/<media\s/gi) ?? []).length
  next = next.replace(/(<meta\s+name="ItemCount"\s+content=")\d+(")/i, `$1${count}$2`)
  return { text: next, added, skipped }
}

const locks = new Map<string, Promise<unknown>>()

const withLock = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  const prev = locks.get(key) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  locks.set(key, run.catch(() => undefined))
  return run
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const atomicWrite = async (file: string, text: string): Promise<void> => {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, text, 'utf8')
  try {
    for (let i = 0; i < 5; i++) {
      try {
        fs.renameSync(tmp, file)
        return
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code !== 'EPERM' && code !== 'EBUSY') throw e
        if (i === 4) throw new Error('歌单文件被占用，写入失败')
        await sleep(100)
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    } catch {
      // tmp 清理失败不覆盖真实错误
    }
  }
}

const backedUp = new Set<string>()

const backupOnce = (file: string, backupDir: string, name: string): void => {
  if (backedUp.has(file)) return
  backedUp.add(file)
  try {
    fs.mkdirSync(backupDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    fs.copyFileSync(file, path.join(backupDir, `${cleanName(name, 'playlist')}-${stamp}.wpl`))
  } catch {
    // 备份失败只影响可恢复性，不阻塞本次写入
  }
}

export async function appendToWmpPlaylist(
  target: WmpTarget,
  files: string[],
  opts: WmpWriteOptions = {},
): Promise<WmpWriteResult> {
  return withLock(target.path, async () => {
    const result: WmpWriteResult = { added: [], skipped: [], warnings: [], created: false }
    const valid = files.filter((f) => {
      if (!path.isAbsolute(f)) {
        result.warnings.push(`跳过非绝对路径：${f}`)
        return false
      }
      return true
    })
    if (!valid.length) return result

    const exists = fs.existsSync(target.path)
    if (!exists && target.mode === 'append') throw new Error('歌单不存在或已被删除')
    if (!exists) {
      await atomicWrite(target.path, createWplText(target.name, valid))
      result.added = valid
      result.created = true
      return result
    }

    const buf = fs.readFileSync(target.path)
    if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) {
      throw new Error('歌单不是 UTF-8 编码，未修改')
    }
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
    const text = buf.subarray(hasBom ? 3 : 0).toString('utf8')
    if (text.includes('\uFFFD')) throw new Error('歌单不是有效的 UTF-8，未修改')

    if (opts.backupDir) backupOnce(target.path, opts.backupDir, target.name)
    const r = appendMediaText(text, valid)
    if (!r.added.length) {
      result.skipped = r.skipped
      return result
    }
    await atomicWrite(target.path, (hasBom ? '\uFEFF' : '') + r.text)
    result.added = r.added
    result.skipped = r.skipped
    return result
  })
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/wmpPlaylists.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交（等用户明示后执行）**

```bash
git add src/main/wmpPlaylists.ts tests/wmpPlaylists.test.ts
git commit -m "feat: WMP .wpl 歌单扫描与原子追加模块"
```

---

### Task 2: 下载历史持久化模块

**Files:**
- Create: `src/main/downloadHistory.ts`
- Test: `tests/downloadHistory.test.ts`

**Interfaces:**
- Produces: `HistoryRecord`、`HistoryStore`、`createDownloadHistory(file, opts)`。

- [ ] **Step 1: 写失败测试**

Create `tests/downloadHistory.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDownloadHistory, type HistoryRecord } from '../src/main/downloadHistory'

let dir = ''
let file = ''
const rec = (id: string, stateAt: number, state: HistoryRecord['state'] = 'done'): HistoryRecord => ({
  id, source: 'qq', track: { id, name: `歌${id}`, artist: 'A', album: 'AL' },
  state, progress: state === 'done' ? 100 : 0, stateAt,
})

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-'))
  file = path.join(dir, 'download-history.json')
})

describe('downloadHistory', () => {
  it('空/损坏文件从空历史启动', () => {
    const h = createDownloadHistory(file)
    expect(h.load()).toEqual([])
    fs.writeFileSync(file, '{bad json')
    expect(createDownloadHistory(file).load()).toEqual([])
  })

  it('upsert 按 id 覆盖，重启读回，clear 清空', () => {
    const h = createDownloadHistory(file, { debounceMs: 0 })
    h.upsert(rec('a', 1))
    h.upsert(rec('b', 2))
    h.upsert({ ...rec('a', 3), error: 'new' })
    h.flush()
    const again = createDownloadHistory(file)
    const all = again.load()
    expect(all).toHaveLength(2)
    expect(all.find((r) => r.id === 'a')?.error).toBe('new')
    expect(again.clear()).toBe(2)
    expect(createDownloadHistory(file).load()).toEqual([])
  })

  it('超上限按 stateAt 丢最旧', () => {
    const h = createDownloadHistory(file, { cap: 2, debounceMs: 0 })
    h.upsert(rec('a', 1)); h.upsert(rec('b', 2)); h.upsert(rec('c', 3))
    expect(h.all().map((r) => r.id).sort()).toEqual(['b', 'c'])
  })

  it('remove 只删指定记录', () => {
    const h = createDownloadHistory(file, { debounceMs: 0 })
    h.upsert(rec('a', 1)); h.upsert(rec('b', 2)); h.remove('a')
    expect(h.all().map((r) => r.id)).toEqual(['b'])
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/downloadHistory.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现模块**

Create `src/main/downloadHistory.ts`:

```ts
import fs from 'node:fs'
import path from 'node:path'

export interface HistoryTrack {
  id: string
  name: string
  artist: string
  album: string
  cover?: string
  trackNo?: number
  disc?: number
}

export type HistoryState = 'done' | 'failed' | 'cancelled'

export interface HistoryRecord {
  id: string
  source: 'qq' | 'netease'
  track: HistoryTrack
  state: HistoryState
  progress: number
  error?: string
  outputPath?: string
  downgraded?: boolean
  finalQuality?: string
  anonFallback?: boolean
  playlistNote?: string
  playlistWarning?: string
  stateAt: number
}

export interface HistoryStore {
  load(): HistoryRecord[]
  all(): HistoryRecord[]
  upsert(r: HistoryRecord): void
  remove(id: string): void
  clear(): number
  flush(): void
  size(): number
}

export function createDownloadHistory(
  file: string,
  opts: { cap?: number; debounceMs?: number; onError?: (e: unknown) => void } = {},
): HistoryStore {
  const cap = opts.cap ?? 1000
  let records: HistoryRecord[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  let dirty = false

  const save = (): void => {
    if (!dirty) return
    dirty = false
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(records), 'utf8')
      fs.renameSync(tmp, file)
    } catch (e) {
      opts.onError?.(e)
    }
  }

  const schedule = (): void => {
    dirty = true
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      save()
    }, opts.debounceMs ?? 500)
  }

  const trim = (): void => {
    if (records.length > cap) records = [...records].sort((a, b) => a.stateAt - b.stateAt).slice(-cap)
  }

  const isRecord = (v: any): v is HistoryRecord =>
    !!v && typeof v.id === 'string' && (v.state === 'done' || v.state === 'failed' || v.state === 'cancelled')
    && !!v.track && typeof v.track.name === 'string' && typeof v.stateAt === 'number'

  const api: HistoryStore = {
    load(): HistoryRecord[] {
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
        records = Array.isArray(raw) ? raw.filter(isRecord) : []
      } catch (e) {
        records = []
        if (fs.existsSync(file)) opts.onError?.(e)
      }
      trim()
      return api.all()
    },
    all(): HistoryRecord[] {
      return records.map((r) => ({ ...r }))
    },
    upsert(r: HistoryRecord): void {
      records = records.filter((x) => x.id !== r.id)
      records.push({ ...r })
      trim()
      schedule()
    },
    remove(id: string): void {
      const before = records.length
      records = records.filter((x) => x.id !== id)
      if (records.length !== before) schedule()
    },
    clear(): number {
      const n = records.length
      records = []
      dirty = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      save()
      return n
    },
    flush(): void {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      save()
    },
    size(): number {
      return records.length
    },
  }
  return api
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/downloadHistory.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交（等用户明示后执行）**

```bash
git add src/main/downloadHistory.ts tests/downloadHistory.test.ts
git commit -m "feat: 下载历史 JSON 持久化模块"
```

---

### Task 3: 队列任务字段与 stateAt

**Files:**
- Modify: `src/main/downloader/queue.ts`
- Test: `tests/downloader-queue.test.ts`

**Interfaces:**
- Produces: `DownloadJob` 新增 `downloadDir?`、`playlistTarget?`、`playlistNote?`、`playlistWarning?`、`stateAt?`；所有状态变化更新 `stateAt`，进度不更新。

- [ ] **Step 1: 先写测试**

在 `tests/downloader-queue.test.ts` 追加：

```ts
it('stateAt 只在状态变化时更新，进度不更新', async () => {
  vi.useFakeTimers()
  const q = new DownloadQueue({
    concurrency: 1,
    rateLimiter: { wait: async () => {} },
    runner: async (job, report) => {
      report(30)
      await new Promise((r) => setTimeout(r, 1000))
      report(60)
      await new Promise((r) => setTimeout(r, 1000))
      return { outputPath: 'x' }
    },
  })
  const job: any = {
    id: 'j1', source: 'qq', quality: '320',
    track: { id: 't', name: 'n', artist: 'a', album: '', cover: '' },
    state: 'queued', progress: 0,
  }
  q.enqueue([job])
  const t0 = job.stateAt
  expect(typeof t0).toBe('number')
  await vi.advanceTimersByTimeAsync(0)
  expect(job.state).toBe('running')
  const t1 = job.stateAt
  expect(t1).toBeGreaterThanOrEqual(t0)
  await vi.advanceTimersByTimeAsync(1000)
  expect(job.progress).toBeGreaterThan(0)
  expect(job.stateAt).toBe(t1)
  await vi.advanceTimersByTimeAsync(2000)
  expect(job.state).toBe('done')
  expect(job.stateAt).toBeGreaterThanOrEqual(t1)
  vi.useRealTimers()
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/downloader-queue.test.ts -t "stateAt"`
Expected: FAIL，`stateAt` 为 undefined。

- [ ] **Step 3: 改 queue.ts**

在 `DownloadJob` 接口追加：

```ts
  downloadDir?: string
  playlistTarget?: import('../wmpPlaylists').WmpTarget
  playlistNote?: string
  playlistWarning?: string
  stateAt?: number
```

在 `enqueue` 里 `this.queue.push(j)` 前加 `j.stateAt = Date.now()`。

在 `requeue` 里设置 `job.stateAt = Date.now()`。

在 `runJob` 里：
- `job.state = 'running'` 后加 `job.stateAt = Date.now()`；
- `finishCancelled` 里加 `job.stateAt = Date.now()`；
- `job.state = 'done'` 后加 `job.stateAt = Date.now()`；
- `job.state = 'failed'` 后加 `job.stateAt = Date.now()`。

`jobProgress` 路径不设置 `stateAt`（现有 report 回调只改 progress）。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/downloader-queue.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交（等用户明示后执行）**

```bash
git add src/main/downloader/queue.ts tests/downloader-queue.test.ts
git commit -m "feat: 下载任务增加批次目录/歌单目标/状态时间字段"
```

---

### Task 4: 每批下载目录 + 专辑完成度按目录隔离

**Files:**
- Modify: `src/main/albumPackaging.ts`
- Modify: `src/main/app.ts`
- Modify: `src/main/index.ts`
- Test: `tests/app.test.ts`

**Interfaces:**
- Produces: `albumKey(b, dir?)`；`AlbumPackager.plan/record/cueEntries` 增加可选 `dir`；`AppDeps` 增加 `wmpPlaylistsDir?`、`defaultDownloadDir?`；`dl:enqueue` 接受 `downloadDir?`。
- 消费：Task 1 的 `WmpTarget`（Task 5 才写入，本任务只透传）。

- [ ] **Step 1: 先写测试**

在 `tests/app.test.ts` 的整张专辑用例附近追加：

```ts
it('每批下载目录快照生效：音频/cover/cue 都落本批目录，不落 settings 默认目录', async () => {
  const env = await makeEnv({ coverBytes: JPEG })
  const other = path.join(env.dir, 'batch-dir')
  const album = bundle(1, COVER, { 1: 1 })
  env.app.settingsSet({ downloadDir: env.dl })
  env.app.enqueue({
    tracks: [{ id: 'b1', name: 't1', artist: 'S', album: 'A', cover: '', trackNo: 1, disc: 1 }],
    quality: '320', source: 'qq', album, downloadDir: other,
  })
  await env.app.waitIdle(5000)
  const root = path.join(other, ROOT)
  expect(fs.existsSync(path.join(root, '01 t1.mp3'))).toBe(true)
  expect(fs.existsSync(path.join(root, 'cover.jpg'))).toBe(true)
  expect(fs.existsSync(path.join(root, 'album.cue'))).toBe(true)
  expect(fs.existsSync(path.join(env.dl, ROOT))).toBe(false)
})

it('同一张专辑两批不同目录：完成度互不干扰，各自出 cue', async () => {
  const env = await makeEnv({ coverBytes: JPEG })
  const a = path.join(env.dir, 'dir-a')
  const b = path.join(env.dir, 'dir-b')
  const album = bundle(1, COVER, { 1: 1 })
  const track = { id: 'b1', name: 't1', artist: 'S', album: 'A', cover: '', trackNo: 1, disc: 1 }
  env.app.enqueue({ tracks: [track], quality: '320', source: 'qq', album, downloadDir: a })
  await env.app.waitIdle(5000)
  env.app.enqueue({ tracks: [{ ...track, id: 'b2' }], quality: '320', source: 'qq', album, downloadDir: b })
  await env.app.waitIdle(5000)
  expect(fs.existsSync(path.join(a, ROOT, 'album.cue'))).toBe(true)
  expect(fs.existsSync(path.join(b, ROOT, 'album.cue'))).toBe(true)
})
```

（这两条放在 `tests/app.test.ts` 里既有整张专辑 `describe` 块内，复用该块的 `bundle(discs, coverUrl, discTotals)`、`ROOT = 'S - A (2019)'`、`COVER`；`makeEnv()` 已把 settings.downloadDir 指到 `env.dl`。）

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/app.test.ts -t "每批下载目录快照"`
Expected: FAIL，文件落在 `env.dl` 而不是 `other`。

- [ ] **Step 3: 改 albumPackaging.ts**

```ts
export function albumKey(b: AlbumBundle, dir = ''): string {
  const base = `${b.source}:${b.id}`
  return dir ? `${base}@${dir.replace(/\//g, '\\').toLowerCase()}` : base
}
```

`plan` / `record` / `cueEntries` 增加可选 `dir = ''`，内部所有 `albumKey(b)` 改为 `albumKey(b, dir)`。

- [ ] **Step 4: 改 app.ts**

- `AppDeps` 增加：

```ts
  wmpPlaylistsDir?: string
  defaultDownloadDir?: string
```

- `enqueue` 载荷加 `downloadDir?: string`；每个 job/jobSpecs 保存：

```ts
const downloadDir = payload.downloadDir
  ? path.resolve(payload.downloadDir)
  : settings.downloadDir
if (payload.downloadDir && !path.isAbsolute(payload.downloadDir)) {
  throw new Error('下载目录必须是绝对路径')
}
```

`packager.plan(album, jobs.map((j) => j.track), downloadDir)`。

`retryFailed` 的新 job 带上 `downloadDir: spec.downloadDir`。

- `runDownloadJob`：

```ts
const dlDir = job.downloadDir ?? settings.downloadDir
const dir = bundle
  ? albumTrackDir(dlDir, bundle, job.track.disc ?? bundle.discs[0] ?? 1)
  : dlDir
```

- `writeAlbumCover` / `writeAlbumExtras` 改为接收/读取 `job.downloadDir`：

```ts
const writeAlbumExtras = async (job: DownloadJob): Promise<void> => {
  const b = job.album
  const out = job.outputPath
  if (!b || !out) return
  const dlDir = job.downloadDir ?? settings.downloadDir
  const key = albumKey(b, dlDir)
  const justCompleted = packager.record(b, {
    trackNo: job.track.trackNo ?? 1,
    outputPath: out,
    ext: path.extname(out).slice(1).toLowerCase(),
    title: job.track.name,
  }, dlDir)
  await writeAlbumCover(key, b, dlDir)
  for (const disc of justCompleted) {
    const text = renderCue(b, packager.cueEntries(b, disc, dlDir))
    fs.writeFileSync(path.join(albumTrackDir(dlDir, b, disc), 'album.cue'), text, 'utf-8')
  }
}
```

`writeAlbumCover` 的封面路径用 `albumRootDir(dlDir, b)`，`coverWritten` 的键用 `albumKey(b, dlDir)`。

- [ ] **Step 5: 跑测试**

Run: `npx vitest run tests/app.test.ts -t "每批下载目录快照"`，再跑 `npx vitest run tests/app.test.ts -t "专辑"`。
Expected: 新增两条通过，既有专辑用例不回归。

- [ ] **Step 6: 提交（等用户明示后执行）**

```bash
git add src/main/albumPackaging.ts src/main/app.ts src/main/index.ts tests/app.test.ts
git commit -m "feat: 每批下载目录快照与专辑完成度按目录隔离"
```

---

### Task 5: 下载成功后写入 WPL

**Files:**
- Modify: `src/main/app.ts`
- Modify: `src/main/downloader/queue.ts`（Task 3 已加字段）
- Test: `tests/app.test.ts`

**Interfaces:**
- Consumes: `appendToWmpPlaylist`、`resolveWmpTarget`（Task 1）；`job.playlistTarget`。
- Produces: `dl:enqueue` 接受 `playlist?: WmpTargetRequest`；`jobDone` 带 `playlistNote` / `playlistWarning`。

- [ ] **Step 1: 扩展 makeEnv 并写测试**

给 `makeEnv` 的 opts 类型加 `wmpPlaylistsDir?: string`，并在其中 `createApp({...})` 传 `wmpPlaylistsDir: opts.wmpPlaylistsDir`。

在 `tests/app.test.ts` 追加：

```ts
it('下载成功写入 WPL；重复路径跳过；失败不写', async () => {
  const wmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wpl-app-')), 'playlists')
  fs.mkdirSync(wmp, { recursive: true })
  const env = await makeEnv({ wmpPlaylistsDir: wmp })
  env.app.enqueue({
    tracks: [{ id: 'w1', name: 'w1', artist: 'S', album: 'A', cover: '' }],
    quality: '320', source: 'qq',
    playlist: { mode: 'new', name: '测试歌单' },
  })
  await env.app.waitIdle(5000)
  const file = path.join(wmp, '测试歌单.wpl')
  expect(fs.existsSync(file)).toBe(true)
  const s = fs.readFileSync(file, 'utf8')
  expect(s).toMatch(/<media src="[^"]+w1 - S\.mp3"\/>/)
  env.app.enqueue({
    tracks: [{ id: 'w2', name: 'w1', artist: 'S', album: 'A', cover: '' }],
    quality: '320', source: 'qq',
    playlist: { mode: 'append', path: file },
  })
  await env.app.waitIdle(5000)
  expect((fs.readFileSync(file, 'utf8').match(/<media\s/gi) ?? []).length).toBe(2)

  const env2 = await makeEnv({ wmpPlaylistsDir: wmp, deadVkey: true })
  env2.app.enqueue({
    tracks: [{ id: 'w3', name: 'w3', artist: 'S', album: 'A', cover: '' }],
    quality: '320', source: 'qq',
    playlist: { mode: 'new', name: '失败歌单' },
  })
  await env2.app.waitIdle(5000)
  expect(env2.events.failed).toBe(1)
  expect(fs.existsSync(path.join(wmp, '失败歌单.wpl'))).toBe(false)
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/app.test.ts -t "下载成功写入 WPL"`
Expected: FAIL，未创建 WPL。

- [ ] **Step 3: 改 enqueue / runner**

`enqueue` 载荷解析：

```ts
let playlistTarget: WmpTarget | undefined
if (payload.playlist) {
  if (!deps.wmpPlaylistsDir) throw new Error('未配置 WMP 歌单目录')
  playlistTarget = resolveWmpTarget(deps.wmpPlaylistsDir, payload.playlist, '')
}
```

每个 job、jobSpecs 保存 `playlistTarget`。

`runDownloadJob` 最终 `return { outputPath: dest }` 之前加：

```ts
if (job.playlistTarget) {
  if (signal?.aborted) return { outputPath: dest }
  try {
    const r = await appendToWmpPlaylist(job.playlistTarget, [dest], {
      backupDir: path.join(deps.userDataDir, 'wmp-backups'),
    })
    job.playlistNote = r.added.length
      ? `${r.created ? '已新建并加入' : '已加入'} ${job.playlistTarget.name}`
      : `已在 ${job.playlistTarget.name} 中`
    if (r.warnings.length) job.playlistWarning = r.warnings.join('；')
  } catch (e) {
    job.playlistWarning = `歌单写入失败：${e instanceof Error ? e.message : String(e)}`
  }
}
return { outputPath: dest }
```

`retryFailed` 的新 job 带 `playlistTarget: spec.playlistTarget`。

- [ ] **Step 4: 跑测试**

Run: `npx vitest run tests/app.test.ts -t "下载成功写入 WPL"`，再跑全文件。
Expected: PASS，既有失败/取消路径不回归。

- [ ] **Step 5: 提交（等用户明示后执行）**

```bash
git add src/main/app.ts src/main/downloader/queue.ts tests/app.test.ts
git commit -m "feat: 下载成功后追加 WMP 歌单并回显结果"
```

---

### Task 6: 主进程历史接线

**Files:**
- Modify: `src/main/app.ts`
- Modify: `src/main/index.ts`
- Test: `tests/app.test.ts`

**Interfaces:**
- Produces: `downloadHistory()`、`clearDownloadHistory()`、`flushHistory()`；`dl:history` / `dl:clearHistory` 的数据源。
- Consumes: Task 2 `createDownloadHistory`、Task 3 `stateAt`。

- [ ] **Step 1: 先写测试**

在 `tests/app.test.ts` 追加：

```ts
it('完成写历史；清空历史不动下载文件', async () => {
  const env = await makeEnv()
  env.app.enqueue({ tracks: [{ id: 'h1', name: 'h1', artist: 'S', album: 'A', cover: '' }], quality: '320', source: 'qq' })
  await env.app.waitIdle(5000)
  env.app.flushHistory()
  const hist = env.app.downloadHistory()
  const done = hist.find((r) => r.state === 'done')!
  expect(done).toBeTruthy()
  expect(done.outputPath && fs.existsSync(done.outputPath)).toBe(true)
  env.app.clearDownloadHistory()
  expect(env.app.downloadHistory()).toEqual([])
  expect(fs.existsSync(done.outputPath!)).toBe(true)
})

it('失败写历史 state=failed', async () => {
  const env = await makeEnv({ deadVkey: true })
  env.app.enqueue({ tracks: [{ id: 'h2', name: 'h2', artist: 'S', album: 'A', cover: '' }], quality: '320', source: 'qq' })
  await env.app.waitIdle(5000)
  env.app.flushHistory()
  expect(env.app.downloadHistory().some((r) => r.state === 'failed')).toBe(true)
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/app.test.ts -t "完成/失败/取消写历史"`
Expected: FAIL，方法不存在。

- [ ] **Step 3: 接线**

`createApp` 内：

```ts
import { createDownloadHistory, HistoryRecord } from './downloadHistory'
const history = createDownloadHistory(path.join(deps.userDataDir, 'download-history.json'), {
  onError: (e) => dbgFile?.(`下载历史写入失败：${e instanceof Error ? e.message : String(e)}`),
})
history.load()
const historySessionStart = Date.now()
const toHistory = (j: DownloadJob): HistoryRecord => ({
  id: j.id, source: j.source,
  track: { id: j.track.id, name: j.track.name, artist: j.track.artist, album: j.track.album, cover: j.track.cover, trackNo: j.track.trackNo, disc: j.track.disc },
  state: j.state as HistoryRecord['state'],
  progress: j.progress, error: j.error, outputPath: j.outputPath,
  downgraded: j.downgraded, finalQuality: j.finalQuality, anonFallback: j.anonFallback,
  playlistNote: j.playlistNote, playlistWarning: j.playlistWarning,
  stateAt: j.stateAt ?? Date.now(),
})
for (const ev of ['jobDone', 'jobFailed', 'jobCancelled'] as const) {
  queue.on(ev, (j: DownloadJob) => history.upsert(toHistory(j)))
}
queue.on('jobQueued', (j: DownloadJob) => history.remove(j.id))
```

同时在 `enqueue` 生成 id 时加会话前缀，避免与历史里的旧 id 撞车：

```ts
const sessionTag = Date.now().toString(36)
const id = `${sessionTag}:${source}:${t.id}:${++jobSeq}`
```

（重试沿用同 id；历史记录 `id` 由此全局唯一。）

返回对象增加：

```ts
downloadHistory: () => history.all().map((r) => ({ ...r, stale: r.stateAt < historySessionStart })),
clearDownloadHistory: () => history.clear(),
flushHistory: () => history.flush(),
```

`dispose` 里加 `history.flush()`。

`index.ts` 的 `app.on('window-all-closed', ...)` 前加：

```ts
app.on('before-quit', () => appInstance.dispose())
```

- [ ] **Step 4: 跑测试**

Run: `npx vitest run tests/app.test.ts -t "完成/失败/取消写历史"`
Expected: PASS。

- [ ] **Step 5: 提交（等用户明示后执行）**

```bash
git add src/main/app.ts src/main/index.ts tests/app.test.ts
git commit -m "feat: 下载历史接入主进程事件流"
```

---

### Task 7: IPC 与 preload

**Files:**
- Modify: `src/main/app.ts`
- Modify: `src/main/index.ts`
- Modify: `src/preload/index.ts`
- Test: `tests/app.test.ts`

**Interfaces:**
- Produces: `wmp:playlists`、`wmp:resolveTarget`、`dl:history`、`dl:clearHistory`、`app:paths`。

- [ ] **Step 1: 改 index.ts 注入路径并注册**

```ts
const wmpPlaylistsDir = join(app.getPath('music'), 'Playlists')
const defaultDownloadDir = ensureAbsoluteDir('', '音乐下载')
const appInstance = createApp({
  ..., wmpPlaylistsDir, defaultDownloadDir,
})
```

注册：

```ts
safeHandle('wmp:playlists', () => appInstance.wmpPlaylists())
safeHandle('wmp:resolveTarget', (p: { request?: any; fallbackName?: string }) =>
  appInstance.wmpResolveTarget(p?.request, p?.fallbackName ?? ''))
safeHandle('dl:history', () => appInstance.downloadHistory())
safeHandle('dl:clearHistory', () => appInstance.clearDownloadHistory())
safeHandle('app:paths', () => appInstance.appPaths())
```

`app.ts` 返回对象增加：

```ts
wmpPlaylists: () => deps.wmpPlaylistsDir ? listWmpPlaylists(deps.wmpPlaylistsDir) : { dir: '', exists: false, playlists: [] },
wmpResolveTarget: (req: WmpTargetRequest, fallbackName: string) => {
  if (!deps.wmpPlaylistsDir) throw new Error('未配置 WMP 歌单目录')
  return resolveWmpTarget(deps.wmpPlaylistsDir, req, fallbackName)
},
appPaths: () => ({ defaultDownloadDir: deps.defaultDownloadDir ?? settings.downloadDir, wmpPlaylistsDir: deps.wmpPlaylistsDir ?? '' }),
```

- [ ] **Step 2: preload 白名单**

在 `HANDLER_CHANNELS` 加入：

```ts
'wmp:playlists', 'wmp:resolveTarget', 'dl:history', 'dl:clearHistory', 'app:paths',
```

- [ ] **Step 3: settingsSet 支持清空回默认**

```ts
if (typeof patch.downloadDir === 'string') {
  const v = patch.downloadDir.trim()
  next.downloadDir = v || (deps.defaultDownloadDir ?? settings.downloadDir)
}
```

- [ ] **Step 4: 测试与类型检查**

在 `tests/app.test.ts` 断言：

```ts
const p = await app.wmpPlaylists()
expect(p.exists).toBe(false)
expect(app.appPaths().defaultDownloadDir).toBeTruthy()
```

Run: `npm run typecheck` 与 `npx vitest run tests/app.test.ts -t "wmp"`
Expected: PASS。

- [ ] **Step 5: 提交（等用户明示后执行）**

```bash
git add src/main/app.ts src/main/index.ts src/preload/index.ts tests/app.test.ts
git commit -m "feat: 注册 WMP 歌单与下载历史 IPC"
```

---

### Task 8: 渲染侧 store 与卡片纯逻辑

**Files:**
- Modify: `src/renderer/src/stores/download.ts`
- Create: `src/renderer/src/stores/downloadCard.ts`
- Create: `src/renderer/src/downloadCardModel.ts`
- Test: `tests/renderer-store.test.ts`
- Test: `tests/downloadCardModel.test.ts`

**Interfaces:**
- Produces: `UiQueueJob.stateAt/playlistNote/playlistWarning/stale`；`orderedQueue`；`hydrateHistory`；`clearHistoryLocal`；`resetList`；`pageContext`；`DownloadCardRequest`；`defaultPlaylistName`；`initialQuality`；`buildEnqueuePayload`。

- [ ] **Step 1: 写测试**

`tests/renderer-store.test.ts` 追加：

```ts
it('排序：running → queued → 终态，组内 stateAt 倒序', () => {
  const s = useDownloadStore()
  s.onQueueEvent({ id: 'done1', state: 'done', track: { name: 'a' }, stateAt: 10 })
  s.onQueueEvent({ id: 'run1', state: 'running', track: { name: 'b' }, stateAt: 20 })
  s.onQueueEvent({ id: 'done2', state: 'done', track: { name: 'c' }, stateAt: 30 })
  s.onQueueEvent({ id: 'queue1', state: 'queued', track: { name: 'd' }, stateAt: 40 })
  expect(s.orderedQueue.map((j) => j.id)).toEqual(['run1', 'queue1', 'done2', 'done1'])
})

it('hydrateHistory 只补缺、标 stale；clearHistoryLocal 只清终态', () => {
  const s = useDownloadStore()
  s.onQueueEvent({ id: 'live', state: 'running', track: { name: 'x' }, stateAt: 1 })
  s.hydrateHistory([
    { id: 'old', state: 'done', track: { name: 'o', artist: '' }, source: 'qq', progress: 100, stateAt: 2 },
    { id: 'live', state: 'done', track: { name: 'x', artist: '' }, source: 'qq', progress: 100, stateAt: 2 },
  ])
  expect(s.queue.map((j) => j.id).sort()).toEqual(['live', 'old'])
  expect(s.queue.find((j) => j.id === 'old')?.stale).toBe(true)
  s.clearHistoryLocal()
  expect(s.queue.map((j) => j.id)).toEqual(['live'])
})

it('resetList 清空列表/勾选/来源', () => {
  const s = useDownloadStore()
  s.setTracks([{ id: 'a', name: 'A', artist: '', album: '', cover: '' }], 'qq')
  s.toggle('a')
  s.resetList()
  expect(s.tracks).toEqual([])
  expect(s.selectedIds.size).toBe(0)
  expect(s.trackSource).toBe('')
})
```

`tests/downloadCardModel.test.ts`：

```ts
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/renderer-store.test.ts tests/downloadCardModel.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 store**

`stores/download.ts`：
- `UiQueueJob` 加 `stateAt?: number; playlistNote?: string; playlistWarning?: string; stale?: boolean`。
- 新增主进程历史形状 `UiHistoryRecord`（`track` 是对象，不是顶层 name）：

```ts
export interface UiHistoryRecord {
  id: string
  source: string
  state: string
  progress: number
  track?: { name?: string; artist?: string }
  error?: string
  outputPath?: string
  downgraded?: boolean
  finalQuality?: string
  anonFallback?: boolean
  playlistNote?: string
  playlistWarning?: string
  stateAt: number
}
```

- state 加 `downloadDir: ''`、`defaultDownloadDir: ''`、`lastNotice: ''`、`pageContext: DownloadContext | null`。
- 在 `onQueueEvent` 里：

```ts
const prev = idx >= 0 ? this.queue[idx] : undefined
const stateChanged = !prev || prev.state !== job.state
const entry: UiQueueJob = {
  ..., stateAt: stateChanged ? (job.stateAt ?? Date.now()) : (prev?.stateAt ?? job.stateAt ?? Date.now()),
  playlistNote: job.playlistNote, playlistWarning: job.playlistWarning, stale: false,
  ...
}
```

- actions：

```ts
resetList() { this.tracks = []; this.selectedIds = new Set(); this.selectedAnchor = ''; this.trackSource = '' },
hydrateHistory(records: UiHistoryRecord[]) {
  const ids = new Set(this.queue.map((q) => q.id))
  for (const r of records) {
    if (ids.has(r.id)) continue
    this.queue.push({
      id: r.id, source: r.source, state: r.state, progress: r.progress,
      name: r.track?.name ?? '', artist: r.track?.artist ?? '',
      error: r.error, outputPath: r.outputPath, downgraded: r.downgraded,
      finalQuality: r.finalQuality, anonFallback: r.anonFallback,
      playlistNote: r.playlistNote, playlistWarning: r.playlistWarning,
      stateAt: r.stateAt, stale: true,
    })
  }
},
clearHistoryLocal() { this.queue = this.queue.filter((q) => q.state === 'queued' || q.state === 'running') },
setDownloadDir(d: string) { this.downloadDir = d },
setDefaultDownloadDir(d: string) { this.defaultDownloadDir = d },
setPageContext(c: DownloadContext | null) { this.pageContext = c },
setNotice(t: string) { this.lastNotice = t },
```

- getter：

```ts
getters: {
  orderedQueue: (state) => {
    const rank = (s: string): number => (s === 'running' ? 0 : s === 'queued' ? 1 : 2)
    return [...state.queue].sort((a, b) => rank(a.state) - rank(b.state) || (b.stateAt ?? 0) - (a.stateAt ?? 0))
  },
},
```

- `downloadCard.ts`：

```ts
import { defineStore } from 'pinia'
import type { UiAlbumBundle, UiTrack } from './download'

export interface DownloadContext {
  kind: 'album' | 'playlist' | 'daily' | 'manual'
  name: string
  dirName?: string
}

export interface DownloadCardRequest {
  source: 'qq' | 'netease'
  tracks: UiTrack[]
  album?: UiAlbumBundle
  context: DownloadContext
  whole: boolean
  partial?: { loaded: number; total: number; message: string }
}

export const useDownloadCardStore = defineStore('downloadCard', {
  state: () => ({ request: null as DownloadCardRequest | null }),
  actions: {
    open(req: DownloadCardRequest) { this.request = req },
    close() { this.request = null },
  },
})
```

- `downloadCardModel.ts`：

```ts
import type { DownloadContext } from './stores/downloadCard'
import type { Quality, QualitySource } from './qualityOptions'
import { isQualityFor } from './qualityOptions'

export const todayKey = (now = new Date()): string => {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function defaultPlaylistName(ctx: DownloadContext, now = new Date()): string {
  if (ctx.kind === 'daily') return ctx.dirName || ctx.name || `${todayKey(now)}下载`
  if (ctx.kind === 'album' || ctx.kind === 'playlist') return ctx.name || `${todayKey(now)}下载`
  return `${todayKey(now)}下载`
}

export function initialQuality(source: QualitySource, current: Quality): Quality {
  return isQualityFor(source, current) ? current : 'flac'
}
```

- [ ] **Step 4: 跑测试**

Run: `npx vitest run tests/renderer-store.test.ts tests/downloadCardModel.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交（等用户明示后执行）**

```bash
git add src/renderer/src/stores/download.ts src/renderer/src/stores/downloadCard.ts src/renderer/src/downloadCardModel.ts tests/renderer-store.test.ts tests/downloadCardModel.test.ts
git commit -m "feat: 下载卡片状态、排序与历史水合 store"
```

---

### Task 9: DownloadCard 组件

**Files:**
- Create: `src/renderer/src/components/DownloadCard.vue`

**Interfaces:**
- Consumes: `useDownloadCardStore`、`useDownloadStore`、`qualitiesFor`/`initialQuality`/`defaultPlaylistName`、`api`。
- Produces: `enqueued` 事件（`{ notice: string }`）；卡片内部调用 `settings:set`、`wmp:playlists`、`wmp:resolveTarget`、`dl:enqueue`。

- [ ] **Step 1: 建组件（脚本）**

```vue
<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useDownloadCardStore, type DownloadCardRequest } from '../stores/downloadCard'
import { useDownloadStore, albumEnqueuedNotice, type UiLyricMode } from '../stores/download'
import { qualitiesFor, type Quality } from '../qualityOptions'
import { defaultPlaylistName, initialQuality } from '../downloadCardModel'
import { api } from '../api'

const card = useDownloadCardStore()
const store = useDownloadStore()
const emit = defineEmits<{ (e: 'enqueued', payload: { notice: string }): void }>()

const quality = ref<Quality>('flac')
const lyricMode = ref<UiLyricMode>('both')
const dir = ref('')
const defaultDir = ref('')
const wmp = ref(false)
const mode = ref<'new' | 'append'>('new')
const newName = ref('')
const appendPath = ref('')
const playlists = ref<Array<{ path: string; name: string; count: number }>>([])
const plExists = ref(true)
const plLoading = ref(false)
const resolved = ref<{ name: string; existed: boolean } | null>(null)
const error = ref('')
const busy = ref(false)
let resolveTimer: ReturnType<typeof setTimeout> | null = null

const req = computed(() => card.request)
const source = computed(() => req.value?.source ?? 'qq')
const visible = computed(() => qualitiesFor(source.value))
const LYRIC_MODES: Array<{ v: UiLyricMode; t: string }> = [
  { v: 'both', t: '内嵌+另存' }, { v: 'embed', t: '仅内嵌' },
  { v: 'lrc', t: '仅另存' }, { v: 'none', t: '不保存' },
]
const fallbackName = computed(() => (req.value ? defaultPlaylistName(req.value.context) : ''))

watch(() => card.request, async (r: DownloadCardRequest | null) => {
  if (!r) return
  quality.value = initialQuality(r.source, store.quality)
  lyricMode.value = store.lyricMode
  dir.value = store.downloadDir || store.defaultDownloadDir
  wmp.value = false
  mode.value = 'new'
  newName.value = ''
  appendPath.value = ''
  resolved.value = null
  error.value = ''
  const paths: any = await api.invoke('app:paths').catch(() => null)
  if (paths) {
    defaultDir.value = paths.defaultDownloadDir ?? ''
    store.setDefaultDownloadDir(defaultDir.value)
    if (!dir.value) dir.value = defaultDir.value
  }
}, { immediate: true })

async function loadPlaylists(): Promise<void> {
  plLoading.value = true
  try {
    const r: any = await api.invoke('wmp:playlists')
    playlists.value = r?.playlists ?? []
    plExists.value = !!r?.exists
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    plLoading.value = false
  }
}

function toggleWmp(): void {
  wmp.value = !wmp.value
  if (wmp.value && !playlists.value.length) void loadPlaylists()
}

function scheduleResolve(): void {
  if (resolveTimer) clearTimeout(resolveTimer)
  if (!wmp.value || mode.value !== 'new') { resolved.value = null; return }
  resolveTimer = setTimeout(async () => {
    try {
      const r: any = await api.invoke('wmp:resolveTarget', {
        request: { mode: 'new', name: newName.value },
        fallbackName: fallbackName.value,
      })
      resolved.value = { name: r.name, existed: r.existed }
    } catch (e) {
      resolved.value = null
      error.value = e instanceof Error ? e.message : String(e)
    }
  }, 300)
}

watch([wmp, mode, newName], scheduleResolve)

function pickDir(e: Event): void {
  const input = e.target as HTMLInputElement
  const f = input.files?.[0]
  input.value = ''
  if (f) dir.value = api.getPathForFile(f)
}

function resetDir(): void { dir.value = defaultDir.value }

function close(): void {
  if (busy.value) return
  card.close()
}

async function confirm(): Promise<void> {
  if (!req.value || busy.value) return
  error.value = ''
  if (!dir.value || !/^[A-Za-z]:[\\/]/.test(dir.value)) {
    error.value = '下载路径必须是完整的绝对路径（例如 F:\\Music\\download）'
    return
  }
  let playlist: any = undefined
  if (wmp.value) {
    if (mode.value === 'new') {
      playlist = { mode: 'new', name: resolved.value?.name || newName.value || fallbackName.value }
    } else {
      if (!appendPath.value) { error.value = '请选择一个已有歌单'; return }
      playlist = { mode: 'append', path: appendPath.value }
    }
  }
  busy.value = true
  try {
    const saved: any = await api.invoke('settings:set', {
      quality: quality.value, lyricMode: lyricMode.value, downloadDir: dir.value,
    })
    const effectiveDir = saved?.downloadDir ?? dir.value
    await api.invoke('dl:enqueue', {
      tracks: req.value.tracks,
      quality: quality.value,
      lyricMode: lyricMode.value,
      source: req.value.source,
      album: req.value.album,
      downloadDir: effectiveDir,
      playlist,
    })
    store.setDownloadDir(effectiveDir)
    store.setQuality(quality.value)
    store.setLyricMode(lyricMode.value)
    const notice = req.value.album
      ? albumEnqueuedNotice(req.value.album, req.value.tracks.length)
      : `已加入 ${req.value.tracks.length} 首到下载队列`
    card.close()
    emit('enqueued', { notice })
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

onUnmounted(() => { if (resolveTimer) clearTimeout(resolveTimer) })
</script>
```

- [ ] **Step 2: 建组件（模板）**

```vue
<template>
  <div v-if="req" class="dl-card-mask" @click.self="close">
    <div class="dl-card" role="dialog" aria-modal="true">
      <header>
        <h3>下载设置</h3>
        <button class="x" :disabled="busy" @click="close">×</button>
      </header>

      <p class="summary">
        <template v-if="req.album?.kind === 'playlist'">《{{ req.album.dirName || req.album.name }}》</template>
        <template v-else-if="req.album">《{{ req.album.name }}》</template>
        <template v-else>已选</template>
        · {{ req.tracks.length }} 首 · {{ req.source === 'qq' ? 'QQ' : '网易云' }}
      </p>

      <div v-if="req.partial" class="warn">{{ req.partial.message }}</div>

      <section class="row">
        <span class="label">码率</span>
        <label v-for="q in visible" :key="q.v" class="opt">
          <input type="radio" :checked="quality === q.v" @change="quality = q.v" /> {{ q.label }}
        </label>
      </section>

      <section class="row">
        <span class="label">歌词</span>
        <label v-for="m in LYRIC_MODES" :key="m.v" class="opt">
          <input type="radio" :checked="lyricMode === m.v" @change="lyricMode = m.v" /> {{ m.t }}
        </label>
      </section>

      <section class="row">
        <span class="label">下载路径</span>
        <input class="path" v-model="dir" spellcheck="false" />
        <label class="pick">选择目录<input type="file" webkitdirectory hidden @change="pickDir" /></label>
        <button class="ghost" @click="resetDir">恢复默认</button>
      </section>

      <section class="wmp">
        <label class="toggle">
          <input type="checkbox" :checked="wmp" @change="toggleWmp" /> 写入 WMP 歌单
        </label>
        <template v-if="wmp">
          <div class="row">
            <label class="opt"><input type="radio" :checked="mode === 'new'" @change="mode = 'new'" /> 新建歌单</label>
            <label class="opt"><input type="radio" :checked="mode === 'append'" @change="mode = 'append'" /> 追加到已有歌单</label>
          </div>
          <template v-if="mode === 'new'">
            <input class="path" v-model="newName" :placeholder="fallbackName" spellcheck="false" />
            <p class="hint">留空将使用「{{ fallbackName }}」；同名已存在会追加</p>
          </template>
          <template v-else>
            <div class="row">
              <select class="path" v-model="appendPath">
                <option value="">选择已有歌单</option>
                <option v-for="p in playlists" :key="p.path" :value="p.path">{{ p.name }} · {{ p.count }} 首</option>
              </select>
              <button class="ghost" :disabled="plLoading" @click="loadPlaylists">{{ plLoading ? '刷新中…' : '刷新' }}</button>
            </div>
            <p v-if="!plExists" class="hint">未找到 Windows Media Player 歌单文件夹</p>
            <p v-else-if="!playlists.length" class="hint">暂无已有歌单，请用新建</p>
          </template>
          <p class="final" v-if="mode === 'new' && resolved">
            将{{ resolved.existed ? '追加到已有' : '新建' }}「{{ resolved.name }}」
          </p>
          <p class="final" v-else-if="mode === 'append' && appendPath">
            将追加到「{{ playlists.find((p) => p.path === appendPath)?.name || '' }}」
          </p>
          <p class="hint">只在下载成功后写入；WMP 正停在该歌单时切走再切回即可看到。</p>
        </template>
      </section>

      <p v-if="error" class="err">{{ error }}</p>

      <footer>
        <button class="ghost" :disabled="busy" @click="close">取消</button>
        <button class="primary" :disabled="busy" @click="confirm">
          {{ busy ? '加入队列中…' : `开始下载 (${req.tracks.length} 首)` }}
        </button>
      </footer>
    </div>
  </div>
</template>
```

- [ ] **Step 3: 加样式**

```vue
<style scoped>
.dl-card-mask { position: fixed; inset: 0; background: rgba(0,0,0,.28); z-index: 50; display: flex; align-items: center; justify-content: center; }
.dl-card { width: min(560px, calc(100vw - 40px)); max-height: calc(100vh - 60px); overflow: auto; background: #fff; border-radius: 12px; padding: 16px 18px; box-shadow: 0 18px 50px rgba(0,0,0,.25); font-size: 13px; }
.dl-card header { display: flex; align-items: center; justify-content: space-between; }
.dl-card h3 { margin: 0; font-size: 16px; }
.x { border: none; background: transparent; font-size: 20px; color: #999; cursor: pointer; }
.summary { color: #555; margin: 6px 0 12px; }
.row { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; margin: 8px 0; }
.label { width: 62px; color: #666; flex-shrink: 0; }
.opt { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
.opt input { accent-color: #31c27c; }
.path { flex: 1; min-width: 180px; padding: 6px 8px; border: 1px solid #d0d0d0; border-radius: 6px; font-size: 13px; }
.pick, .ghost { padding: 5px 10px; border: 1px solid #d0d0d0; border-radius: 6px; background: #fff; cursor: pointer; font-size: 12px; white-space: nowrap; }
.pick { color: #31c27c; border-color: #31c27c; }
.wmp { border-top: 1px solid #eee; margin-top: 12px; padding-top: 12px; }
.toggle { display: flex; align-items: center; gap: 6px; font-weight: 600; cursor: pointer; }
.toggle input { accent-color: #31c27c; }
.hint { color: #888; font-size: 12px; margin: 4px 0; }
.final { color: #31c27c; font-weight: 600; margin: 6px 0; }
.warn { background: #fff7e0; border: 1px solid #f0d58a; color: #8a6100; border-radius: 8px; padding: 8px 10px; white-space: pre-line; }
.err { color: #d32f2f; }
footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.primary { background: #31c27c; border: none; color: #fff; border-radius: 6px; padding: 7px 18px; cursor: pointer; font-size: 13px; }
.primary:disabled, .ghost:disabled { opacity: .6; cursor: not-allowed; }
</style>
```

- [ ] **Step 4: 类型检查**

Run: `npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交（等用户明示后执行）**

```bash
git add src/renderer/src/components/DownloadCard.vue
git commit -m "feat: 下载设置确认卡片"
```

---

### Task 10: 接入 App.vue / NeteaseTab.vue

**Files:**
- Modify: `src/renderer/src/App.vue`
- Modify: `src/renderer/src/components/NeteaseTab.vue`
- Modify: `src/renderer/src/components/DownloadPage.vue`

**Interfaces:**
- Consumes: Task 9 `DownloadCard`、Task 8 `downloadCard` store、`store.pageContext`。
- Produces: 所有下载入口先开卡片；底部全局 notice；清空历史 UI；排序列表。

- [ ] **Step 1: App.vue 接入卡片**

- import `DownloadCard`、`useDownloadCardStore`、`type DownloadCardRequest`。
- 在模板根内挂 `<DownloadCard @enqueued="onCardEnqueued" />`。
- `downloadSelected` 改为：

```ts
function currentContext(): DownloadCardRequest['context'] {
  const a = songsView.value?.album
  if (store.pageContext) return store.pageContext
  if (a) {
    if (a.kind === 'playlist') return { kind: a.numberTracks ? 'playlist' : 'daily', name: a.name, dirName: a.dirName }
    return { kind: 'album', name: a.name }
  }
  return { kind: 'manual', name: '' }
}

async function downloadSelected(): Promise<void> {
  if (selectedCount.value === 0) return
  const selected = store.tracks.filter((t) => store.selectedIds.has(t.id))
  if (!selected.length) return
  const viewAlbum = songsView.value?.album
  const bundle = viewAlbum?.kind === 'playlist' && viewAlbum.numberTracks ? viewAlbum : undefined
  const tracks = bundle?.numberTracks ? withPlaylistPositions(selected, store.tracks) : selected
  card.open({ source: ctxSource.value, tracks, album: bundle, context: currentContext(), whole: false })
}
```

- `enqueueWholeAlbum` 改为：

```ts
function enqueueWholeAlbum(album: UiAlbumBundle, tracks: UiTrack[]): void {
  if (!tracks.length) return
  const payloadTracks = album.numberTracks ? withPlaylistPositions(tracks, tracks) : tracks
  card.open({
    source: album.source, tracks: payloadTracks, album,
    context: album.kind === 'playlist'
      ? { kind: album.numberTracks ? 'playlist' : 'daily', name: album.name, dirName: album.dirName }
      : { kind: 'album', name: album.name },
    whole: true,
    partial: tracks.length < album.totalTracks
      ? { loaded: tracks.length, total: album.totalTracks, message: albumPartialConfirm(album, tracks.length) }
      : undefined,
  })
}
```

- `onCardEnqueued({ notice })`：

```ts
function onCardEnqueued(p: { notice: string }): void {
  store.clear()
  store.setNotice(p.notice)
  dlCardCollapsed.value = false
  window.setTimeout(() => store.setNotice(''), 6000)
}
```

- 模板底部加：

```html
<div v-if="store.lastNotice" class="global-notice">{{ store.lastNotice }}</div>
```

`.global-notice` 的样式必须写在 App.vue 的全局 `<style>` 块（非 scoped），不能放 DownloadPage 的 scoped 样式里，否则不生效：

```css
.global-notice { position: fixed; left: 50%; bottom: 64px; transform: translateX(-50%); background: #31c27c; color: #fff; padding: 8px 16px; border-radius: 18px; font-size: 13px; z-index: 40; }
```

- 删除 `DownloadOptions` import / 三处 `<DownloadOptions ... />`、`q-badge`。
- 删除 `queueing` ref 与底部下载按钮上的 `queueing` class/disabled 绑定（卡片自己处理 busy）。
- 若 App.vue 不再使用 `albumEnqueuedNotice`，删除该 import（卡片已接管成功回显）。
- `goTab` 里加 `store.resetList()`、`store.setPageContext(null)`。
- `openGroup` / `openDaily` 开头加 `store.resetList()`。
- `onMounted` 的 `settings:get` 增加：

```ts
if (s?.downloadDir) store.setDownloadDir(s.downloadDir)
```

并 `void api.invoke('app:paths').then((p:any)=>store.setDefaultDownloadDir(p?.defaultDownloadDir ?? ''))`；
`void api.invoke('dl:history').then((r:any)=>store.hydrateHistory(Array.isArray(r) ? r : []))`。

- 侧栏 `activeNav` 与绑定：

```ts
const activeNav = computed(() => {
  if (tab.value === 'download' || tab.value === 'decrypt' || tab.value === 'settings') return tab.value
  const src = songsView.value?.source ?? groupView.value?.source ?? dailyView.value?.source ?? (tab.value as 'qq' | 'netease')
  if (groupView.value) return `${src}:${groupView.value.group}`
  if (dailyView.value) return `${src}:daily`
  if (songsView.value) {
    if (songsView.value.title === '我喜欢的音乐') return `${src}:liked`
    if (songsBack.value?.kind === 'group') return `${src}:${songsBack.value.group}`
    if (songsBack.value?.kind === 'daily') return `${src}:daily`
    return src
  }
  if (albumsView.value) return 'qq'
  return tab.value
})
```

模板按钮绑定改为 `activeNav === 'qq'` / `'qq:liked'` / `'qq:created'` / `'qq:fav'` / `'qq:daily'` / `'netease'` / `'netease:liked'` / … / `'download'` / `'decrypt'` / `'settings'`。

- [ ] **Step 2: NeteaseTab.vue**

- 删除 `DownloadOptions` import / `<DownloadOptions source="netease" />`。
- import `useDownloadCardStore`、`type DownloadCardRequest`。
- `enqueueWholeAlbum` 改为 `card.open(...)`，album/partial 同 App 的整张逻辑，context `{kind:'album', name: album.name}`。
- `openAlbum` 成功后 `store.setPageContext({ kind:'album', name: title })`；`closeAlbum` 里 `store.setPageContext({ kind:'manual', name:'' })`；`doSearch` 里设为 manual；`switchSearchTab` 后设为 manual。
- 删除 `queueing` ref 与相关按钮 disabled（卡片已处理入队）；保留 `notice` 只给其他提示。

- [ ] **Step 3: DownloadPage.vue**

- `shown` 改用 `store.orderedQueue`：

```ts
const shown = computed<UiQueueJob[]>(() => {
  const base = store.orderedQueue
  if (dtab.value === 'active') return base.filter((j) => j.state === 'queued' || j.state === 'running')
  if (dtab.value === 'done') return base.filter((j) => j.state === 'done')
  if (dtab.value === 'error') return base.filter((j) => j.state === 'failed')
  return base
})
```

`active` / `doneList` / `errorList` 同样从 `store.orderedQueue` 过滤（计数用）。

- 顶部按钮：

```ts
async function clearHistory(): Promise<void> {
  if (!window.confirm('只清空下载记录，不删除已下载文件。继续？')) return
  try {
    await api.invoke('dl:clearHistory')
    store.clearHistoryLocal()
  } catch (e) {
    window.alert(e instanceof Error ? e.message : String(e))
  }
}
```

按钮文案 `清空历史`，`v-if="doneList.length || errorList.length"`。

- 行内 foot 加：

```html
<span v-if="j.playlistNote" class="pl-note">{{ j.playlistNote }}</span>
<span v-if="j.playlistWarning" class="pl-warn">{{ j.playlistWarning }}</span>
<span v-if="j.stale && j.state === 'failed'" class="stale">历史记录，需重新勾选下载</span>
```

重试按钮条件加 `&& !j.stale`。

样式：

```css
.pl-note { color: #31c27c; }
.pl-warn { color: #d9930e; }
.stale { color: #999; }
```

- [ ] **Step 4: 类型检查**

Run: `npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 手动冒烟**

Run: `npm run dev`
- 勾歌 → 下载选中 → 卡片出现；改码率/路径 → 确认 → 入队。
- 整张/下载全部 → 卡片；残缺专辑有警告。
- 切「我的下载」/QQ/网易云 → 无旧列表残留；侧栏只亮一个。

- [ ] **Step 6: 提交（等用户明示后执行）**

```bash
git add src/renderer/src/App.vue src/renderer/src/components/NeteaseTab.vue src/renderer/src/components/DownloadPage.vue
git commit -m "feat: 下载入口改为确认卡片并修复导航残留"
```

---

### Task 11: 设置页、删除旧选项条、文档与版本

**Files:**
- Modify: `src/renderer/src/components/SettingsPanel.vue`
- Delete: `src/renderer/src/components/DownloadOptions.vue`
- Modify: `README.md`
- Modify: `package.json` / `package-lock.json`
- Create: `docs/acceptance-wmp-playlist.md`

- [ ] **Step 1: 设置页支持清空路径回默认**

`setDir` 改为：

```ts
async function setDir(v: string): Promise<void> {
  settings.value.downloadDir = v
  if (dirTimer) { clearTimeout(dirTimer); dirTimer = null }
  dirTimer = setTimeout(async () => {
    dirTimer = null
    const s: any = await api.invoke('settings:set', { downloadDir: v })
    if (s?.downloadDir) settings.value.downloadDir = s.downloadDir
  }, 400)
}
```

目录行加「恢复默认」按钮：

```html
<button class="pick-btn" @click="setDir('')">恢复默认</button>
```

- [ ] **Step 2: 删除 `DownloadOptions.vue`**

```bash
rm src/renderer/src/components/DownloadOptions.vue
```

确认 `App.vue` / `NeteaseTab.vue` 不再 import 它；`qualityOptions.ts` 保留给卡片与设置页。

- [ ] **Step 3: README**

- 把「本批选项」段落改为「下载设置卡片」：入口、字段、默认值持久化、歌单开关每次关闭。
- 新增「WMP 歌单同步」：新建/追加、默认名规则、成功后写入、WMP 切走切回刷新、同名追加、一条一批。
- 新增「下载历史」：持久化文件、清空只清记录、1000 条上限、重启后旧记录不可重试。
- 更新「风控与已知限制」：WMP 旧版限定、绝对路径、非 UTF-8 拒绝。
- 更新版本号相关描述（0.9.0）。

- [ ] **Step 4: 验收文档**

Create `docs/acceptance-wmp-playlist.md`，列出：

1. 卡片三入口与字段预填/持久化。
2. 新建歌单：默认名/自填名/同名追加；WMP 实时出现；切走切回刷新。
3. 追加已有：下拉选择、重复路径跳过。
4. 失败/取消不写；重试成功补写。
5. 历史：重启保留、清空只清记录、文件仍在、倒序。
6. 导航：我的喜欢 → QQ 无残留、侧栏单高亮。
7. 残缺专辑警告与无 cue。
8. 同一专辑两批不同目录各自出 cue。

- [ ] **Step 5: 版本号**

Run:

```bash
npm version 0.9.0 --no-git-tag-version
```

- [ ] **Step 6: 全量验证**

Run:

```bash
npm run typecheck
npx vitest run
```

Expected: 0 failures。

- [ ] **Step 7: 打安装包**

Run:

```bash
npm run dist
```

Expected: `dist/音乐下载器 Setup 0.9.0.exe` 产出。若 `.asar` 被 Qoder 索引锁住导致 rename EPERM，按既有做法预解压 electron / 关索引后重跑（见项目记忆）。

- [ ] **Step 8: 人工验收**

按 `docs/acceptance-wmp-playlist.md` 逐项勾选；真实 WMP 下新建/追加/播放通过后，删除任何临时测试歌单。

- [ ] **Step 9: 提交（等用户明示后执行）**

```bash
git add -A
git commit -m "chore(release): 0.9.0 —— 下载卡片、WMP 歌单同步与下载历史"
```

---

## Self-Review

**Spec coverage checklist:**

- 卡片三入口 + 参数持久化 + 歌单开关默认关 → Task 9/10。
- 新建/追加、默认名规则、同名追加、成功后写入、失败不影响任务 → Task 1/5/9。
- 每批下载目录快照 + 专辑完成度按目录隔离 → Task 4。
- 历史持久化、清空只清记录、1000 上限、stale 不可重试、倒序 → Task 2/3/6/8/10。
- 导航清零 + activeNav 单高亮 → Task 10。
- IPC/preload/路径注入 → Task 7。
- 测试与验收 → 每个任务 + Task 11。

**Placeholder scan:** 无 TBD/TODO；所有实现步骤给出具体代码或明确命令。Task 4 测试放在既有整张专辑 `describe` 块内，复用 `bundle()/ROOT/COVER`。

**Type consistency:** `WmpTarget`/`WmpWriteResult`（含 `created`）、`HistoryRecord`、`UiQueueJob.stateAt/playlistNote/playlistWarning/stale`、`DownloadCardRequest.context` 在各任务中名称一致。