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