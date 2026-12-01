<script setup lang="ts">
import { ref, computed, onMounted, nextTick } from 'vue'
import SearchBar from './components/SearchBar.vue'
import TrackGrid from './components/TrackGrid.vue'
import LoginButton from './components/LoginButton.vue'
import SettingsPanel from './components/SettingsPanel.vue'
import NeteaseTab from './components/NeteaseTab.vue'
import DecryptTab from './components/DecryptTab.vue'
import DownloadPage from './components/DownloadPage.vue'
import DownloadCard from './components/DownloadCard.vue'
import DownloadFloatCard from './components/DownloadFloatCard.vue'
import { useDownloadStore, albumPartialConfirm } from './stores/download'
import { useDownloadCardStore } from './stores/downloadCard'
import type { DownloadCardRequest } from './stores/downloadCard'
import type { UiTrack, UiAlbumBundle } from './stores/download'
import { buildPlaylistBundle, withPlaylistPositions } from './playlistBundle'
import { api } from './api'

// 界面模型（2026-09-06 用户定稿）：左侧两级导航。
// 顶级 = 功能页（QQ音乐=搜索-下载体系 / 网易云 / 我的下载 / 解密 / 设置）；
// 次级（登录后） = 我喜欢的音乐 / 自建歌单 / 收藏的歌单——点击后内容区只显示对应内容。
// 当前歌曲列表统一在 store.tracks（单选列表模型），下载按钮 source 由视图上下文决定。
type Tab = 'qq' | 'netease' | 'download' | 'decrypt' | 'settings'
interface QqPlaylist { id: string; name: string; cover: string; trackCount: number }
interface NePlaylist { id: number; name: string; liked: boolean; subscribed?: boolean; creatorUid?: number; trackCount: number; cover: string }
interface DailyCard {
  source: 'qq' | 'netease'
  mode: string
  title: string
  desc: string
  cover: string
  count: number | null
  tag?: string
  updatedAt?: string
  error?: string
}

const tab = ref<Tab>('qq')
const store = useDownloadStore()
const card = useDownloadCardStore()
const q = ref('')

// 歌单数据（登录后加载）
const qqCreated = ref<QqPlaylist[]>([])
const qqFav = ref<QqPlaylist[]>([])
const nePlaylists = ref<NePlaylist[]>([])
// 网易云歌单拉取失败原因（空=正常）。openLiked 据此回显真因，避免一律误报「未登录」
const nePlaylistError = ref('')
// 网易云会话失效（cookie 文件在但服务端不认）——侧栏据此把「已登录」改为「登录已失效」
const neSessionExpired = ref(false)

// 视图：groupView=歌单列表页；songsView=歌曲列表页（含懒加载游标）；albumsView=专辑列表页
type LoadCursor =
  | { kind: 'qq-diss'; disstid?: number; dirid?: number; begin: number }
  | { kind: 'ne-playlist'; id: string; offset: number }
/** 歌曲页返回目的地：专辑列表 / 歌单列表；空=回顶级功能页 */
type SongsBack =
  | { kind: 'albums'; query: string }
  | { kind: 'group'; source: 'qq' | 'netease'; group: 'created' | 'fav' }
  | { kind: 'daily'; source: 'qq' | 'netease' }
const groupView = ref<{ source: 'qq' | 'netease'; group: 'created' | 'fav' } | null>(null)
const groupLoading = ref(false)
/** QQ 收藏歌单滚动分页：进入页面拉第 0 页，滚到底按 nextOffset 续拉 */
interface FavPlaylistsPage { playlists: QqPlaylist[]; more: boolean; nextOffset: number }
const qqFavMore = ref(false)
const qqFavNextOffset = ref(0)
const qqFavLoading = ref(false)
/** 歌单列表刷新序号：连点侧栏/手动刷新时，过期响应的收尾不覆盖新请求的状态 */
let groupSeq = 0
/** 日推总览页（QQ 4 张卡 / 网易云 3 张卡）；songsView 非空时让位给歌曲页 */
const dailyView = ref<{ source: 'qq' | 'netease' } | null>(null)
const dailyCards = ref<Record<'qq' | 'netease', DailyCard[]>>({ qq: [], netease: [] })
const dailyCardsLoading = ref(false)
const dailyCardsError = ref('')
let dailySeq = 0
const shownDailyCards = computed<DailyCard[]>(() =>
  dailyView.value ? dailyCards.value[dailyView.value.source] : [],
)
// album：仅专辑来源填充的批次元数据，Task 13 的「下载整张」靠它算目录/cue；非专辑视图为 undefined
const songsView = ref<{ title: string; source: 'qq' | 'netease'; total?: number; cursor?: LoadCursor; cacheKey?: string; album?: UiAlbumBundle } | null>(null)
const albumsView = ref<{ source: 'qq' | 'netease'; query: string; albums: Array<{ mid: string; name: string; singer: string; cover: string; songCount: number }> } | null>(null)
const listNotice = ref('')
// QQ 搜索页：歌曲 | 专辑
const searchTab = ref<'song' | 'album'>('song')
const loadingMore = ref(false)
const listLoading = ref(false)

// 底栏：当前列表的下载 source + 选中数。
// 以 store.trackSource（列表真实来源）为准，避免切 tab 后仍残留异源列表时按当前页签错源入队。
const ctxSource = computed<'qq' | 'netease'>(() => store.trackSource || (tab.value === 'netease' ? 'netease' : 'qq'))
const selectedCount = computed(() => store.selectedIds.size)
const activeCount = computed(() => store.queue.filter((j) => j.state === 'queued' || j.state === 'running').length)
/** 左上浮卡数据源 + 收起态（触发下载时自动展开） */
const activeJobs = computed(() => store.queue.filter((j) => j.state === 'queued' || j.state === 'running'))
const dlCardCollapsed = ref(false)
let noticeTimer: ReturnType<typeof setTimeout> | null = null
const doneCount = computed(() => store.queue.filter((j) => j.state === 'done' || j.state === 'failed').length)
const neUid = ref(0)
const neNickname = ref('')
/** QQ 登录是否带 EncryptUin（收藏歌单接口必需；手动导入 Cookie 没有） */
const qqHasEncUin = ref(false)
/** QQ 会话是否已失效（主进程下载时探活置位；UI 提示重新登录） */
const qqSessionExpired = ref(false)
/** QQ 凭证来源（qr/import）：区分“扫码仍无”与“手动导入本就没有” */
const qqLoginMethod = ref('')
/** 主进程诊断日志路径（扫码仍无 EncryptUin 时上报用） */
const diagLogPath = ref('')
const contentEl = ref<HTMLElement | null>(null)
/** 列表请求序号：快速连点侧栏时，慢响应的过期结果直接丢弃（否则旧歌单覆盖新视图，看起来“切不过去”） */
let loadSeq = 0
/** 搜索请求序号：快速改词/切 tab 时，慢响应的过期结果直接丢弃（否则旧结果覆盖新结果） */
let searchSeq = 0

/** 歌曲列表内存缓存（session 级）：切走再回来秒开，不再转圈。
 * SWR 策略：命中先同步渲染旧数据，后台 revalidate 首屏、有 diff 才更新；
 * entry.fetchedAt + FRESH_MS 控制新鲜度（窗口内零请求，防风控）；
 * loadMore 写穿更新 tracks/total/cursor（不动 firstIds/fetchedAt）；
 * 退出登录清对应源；上限 30（LRU）。 */
interface SongsCacheEntry {
  tracks: UiTrack[]
  total?: number
  cursor?: LoadCursor
  source: 'qq' | 'netease'
  /** 专辑批次元数据：只存 songsView 不存这里的话，第二次进同一张专辑走缓存命中分支就丢了 bundle */
  album?: UiAlbumBundle
  /** 首屏 ids 快照（后台 diff 用） */
  firstIds: string[]
  fetchedAt: number
}
/** 后台 revalidate 新鲜度窗口：窗口内命中缓存零请求（浏览请求无全局限速，靠此压请求量） */
const SONGS_FRESH_MS = 60_000
const songsCache = new Map<string, SongsCacheEntry>()
const SONGS_CACHE_MAX = 30
/** 正在后台 revalidate 的 key（同 key 不重复发） */
const revalidating = new Set<string>()
/** 后台更新状态行（仅当前页是该 key 时显示） */
const revalState = ref<{ key: string; text: string } | null>(null)
let revalTimer: ReturnType<typeof setTimeout> | null = null
function showRevalState(key: string, text: string, autoClearMs = 3000): void {
  if (songsView.value?.cacheKey !== key) return
  revalState.value = { key, text }
  if (revalTimer) clearTimeout(revalTimer)
  revalTimer = setTimeout(() => {
    if (revalState.value?.key === key) revalState.value = null
  }, autoClearMs)
}
function cacheSongs(key: string, e: SongsCacheEntry): void {
  songsCache.delete(key)
  songsCache.set(key, e)
  while (songsCache.size > SONGS_CACHE_MAX) {
    const oldest = songsCache.keys().next()
    if (oldest.done) break
    songsCache.delete(oldest.value)
  }
}
function clearSongsCache(source?: 'qq' | 'netease'): void {
  if (!source) {
    songsCache.clear()
    albumSearchCache.clear()
    return
  }
  for (const k of [...songsCache.keys()]) if (k.startsWith(`${source}:`)) songsCache.delete(k)
  if (source === 'qq') albumSearchCache.clear()
}
/** QQ 专辑搜索结果缓存（返回上一级 + tab 来回切不再重搜；与其它缓存一致做 LRU 上限） */
const albumSearchCache = new Map<string, { query: string; albums: Array<{ mid: string; name: string; singer: string; cover: string; songCount: number }> }>()
function cacheAlbumSearch(query: string, albums: Array<{ mid: string; name: string; singer: string; cover: string; songCount: number }>): void {
  albumSearchCache.delete(query)
  albumSearchCache.set(query, { query, albums })
  while (albumSearchCache.size > SONGS_CACHE_MAX) {
    const oldest = albumSearchCache.keys().next()
    if (oldest.done) break
    albumSearchCache.delete(oldest.value)
  }
}
/** 专辑搜索独立的加载态：与歌曲列表加载态分离，避免互相提前关掉遮罩 */
const albumSearching = ref(false)
/** 当前歌曲页的强制重跑闭包（↻ 刷新按钮用：删缓存后按原参数重拉，返回链保持） */
let songsReload: (() => Promise<void>) | null = null
/** 歌曲页返回目的地（专辑列表 / 歌单列表；空则回顶级功能页） */
const songsBack = ref<SongsBack | null>(null)

function scrollTop(): void {
  const el = contentEl.value
  if (!el) return
  try {
    el.scrollTo({ top: 0 })
  } catch {
    el.scrollTop = 0
  }
}

/** 进入歌曲列表加载态（同步占位，2026-09-06 修复“切到我喜欢的没反应”）：
 * 此前先清 groupView 再 await，中间态 groupView/songsView 双空（或残留旧 songsView），
 * 模板掉回 QQ 搜索页并展示 stale 的 store.tracks，且唯一的“加载中”小字在列表顶部，
 * 从歌单页（滚动条在底部）切过去时根本看不见——像没切换成功。
 * 现在同步占位 songsView + 清空旧列表 + 回到顶部，模板全程停留在歌曲页并显示转圈遮罩。
 * 返回本次请求序号，异步落定后凭序号丢弃过期响应。 */
function enterSongsLoading(title: string, source: 'qq' | 'netease', opts?: { keepAlbums?: boolean; back?: SongsBack | null }): number {
  loadSeq++
  groupView.value = null
  if (!opts?.keepAlbums) albumsView.value = null
  listNotice.value = ''
  // 返回目的地随加载态一起落地：首屏空/失败时返回按钮仍能回到来源列表
  songsBack.value = opts?.back ?? null
  songsReload = null
  store.setTracks([], source)
  songsView.value = { title, source }
  listLoading.value = true
  scrollTop()
  return loadSeq
}

/** 首屏抓取结果（各源 opener 组装；tracks 为空→走 emptyNotice）。album 仅专辑 opener 填 */
interface FirstPageResult { tracks: UiTrack[]; total?: number; cursor?: LoadCursor; album?: UiAlbumBundle }

/** 歌曲列表统一入口：缓存秒开 + 后台 revalidate（SWR），force=跳过缓存走网络。
 * back=返回目的地；keepAlbums=保留专辑列表（专辑歌曲页返回用）。 */
async function openSongsView(opts: {
  key: string
  title: string
  source: 'qq' | 'netease'
  back: SongsBack | null
  keepAlbums?: boolean
  emptyNotice: string
  fetchFirst: () => Promise<FirstPageResult | null>
  reload: () => Promise<void>
  force?: boolean
  /** false = 不读不写 songsCache（日推每天变化，缓存会把昨天的列表留下来） */
  cache?: boolean
}): Promise<void> {
  const { key, title, source, back } = opts
  // 进入非日推来源时收起日推总览，避免返回链残留
  if (back?.kind !== 'daily') dailyView.value = null
  songsReload = opts.reload
  const useCache = opts.cache !== false
  const hit = !useCache || opts.force ? undefined : songsCache.get(key)
  if (hit && hit.source === source) {
    // 秒开：同步渲染旧数据，网络在后台静默追新（有 diff 才更新，无感）。
    // 先作废在途请求：否则上一次的慢响应会在切到本次（缓存）后把视图拽回去
    loadSeq++
    groupView.value = null
    listNotice.value = ''
    store.setTracks([...hit.tracks], hit.source)
    songsView.value = { title, source, total: hit.total, cursor: hit.cursor, cacheKey: key, album: hit.album }
    songsBack.value = back
    listLoading.value = false
    scrollTop()
    void revalidateSongs(key, opts)
    return
  }
  const my = enterSongsLoading(title, source, { keepAlbums: opts.keepAlbums, back })
  songsReload = opts.reload
  try {
    const fp = await opts.fetchFirst()
    if (my !== loadSeq) return
    if (!fp || fp.tracks.length === 0) {
      listNotice.value = opts.emptyNotice
      return
    }
    store.setTracks(fp.tracks, source)
    if (useCache) {
      cacheSongs(key, {
        tracks: [...fp.tracks], total: fp.total, cursor: fp.cursor, source, album: fp.album,
        firstIds: fp.tracks.map((t) => t.id), fetchedAt: Date.now(),
      })
    }
    songsView.value = { title, source, total: fp.total, cursor: fp.cursor, cacheKey: key, album: fp.album }
    songsBack.value = back
  } catch (e) {
    if (my === loadSeq) listNotice.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (my === loadSeq) listLoading.value = false
  }
}

/** 后台 revalidate：只拉首屏做 diff，有变化才原地更新；失败（风控空响应/断网）一律静默，保留缓存。 */
async function revalidateSongs(key: string, opts: {
  source: 'qq' | 'netease'
  fetchFirst: () => Promise<FirstPageResult | null>
}): Promise<void> {
  const entry = songsCache.get(key)
  if (!entry || entry.source !== opts.source) return
  if (Date.now() - entry.fetchedAt < SONGS_FRESH_MS) return // 新鲜：零请求
  if (revalidating.has(key)) return
  revalidating.add(key)
  const my = loadSeq
  if (songsView.value?.cacheKey === key) showRevalState(key, '正在检查更新…', 8000)
  try {
    const fp = await opts.fetchFirst()
    if (my !== loadSeq || !fp || fp.tracks.length === 0) return // 用户切走/失败/空：静默保留旧缓存
    // 期间「加载更多」写穿或另一次 revalidate 已替换缓存条目：此时首屏快照已过期，
    // 继续 diff 会把已追加的分页数据清掉、游标回退 → 直接用旧快照覆盖是错的
    if (songsCache.get(key) !== entry) return
    if (songsView.value?.cacheKey !== key) {
      entry.fetchedAt = Date.now() // 用户已看别处：只顺手记个时间，不碰视图
      return
    }
    const freshIds = fp.tracks.map((t) => t.id)
    const sameTotal = (fp.total ?? entry.total) === entry.total
    const sameIds = freshIds.length === entry.firstIds.length && freshIds.every((id, i) => id === entry.firstIds[i])
    if (sameIds && sameTotal) {
      entry.fetchedAt = Date.now()
      showRevalState(key, '已是最新')
      return
    }
    // 有 diff：原地替换首屏（选中交集保留），翻页游标按新首屏重置
    const keep = new Set(freshIds)
    const sel = [...store.selectedIds].filter((id) => keep.has(id))
    store.setTracks(fp.tracks, opts.source)
    store.selectedIds = new Set(sel)
    songsCache.set(key, {
      tracks: [...fp.tracks], total: fp.total, cursor: fp.cursor, source: opts.source,
      // revalidate 是整包替换缓存条目：album 不在这里续上，后台刷新过一次后 bundle 就被自己的
      // 新条目冲掉了（下次走缓存命中拿到 undefined，整张入口静默消失）。fp 无 album 时沿用旧值。
      album: fp.album ?? entry.album,
      firstIds: freshIds, fetchedAt: Date.now(),
    })
    songsView.value = { ...songsView.value, total: fp.total, cursor: fp.cursor, album: fp.album ?? songsView.value?.album }
    showRevalState(key, `已更新（共 ${fp.total ?? fp.tracks.length} 首）`)
  } catch {
    // 静默：风控/断网都不打扰用户，下次进入再试
  } finally {
    revalidating.delete(key)
  }
}

// ---------- 顶级页切换 ----------
function goTab(t: Tab): void {
  loadSeq++ // 作废在途的歌曲列表请求，防止慢响应把视图拉回旧列表
  tab.value = t
  store.resetList()
  store.setPageContext(null)
  groupView.value = null
  dailyView.value = null
  songsView.value = null
  albumsView.value = null
  listNotice.value = ''
  songsBack.value = null
  songsReload = null
}

/** 歌曲页返回：专辑歌曲→专辑列表；歌单歌曲→歌单列表；其余→顶级功能页 */
function goBack(): void {
  loadSeq++
  const back = songsBack.value
  const src = songsView.value?.source ?? 'qq'
  if (back?.kind === 'albums') {
    const hit = albumSearchCache.get(back.query)
    if (hit) {
      songsView.value = null
      albumsView.value = { source: 'qq', query: hit.query, albums: hit.albums }
      listNotice.value = ''
      songsBack.value = null
      songsReload = null
      scrollTop()
      return
    }
  } else if (back?.kind === 'group') {
    songsView.value = null
    groupView.value = { source: back.source, group: back.group }
    listNotice.value = ''
    songsBack.value = null
    songsReload = null
    scrollTop()
    return
  } else if (back?.kind === 'daily') {
    songsView.value = null
    dailyView.value = { source: back.source }
    listNotice.value = ''
    songsBack.value = null
    songsReload = null
    scrollTop()
    return
  }
  goTab(src === 'qq' ? 'qq' : 'netease')
}

/** 当前歌曲页强制刷新（↻ 按钮）：删缓存按原参数重拉 */
function reloadSongs(): void {
  if (songsReload && !listLoading.value && !loadingMore.value) void songsReload()
}

// ---------- QQ 搜索 ----------
/** QQ 歌曲搜索结果缓存：tab 来回切换不再重复请求；搜索按钮/回车强制刷新 */
const songSearchCache = new Map<string, UiTrack[]>()
function cacheSongSearch(text: string, tracks: UiTrack[]): void {
  songSearchCache.delete(text)
  songSearchCache.set(text, tracks)
  while (songSearchCache.size > SONGS_CACHE_MAX) {
    const oldest = songSearchCache.keys().next()
    if (oldest.done) break
    songSearchCache.delete(oldest.value)
  }
}
async function doSearch(force = true): Promise<void> {
  const text = q.value.trim()
  if (!text) return
  store.setPageContext(null)
  loadSeq++ // 离开歌曲列表视图：作废在途列表请求
  dailyView.value = null
  const my = ++searchSeq
  try {
    if (/y\.qq\.com\/n\/ryqq\/(songDetail|playlist|albumDetail)/.test(text)) {
      const res: any = await api.invoke('qq:linkTracks', text)
      if (my !== searchSeq) return
      if (res?.tracks?.length) {
        store.setTracks(res.tracks, 'qq')
        // 链接导入不走 songsCache（无 cacheKey），bundle 只需落进 songsView
        songsView.value = { title: '链接导入', source: 'qq', album: res.album }
      } else window.alert('未能解析该链接，请确认是 QQ 音乐歌单 / 专辑 / 单曲链接')
      return
    }
    if (!force) {
      const hit = songSearchCache.get(text)
      if (hit) {
        store.setTracks([...hit], 'qq')
        groupView.value = null
        songsView.value = null
        albumsView.value = null
        listNotice.value = ''
        scrollTop()
        return
      }
    }
    const tracks: any = await api.invoke('qq:search', text)
    if (my !== searchSeq) return // 已发起更新的搜索，丢弃过期结果
    if (!Array.isArray(tracks)) window.alert('搜索失败，请稍后重试')
    else {
      // 内联展示：结果直接铺在搜索页下方，歌曲/专辑 tab 常驻可随时切换（不再跳 songsView）
      cacheSongSearch(text, [...tracks])
      store.setTracks(tracks, 'qq')
      groupView.value = null
      songsView.value = null
      albumsView.value = null
      scrollTop()
    }
  } catch (e) {
    if (my !== searchSeq) return
    window.alert(e instanceof Error ? e.message : String(e))
  }
}

/** 专辑搜索（歌曲 | 专辑 tab 切换后的入口；结果缓存，返回/切 tab 不再重搜） */
async function albumSearch(): Promise<void> {
  const text = q.value.trim()
  if (!text) return
  store.setPageContext(null)
  loadSeq++
  const my = ++searchSeq
  dailyView.value = null
  groupView.value = null
  songsView.value = null
  songsBack.value = null
  songsReload = null
  listNotice.value = ''
  const hit = albumSearchCache.get(text)
  if (hit) {
    albumsView.value = { source: 'qq', query: hit.query, albums: hit.albums }
    return
  }
  albumsView.value = null
  albumSearching.value = true
  try {
    const albums: any = await api.invoke('qq:albumSearch', text)
    if (my !== searchSeq) return
    if (!Array.isArray(albums)) {
      listNotice.value = '专辑搜索失败'
      return
    }
    cacheAlbumSearch(text, albums)
    albumsView.value = { source: 'qq', query: text, albums }
  } catch (e) {
    if (my !== searchSeq) return
    listNotice.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (my === searchSeq) albumSearching.value = false
  }
}

/** 搜索页歌曲 | 专辑 tab 切换：有关键词时自动按当前 tab 重搜（切过去即出结果，不用再按一次搜索） */
function switchSearchTab(t: 'song' | 'album'): void {
  searchTab.value = t
  if (!q.value.trim()) return
  // 不因另一次搜索在途而阻塞：searchSeq 会丢弃过期响应，切过去即出（缓存命中零请求）
  if (t === 'song') void doSearch(false)
  else void albumSearch()
}

/** 点开专辑 → 专辑歌曲列表（IPC 回 { tracks, album }：bundle 同时进 songsView 与歌曲缓存，
 *  否则缓存命中那次重建视图就把整张下载的批次上下文丢了；缓存秒开 + 后台 diff 更新） */
async function openAlbum(mid: string | number, title: string, force = false): Promise<void> {
  const source = albumsView.value?.source ?? songsView.value?.source ?? 'qq'
  const key = `${source}:album:${String(mid)}`
  const fromQuery = albumsView.value?.query ?? ''
  const back: SongsBack | null = fromQuery ? { kind: 'albums', query: fromQuery } : null
  // albumsView 留存：返回按钮要回到专辑列表（enterSongsLoading 默认会清，用 keepAlbums 保留）
  await openSongsView({
    key,
    title: `专辑 · ${title}`,
    source,
    back,
    keepAlbums: true,
    force,
    emptyNotice: '专辑为空或加载失败',
    fetchFirst: async () => {
      const r: any =
        source === 'qq' ? await api.invoke('qq:albumSongs', mid) : await api.invoke('ne:albumSongs', Number(mid))
      const tracks = r?.tracks
      if (!Array.isArray(tracks) || tracks.length === 0) return null
      return { tracks, total: tracks.length, album: r.album }
    },
    reload: () => openAlbum(mid, title, true),
  })
}

/** QQ 翻页游标：非空页永远保留探下一页——总数缺失/错值时这是唯一不早停的办法；
 * 仅当总数来自服务端且已覆盖时才收尾（省一次探底请求）。 */
function qqPageCursor(
  r: any,
  base: { disstid?: number; dirid?: number },
  defaultBegin: number,
): LoadCursor | undefined {
  const nb = typeof r?.nextBegin === 'number' ? r.nextBegin : defaultBegin
  const covered = typeof r?.total === 'number' && r?.totalSource !== undefined
    && r.totalSource !== 'fallback' && nb >= r.total
  return covered ? undefined : { kind: 'qq-diss', ...base, begin: nb }
}

/** 歌单/喜欢懒加载：翻到哪加载到哪（QQ：CgiGetDiss 分页；网易云：trackIds → song/detail 分批）。
 * 空页/失败≠到底：起始位置还没到总数时保留游标并给出原因，可点「加载更多」手动重试
 * （此前静默吞错 + 空页直接判到底，超长歌单滚着滚着就停了还看不到任何提示）。 */
async function loadMoreSongs(): Promise<void> {
  const v = songsView.value
  if (!v?.cursor || loadingMore.value) return
  const startedKey = v.cacheKey
  loadingMore.value = true
  listNotice.value = ''
  // 只有真正追加到新歌才允许兜底自动续拉；空页/失败不算（否则游标仍在 + 内容不足一屏
  // 会「请求→失败→再请求」紧密循环，既卡界面又狂刷接口触发风控）
  let appended = false
  // 去重：切走又秒回（缓存渲染）时，在途旧请求的追加不能产生重复行
  const dedupe = (incoming: any[]): any[] => {
    if (!Array.isArray(incoming)) return []
    const seen = new Set(store.tracks.map((t) => t.id))
    return incoming.filter((t) => t?.id && !seen.has(t.id))
  }
  // 空页时是否真的到底：只有「已知总数且已达总数」才算到底；总数未知时保留游标并提示可重试，
  // 否则一次风控空页就会被静默当成到底（列表停住且无任何提示）
  const reachEnd = (pos: number, total?: number): boolean => typeof total === 'number' && pos >= total
  try {
    if (v.cursor.kind === 'qq-diss') {
      const r: any = await api.invoke('qq:dissTracks', {
        disstid: v.cursor.disstid,
        dirid: v.cursor.dirid,
        songBegin: v.cursor.begin,
      })
      if (songsView.value?.cacheKey !== startedKey) return // 中途切走了，本次结果丢弃
      if (r?.tracks?.length) {
        const fresh = dedupe(r.tracks)
        // 游标按原始条数推进（主进程 nextBegin；无 mid 被滤掉时渲染数更少，不能按渲染数推进）
        const nb = typeof r.nextBegin === 'number' ? r.nextBegin : v.cursor.begin + r.tracks.length
        if (fresh.length === 0) {
          // 整页重复：服务端疑似无视 begin 反复给旧页，再拉也是重复，直接收尾防无限请求
          songsView.value = { ...v, total: typeof r.total === 'number' ? r.total : v.total, cursor: undefined }
          listNotice.value = '后续无新歌曲，已停止加载（如数量不对可点 ↻ 刷新重试）'
        } else {
          store.appendTracks(fresh)
          appended = true
          songsView.value = {
            ...v,
            total: r.total,
            cursor: qqPageCursor(r, { disstid: v.cursor.disstid, dirid: v.cursor.dirid }, nb),
          }
        }
      } else if (reachEnd(v.cursor.begin, v.total)) {
        songsView.value = { ...v, cursor: undefined } // 到底
      } else {
        listNotice.value = '本页为空（可能被限流），可稍后点「加载更多」重试'
      }
    } else {
      const r: any = await api.invoke('ne:playlistPage', { id: v.cursor.id, offset: v.cursor.offset, limit: 200 })
      if (songsView.value?.cacheKey !== startedKey) return // 中途切走了，本次结果丢弃
      if (r?.tracks?.length) {
        const fresh = dedupe(r.tracks)
        if (fresh.length) {
          store.appendTracks(fresh)
          appended = true
        }
        // 推进用主进程返回的 nextOffset（按请求 batch 推进；song/detail 可能丢歌，
        // 用返回条数推进会造成重叠复拉、翻页错乱）
        const next = typeof r.nextOffset === 'number' ? r.nextOffset : v.cursor.offset + r.tracks.length
        songsView.value = {
          ...v,
          total: r.total,
          cursor: r.more ? { ...v.cursor, offset: next } : undefined,
        }
      } else if (reachEnd(v.cursor.offset, v.total)) {
        songsView.value = { ...v, cursor: undefined } // 到底
      } else {
        listNotice.value = '本页为空（可能被限流），可稍后点「加载更多」重试'
      }
    }
    // 缓存写穿：追加页同步进内存缓存（保留首屏快照与抓取时间），下次切回直接秒开全量已加载部分
    const ck = songsView.value?.cacheKey
    const sv = songsView.value
    const prev = ck ? songsCache.get(ck) : undefined
    if (ck && sv && ck === startedKey && prev) {
      cacheSongs(ck, { ...prev, tracks: [...store.tracks], total: sv.total, cursor: sv.cursor, source: sv.source })
    }
  } catch (e) {
    // 翻页失败保留游标 + 显示原因（此前异常直接吞掉，滚到底没反应还以为到底了）
    if (songsView.value?.cacheKey !== startedKey) return
    listNotice.value = `加载更多失败（${e instanceof Error ? e.message : String(e)}），可稍后点「加载更多」重试`
  } finally {
    loadingMore.value = false
    // 兜底自动续拉：窗口很高/首屏条目少时内容填不满视口，用户无处滚动触发 onContentScroll，
    // 下一帧检查仍贴着底部则继续拉，直到填满或到底
    await nextTick()
    const cel = contentEl.value
    if (appended && songsView.value?.cursor && cel && cel.scrollHeight <= cel.clientHeight + 400 && !loadingMore.value) {
      void loadMoreSongs()
    }
  }
}

// ---------- 歌单加载（登录后） ----------
/** 歌单加载（登录后）：自建一次取全；收藏按页取，进入页面只拉第 0 页，滚到底再续拉 */
async function refreshQqPlaylists(): Promise<void> {
  if (!store.loggedIn) return
  const [created, fav] = await Promise.allSettled([
    api.invoke<QqPlaylist[]>('qq:userPlaylists'),
    api.invoke<FavPlaylistsPage>('qq:favPlaylists', { offset: 0 }),
  ])
  if (created.status === 'fulfilled') qqCreated.value = created.value ?? []
  if (fav.status === 'fulfilled') {
    qqFav.value = fav.value?.playlists ?? []
    qqFavMore.value = !!fav.value?.more
    qqFavNextOffset.value = fav.value?.nextOffset ?? 0
  }
  const firstErr = created.status === 'rejected' ? created.reason : fav.status === 'rejected' ? fav.reason : null
  if (firstErr != null) throw firstErr instanceof Error ? firstErr : new Error(String(firstErr))
}

/** 收藏歌单滚动分页（与「我喜欢的音乐」同款手感）：失败保留游标可重试；
 * 期间刷新/切页导致 offset 变了就丢弃过期响应，避免把旧页追加到新列表。 */
async function loadMoreFav(): Promise<void> {
  if (groupView.value?.source !== 'qq' || groupView.value.group !== 'fav') return
  if (!qqFavMore.value || qqFavLoading.value) return
  const requested = qqFavNextOffset.value
  qqFavLoading.value = true
  listNotice.value = ''
  try {
    const r = await api.invoke<FavPlaylistsPage>('qq:favPlaylists', { offset: requested })
    if (groupView.value?.source !== 'qq' || groupView.value.group !== 'fav') return
    if (qqFavNextOffset.value !== requested) return
    const seen = new Set(qqFav.value.map((p) => p.id))
    const fresh = (r?.playlists ?? []).filter((p) => !seen.has(p.id))
    qqFav.value = [...qqFav.value, ...fresh]
    qqFavMore.value = !!r?.more
    qqFavNextOffset.value = r?.nextOffset ?? requested
  } catch (e) {
    listNotice.value = `加载更多失败（${e instanceof Error ? e.message : String(e)}），可稍后滚动重试`
  } finally {
    qqFavLoading.value = false
  }
}

/** 拉取网易云 uid + 歌单；失败原因不外抛，写入 nePlaylistError 供 openLiked 精确回显。
 *  此前静默 return：account 拿不到 uid 时 nePlaylists 恒空 → openLiked 一律误报「请确认网易云已登录」，
 *  查无可查（后端实际健康，问题在渲染层看不到真因）。 */
async function refreshNePlaylists(): Promise<void> {
  nePlaylistError.value = ''
  if (!store.neLoggedIn) {
    nePlaylistError.value = '网易云未登录'
    return
  }
  try {
    const acc: any = await api.invoke('ne:account')
    if (!acc?.uid) {
      // cookie 文件在但服务端不认（会话过期 / MUSIC_U 失效）→ 权威判据
      nePlaylistError.value = '网易云登录状态已失效（cookie 过期），请点左下角「退出」后重新扫码登录'
      neSessionExpired.value = true // 同步侧栏：否则列表说「已失效」而侧栏仍绿色「已登录」
      return
    }
    neUid.value = acc.uid
    neNickname.value = acc.nickname ?? ''
    nePlaylists.value = (await api.invoke<NePlaylist[]>('ne:playlists', acc.uid)) ?? []
  } catch (e) {
    // 探测本身失败（断网/风控上抛）：只回显原因，**不置 neSessionExpired**——
    // 拿不到结论不等于会话过期，侧栏须保持「已登录」（2026-10-07 与 neAuthStatus 同源的误报）。
    nePlaylistError.value = `网易云歌单加载失败：${e instanceof Error ? e.message : String(e)}`
  }
}

/** 重拉当前歌单列表：进入歌单页即拉，手动 ↻ 也走这里。
 *  旧列表留在屏上，成功才原地替换——新建的歌单不必重启应用才出现；
 *  失败只回显原因，不清空已有列表（此前只在列表为空时懒刷新，有过数据就再也刷不到新歌单）。 */
async function refreshGroupPage(): Promise<void> {
  const gv = groupView.value
  if (!gv) return
  const my = ++groupSeq
  groupLoading.value = true
  listNotice.value = ''
  try {
    if (gv.source === 'qq') {
      await refreshQqPlaylists()
    } else {
      await refreshNePlaylists()
      if (my === groupSeq && nePlaylistError.value) listNotice.value = nePlaylistError.value
    }
  } catch (e) {
    if (my === groupSeq) listNotice.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (my === groupSeq) groupLoading.value = false
  }
}

// ---------- 次级导航动作 ----------
/** 我喜欢的音乐（QQ：dirid=201；网易云：specialType=5 歌单；缓存秒开 + 后台 diff 更新） */
async function openLiked(source: 'qq' | 'netease', force = false): Promise<void> {
  if (source === 'qq') {
    await openSongsView({
      key: 'qq:liked',
      title: '我喜欢的音乐',
      source: 'qq',
      back: null,
      force,
      emptyNotice: '「我喜欢的音乐」加载失败（可能需要重新扫码登录）',
      fetchFirst: async () => {
        const r: any = await api.invoke('qq:dissTracks', { dirid: 201, songBegin: 0 })
        if (!r?.tracks?.length) return null
        return {
          tracks: r.tracks,
          total: r.total,
          cursor: qqPageCursor(r, { dirid: 201 }, r.tracks.length),
          album: buildPlaylistBundle('qq', 'qq:liked', '我喜欢的音乐', r.total ?? r.tracks.length),
        }
      },
      reload: () => openLiked('qq', true),
    })
    return
  }
  // 网易云：歌单缓存可能为空（刚登录/刷新失败），先尝试刷新一次
  let liked = nePlaylists.value.find((p) => p.liked)
  if (!liked) {
    await refreshNePlaylists()
    liked = nePlaylists.value.find((p) => p.liked)
  }
  if (!liked) {
    enterSongsLoading('我喜欢的音乐', 'netease')
    // 优先回显权威判据（会话失效）与真实失败原因；
    // 仅当确实已登录且接口正常返回、却仍无 specialType=5 时才提示「未找到」
    listNotice.value = nePlaylistError.value
      || (neSessionExpired.value
        ? '网易云登录已失效（cookie 过期），请点左下角「退出」后重新登录'
        : '未找到「我喜欢的音乐」歌单（账号下不存在该歌单，或网易云接口未返回 specialType=5）')
    listLoading.value = false
    return
  }
  await openNePlaylist(liked.id, '我喜欢的音乐', force)
}

/** 网易云歌单分页首屏（trackIds → song/detail 分批；缓存秒开 + 后台 diff 更新） */
async function openNePlaylist(
  id: number,
  title: string,
  force = false,
  fromGroup?: { source: 'qq' | 'netease'; group: 'created' | 'fav' } | null,
): Promise<void> {
  const back: SongsBack | null = fromGroup ? { kind: 'group', source: fromGroup.source, group: fromGroup.group } : null
  await openSongsView({
    key: `ne:pl:${id}`,
    title,
    source: 'netease',
    back,
    force,
    emptyNotice: '歌单为空或加载失败',
    fetchFirst: async () => {
      const r: any = await api.invoke('ne:playlistPage', { id: String(id), offset: 0, limit: 200 })
      if (!r?.tracks?.length) return null
      const cursor: LoadCursor | undefined = r.more
        ? { kind: 'ne-playlist', id: String(id), offset: typeof r.nextOffset === 'number' ? r.nextOffset : r.tracks.length }
        : undefined
      return {
        tracks: r.tracks, total: r.total, cursor,
        album: buildPlaylistBundle('netease', `ne:pl:${id}`, title, r.total ?? r.tracks.length),
      }
    },
    reload: () => openNePlaylist(id, title, true, fromGroup ?? null),
  })
}

/** 歌单列表页（自建/收藏）：每次进入都重拉，新建/收藏的歌单立刻可见 */
async function openGroup(source: 'qq' | 'netease', group: 'created' | 'fav'): Promise<void> {
  loadSeq++
  store.resetList()
  store.setPageContext(null)
  dailyView.value = null
  songsView.value = null
  albumsView.value = null
  songsBack.value = null
  songsReload = null
  groupView.value = { source, group }
  listNotice.value = ''
  scrollTop()
  await refreshGroupPage()
}

/** 打开具体歌单 → 歌曲列表视图（缓存秒开 + 后台 diff 更新；返回回到歌单列表） */
async function openPlaylist(source: 'qq' | 'netease', id: string | number, title: string, force = false): Promise<void> {
  if (source === 'netease') {
    await openNePlaylist(Number(id), title, force, groupView.value)
    return
  }
  const fromGroup = groupView.value
  const back: SongsBack | null = fromGroup ? { kind: 'group', source: fromGroup.source, group: fromGroup.group } : null
  await openSongsView({
    key: `qq:diss:${id}`,
    title,
    source: 'qq',
    back,
    force,
    emptyNotice: '歌单为空或加载失败（部分歌单需要登录可见）',
    fetchFirst: async () => {
      const r: any = await api.invoke('qq:dissTracks', { disstid: Number(id), songBegin: 0 })
      if (!r?.tracks?.length) return null
      return {
        tracks: r.tracks,
        total: r.total,
        cursor: qqPageCursor(r, { disstid: Number(id) }, r.tracks.length),
        album: buildPlaylistBundle('qq', `qq:diss:${id}`, title, r.total ?? r.tracks.length),
      }
    },
    reload: () => openPlaylist(source, id, title, true),
  })
}

// ---------- 日推 ----------
/** 日推总览：卡片带封面/数量/今日是否已生成；每次进入都重拉，避免停在昨天的卡片上 */
async function openDaily(source: 'qq' | 'netease'): Promise<void> {
  loadSeq++
  tab.value = source
  store.resetList()
  store.setPageContext(null)
  groupView.value = null
  songsView.value = null
  albumsView.value = null
  listNotice.value = ''
  songsBack.value = null
  songsReload = null
  dailyView.value = { source }
  dailyCardsError.value = ''
  scrollTop()
  const my = ++dailySeq
  dailyCardsLoading.value = true
  try {
    const cards = await api.invoke<DailyCard[]>(source === 'qq' ? 'qq:dailyCards' : 'ne:dailyCards')
    if (my !== dailySeq) return
    dailyCards.value = { ...dailyCards.value, [source]: cards ?? [] }
  } catch (e) {
    if (my !== dailySeq) return
    dailyCardsError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (my === dailySeq) dailyCardsLoading.value = false
  }
}

/** 点开一张日推卡：每次都从主进程取当天列表（不走 songsCache），整批下载用返回的 playlist bundle */
async function openDailyEntry(card: DailyCard): Promise<void> {
  await openSongsView({
    key: `daily:${card.source}:${card.mode}`,
    title: card.title,
    source: card.source,
    back: { kind: 'daily', source: card.source },
    cache: false,
    emptyNotice: `${card.title}加载失败（可能需要重新登录，或今日尚未生成）`,
    fetchFirst: async () => {
      const r: any = await api.invoke(card.source === 'qq' ? 'qq:dailyRec' : 'ne:dailyRec', card.mode)
      if (!r?.tracks?.length) return null
      return { tracks: r.tracks, total: r.tracks.length, album: r.bundle }
    },
    reload: () => openDailyEntry(card),
  })
}

/** 歌单列表页展示数据（按分组过滤） */
const groupList = computed<Array<{ id: string; name: string; cover: string; trackCount: number }>>(() => {
  if (!groupView.value) return []
  const { source, group } = groupView.value
  if (source === 'qq') {
    return (group === 'created' ? qqCreated.value : qqFav.value).map((p) => ({ ...p }))
  }
  const list = nePlaylists.value.filter((p) => {
    if (p.liked) return false
    return group === 'created' ? p.creatorUid === neUid.value : !!p.subscribed
  })
  return list.map((p) => ({ id: String(p.id), name: p.name, cover: p.cover || '', trackCount: p.trackCount }))
})

/** 歌单列表页空态文案：QQ 收藏分三种——扫码仍无（腾讯没给字段，上报日志）、
 * 手动导入（本就没有，退出重扫）、有 euin 仍空（账号确实没收藏） */
const favHint = computed(() => {
  if (groupView.value?.source === 'qq' && groupView.value?.group === 'fav' && !qqHasEncUin.value) {
    if (qqLoginMethod.value === 'qr') {
      return `扫码登录成功但腾讯未返回 EncryptUin，收藏歌单拉不到。请把诊断日志发给开发者：${diagLogPath.value || '用户数据目录 qq-login-diag.log'}`
    }
    return '收藏歌单需要扫码登录后显示（手动导入的 Cookie 缺少 EncryptUin：请退出 QQ 登录后重新扫码）'
  }
  return '暂无内容'
})

/** 内容区滚动监听：接近底部时自动加载下一页（用户要求：翻动动态加载）。
 * 歌曲页按歌曲游标续拉；QQ 收藏歌单页按 offset 续拉，其余页面不动。 */
function onContentScroll(e: Event): void {
  const el = e.target as HTMLElement
  if (!el) return
  if (el.scrollTop + el.clientHeight < el.scrollHeight - 200) return
  if (songsView.value?.cursor) void loadMoreSongs()
  else if (groupView.value?.source === 'qq' && groupView.value.group === 'fav') void loadMoreFav()
}

// ---------- 下载 ----------
/** 「下载整张」按钮文案：本页没翻完时把两个数都写出来——按钮不该假装自己就是整张。
 *  （完成度按专辑真实曲目数判，见 AlbumBundle.discTotals，残缺批次不会生成 cue，文案不许给反承诺） */
const albumButtonLabel = computed(() => {
  const a = songsView.value?.album
  if (!a) return '下载整张'
  const loaded = store.tracks.length
  if (a.kind === 'playlist') {
    return loaded < a.totalTracks
      ? `下载全部（已加载 ${loaded} / ${a.totalTracks} 首）`
      : `下载全部（${loaded} 首）`
  }
  return loaded < a.totalTracks
    ? `下载整张（已加载 ${loaded} / ${a.totalTracks} 首）`
    : `下载整张（${loaded} 首）`
})

/** 「下载整张 / 下载全部」按钮的悬停说明：
 *  专辑说清会不会有 cue，日推/歌单说清落到哪个同名文件夹。 */
const albumButtonTitle = computed(() => {
  const a = songsView.value?.album
  if (!a) return ''
  if (a.kind === 'playlist') {
    const loaded = store.tracks.length
    return loaded < a.totalTracks
      ? `下载本页已加载的 ${loaded} 首到「${a.dirName || a.name}」文件夹（歌单共 ${a.totalTracks} 首；忽略当前勾选）`
      : `下载全部 ${loaded} 首到「${a.dirName || a.name}」文件夹（忽略当前勾选）`
  }
  return `下载该专辑${a.totalTracks} 首到专辑子目录（忽略当前勾选；档位/路径在下载卡片里选）`
})

/** 当前页面的集合上下文：只用来给「新建歌单」生成默认名；NeteaseTab 的内联页会写 store.pageContext。 */
function currentContext(): DownloadCardRequest['context'] {
  if (store.pageContext) return store.pageContext
  const a = songsView.value?.album
  if (a) {
    if (a.kind === 'playlist') return { kind: a.numberTracks ? 'playlist' : 'daily', name: a.name, dirName: a.dirName }
    return { kind: 'album', name: a.name }
  }
  return { kind: 'manual', name: '' }
}

/** 整张/全部：忽略勾选，把本页已加载的全部曲目连同批次上下文交给下载卡片；
 *  残缺批次的「这批不会有 cue」说明放进卡片警告区，不再弹第二个 window.confirm。 */
function enqueueWholeAlbum(album: UiAlbumBundle, tracks: UiTrack[]): void {
  if (!tracks.length) return
  const payloadTracks = album.numberTracks ? withPlaylistPositions(tracks, tracks) : tracks
  card.open({
    source: album.source,
    tracks: payloadTracks,
    album,
    context: album.kind === 'playlist'
      ? { kind: album.numberTracks ? 'playlist' : 'daily', name: album.name, dirName: album.dirName }
      : { kind: 'album', name: album.name },
    whole: true,
    partial: tracks.length < album.totalTracks
      ? { loaded: tracks.length, total: album.totalTracks, message: albumPartialConfirm(album, tracks.length) }
      : undefined,
  })
}

/** 勾选下载：把选中的歌（普通歌单页带歌单批次/编号）交给下载卡片，确认后再入队 */
function downloadSelected(): void {
  if (selectedCount.value === 0) return
  const selected = store.tracks.filter((t) => store.selectedIds.has(t.id))
  if (!selected.length) return
  const viewAlbum = songsView.value?.album
  const bundle = viewAlbum?.kind === 'playlist' && viewAlbum.numberTracks ? viewAlbum : undefined
  const tracks = bundle?.numberTracks ? withPlaylistPositions(selected, store.tracks) : selected
  card.open({ source: ctxSource.value, tracks, album: bundle, context: currentContext(), whole: false })
}

function onCardEnqueued(payload: { notice: string }): void {
  store.clear()
  store.setNotice(payload.notice)
  dlCardCollapsed.value = false
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = window.setTimeout(() => store.setNotice(''), 6000)
}

// QQ 登录态统一入口：LoginButton 主动上报与主进程 qq:authChanged（定时探活/重新登录/退出）
// 都走这里。只在「已登录 → 未登录」翻转时清歌单、只在「未登录 → 已登录」时刷新，避免同一状态
// 被两个来源各应用一遍时重复打网络请求。
function applyQqAuth(s: { loggedIn: boolean; uin?: string; hasEncUin?: boolean; loginMethod?: string; sessionExpired?: boolean; diagLog?: string }): void {
  const wasLoggedIn = store.loggedIn
  const prevUin = store.uin
  const wasExpired = qqSessionExpired.value
  store.setLogin(s.loggedIn, s.uin ?? '')
  qqHasEncUin.value = !!s.hasEncUin
  qqLoginMethod.value = s.loginMethod ?? ''
  qqSessionExpired.value = !!s.sessionExpired
  if (s.diagLog) diagLogPath.value = s.diagLog
  // 首次登录 / 换号 / 过期后重新登录：歌单要按新凭证重取；同一状态的重复上报不重复打网络
  if (s.loggedIn && (!wasLoggedIn || s.uin !== prevUin || (wasExpired && !s.sessionExpired))) {
    void refreshQqPlaylists().catch(() => {})
  }
  if (!s.loggedIn && wasLoggedIn) {
    qqCreated.value = []
    qqFav.value = []
    qqFavMore.value = false
    qqFavNextOffset.value = 0
    qqFavLoading.value = false
    clearSongsCache('qq')
    if (songsView.value?.source === 'qq' || groupView.value?.source === 'qq') {
      groupView.value = null
      songsView.value = null
    }
  }
}

function onQqLoginChanged(s: Parameters<typeof applyQqAuth>[0]): void {
  applyQqAuth(s)
}

/** 网易云登录/退出（侧栏入口；扫码开窗，关闭后靠 ne:authChanged 回调刷新） */
async function neLogin(): Promise<void> {
  await api.invoke('ne:auth:open')
}

async function neLogout(): Promise<void> {
  await api.invoke('ne:auth:clear')
  store.setNeLogin(false)
  nePlaylists.value = []
  nePlaylistError.value = ''
  neSessionExpired.value = false
  neNickname.value = ''
  neUid.value = 0
  clearSongsCache('netease')
  if (songsView.value?.source === 'netease' || groupView.value?.source === 'netease') {
    groupView.value = null
    songsView.value = null
  }
}

function onNeAuthChanged(): void {
  void api.invoke('ne:auth:status').then((s: any) => {
    const ok = !!s?.loggedIn
    store.setNeLogin(ok)
    neSessionExpired.value = !!s?.sessionExpired
    if (ok) void refreshNePlaylists()
    else {
      nePlaylists.value = []
      nePlaylistError.value = ''
      neNickname.value = ''
      neUid.value = 0
      clearSongsCache('netease')
      if (songsView.value?.source === 'netease' || groupView.value?.source === 'netease') {
        groupView.value = null
        songsView.value = null
      }
    }
  })
}

// ---------- 启动 ----------
onMounted(() => {
  void api.invoke('auth:status').then((s: any) => {
    applyQqAuth({
      loggedIn: !!s?.loggedIn,
      uin: s?.uin ?? '',
      hasEncUin: !!s?.hasEncUin,
      loginMethod: s?.loginMethod ?? '',
      sessionExpired: !!s?.sessionExpired,
      diagLog: typeof s?.diagLog === 'string' ? s.diagLog : undefined,
    })
  })
  void api.invoke('ne:auth:status').then((s: any) => {
    store.setNeLogin(!!s?.loggedIn)
    neSessionExpired.value = !!s?.sessionExpired
    if (s?.loggedIn) void refreshNePlaylists()
  })
  void api.invoke('settings:get').then((s: any) => {
    if (s?.quality) store.setQuality(s.quality)
    if (s?.lyricMode) store.setLyricMode(s.lyricMode)
    if (s?.downloadDir) store.setDownloadDir(s.downloadDir)
  })
  void api.invoke('app:paths').then((p: any) => {
    if (p?.defaultDownloadDir) store.setDefaultDownloadDir(p.defaultDownloadDir)
  }).catch(() => {})
  void api.invoke('dl:history').then((r: any) => {
    if (Array.isArray(r)) store.hydrateHistory(r)
  }).catch(() => {})
  api.on('dl:queued', store.onQueueEvent)
  api.on('dl:jobStart', store.onQueueEvent)
  api.on('dl:progress', store.onQueueEvent)
  api.on('dl:done', store.onQueueEvent)
  api.on('dl:cancelled', store.onQueueEvent)
  api.on('dl:failed', store.onQueueEvent)
  // 主进程在登录过期时暂停 QQ 来源（在途回队、排队不动），恢复登录后自动继续
  api.on('dl:paused', (p: any) => {
    if (p?.source === 'qq') store.setQqPaused(typeof p?.reason === 'string' && p.reason ? p.reason : 'QQ 登录已过期，QQ 下载已暂停；重新登录后自动继续')
  })
  api.on('dl:resumed', (p: any) => {
    if (p?.source === 'qq') store.setQqPaused('')
  })
  // 主动探活/重新登录/退出登录都会广播：左下角「登录已过期」不必等下一次下载失败才更新
  api.on('qq:authChanged', (s: any) => applyQqAuth({
    loggedIn: !!s?.loggedIn,
    uin: s?.uin ?? '',
    hasEncUin: !!s?.hasEncUin,
    loginMethod: s?.loginMethod ?? '',
    sessionExpired: !!s?.sessionExpired,
    diagLog: typeof s?.diagLog === 'string' ? s.diagLog : undefined,
  }))
  api.on('ne:authChanged', () => onNeAuthChanged())
})

/** 侧栏唯一高亮键：任何时刻只可能亮一个；子项亮时父项不亮。 */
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
</script>

<template>
  <div class="app">
    <aside class="sidebar">
      <h1>音乐下载器</h1>
      <nav>
        <button :class="{ active: activeNav === 'qq' }" @click="goTab('qq')">QQ 音乐</button>
        <template v-if="store.loggedIn">
          <button class="sub" :class="{ active: activeNav === 'qq:liked' }" @click="openLiked('qq')">· 我喜欢的音乐</button>
          <button class="sub" :class="{ active: activeNav === 'qq:created' }" @click="openGroup('qq', 'created')">· 自建歌单</button>
          <button class="sub" :class="{ active: activeNav === 'qq:fav' }" @click="openGroup('qq', 'fav')">· 收藏的歌单</button>
          <button class="sub" :class="{ active: activeNav === 'qq:daily' }" @click="openDaily('qq')">· 日推</button>
        </template>
        <button :class="{ active: activeNav === 'netease' }" @click="goTab('netease')">网易云</button>
        <template v-if="store.neLoggedIn">
          <button class="sub" :class="{ active: activeNav === 'netease:liked' }" @click="openLiked('netease')">· 我喜欢的音乐</button>
          <button class="sub" :class="{ active: activeNav === 'netease:created' }" @click="openGroup('netease', 'created')">· 自建歌单</button>
          <button class="sub" :class="{ active: activeNav === 'netease:fav' }" @click="openGroup('netease', 'fav')">· 收藏的歌单</button>
          <button class="sub" :class="{ active: activeNav === 'netease:daily' }" @click="openDaily('netease')">· 日推</button>
        </template>
        <button :class="{ active: activeNav === 'download' }" @click="goTab('download')">我的下载</button>
        <button :class="{ active: activeNav === 'decrypt' }" @click="goTab('decrypt')">解密</button>
        <button :class="{ active: activeNav === 'settings' }" @click="goTab('settings')">设置</button>
      </nav>
      <!-- 侧栏下载卡：导航下方空白区（有排队/进行中任务时常驻，可收起） -->
      <DownloadFloatCard
        :jobs="activeJobs"
        :collapsed="dlCardCollapsed"
        :paused-reason="store.qqPausedReason"
        @toggle="dlCardCollapsed = !dlCardCollapsed"
        @open="goTab('download')"
        @cancel="(id: string) => api.invoke('dl:cancel', { jobId: id })"
      />
      <div class="sidebar-foot">
        <LoginButton
          :logged-in="store.loggedIn"
          :uin="store.uin"
          :session-expired="qqSessionExpired"
          @changed="onQqLoginChanged"
        />
        <div class="ne-auth">
          <button v-if="!store.neLoggedIn" class="login-btn ne" @click="neLogin">登录网易云</button>
          <div v-else class="login-row">
            <span class="acct-src">网易云</span>
            <span class="acct-info" :class="{ expired: neSessionExpired }">{{
              neSessionExpired ? '登录已失效' : '已登录'
            }}</span>
            <button class="link-btn" @click="neLogout">退出</button>
          </div>
        </div>
      </div>
    </aside>
    <main ref="contentEl" class="content" @scroll.passive="onContentScroll">
      <!-- 日推总览页（QQ 4 张 / 网易云 3 张；点开歌曲页时让位给 songsView） -->
      <section v-if="dailyView && !songsView" class="daily-page">
        <h2>{{ dailyView.source === 'qq' ? 'QQ 音乐' : '网易云' }} · 日推</h2>
        <p class="daily-hint">每日自动更新。点卡片查看当天歌曲；勾选单下保持平铺，整批下载落到同名文件夹。</p>
        <p v-if="dailyCardsLoading" class="loading">正在获取今日日推…<span class="spinner"></span></p>
        <p v-if="dailyCardsError" class="notice">{{ dailyCardsError }}</p>
        <div v-if="shownDailyCards.length" class="daily-grid">
          <div
            v-for="c in shownDailyCards"
            :key="c.mode"
            class="daily-card"
            :class="{ disabled: !!c.error }"
            @click="!c.error && openDailyEntry(c)"
          >
            <div class="daily-cover" :style="c.cover ? { backgroundImage: `url(${c.cover})` } : {}">
              <span v-if="c.count" class="daily-count">{{ c.count }} 首</span>
            </div>
            <div class="daily-title">{{ c.title }}</div>
            <div class="daily-desc">{{ c.desc }}</div>
            <div v-if="c.error" class="daily-error">{{ c.error }}</div>
            <div v-else class="daily-meta">每日更新<span v-if="c.updatedAt"> · {{ c.updatedAt }}</span></div>
          </div>
        </div>
        <div v-else-if="!dailyCardsLoading" class="empty">暂无日推内容</div>
      </section>
      <!-- 歌单列表页（自建/收藏） -->
      <section v-else-if="groupView" class="plist-page">
        <div class="plist-head">
          <h2>{{ groupView.source === 'qq' ? 'QQ 音乐' : '网易云' }} · {{ groupView.group === 'created' ? '自建歌单' : '收藏的歌单' }}</h2>
          <button
            class="back-btn"
            title="重新拉取歌单列表"
            :disabled="groupLoading"
            @click="refreshGroupPage()"
          >↻ 刷新</button>
          <span v-if="groupLoading" class="reval">刷新中…</span>
        </div>
        <p v-if="listNotice" class="notice">{{ listNotice }}</p>
        <div v-if="groupList.length" class="plist-grid">
          <div v-for="p in groupList" :key="p.id" class="plist-card" @click="openPlaylist(groupView.source, p.id, p.name)">
            <div class="plist-cover" :style="p.cover ? { backgroundImage: `url(${p.cover})` } : {}">{{ p.trackCount }} 首</div>
            <div class="plist-name" :title="p.name">{{ p.name }}</div>
          </div>
        </div>
        <div v-else class="empty">
          {{ groupLoading ? '加载中…' : favHint }}
        </div>
        <p v-if="groupView?.source === 'qq' && groupView.group === 'fav' && qqFavLoading" class="loading">加载中…<span class="spinner"></span></p>
      </section>
      <!-- 歌曲列表页（我喜欢的 / 歌单歌曲 / 链接导入） -->
      <section v-else-if="songsView" class="songs-page">
        <div class="songs-head">
          <button class="back-btn" @click="goBack()">‹ 返回</button>
          <h2>{{ songsView.title }}<span v-if="songsView.total" class="total">（{{ store.tracks.length }} / {{ songsView.total }}）</span><span v-if="revalState && songsView.cacheKey === revalState.key" class="reval"> · {{ revalState.text }}</span></h2>
          <button
            v-if="songsView.cacheKey"
            class="back-btn"
            title="清除缓存并重新加载"
            :disabled="listLoading || loadingMore"
            @click="reloadSongs()"
          >↻ 刷新</button>
          <!-- 整张入口只在专辑页给：trackSource 与专辑不同源时列表不是这张专辑的曲目，
               此时入队会把别处的歌写进专辑目录（勾选下载按 ctxSource 走源，不受这个约束） -->
          <button
            v-if="songsView.album && store.trackSource === songsView.album.source"
            class="back-btn"
            :disabled="!store.tracks.length"
            :title="albumButtonTitle"
            @click="enqueueWholeAlbum(songsView.album, store.tracks)"
          >{{ albumButtonLabel }}</button>
        </div>
        <!-- 首屏加载遮罩：转圈 + 明确文案（此前只有顶部一行小字，滚到底部时看不见，像卡死） -->
        <div v-if="listLoading && store.tracks.length === 0" class="loading-mask">
          <span class="spinner big"></span>
          <p>正在加载{{ songsView.title }}…（歌曲多时可能需要十几秒）</p>
        </div>
        <p v-else-if="listLoading" class="loading">加载中…<span class="spinner"></span></p>
        <p v-if="listNotice" class="notice">{{ listNotice }}</p>
        <TrackGrid
          :tracks="store.tracks"
          :selected-ids="store.selectedIds"
          :load-more="!!songsView.cursor"
          :load-more-total="songsView.total"
          :loading-more="loadingMore"
          @toggle="store.toggle"
          @load-more="loadMoreSongs"
        />
      </section>
      <!-- 功能页 -->
      <section v-else-if="tab === 'qq'">
        <SearchBar v-model="q" @search="searchTab === 'song' ? doSearch() : albumSearch()" />
        <div class="search-tabs">
          <button :class="{ active: searchTab === 'song' }" @click="switchSearchTab('song')">歌曲</button>
          <button :class="{ active: searchTab === 'album' }" @click="switchSearchTab('album')">专辑</button>
        </div>
        <p v-if="listNotice" class="notice">{{ listNotice }}</p>
        <TrackGrid
          v-if="searchTab === 'song' && store.trackSource !== 'netease'"
          :tracks="store.tracks"
          :selected-ids="store.selectedIds"
          @toggle="store.toggle"
          @select-all="store.selectAll()"
          @clear="store.clear()"
        />
        <div v-else-if="searchTab === 'song'" class="empty">当前列表是网易云搜索结果，请到「网易云」页查看 / 下载</div>
        <div v-else class="plist-grid">
          <p v-if="albumSearching" class="loading">专辑搜索中…<span class="spinner"></span></p>
          <div v-for="a in albumsView?.albums ?? []" :key="a.mid" class="plist-card" @click="openAlbum(a.mid, a.name)">
            <div class="plist-cover" :style="a.cover ? { backgroundImage: `url(${a.cover})` } : {}">{{ a.songCount }} 首</div>
            <div class="plist-name" :title="a.name">{{ a.name }}</div>
            <div class="plist-sub">{{ a.singer }}</div>
          </div>
          <div v-if="!albumsView && !albumSearching" class="empty">输入关键词后按「搜索」查找专辑</div>
        </div>
      </section>
      <section v-else-if="tab === 'netease'"><NeteaseTab @changed="onNeAuthChanged" /></section>
      <section v-else-if="tab === 'download'"><DownloadPage /></section>
      <section v-else-if="tab === 'decrypt'"><DecryptTab /></section>
      <section v-else><SettingsPanel /></section>
    </main>

    <!-- 窗口底部固定工具栏：下载按钮永远可见（不再翻列表） -->
    <footer class="toolbar">
      <button
        class="download-btn"
        :class="{ active: selectedCount > 0 }"
        :disabled="selectedCount === 0"
        @click="downloadSelected"
      >
        {{ `下载选中 (${selectedCount})` }}
      </button>
      <span class="ctx-label">{{ ctxSource === 'qq' ? 'QQ' : '网易云' }}{{ songsView ? ' · ' + songsView.title : '' }}</span>
      <button class="count-btn" :class="{ has: activeCount > 0 }" @click="goTab('download')">
        {{ activeCount > 0 ? `下载中 ${activeCount}` : `已完成 ${doneCount}` }}
      </button>
    </footer>
    <div v-if="store.lastNotice" class="global-notice">{{ store.lastNotice }}</div>
    <DownloadCard @enqueued="onCardEnqueued" />
  </div>
</template>

<style>
body { margin: 0; font-family: system-ui, 'Microsoft YaHei', sans-serif; background: #f7f8fa; color: #222; overflow: hidden; }
/* 侧栏独立于内容区滚动（2026-09-06 用户要求：侧边 tab 不随右侧内容滚动） */
.app { display: flex; height: 100vh; }
.sidebar {
  width: 190px;
  flex-shrink: 0;
  padding: 16px 12px 72px;
  background: #fff;
  border-right: 1px solid #e6e8ec;
  display: flex;
  flex-direction: column;
  gap: 16px;
  overflow-y: auto;
}
.sidebar h1 { font-size: 17px; margin: 0; padding: 0 8px; }
.sidebar nav { display: flex; flex-direction: column; gap: 4px; }
.sidebar nav button {
  padding: 9px 14px;
  font-size: 14px;
  text-align: left;
  border: none;
  border-radius: 8px;
  background: transparent;
  cursor: pointer;
  color: #444;
}
.sidebar nav button.sub { padding: 7px 14px 7px 26px; font-size: 13px; color: #666; }
.sidebar nav button:hover { background: #f0f3f5; }
.sidebar nav button.active { font-weight: 700; color: #fff; background: #31c27c; }
.sidebar-foot { margin-top: auto; display: flex; flex-direction: column; gap: 10px; }
.ne-auth { display: flex; flex-direction: column; align-items: stretch; gap: 4px; min-width: 0; }
/* 账号行（QQ/网易云同构）：平台标签定宽不换行 + 状态 + 退出，全局样式同时作用于 LoginButton 内 */
.login-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.acct-src { flex-shrink: 0; width: 46px; font-size: 12px; color: #999; white-space: nowrap; }
.acct-info { flex: 1; min-width: 0; font-size: 13px; color: #31c27c; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 会话失效：绿色「已登录」会让用户以为一切正常（正是本次 bug 的可见症状），改红色告警 */
.acct-info.expired { color: #d43c33; font-weight: 600; }
.login-btn.ne { background: #d43c33; }
.login-btn.ne:hover { background: #b73229; }
.link-btn {
  padding: 4px 10px;
  font-size: 12px;
  color: #999;
  background: transparent;
  border: none;
  border-radius: 6px;
  cursor: pointer;
  flex-shrink: 0;
}
.link-btn:hover { color: #d32f2f; background: #fdecea; }
.logged { font-size: 13px; color: #31c27c; }
.login-btn {
  padding: 6px 18px;
  font-size: 13px;
  color: #fff;
  background: #31c27c;
  border: none;
  border-radius: 6px;
  cursor: pointer;
  width: 100%;
}
.login-btn:hover { filter: brightness(0.93); }
.songs-head { display: flex; align-items: center; gap: 10px; }
.songs-head h2 { font-size: 17px; margin: 0; }
.plist-head { display: flex; align-items: center; gap: 10px; }
.back-btn {
  padding: 4px 12px;
  font-size: 13px;
  color: #666;
  background: #fff;
  border: 1px solid #d0d0d0;
  border-radius: 6px;
  cursor: pointer;
  flex-shrink: 0;
}
.back-btn:hover { border-color: #31c27c; color: #31c27c; }
.back-btn:disabled { opacity: 0.55; cursor: default; border-color: #d0d0d0; color: #666; }
.loading-mask {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  padding: 70px 0;
  color: #31c27c;
  font-size: 14px;
}
.loading-mask p { margin: 0; }
.content { flex: 1; min-width: 0; overflow-y: auto; padding: 20px 24px 76px; }
.notice { color: #d9930e; font-size: 13px; }
.loading { color: #31c27c; font-size: 13px; display: flex; align-items: center; gap: 8px; }
.spinner {
  width: 14px; height: 14px;
  border: 2px solid #cfe9dc;
  border-top-color: #31c27c;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
  display: inline-block;
}
.spinner.big { width: 30px; height: 30px; border-width: 3px; }
@keyframes spin { to { transform: rotate(360deg); } }
.empty { color: #888; font-size: 13px; padding: 24px 0; }
.plist-page, .songs-page { display: flex; flex-direction: column; gap: 12px; }
.plist-page h2, .songs-page h2 { font-size: 17px; margin: 0; }
.daily-page { display: flex; flex-direction: column; gap: 12px; }
.daily-page h2 { font-size: 17px; margin: 0; }
.daily-hint { margin: 0; color: #888; font-size: 13px; }
.daily-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 16px; }
.daily-card {
  background: #fff;
  border: 1px solid #e6e8ec;
  border-radius: 10px;
  overflow: hidden;
  cursor: pointer;
  transition: box-shadow 0.15s, transform 0.15s;
}
.daily-card:hover { box-shadow: 0 4px 16px rgba(0, 0, 0, 0.08); transform: translateY(-1px); }
.daily-card.disabled { cursor: default; opacity: 0.72; }
.daily-cover {
  height: 140px;
  background: #e8edf0 url('data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 24 24" fill="%23b9c6cc"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>') no-repeat center;
  background-size: cover, 36px;
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  padding: 8px;
}
.daily-count { background: rgba(0, 0, 0, 0.55); color: #fff; font-size: 12px; padding: 2px 8px; border-radius: 10px; }
.daily-title { font-size: 15px; font-weight: 600; margin: 10px 12px 4px; }
.daily-desc { font-size: 12px; color: #888; margin: 0 12px 8px; min-height: 32px; }
.daily-meta { font-size: 11px; color: #31c27c; margin: 0 12px 12px; }
.daily-error { font-size: 11px; color: #d33; margin: 0 12px 12px; word-break: break-all; }
.plist-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 14px; }
.plist-card { cursor: pointer; }
.plist-cover {
  height: 130px;
  border-radius: 8px;
  background: #e8edf0 url('data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 24 24" fill="%23b9c6cc"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>') no-repeat center;
  background-size: cover, 36px;
  display: flex; align-items: flex-end; justify-content: flex-end;
  color: #fff; font-size: 12px; padding: 6px 8px;
}
.plist-name { font-size: 13px; margin-top: 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.plist-sub { font-size: 12px; color: #888; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.total { font-size: 12px; color: #999; font-weight: 400; margin-left: 8px; }
.reval { font-size: 12px; color: #31c27c; font-weight: 400; margin-left: 4px; }
.search-tabs { display: flex; gap: 6px; margin: 10px 0 4px; }
.search-tabs button {
  padding: 5px 18px;
  font-size: 13px;
  border: 1px solid #d0d0d0;
  border-radius: 16px;
  background: #fff;
  color: #666;
  cursor: pointer;
}
.search-tabs button.active { background: #31c27c; color: #fff; border-color: #31c27c; font-weight: 600; }

/* 窗口底部固定工具栏（fixed 于视口底部，翻列表始终可见） */
.toolbar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  height: 56px;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 24px;
  background: #ffffff;
  border-top: 1px solid #e6e8ec;
  box-shadow: 0 -2px 10px rgba(0, 0, 0, 0.05);
  z-index: 20;
}
.download-btn {
  padding: 9px 26px;
  font-size: 14px;
  font-weight: 700;
  border: none;
  border-radius: 8px;
  background: #c8d2cc;
  color: #fff;
  cursor: pointer;
  transition: background 0.15s, transform 0.05s;
}
.download-btn.active { background: #31c27c; }
.download-btn:hover:not(:disabled) { filter: brightness(1.08); }
.download-btn:active:not(:disabled) { transform: translateY(1px); filter: brightness(0.94); }
.download-btn:disabled { cursor: not-allowed; }
.global-notice {
  position: fixed;
  left: 50%;
  bottom: 64px;
  transform: translateX(-50%);
  background: #31c27c;
  color: #fff;
  padding: 8px 16px;
  border-radius: 18px;
  font-size: 13px;
  z-index: 40;
  box-shadow: 0 4px 14px rgba(0, 0, 0, .18);
}
.ctx-label { font-size: 12px; color: #999; }
.count-btn {
  margin-left: auto;
  padding: 6px 14px;
  font-size: 13px;
  border: 1px solid #d0d0d0;
  border-radius: 8px;
  background: #fff;
  color: #666;
  cursor: pointer;
}
.count-btn.has { color: #31c27c; border-color: #31c27c; font-weight: 600; }
.count-btn:hover { border-color: #31c27c; color: #31c27c; }
</style>