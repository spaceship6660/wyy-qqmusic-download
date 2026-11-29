import { defineStore } from 'pinia'
// 档位并集不再在渲染侧另写一份字面量：UI 侧只留 qualityOptions 一处声明，这里取别名。
// 与主进程 Quality 的同集关系由 tests/renderer-store.test.ts 的类型断言把守（那边同时导入两侧，
// 走 tsc -p tsconfig.json；渲染侧 tsconfig.web 不含 node 类型，直接 import 主进程模块会 TS2591）。
import type { Quality } from '../qualityOptions'
import type { DownloadContext } from './downloadCard'

export interface UiTrack {
  id: string; name: string; artist: string; album: string; cover: string
  mediaMid?: string; duration?: number; vip?: boolean; vipQuality?: boolean
  // 专辑内序号与碟号：仅专辑来源填充。入队时 tracks 原样回传主进程，这里少声明一个字段整张专辑
  // 就会落盘成 N 个 '01 曲名' 互相撞名。字段集与主进程 TrackDTO 的同集关系由 renderer-store 测试把守。
  trackNo?: number; disc?: number
}
export type UiQuality = Quality
export type UiLyricMode = 'both' | 'embed' | 'lrc' | 'none'

/** 专辑批次元数据：渲染侧只持有、整张下载时原样回传 dl:enqueue。
 *  与主进程 AlbumBundle 同形手抄（同 UiTrack 不 import TrackDTO 的理由：渲染工程不含 node 类型，
 *  import 主进程模块会顺着 albumBundle → fsUtils 的 node:path/node:fs 报 TS2307/TS2591），
 *  两侧同集由 tests/renderer-store.test.ts 的 Exactly 断言把守。
 *  字段必须保持纯数据：混进 Set/Map/类实例会让主进程 IPC 出口的 JSON 净化把整包静默变成 undefined。 */
export interface UiAlbumBundle {
  source: 'qq' | 'netease'
  /** album=普通专辑（缺省）；playlist=日推/歌单批次：不写 cover/cue/TRCK/TPOS */
  kind?: 'album' | 'playlist'
  /** playlist 批次里只有普通歌单为 true：文件名带歌单内位置序号（日推仍只留曲名） */
  numberTracks?: boolean
  /** playlist 批次的固定目录名（Q音26-10-31日推30首） */
  dirName?: string
  id: string
  name: string
  artist: string
  date: string
  company: string
  coverUrl: string
  totalTracks: number
  discs: number[]
  /** 碟号 → 这张专辑该碟的真实曲目数（cue 完成度判据在主进程按它算，见 AlbumBundle.discTotals）。
   *  渲染侧不读它，但必须原样带回去：漏这一个字段主进程就拿入队曲目数当期望数，
   *  懒加载页只下了前两首也会写出「整张」cue。 */
  discTotals: Record<number, number>
}

export interface UiQueueJob {
  id: string; source: string; state: string; progress: number
  name: string; artist: string; error?: string; downgraded?: boolean; anonFallback?: boolean; outputPath?: string
  /** 主进程实际落档（降级文案回显）；string 而非 UiQuality——IPC 快照不经类型检查 */
  finalQuality?: string
  stateAt?: number
  playlistNote?: string
  playlistWarning?: string
  /** 从历史文件读回的记录：重启后没有 jobSpecs，重试按钮要隐藏 */
  stale?: boolean
}

/** 主进程 download-history.json 的形状（track 是对象，不是 UiQueueJob 的顶层 name/artist） */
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

/** 「下载整张」的确认文案（QQ 歌曲页与网易云内联页共用一处措辞，见 App.vue / NeteaseTab.vue：
 *  两处各写一遍会漂成两个承诺，而这句话是给用户的契约）。
 *  只在**本页已加载曲目少于整张**时用。必须与主进程的判据一致（AlbumBundle.discTotals）：
 *  残缺批次不产出 album.cue（不是「产出一份只指前几首的 cue」），程序也不会替用户去取没加载的曲目，
 *  补齐的唯一路子是加载完剩余曲目后再点一次。0.7.0 计划稿里那句「.cue 要等整张下齐才生成」
 *  说的像是「稍等就有」，实际是「这批永远没有」——照旧写会把人留在原地等一个不会出现的文件。
 *  用 \n 分行：Electron 的 window.confirm 按纯文本渲染，糊成一长句读不完。 */
export function albumPartialConfirm(album: UiAlbumBundle, loaded: number): string {
  const total = album.totalTracks
  if (album.kind === 'playlist') {
    const dir = album.dirName || album.name
    return [
      `《${album.name}》共 ${total} 首，本页当前只加载了 ${loaded} 首（长歌单是滚动懒加载的，没加载的曲目这里不会替你去取）。`,
      `现在下载只会下这 ${loaded} 首到「${dir}」文件夹。`,
      `要下载全部：把本页滚到底加载完剩余曲目，再点一次「下载全部」。要继续吗？`,
    ].join('\n')
  }
  return [
    `《${album.name}》共 ${total} 首，本页当前只加载了 ${loaded} 首（专辑页是滚动懒加载的，没加载的曲目这里不会替你去取）。`,
    `现在下载只会下这 ${loaded} 首：音频与 cover.jpg 照常落进专辑目录，但 album.cue 不会生成。`,
    `cue 要整张 ${total} 首全部下齐才写——只指着 ${loaded} 首的 cue 会让播放器把这张专辑呈现成 ${loaded} 首。`,
    `要拿到 cue：把本页滚到底加载完剩余曲目，再点一次「下载整张」（本页全部已加载曲目会一起重新入队，已下过的会再多落一份）。`,
    '要继续吗？',
  ].join('\n')
}

/** 入队后的回显：整张与残缺两种说法必须不同——残缺那句不写明「这批没有 cue」，
 *  用户就会在专辑目录里找一个根本不会出现的文件。 */
export function albumEnqueuedNotice(album: UiAlbumBundle, loaded: number): string {
  if (album.kind === 'playlist') {
    const dir = album.dirName || album.name
    return `已把《${dir}》${loaded} 首加入下载队列（保存到同名文件夹）`
  }
  return loaded < album.totalTracks
    ? `已加入 ${loaded} 首（《${album.name}》共 ${album.totalTracks} 首）：这一批不会有 album.cue，加载完剩余曲目后再点一次「下载整张」补齐`
    : `已把整张《${album.name}》${loaded} 首加入下载队列（每碟全部落盘后自动生成本碟 album.cue）`
}

export const useDownloadStore = defineStore('download', {
  state: () => ({
    tracks: [] as UiTrack[],
    /** 当前 tracks 的来源（QQ/网易云内联列表互斥显示，防止拿错源下载） */
    trackSource: '' as '' | 'qq' | 'netease',
    selectedIds: new Set<string>(),
    /** Shift 连选锚点：最后一次普通点击的曲目 id。Shift+点击时按 tracks 顺序（= 卡片从左到右、
     *  从上到下的视觉顺序）选中锚点到目标之间的全部曲目；换列表/全选/清空时重置。 */
    selectedAnchor: '' as string,
    /** 网易云页选中（与 QQ 页分离；底部固定工具栏共用） */
    neSelectedIds: new Set<string>(),
    quality: '320' as UiQuality,
    lyricMode: 'both' as UiLyricMode,
    queue: [] as UiQueueJob[],
    loggedIn: false,
    uin: '',
    neLoggedIn: false,
    /** QQ 下载暂停原因（登录过期/退出登录时主进程会暂停 QQ 来源；空=未暂停） */
    qqPausedReason: '' as string,
    downloadDir: '',
    defaultDownloadDir: '',
    lastNotice: '',
    pageContext: null as DownloadContext | null,
  }),
  getters: {
    /** 下载页统一顺序：下载中 → 排队中 → 已结束；组内按最近状态变化时间倒序。
     *  进度刷新不改 stateAt，所以行不会随百分比来回跳。 */
    orderedQueue: (state) => {
      const rank = (s: string): number => (s === 'running' ? 0 : s === 'queued' ? 1 : 2)
      return [...state.queue].sort((a, b) => rank(a.state) - rank(b.state) || (b.stateAt ?? 0) - (a.stateAt ?? 0))
    },
  },
  actions: {
    setTracks(t: UiTrack[], source?: 'qq' | 'netease') {
      this.tracks = t
      this.selectedIds = new Set()
      this.selectedAnchor = ''
      if (source) this.trackSource = source
    },
    /** 懒加载：追加下一批歌曲（保留现有选中） */
    appendTracks(t: UiTrack[]) { this.tracks = [...this.tracks, ...t] },
    /** shift=true 且存在锚点：区间连选（只加不减，锚点不动，便于连续 Shift 点击调整尾端）；
     *  否则按普通点击切换，并把锚点移到该曲。 */
    toggle(id: string, shift = false) {
      if (shift && this.selectedAnchor) {
        const from = this.tracks.findIndex((t) => t.id === this.selectedAnchor)
        const to = this.tracks.findIndex((t) => t.id === id)
        if (from >= 0 && to >= 0) {
          const lo = Math.min(from, to)
          const hi = Math.max(from, to)
          for (let i = lo; i <= hi; i++) this.selectedIds.add(this.tracks[i].id)
          return
        }
      }
      if (this.selectedIds.has(id)) this.selectedIds.delete(id)
      else this.selectedIds.add(id)
      this.selectedAnchor = id
    },
    selectAll() {
      this.selectedIds = new Set(this.tracks.map((t) => t.id))
      this.selectedAnchor = ''
    },
    clear() {
      this.selectedIds = new Set()
      this.selectedAnchor = ''
    },
    neToggle(id: string) {
      if (this.neSelectedIds.has(id)) this.neSelectedIds.delete(id)
      else this.neSelectedIds.add(id)
    },
    neSelectAll(tracks: { id: string }[]) { this.neSelectedIds = new Set(tracks.map((t) => t.id)) },
    neClear() { this.neSelectedIds = new Set() },
    setQuality(q: UiQuality) { this.quality = q },
    setLyricMode(m: UiLyricMode) { this.lyricMode = m },
    setLogin(ok: boolean, uin: string) { this.loggedIn = ok; this.uin = uin },
    setNeLogin(ok: boolean) { this.neLoggedIn = ok },
    setQqPaused(reason: string) { this.qqPausedReason = reason },
    /** 队列事件镜像：主进程推来的 job 快照 → queue 列表（upsert by id）。
     * 顺序即主进程队列顺序：重排队（重试）的任务在主进程是追加到队尾的，
     * 故 failed/done → queued 时移到队尾，而不是原地更新（否则显示顺序与实际执行顺序相反）。 */
    onQueueEvent(job: any) {
      const idx = this.queue.findIndex((q) => q.id === job.id)
      const prev = idx >= 0 ? this.queue[idx] : undefined
      const stateChanged = !prev || prev.state !== job.state
      const entry: UiQueueJob = {
        id: job.id, source: job.source ?? 'qq', state: job.state,
        progress: job.progress ?? 0,
        name: job.track?.name ?? '', artist: job.track?.artist ?? '',
        error: job.error, downgraded: job.downgraded, anonFallback: job.anonFallback, outputPath: job.outputPath,
        finalQuality: job.finalQuality,
        stateAt: stateChanged ? (job.stateAt ?? Date.now()) : (prev?.stateAt ?? job.stateAt ?? Date.now()),
        playlistNote: job.playlistNote, playlistWarning: job.playlistWarning, stale: false,
      }
      if (idx < 0) {
        this.queue.push(entry)
        return
      }
      if (job.state === 'queued' && this.queue[idx].state !== 'queued') {
        this.queue.splice(idx, 1)
        this.queue.push(entry)
        return
      }
      this.queue[idx] = entry
    },
    /** 清除已完成/失败/取消的界面记录；正在下载/排队的保留（主进程历史文件由 dl:clearHistory 清） */
    clearHistoryLocal() {
      this.queue = this.queue.filter((q) => q.state === 'queued' || q.state === 'running')
    },
    /** 启动时把主进程历史映射成 UiQueueJob；同名 id 的实时任务优先，不覆盖 */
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
        ids.add(r.id)
      }
    },
    /** 切顶级 tab / 换列表页时清空：防旧歌单的曲目和勾选残留到搜索页 */
    resetList() {
      this.tracks = []
      this.selectedIds = new Set()
      this.selectedAnchor = ''
      this.trackSource = ''
    },
    setDownloadDir(d: string) { this.downloadDir = d },
    setDefaultDownloadDir(d: string) { this.defaultDownloadDir = d },
    setPageContext(c: DownloadContext | null) { this.pageContext = c },
    setNotice(t: string) { this.lastNotice = t },
    /** 清除已完成/失败的历史记录（进行中与排队中的保留） */
    clearDone() {
      this.queue = this.queue.filter((q) => q.state === 'queued' || q.state === 'running')
    },
  },
})