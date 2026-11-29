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