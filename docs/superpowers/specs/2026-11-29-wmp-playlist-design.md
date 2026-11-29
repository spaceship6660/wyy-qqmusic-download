# 0.9.0 下载卡片 + WMP 歌单同步 + 下载历史持久化

日期：2026-11-29
状态：已实现（0.9.0）；自动化测试 455 通过；待人工 UI / 真实 WMP 验收。

## 目标

1. **下载参数改成卡片**：去掉每个页面顶部常驻的码率/歌词条；勾歌后点「下载选中」，或点「下载整张 / 下载全部」，先弹一张下载卡片，确认后才入队。
2. **下载成功后写入 Windows Media Player 歌单**：把落盘文件的绝对路径追加到 `音乐\Playlists\*.wpl`；支持新建歌单与追加到已有歌单。
3. **下载历史持久化**：已结束任务重启后仍在「我的下载」；可手动清空，且清空只影响记录，不删除任何本地文件。
4. **修复导航状态**：切顶级 tab 时清空旧歌曲列表与勾选；侧栏任何时刻只亮一个条目。

## 非目标

- 一批下载只写一个目标歌单；要进两个歌单分两批。
- 不新建/删除/排序歌单之外的 WMP 库操作；不改已有 WPL 条目的顺序与 `tid`。
- 不通过 WMP COM 操作；不自动关闭 WMP。
- 不支持重启后续传/恢复排队任务。
- 不把下载历史做成可重新下载的索引；重启后的历史只用于查看与打开目录。
- 不改下载文件的标签、命名与目录规则（除新增每批下载目录快照）。

## M0 实测结论（2026-11-29，真实 WMP 12 / Windows 10）

临时测试歌单 `wyy-sync-test-DELETE-ME.wpl` 已验证后删除，现有 13 个歌单未动。

| 验证项 | 结果 |
|---|---|
| 新建 `.wpl`（UTF-8 无 BOM、CRLF、绝对路径、无 `tid`） | WMP **不重启**即可在「播放列表」看到 |
| 条目播放 | 两首均正常播放，WMP 自动读出标题/歌手/专辑/年份 |
| 向已存在的 WPL 追加第 3 条 | WMP 正停在该歌单时仍显示 2 首；**切到别的歌单再切回来**变成 3 首 |
| WMP 是否回写文件 | 测试期间未改写，未补 `tid`（文件 mtime 仍是我们的写入时间） |
| COM 挂运行中 WMP | `GetActiveObject('WMPlayer.OCX')` 报 `MK_E_UNAVAILABLE`，不采用 |

结论：直接改文件可行；UI 提示写「若 WMP 正停在该歌单，切走再切回即可」，不要求重启。

## 用户侧交互

### 入口

- 删除 `DownloadOptions.vue` 及 App.vue / NeteaseTab.vue 里的常驻选项条和底部 `q-badge`。
- 以下入口都先打开同一张 `DownloadCard`，不直接 `dl:enqueue`：
  - 底部工具栏「下载选中 (N)」；
  - App.vue「下载整张 / 下载全部」；
  - NeteaseTab.vue「下载整张 / 下载全部」。
- 卡片是居中模态：遮罩/取消/`Esc` 关闭，不产生任何任务。

### 卡片内容

- 标题按批次：
  - 散选：`下载 N 首（QQ / 网易云）`；
  - 整张：`整张《专辑名》· N 首`；
  - 歌单/日推：`《歌单名》· N 首`（懒加载只加载部分时写 `已加载 x / y`）。
- 残缺专辑：原来的 `albumPartialConfirm` 文案放进卡片黄色警告区，确认按钮可继续；不再弹第二个 `window.confirm`。
- 字段：
  1. **码率**：按来源过滤（复用 `qualityOptions.ts`）。保存的默认档不在本源可见档内时，卡片初始化选无损；点确认后把修正值写回默认。
  2. **歌词**：四档，同现有。
  3. **下载路径**：文本框 +「选择目录」+「恢复默认」。默认值为 `settings.downloadDir`（启动时已绝对化）；「恢复默认」= 系统「下载」下的「音乐下载」。卡片只接受绝对路径；相对路径在卡片内报错，不发请求。
  4. **写入 WMP 歌单**：总开关，**每次打开卡片都默认关闭**；上一批开过也不保留。
     - 打开后二选一：
       - **新建歌单**：一个名称输入框；**placeholder 淡色显示默认名**，输入框本身为空。留空就用 placeholder 的名字。名称已存在则追加到已有文件，不建 `(1)`。
       - **追加到已有歌单**：下拉列出现有 `.wpl`，显示 `名称 · N 首`，带 `↻` 刷新。没有已有歌单时提示「暂无已有歌单，请用新建」。
     - 底部固定一行最终动作：`将新建「…」` / `将追加到「…」`。名称非法字符由主进程清理后回显。
     - 提示：只在下载成功后写入；WMP 正停在该歌单时切走再切回即可看到。
- 底部按钮：`取消` / `开始下载 (N 首)`；请求中显示「加入队列中…」，失败在卡片内报错且不关闭。

### 新建歌单默认名

| 批次来源 | 默认名 |
|---|---|
| 整张专辑 | 专辑名 |
| 自建/收藏/我喜欢的歌单 | 歌单名 |
| 日推 | 批次目录名，如 `网易云26-11-29日推30首` |
| 专辑/歌单页只勾了部分曲目 | 仍用该专辑/歌单名 |
| 搜索散歌、链接导入、无集合上下文 | `YYYY-MM-DD下载`（本地日期，如 `2026-11-29下载`） |

- 默认名只是 placeholder，用户可改；主进程用 `safeName` 清理 `\ / : * ? " < > |`、去首尾空白、限长。
- 清理后为空 → 回退到批次默认名；批次默认名也为空 → 回退到 `YYYY-MM-DD下载`。
- 新建名与已有歌单**大小写不敏感**同名 → 追加到已有，卡片显示「同名已存在，将追加」。

### 确认后

- 先 `settings:set` 落盘码率/歌词/下载路径（卡片使用主进程返回的生效值），再 `dl:enqueue`。
- 歌单开关与目标不写设置。
- 本批任务快照：码率、歌词、下载目录、歌单目标。之后改默认值不影响已入队批次。
- 成功后关闭卡片、左上浮卡自动弹出、底部工具栏计数更新；页面不跳转。
- 成功回显进全局 notice（沿用 `albumEnqueuedNotice` 文案）：`已把《…》N 首加入下载队列…` 等。

### 下载成功后写歌单

- 仅在音频落盘 + 标签/歌词步骤全部成功后写；失败、取消、下载中途中止都不写。
- 重试成功后按原任务快照补写。
- 同一路径已在该 WPL 中 → 跳过，任务行显示「已在歌单中」。
- 每首任务行显示：
  - `已加入 洛天依` / `已新建并加入 网易云26-11-29日推30首`；
  - `已在歌单中`；
  - `歌单写入失败：…`（黄/红色小字，不影响「已完成」与打开目录）。
- WMP 正停在该歌单时，行内提示「切走再切回即可看到」。
- 整批全失败不会建出空歌单：新建在第一条成功曲目写入时才真正创建文件。

### 下载历史

- 文件：`userData/download-history.json`；只存**已结束**任务（done / failed / cancelled）。
- 启动时通过 `dl:history` 读回「我的下载」；重启前未完成的任务不保留、不续传。
- 「清空历史」按钮（确认框文案明确「只清空下载记录，不删除已下载文件」）：
  - 清空内存里的 ended 记录与历史文件；
  - 正在下载/排队中的任务不受影响；
  - 绝不删除 `outputPath` 指向的任何文件。
- 历史记录上限 1000 条，超出按 `stateAt` 丢最旧。
- 重启读回的历史记录 `stale: true`：隐藏「重试」（任务参数已不在内存），保留「打开目录」；失败行显示「历史记录，需重新勾选下载」。
- 当前会话的失败重试重新入队时先 `remove(id)`，终态后再 `upsert`；净效果仍是一条记录，不新增重复行。

### 列表排序（倒序）

- 分组：`running` → `queued` → 已结束（done/failed/cancelled）。
- 组内按 `stateAt`（最近一次状态变化时间）倒序；进度刷新不改变 `stateAt`，行不会来回跳。
- 四个 tab（全部/下载中/已完成/错误）都使用同一排序；历史记录带持久化的 `stateAt`，重启后顺序不变。

### 导航修复

- 顶级 tab 切换（QQ 音乐 / 网易云 / 我的下载 / 解密 / 设置）统一：
  - 清空 `store.tracks`、勾选集、Shift 锚点、`trackSource`；
  - 清空 `songsView / groupView / dailyView / albumsView / songsBack`、在途请求序号；
  - 搜索框关键词与歌曲/专辑 tab 保留，不自动重搜。
- 打开「自建/收藏歌单」列表页或「日推」总览页时，也清空上一页的歌曲列表与勾选。
- 侧栏用单一 `activeNav` 计算属性，任何时刻只可能亮一个：
  - 我的下载/解密/设置：各自唯一；
  - 歌曲列表来自我的喜欢 → 亮「我喜欢的音乐」；
  - 来自某个歌单（`songsBack.kind === 'group'`）→ 亮该歌单分组；
  - 来自日推 → 亮「日推」；
  - 来自专辑/搜索/链接导入 → 亮父级「QQ 音乐」或「网易云」；
  - 子项亮时父项不亮。

## 数据与接口

### 类型

```ts
export interface WmpPlaylistRef {
  path: string        // 绝对路径，位于 wmpPlaylistsDir 内
  name: string        // 不含 .wpl
  count: number       // <media> 条目数
  mtimeMs: number
}

export type WmpTargetRequest =
  | { mode: 'new'; name: string }
  | { mode: 'append'; path: string }

export interface WmpTarget {
  path: string
  name: string
  mode: 'new' | 'append'
  existed: boolean    // 解析时该名字是否已有同名 .wpl
}

export interface WmpWriteResult {
  added: string[]
  skipped: string[]
  warnings: string[]
  created: boolean     // 本次调用是否创建了 WPL 文件（任务行据此说「已新建」或「已加入」）
}
```

任务新增字段（`DownloadJob` 与 `jobSpecs` 同步保存，重试沿用）：

```ts
downloadDir?: string          // 本批绝对下载目录；缺省回退 settings.downloadDir
playlistTarget?: WmpTarget    // 本批目标 WPL；缺省不写
playlistNote?: string         // 成功/已在歌单中
playlistWarning?: string      // 写失败，不影响 done
stateAt?: number              // 最近一次状态变化时间（ms）
```

### IPC

| 通道 | 载荷 | 返回 |
|---|---|---|
| `wmp:playlists` | 无 | `{ dir, exists, playlists: WmpPlaylistRef[] }` |
| `wmp:resolveTarget` | `{ request: WmpTargetRequest; fallbackName: string }` | `WmpTarget`（只解析清理，不写盘） |
| `dl:enqueue` | 现有字段 + `downloadDir?` + `playlist?: WmpTargetRequest` | `true` |
| `dl:history` | 无 | 历史记录数组（`stale: true`） |
| `dl:clearHistory` | 无 | `{ cleared: number }` |
| `app:paths` | 无 | `{ defaultDownloadDir, wmpPlaylistsDir }` |

- preload 的 `HANDLER_CHANNELS` 白名单加入上述新通道。
- `dl:done` 事件载荷随 job 带出 `playlistNote` / `playlistWarning` / `stateAt` / `downloadDir`，不新增事件通道。

### 路径来源

- `wmpPlaylistsDir = path.join(app.getPath('music'), 'Playlists')`；
- `defaultDownloadDir = ensureAbsoluteDir('', '音乐下载')`（系统下载目录下）；
- 两者由 `src/main/index.ts` 注入 `AppDeps`，测试可传临时目录，不碰真实 `音乐\Playlists`。

## 主进程设计

### 新模块 `src/main/wmpPlaylists.ts`

职责：

1. `listWmpPlaylists(dir)`：
   - 只扫顶层 `*.wpl`（大小写不敏感），忽略 `*.tmp`、`*.bak-*`；
   - 读 `<title>`（缺失用文件名）、统计 `<media`、取 mtime；
   - 按名称 `localeCompare('zh-CN')` 升序；单个文件读失败跳过并记诊断日志，不影响整表；
   - 目录不存在返回 `exists: false`。
2. `resolveWmpTarget(dir, req, fallbackName)`：
   - `new`：名字为空用 fallbackName；`safeName` 清理；清理后仍空 → `YYYY-MM-DD下载`；路径 `dir/<name>.wpl`；`existed = fs.existsSync`（大小写不敏感匹配目录内已有文件）；
   - `append`：路径必须 `path.resolve` 后位于 `dir` 内、后缀 `.wpl`、文件存在；否则抛错；
   - 任何目标都不允许越出 `dir`。
3. `appendToWmpPlaylist(target, files, opts)`：
   - 读文件 Buffer；UTF-8 BOM 保留；UTF-16/非法 UTF-8 → 抛错（不修改）；
   - 找最后一个 `</seq>`；缺失 → 抛错；
   - 按现有行缩进插入 `<media src="绝对路径"/>`（不写 `tid`/`cid`），XML 转义 `& < > " '`；
   - 已存在相同路径（XML 解码后、大小写/斜杠归一）→ 记入 skipped；
   - 更新 `ItemCount`（文件中存在该 meta 时）；没有就不凭空插入；
   - 保留原 EOL（CRLF/LF）；新文件固定 CRLF、UTF-8 无 BOM、WMP 12 同款 `<head>`；
   - 原子写：同目录 `.tmp` + rename；`EPERM/EBUSY` 重试 5 次、100ms 间隔；失败清理 tmp 并抛错；
   - 同一文件用 promise 链串行化，多任务并发不丢更新；
   - 每个歌单每次应用会话第一次写入前，把原文件备份到 `userData/wmp-backups/<safeName(name)>-<ISO>.wpl`；备份失败只记日志，不阻塞；
   - 返回 `{ added, skipped, warnings }`。
4. 不碰现有条目：不重排、不改 `tid`、不改标题。

### 任务与下载管线

- `enqueue`：
  - 校验 `downloadDir`：空/缺省 → `settings.downloadDir`；相对路径 → 抛错（卡片只发绝对路径）；`mkdtemp` 级别的可写性由实际下载失败呈现，不在入队时猜；
  - 校验并解析 `playlist` → `WmpTarget`；解析失败直接抛给卡片，不入队；
  - 每个 job 与 `jobSpecs` 都保存 `downloadDir`、`playlistTarget`；
  - job id 前缀加会话标记（如 `s<epoch36>:`），避免与持久化历史里的旧 id 撞车；重试沿用同 id。
- `runDownloadJob`：
  - 音频目录、cover、cue 一律用 `job.downloadDir ?? settings.downloadDir`；
  - 专辑完成度/cover 记账键改为 `(albumKey, 归一化 downloadDir)`，防止同一张专辑分两批落到不同目录时互相顶槽位；
  - 成功（标签写完）后、返回 `outputPath` 前调用 `appendToWmpPlaylist`；捕获异常写 `playlistWarning`，任务仍 done；
  - 取消/中止的早退路径不写歌单；
  - 重试沿用原快照；歌单被删/改名则写入时记 warning。
- `queue`：
  - 每次状态变化设置 `job.stateAt = Date.now()`；进度事件不更新它；
  - `jobDone/jobFailed/jobCancelled` 的 job 快照带 `stateAt`。

### 新模块 `src/main/downloadHistory.ts`

- 文件 `userData/download-history.json`，原子写（tmp+rename），500ms 防抖；
- `load()`：解析失败 → 空表 + 诊断日志，不崩溃；字段缺失按可选处理；
- `upsert(record)`：按 job id 覆盖；上限 1000，按 `stateAt` 丢最旧；
- `remove(id)`：重试重新入队时移除旧记录（任务又活了）；
- `clear()`：清空全部记录；
- `flush()`：`app.on('before-quit')` 调用；测试直接调用；
- 记录只含 UI 需要的字段：id、source、track（id/name/artist/album/cover）、state、progress、error、outputPath、downgraded、finalQuality、anonFallback、playlistNote、playlistWarning、stateAt；不存 album、不存歌词/封面数据；
- `load` 返回的记录加 `stale: true`，由渲染侧隐藏重试。

### 下载路径与设置

- `settingsSet` 的 `downloadDir`：
  - 非空字符串：沿用；空白/绝对化规则与启动一致；
  - 空字符串：视为「恢复默认」，写入 `defaultDownloadDir` 并返回生效设置；
  - 渲染侧卡片确认时先调 `settings:set`，拿返回的生效路径再入队。
- 设置页的下载目录保留；清空输入同样回退默认，显示返回的路径。
- `app:paths` 供卡片显示默认路径与 WMP 目录。

## 渲染侧设计

### 新组件 `DownloadCard.vue`

- 由 `downloadCard` Pinia store 控制：`{ request, open(req), close() }`；App.vue 全局挂一个实例。
- `request` 包含：
  ```ts
  {
    source: 'qq' | 'netease'
    tracks: UiTrack[]
    album?: UiAlbumBundle          // 落盘批次上下文，沿用现有语义
    context: { kind: 'album' | 'playlist' | 'daily' | 'manual'; name: string; dirName?: string }
    whole: boolean
    partial?: { loaded: number; total: number; message: string }
  }
  ```
- `context` 来源：App.vue 的歌曲页/专辑页由 `songsView.album` 或页面标题生成；NeteaseTab 的内联专辑/歌单在打开时写入 `downloadStore.pageContext`，App.vue 底部「下载选中」读它；切页、关闭内联页、`goTab` 时清空。`pageContext` 只用于默认歌单名，不参与落盘。
- 打开时读取 `store.quality` / `store.lyricMode` / `store.downloadDir`（App 启动时从 `settings:get` 载入）；按 source 过滤码率。
- 歌单段每次重置：开关关、模式 `new`、输入空、预览空；歌单列表懒加载并缓存。
- 新建名变化时 300ms 防抖调 `wmp:resolveTarget`，显示最终 `将新建/将追加`；`append` 模式直接展示所选歌单。
- 确认流程：校验绝对路径 → `settings:set` → `dl:enqueue` → 关闭卡片并 emit `enqueued`（notice、数量）；失败留在卡片内显示原因。
- 残缺专辑警告直接渲染 `partial.message`，确认按钮不禁用。

### 页面改造

- `App.vue`：
  - `downloadSelected` / `enqueueWholeAlbum` 改为组装 request 并 `card.open`；
  - 删除 `DownloadOptions`、`q-badge`、原 `albumPartialConfirm` 的 `window.confirm` 调用（文案保留给卡片）；
  - 监听 `enqueued`：展开浮卡、显示全局 notice；
  - `goTab` 调 `store.resetList()`；`openGroup`/`openDaily` 也清列表；
  - 侧栏改成 `activeNav` 单键绑定。
- `NeteaseTab.vue`：
  - 删除 `DownloadOptions`；
  - `enqueueWholeAlbum` 改为 `card.open`，context 用当前内联专辑/歌单；
  - 打开/关闭内联专辑、歌单、搜索结果时维护 `downloadStore.pageContext`，供底部「下载选中」生成默认歌单名；
  - 搜索/专辑/歌单页的选中下载仍走 App 底部按钮。
- `DownloadPage.vue`：
  - 使用 `store.orderedQueue`；四个 tab 都过滤这个有序表；
  - 「清除已完成」改为「清空历史」，确认文案强调不删文件；调 `dl:clearHistory` + `store.clearHistoryLocal()`；
  - 行内展示 `playlistNote` / `playlistWarning`；`stale` 记录隐藏重试。
- `SettingsPanel.vue`：
  - 下载目录支持清空回默认；启动/保存后与卡片共用同一份设置。

### Store

- 新增 state：`downloadDir`、`defaultDownloadDir`、`wmpPlaylists`、`downloadCardRequest`、`lastNotice`、`historyLoaded`、`pageContext`。
- `UiQueueJob` 增加：`stateAt`、`playlistNote`、`playlistWarning`、`stale`。
- `onQueueEvent`：
  - `stateAt` 只在状态变化时更新（进度不更新）；
  - 映射新增字段；
  - 终态记录触发历史已由主进程处理，渲染侧不重复写文件。
- `hydrateHistory(records)`：启动时把 `stale` 记录并入 queue；不覆盖同 id 的实时任务。
- `orderedQueue` getter：running → queued → 终态，组内 `stateAt` 降序。
- `resetList()`：清 tracks/selectedIds/selectedAnchor/trackSource。
- `setNotice(text)`：全局 notice，6 秒自动清除。

## 错误处理

| 场景 | 处理 |
|---|---|
| WMP 歌单目录不存在 | `wmp:playlists` 返回 `exists:false`；卡片禁用歌单段并提示 |
| WPL 非 UTF-8 / 缺 `</seq>` / 写锁 | 该批歌单写入记 warning；音频文件与任务状态不受影响 |
| 新建名清理后为空 | 回退批次默认名；仍空回退 `YYYY-MM-DD下载` |
| 新建名与已有同名 | 追加到已有（大小写不敏感），卡片先提示 |
| 目标歌单在下载途中被删除 | 写入时 warning：`歌单不存在或已被删除` |
| WMP 正停在该歌单 | 不重启；提示切走再切回 |
| 历史文件损坏 | 从空历史启动，写诊断日志；不阻塞启动 |
| 历史写入失败 | 内存保留；下次终态事件重试；不阻塞下载 |
| 下载目录非法/不可写 | 沿用现有任务失败与错误回显；卡片只拦相对路径 |
| 应用重启时有未完成任务 | 不保留、不续传；已落盘文件保留 |
| 同一歌曲因重下产生 `(1)` 文件 | 视为新路径追加；只对完全相同的路径去重 |

## 测试

### 单元/集成

- `tests/wmpPlaylists.test.ts`：
  - 列表：忽略 tmp/bak、标题/计数/mtime、目录不存在；
  - 新建：骨架、ItemCount、CRLF、UTF-8 无 BOM、文件名清理；
  - 追加：插到 `</seq>` 前、保留原条目/缩进/EOL、更新 ItemCount、XML 转义；
  - 去重：同路径跳过；大小写/斜杠归一；`(1)` 视为新路径；
  - 异常：非 UTF-8、缺 seq、只读/占用重试失败时原文件不变；
  - 并发：同一文件多任务串行，条目不丢；
  - 安全：`..\` 越权、目录外 `.wpl`、非 `.wpl` 拒绝；
  - 同名大小写不敏感追加。
- `tests/downloadHistory.test.ts`：
  - 空文件/损坏文件启动；upsert 覆盖与上限；remove；clear；原子写；重启读回。
- `tests/app.test.ts` 增补：
  - enqueue 快照 `downloadDir`/`playlistTarget`，重试保留；
  - 成功任务追加 WPL；写入失败 job 仍 done 且带 warning；
  - 每批下载目录生效（音频、cover、cue 同目录）；
  - 同一专辑两批不同目录时完成度互不干扰；
  - 历史记录在 done/failed/cancelled 后落盘；`dl:clearHistory` 不动文件；
  - 会话前缀 job id 不与历史撞。
- `tests/renderer-store.test.ts` 增补：
  - `orderedQueue` 分组与 `stateAt` 倒序；
  - `hydrateHistory` 与实时事件合并、stale 不覆盖；
  - `resetList` 清勾选；
  - `clearHistoryLocal` 只清终态。
- `npm run typecheck`、`npx vitest run` 全绿。

### 人工验收

- 在真实 WMP 下：新建歌单（默认名/自填名）、追加已有、切走再切回看到新歌、正常播放。
- 卡片：三个入口、码率/歌词/路径预填与持久化、歌单开关下次关闭、残缺专辑警告。
- 历史：下 2 首后重启仍能看到；清空后记录消失、文件仍在；列表倒序（下载中/排队/最新完成在上）。
- 导航：我的喜欢 → QQ 音乐后搜索页不残留旧歌；侧栏只亮一个。
- 下载失败的曲目不写歌单；重试成功后补写。

## 版本与交付

- 版本升 `0.9.0`；README 增加「下载卡片 / WMP 歌单同步 / 下载历史」章节，改使用流程与已知限制。
- 保留 `docs/superpowers/specs/2026-11-29-wmp-playlist-design.md` 与本计划的实施文档。
- 通过 `npm run typecheck` / `npx vitest run` / 实机验收后打 Windows 安装包。
- 提交/推送/PR 等动作等用户明示后再做。

## 已知限制

- 只支持旧版 Windows Media Player 的 `.wpl`；新版 Media Player 应用不在此范围。
- WMP 正显示某歌单时不会自动刷新其内容；切走再切回即可，不要求重启。
- 歌单条目是下载时的绝对路径；之后移动文件会导致 WMP 播放失效。
- 一批只能写一个目标歌单。
- 历史只保留已结束任务，最多 1000 条；重启后旧记录不能重试。
- 非 UTF-8 的 WPL 不做转换，直接拒绝写入。
- 新建同名歌单不会生成第二个文件，按追加处理。