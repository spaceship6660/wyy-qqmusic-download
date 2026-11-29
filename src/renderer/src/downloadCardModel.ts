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