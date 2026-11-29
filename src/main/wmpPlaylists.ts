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