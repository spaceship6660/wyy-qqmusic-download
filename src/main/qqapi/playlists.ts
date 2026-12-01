// QQ 音乐登录态歌单接口（移植自 luren-dc/QQMusicApi modules/user.py）：
// - 创建的歌单：music.musicasset.PlaylistBaseRead / GetPlaylistByUin（data.v_playlist）
// - 收藏的歌单：music.musicasset.PlaylistFavRead / CgiGetPlaylistFavInfo（data.v_list，uin=加密 UIN）
// - 我喜欢的音乐（dirid=201）/ 歌单歌曲：music.srfDissInfo.DissInfo / CgiGetDiss（data.songlist）
// 均需登录态（client.setAuth 注入 cookie）；euin = 登录响应 EncryptUin（auth 持久化）。
import type { QqClient } from './client'
import { qqCoverUrl, vipFlagsOf, type TrackDTO } from './tracks'

export interface QqPlaylistDTO {
  id: string
  name: string
  cover: string
  trackCount: number
  /** 我喜欢的音乐（dirid 201） */
  liked?: boolean
}

/** 歌单详情/喜欢接口返回的歌曲条目 → TrackDTO（字段与搜索同构：mid/singer/album/file） */
export function dissSongToTrack(s: any) {
  return {
    id: s.mid ?? '',
    name: s.name ?? '',
    artist: (s.singer ?? []).map((x: any) => x?.name ?? '').filter(Boolean).join(' / ') || '未知歌手',
    album: s?.album?.name ?? '',
    cover: qqCoverUrl({ album: s?.album }),
    mediaMid: s?.file?.media_mid,
    duration: typeof s?.interval === 'number' ? s.interval : undefined,
    ...vipFlagsOf(s),
  }
}

/** 候选里第一个非空字符串。不能用 ??：v_list 的 albumPicUrl 除首条外都是 "" 占位，
 * ?? 会在空串处截断，导致有值的 logo 永远选不到（2026-12-01 实机：收藏列表仅首张有封面）。 */
function firstNonEmpty(...vals: unknown[]): string {
  for (const v of vals) if (typeof v === 'string' && v) return v
  return ''
}

function coverOf(p: any): string {
  // 收藏接口（v_list）与自建接口（v_playlist）封面字段名不一致：
  // URL 直链（http 开头直接用，含 diss_cover/cover/logo/pic 等别名）；
  // pmid 短串（pic_mid 等）按 T002 规格拼。
  const direct = firstNonEmpty(
    p?.picurl, p?.picUrl, p?.bigpicUrl, p?.coverPicUrl, p?.albumPicUrl,
    p?.diss_cover, p?.cover, p?.logo, p?.pic,
  )
  if (/^https?:\/\//.test(direct)) return direct
  const pmid = firstNonEmpty(p?.pic_mid, p?.picmid, p?.album_pic_mid, p?.cover_mid, direct)
  if (pmid && !/^https?:\/\//.test(pmid)) {
    return `https://y.gtimg.cn/music/photo_new/T002R300x300M000${pmid}.jpg`
  }
  return ''
}

function summaryOf(p: any): QqPlaylistDTO | null {
  // 字段命名三套：自建 v_playlist（dirId/dirName/songNum/picUrl）、
  // 收藏 v_list（tid/name/songnum/logo/albumPicUrl）、旧接口（dissid/dissname/song_cnt）
  const id = p?.tid ?? p?.dirid ?? p?.dirId ?? p?.dissid
  if (!id) return null
  return {
    id: String(id),
    name: firstNonEmpty(p?.title, p?.dirName, p?.name, p?.dissname),
    cover: coverOf(p),
    trackCount: p?.songnum ?? p?.songNum ?? p?.song_cnt ?? p?.songcount ?? 0,
  }
}

/** 登录用户创建的歌单（GetPlaylistByUin → data.v_playlist） */
export async function getUserPlaylists(client: QqClient, uin: string): Promise<QqPlaylistDTO[]> {
  const data = (await client.postMusicu(
    {
      req: { module: 'music.musicasset.PlaylistBaseRead', method: 'GetPlaylistByUin', param: { uin } },
    },
    { path: ['req', 'data'] },
  )) as any
  return (data?.v_playlist ?? []).map(summaryOf).filter((p: QqPlaylistDTO | null): p is QqPlaylistDTO => p !== null)
}

export interface QqFavPage {
  playlists: QqPlaylistDTO[]
  more: boolean
  /** 下一页 offset：按原始返回条数推进，隐藏项被过滤不影响游标 */
  nextOffset: number
}

/** 登录用户收藏的歌单（CgiGetPlaylistFavInfo → data.v_list；uin 传加密 UIN）。
 * 服务端每页最多回 50 条（size 传 60/200 都一样），由渲染层滚到底按 offset 续拉；
 * dirShow=0 是 QQ 侧已隐藏的收藏，客户端也不展示（去掉后数量与 QQ 一致）。
 * debug：可选诊断回调，记录页游标与首条字段名（仅数字/keys，无隐私数据）。 */
export async function getFavPlaylistsPage(
  client: QqClient,
  euin: string,
  opts: { offset?: number; size?: number } = {},
  debug?: (line: string) => void,
): Promise<QqFavPage> {
  const offset = opts.offset ?? 0
  const size = Math.min(opts.size ?? 50, 50)
  const data = (await client.postMusicu(
    {
      req: { module: 'music.musicasset.PlaylistFavRead', method: 'CgiGetPlaylistFavInfo', param: { uin: euin, offset, size } },
    },
    { path: ['req', 'data'] },
  )) as any
  const raw = (data?.v_list ?? []) as any[]
  if (debug) {
    debug(`fav page offset=${offset} raw=${raw.length} more=${data?.hasmore ? 1 : 0} total=${data?.total}`)
    if (offset === 0 && raw.length > 0) {
      try {
        debug(`fav v_list[0] keys: ${Object.keys(raw[0] ?? {}).join(',')}`)
      } catch {
        // 诊断失败不影响业务
      }
    }
  }
  const playlists = raw
    .filter((p) => p?.dirShow !== 0)
    .map(summaryOf)
    .filter((p: QqPlaylistDTO | null): p is QqPlaylistDTO => p !== null)
  return { playlists, more: !!data?.hasmore, nextOffset: offset + raw.length }
}

export interface QqDissInfo {
  id?: number | string
  title?: string
  songnum?: number
  song_update_num?: number
  picurl?: string
  picurl2?: string
  mtime?: number
  ctime?: number
  desc?: string
  creator?: { nick?: string; name?: string }
}

export interface QqDissPage {
  tracks: TrackDTO[]
  total: number
  more: boolean
  /** 下一页 begin（按原始返回条数推进；过滤掉无 mid 条目后渲染条数可能更少，游标必须按原始推进否则重叠复拉） */
  nextBegin: number
  /** total 来源字段名（诊断用；fallback=服务端没给可用总数） */
  totalSource: string
  /** 歌单元信息：日推卡片要封面/数量/更新时间，翻页逻辑本身不读它。缺失时为 null */
  dirinfo: QqDissInfo | null
}

/** 我喜欢的音乐（dirid=201）或歌单歌曲（disstid）分页（CgiGetDiss → data.songlist）。
 * 懒加载：song_begin 递增（2026-09-06 用户要求：1500+ 首歌单不一次性加载）。
 * debug：可选诊断回调，记录 begin/返回条数/total/more（超长歌单翻页停住时定位用，仅数字无隐私）。 */
export async function getDissTracksPage(
  client: QqClient,
  opts: { disstid?: number; dirid?: number; euin?: string; songBegin: number; songNum?: number },
  debug?: (line: string) => void,
): Promise<QqDissPage | null> {
  const data = (await client.postMusicu(
    {
      req: {
        module: 'music.srfDissInfo.DissInfo',
        method: 'CgiGetDiss',
        param: {
          disstid: opts.disstid ?? 0,
          dirid: opts.dirid ?? 0,
          tag: true,
          song_begin: opts.songBegin,
          song_num: opts.songNum ?? 200,
          userinfo: true,
          orderlist: true,
          ...(opts.euin ? { enc_host_uin: opts.euin } : {}),
        },
      },
    },
    { path: ['req', 'data'] },
  )) as any
  const list = data?.songlist ?? []
  if (!Array.isArray(list)) return null
  const tracks = list.filter((s: any) => s?.mid).map(dissSongToTrack)
  // more 判定（2026-09-06 起三修）：
  // 1. data.total 在超长歌单下实测缺失/不可信（用户 1500+ 首喜欢只显示 199/199 停住）——
  //    候选字段全试一遍，拿不到就回退；
  // 2. 判定与游标一律按原始返回条数（rawLen），不按过滤后条数——无 mid 条目被滤掉时，
  //    按过滤数推进会重叠复拉、按过滤数判 more 会提前到底；
  // 3. 无有效 total 时：拿满一页（rawLen >= songNum）即视为还有，反之到底。
  const songNum = opts.songNum ?? 200
  const totalCandidates: Array<[string, unknown]> = [
    ['total', data?.total],
    ['total_song_num', data?.total_song_num],
    ['songnum', data?.songnum],
    ['songNum', data?.songNum],
  ]
  let total = NaN
  let totalSource = 'fallback'
  for (const [name, v] of totalCandidates) {
    const n = Number(v)
    // total=0 视为缺失：服务端对超长歌单会返回 0，若采信会 more=false 只显示第一页
    if (Number.isFinite(n) && n > 0) {
      total = n
      totalSource = name
      break
    }
  }
  const rawLen = list.length
  const hasTotal = totalSource !== 'fallback'
  if (!hasTotal) total = opts.songBegin + tracks.length + (rawLen >= songNum ? 1 : 0)
  const more = hasTotal ? opts.songBegin + rawLen < total : rawLen >= songNum
  const nextBegin = opts.songBegin + rawLen
  debug?.(
    `diss disstid=${opts.disstid ?? 0} dirid=${opts.dirid ?? 0} begin=${opts.songBegin} ` +
    `raw=${rawLen} kept=${tracks.length} total=${total}(${totalSource}) more=${more}`,
  )
  return { tracks, total, more, nextBegin, totalSource, dirinfo: (data?.dirinfo ?? null) as QqDissInfo | null }
}