import { app, ipcMain, BrowserWindow, shell } from 'electron'
import { join, isAbsolute, dirname } from 'node:path'
import { appendFileSync, existsSync } from 'node:fs'

import { createApp } from './app'
import { buildCookieHeader, cookieHeaderHasMusicU } from './neteaseAuth'

// 登录通道对齐参考实现（Spica qqmusic.py _direct_opener 注释：「QQ 登录端点全部是
// 国内服务，不能跟随系统代理」，且 urllib/httpx 均为 HTTP/1.1）：
// 1) no-proxy-server —— Chromium 网络栈默认跟随系统代理，代理出口 IP 会让
//    ptlogin2 风控走另一套响应（不给 p_skey）；登录/下载全直连。
// 2) disable-http2 —— ptlogin 系接口在 HTTP/2 会话上的行为差异是
//    「Python 参考实现成功、Electron 失败」的剩余断层（2026-09-06 实证）。
// 必须在 app ready 前设置。
app.commandLine.appendSwitch('no-proxy-server')
app.commandLine.appendSwitch('disable-http2')

// QQ 登录诊断日志：默认写入 userData/qq-login-diag.log（每次扫码尝试追加，
// 失败时 UI 显示该路径；内容含 QQ 号与会话 token 摘要，仅本机排障用，不入库）。
// QQ_DIAG_LOG 可覆盖路径（测试/临时目录）。
const diagLogFile = process.env['QQ_DIAG_LOG'] || join(app.getPath('userData'), 'qq-login-diag.log')
try {
  // 启动头：区分构建版本（若用户跑的是旧包，日志里不会有这一行）
  appendFileSync(diagLogFile, `[${new Date().toISOString()}] 音乐下载器 v${app.getVersion()} 启动\n`, 'utf-8')
} catch {
  // 诊断文件写失败（只读目录等）不影响使用
}

// 应用图标：dev 下取仓库 build/（out/main/../../build）；打包后由 extraResources 放到 resources/
const appIcon = app.isPackaged
  ? join(process.resourcesPath, 'icon.png')
  : join(__dirname, '../../build/icon.png')

// 下载目录绝对化（2026-09-06 实机：默认 'downloads' 是相对路径，相对打包 exe 的
// 工作目录落盘——用户找不到文件、「打开目录」无反应）。相对/空值 → 系统「下载」目录下。
function ensureAbsoluteDir(v: string, fallbackName: string): string {
  if (!v) return join(app.getPath('downloads'), fallbackName)
  if (isAbsolute(v)) return v
  return join(app.getPath('downloads'), v === 'downloads' || v === 'decrypted' ? fallbackName : v)
}
const appInstance = createApp({
  userDataDir: app.getPath('userData'),
  debugLogFile: diagLogFile,
  wmpPlaylistsDir: join(app.getPath('music'), 'Playlists'),
  defaultDownloadDir: ensureAbsoluteDir('', '音乐下载'),
  emitEvent: (channel, payload) => {
    // webContents.send 同样做结构化克隆：先 JSON 净化，杜绝 DataCloneError
    let safe: unknown
    try {
      safe = JSON.parse(JSON.stringify(payload))
    } catch {
      return
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue
      try {
        win.webContents.send(channel, safe)
      } catch {
        // 窗口未就绪/已销毁时忽略
      }
    }
  },
})

// IPC 全 handler 包装（2026-09-06 实机「An object could not be cloned.」排查）：
// 1) handler 异常 → 写盘（含 stack）后原样 reject（渲染层保持原有行为）；
// 2) 返回值统一 JSON 化——DataCloneError 发生在 Electron 内部序列化时，handler
//    本身不抛、常规 catch 抓不到；stringify 失败（BigInt/循环引用/函数等）才是
//    真凶，此时写盘记录并返回 undefined。诊断日志同 userData。
// 启动迁移：相对下载目录 → 系统「下载」目录（绝对值），立即落盘（0.3.7：
// 默认 'downloads' 相对 exe 工作目录落盘，用户找不到文件、打开目录无反应）
{
  const s0 = appInstance.settingsGet()
  const dl = ensureAbsoluteDir(s0.downloadDir, '音乐下载')
  const dec = ensureAbsoluteDir(s0.decryptOutDir ?? '', '音乐解密')
  if (dl !== s0.downloadDir || dec !== s0.decryptOutDir) {
    appInstance.settingsSet({ downloadDir: dl, decryptOutDir: dec })
  }
}

const ipcErrorLog = join(app.getPath('userData'), 'ipc-errors.log')
function safeHandle(channel: string, fn: (...args: any[]) => unknown): void {
  ipcMain.handle(channel, async (_e, ...args: any[]) => {
    try {
      const r = await fn(...args)
      if (r === undefined) return undefined // JSON.parse(undefined) 会抛错，勿误记日志
      try {
        return JSON.parse(JSON.stringify(r))
      } catch (serr) {
        try {
          appendFileSync(
            ipcErrorLog,
            `[${new Date().toISOString()}] ${channel} 返回值不可序列化: ${serr instanceof Error ? serr.message : String(serr)}
` +
              `类型: ${r === null ? 'null' : typeof r} | ${Object.prototype.toString.call(r)}
`,
            'utf-8',
          )
        } catch {
          // 写失败忽略
        }
        return undefined
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      try {
        appendFileSync(
          ipcErrorLog,
          `[${new Date().toISOString()}] ${channel} 失败: ${msg}
${err instanceof Error ? (err.stack ?? '') : ''}
`,
          'utf-8',
        )
      } catch {
        // 写失败忽略
      }
      throw err
    }
  })
}

safeHandle('qq:search', (q: string) => appInstance.search(q))
safeHandle('qq:userPlaylists', () => appInstance.qqUserPlaylists())
safeHandle('qq:favPlaylists', (params?: { offset?: number }) => appInstance.qqFavPlaylists(params))
safeHandle('qq:dissTracks', (params: { disstid?: number; dirid?: number; songBegin?: number }) => appInstance.qqDissTracks(params))
safeHandle('qq:dailyCards', () => appInstance.qqDailyCards())
safeHandle('qq:dailyRec', (mode: any) => appInstance.qqDailyRec(mode))
safeHandle('qq:albumSearch', (q: string) => appInstance.qqAlbumSearch(q))
safeHandle('qq:albumSongs', (mid: string) => appInstance.qqAlbumSongs(mid))
safeHandle('ne:albumSearch', (q: string) => appInstance.neAlbumSearch(q))
safeHandle('ne:albumSongs', (id: number) => appInstance.neAlbumSongs(id))
safeHandle('ne:playlistPage', (params: { id: string; offset: number; limit?: number }) => appInstance.nePlaylistPage(params))
safeHandle('qq:linkTracks', (url: string) => appInstance.fetchTracksByLink(url))
safeHandle('dl:enqueue', (payload: unknown) => appInstance.enqueue(payload as any))
safeHandle('dl:retry', (payload: { jobId: string }) => appInstance.retryFailed((payload as any)?.jobId))
safeHandle('dl:cancel', (payload: { jobId: string }) => appInstance.cancelDownload((payload as any)?.jobId))
safeHandle('settings:get', () => appInstance.settingsGet())
safeHandle('settings:set', (patch: unknown) => appInstance.settingsSet(patch as any))
safeHandle('app:paths', () => appInstance.appPaths())
safeHandle('wmp:playlists', () => appInstance.wmpPlaylists())
safeHandle('wmp:resolveTarget', (p: { request?: any; fallbackName?: string }) =>
  appInstance.wmpResolveTarget(p?.request, p?.fallbackName ?? ''))
safeHandle('dl:history', () => appInstance.downloadHistory())
safeHandle('dl:clearHistory', () => appInstance.clearDownloadHistory())
safeHandle('auth:startQr', () => appInstance.authStartQr())
safeHandle('auth:poll', () => appInstance.authPoll())
safeHandle('auth:waitResult', (ms: number) => appInstance.authWaitResult(ms))
safeHandle('auth:importCookie', (c: string) => appInstance.authImportCookie(c))
safeHandle('auth:clear', () => appInstance.authClear())
safeHandle('auth:status', () => appInstance.authStatus())
safeHandle('fs:openDir', (p: string) => {
  if (!p) return
  // 文件存在 → 定位；不存在（相对路径历史/已移动）→ 打开其父目录兜底
  if (existsSync(p)) shell.showItemInFolder(p)
  else shell.openPath(dirname(p))
})
safeHandle('unlock:run', (paths: unknown) => appInstance.unlockRun(Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string') : []))
safeHandle('ne:search', (q: string) => appInstance.neSearch(q))
safeHandle('ne:account', () => appInstance.neAccount())
safeHandle('ne:playlists', (uid: number) => appInstance.nePlaylists(uid))
safeHandle('ne:playlist', (id: string) => appInstance.nePlaylist(id))
safeHandle('ne:dailyCards', () => appInstance.neDailyCards())
safeHandle('ne:dailyRec', (mode: any) => appInstance.neDailyRec(mode))
safeHandle('ne:auth:importCookie', (c: string) => appInstance.neAuthImport(c))
safeHandle('ne:auth:status', () => appInstance.neAuthStatus())
ipcMain.handle('ne:auth:clear', async () => {
  appInstance.neAuthClear()
  // 退出登录必须同时清 Chromium 持久会话里的 163 cookie，否则重开登录窗会静默带旧 MUSIC_U
  // （表现为「退出后重开又自动登录」、无法换号）
  try {
    const { session } = await import('electron')
    await session.defaultSession.clearStorageData({ storages: ['cookies'], origin: 'https://music.163.com' })
  } catch {
    // 清理失败不影响内存/文件层登出
  }
  return true
})
ipcMain.handle('ne:auth:open', async () => {
  // 开窗扫码（Creamplayer 模式）：加载 music.163.com/login，窗口关闭即抓 cookie；
  // 窗口生命周期防御：重复打开先关旧窗（按登录页 URL 识别），避免窗口堆积
  const { BrowserWindow: BW, session } = await import('electron')
  for (const w of BW.getAllWindows()) {
    if (w.webContents.getURL().startsWith('https://music.163.com')) w.destroy()
  }
  const win = new BW({ width: 900, height: 700, autoHideMenuBar: true, icon: appIcon })
  // 远程登录页：禁止弹窗，并限制导航停留在 163 域内（防被带到任意来源）。
  // 注意用精确域/subdomain 判定：`endsWith('163.com')` 会放过 evil163.com。
  const is163Host = (host: string): boolean => host === '163.com' || host.endsWith('.163.com')
  const blockForeign = (e: Electron.Event, target: string): void => {
    try {
      if (!is163Host(new URL(target).hostname)) e.preventDefault()
    } catch {
      e.preventDefault()
    }
  }
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', blockForeign)
  // 服务器 30x 重定向走 will-redirect（will-navigate 不触发）
  win.webContents.on('will-redirect', blockForeign)
  try {
    await win.loadURL('https://music.163.com/login')
  } catch {
    // 用户秒关窗口/页面加载失败等，忽略（closed 回调仍会尝试抓 cookie）
  }
  win.on('closed', () => {
    void (async () => {
      try {
        const cookies = await session.defaultSession.cookies.get({ url: 'https://music.163.com' })
        const header = buildCookieHeader(
          cookies.filter((c) => c.name === 'MUSIC_U' || c.name === '__csrf')
            .map((c) => ({ name: c.name, value: c.value })),
        )
        if (cookieHeaderHasMusicU(header)) {
          appInstance.neAuthSaveFromWindow(header)
          for (const w of BW.getAllWindows()) {
            if (!w.isDestroyed()) w.webContents.send('ne:authChanged', true)
          }
        }
      } catch { /* 窗口关闭时 session 不可用等，忽略 */ }
    })()
  })
  return true
})

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1080,
    height: 820,
    icon: appIcon,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  win.on('ready-to-show', () => win.show())
  win.webContents.setWindowOpenHandler(({ url }) => {
    // 只把 http(s) 交给系统浏览器；拒绝 file:/smb: 等协议（避免被诱导打开本地可执行文件）
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // 主窗口只应停留在本应用页面，阻止导航到外部来源（外部页面会带着 preload 的 window.api 运行）
  win.webContents.on('will-navigate', (e, target) => {
    const appUrl = process.env['ELECTRON_RENDERER_URL']
    // 生产下必须落在本应用 index.html，而非任意 file://（否则任意本地 HTML 也会挂上 window.api）
    const ok = appUrl ? target.startsWith(appUrl) : target.includes('/renderer/index.html')
    if (!ok) e.preventDefault()
  })
  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  createWindow()
  // 启动后尽早校验一次 QQ 登录态：定时器 2 分钟一跳，别让用户等到第一次下载失败才知道过期
  setTimeout(() => {
    void appInstance.checkQqSession().catch(() => {})
  }, 5000).unref()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  appInstance.dispose()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})