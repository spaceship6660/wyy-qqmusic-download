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
  state: () => ({
    request: null as DownloadCardRequest | null,
  }),
  actions: {
    open(req: DownloadCardRequest) { this.request = req },
    close() { this.request = null },
  },
})