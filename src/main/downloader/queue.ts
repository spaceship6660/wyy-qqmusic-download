import { EventEmitter } from 'node:events'
import { TrackDTO, Quality } from '../qqapi/tracks'
import type { AlbumBundle } from '../albumBundle'
import type { WmpTarget } from '../wmpPlaylists'

export type JobState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'

export interface DownloadJob {
  id: string
  source: 'qq' | 'netease'      // T10 runner 按它选直链层（P2 网易云复用）
  track: TrackDTO
  quality: Quality
  lyricMode?: 'both' | 'embed' | 'lrc' | 'none'   // 本批歌词模式；缺省时 runner 回退 settings.lyricMode
  state: JobState
  progress: number          // 0-100
  error?: string
  outputPath?: string
  downgraded?: boolean      // 请求无损但实际降级（渲染器展示黄条）
  finalQuality?: Quality    // 实际落档（降级提示回显用）；缺省=未走完直链解析
  anonFallback?: boolean    // 账户直链被拒（CDN 403）后改走匿名成功的标记（渲染器展示灰条）
  album?: AlbumBundle       // 整张专辑批次上下文；缺省 = 平铺下载（现有行为）
  downloadDir?: string      // 本批下载目录快照；缺省回退 settings.downloadDir
  playlistTarget?: WmpTarget // 本批目标 WPL；缺省不写
  playlistNote?: string     // 成功/已在歌单中
  playlistWarning?: string  // 写失败，不影响 done
  stateAt?: number          // 最近一次状态变化时间（ms）；进度刷新不改
  cancelRequested?: boolean // 取消标记（可序列化；AbortController 本体不放 job 上，防 IPC 结构化克隆炸）
}

export interface QueueDeps {
  concurrency: number
  rateLimiter: { wait(): Promise<void> }
  runner: (job: DownloadJob, report: (pct: number) => void, signal: AbortSignal) => Promise<{ outputPath?: string } | void>
}

export class DownloadQueue extends EventEmitter {
  private queue: DownloadJob[] = []
  private running = 0
  private idleResolvers: Array<() => void> = []
  private inflight = new Map<string, { ctrl: AbortController; job: DownloadJob }>()
  // 按来源暂停（QQ 登录过期只停 QQ 任务，网易云不受影响）：停的是调度与在途，不改变任务归属——
  // 被中止的任务回队等恢复，而不是像 cancel 那样从队列消失。
  private pausedSources = new Map<DownloadJob['source'], string>()
  // 本次 abort 是暂停触发的（按 job 记，而非查 pausedSources：暂停后立刻恢复时来源已不再被暂停，
  // 但仍必须把这次中止按「回队」处理，不能误判成用户取消）
  private pauseAborted = new Set<string>()

  constructor(private deps: QueueDeps) { super() }

  /** 暂停某来源：在途任务中止后回队（不判失败/取消），排队任务原地等待。幂等。 */
  pause(source: DownloadJob['source'], reason: string): boolean {
    if (this.pausedSources.has(source)) return false
    this.pausedSources.set(source, reason)
    for (const inf of this.inflight.values()) {
      if (inf.job.source === source) {
        this.pauseAborted.add(inf.job.id)
        inf.ctrl.abort()
      }
    }
    this.emit('paused', { source, reason })
    return true
  }

  /** 恢复某来源并立即补调度；未被暂停时返回 false（不重复广播）。 */
  resume(source: DownloadJob['source']): boolean {
    if (!this.pausedSources.delete(source)) return false
    this.emit('resumed', { source })
    this.pump()
    return true
  }

  /** 运行时调整并发（settingsSet 生效；下限 1）；调高后立刻补调度排队中的任务 */
  setConcurrency(n: number): void {
    // NaN 会让 `running < concurrency` 恒 false → pump 停摆；非有限值一律忽略
    if (Number.isFinite(n)) this.deps.concurrency = Math.max(1, Math.floor(n))
    this.pump()
  }

  /** 该 id 是否仍在排队或下载中（重试去重用：防止同 id 二次入队覆盖 inflight） */
  has(id: string): boolean {
    return this.inflight.has(id) || this.queue.some((j) => j.id === id)
  }

  enqueue(jobs: DownloadJob[]): void {
    for (const j of jobs) {
      j.stateAt = Date.now()
      this.queue.push(j)
      // 入队即广播（此前的 bug：排队中的任务要等被调度才 emit jobStart，
      // 渲染侧「下载中」列表在并发已满时看不到后面排队的歌）
      this.emit('jobQueued', j)
    }
    this.pump()
  }

  private pump(): void {
    while (this.running < this.deps.concurrency) {
      // 跳过被暂停来源的任务：其它来源（如网易云）照常调度，不被 QQ 登录过期连坐
      const idx = this.queue.findIndex((j) => !this.pausedSources.has(j.source))
      if (idx < 0) break
      const [job] = this.queue.splice(idx, 1)
      this.running++
      void this.runJob(job).finally(() => {
        this.running--
        this.pump()
        if (this.running === 0 && this.queue.length === 0) {
          for (const r of this.idleResolvers.splice(0)) r()
        }
      })
    }
  }

  /** 暂停/中止后回队：保留原 job 对象与 id，状态回到排队中（队列尾部，与渲染侧 jobQueued 的移尾一致）。 */
  private requeue(job: DownloadJob): void {
    job.state = 'queued'
    job.progress = 0
    job.error = undefined
    job.stateAt = Date.now()
    this.queue.push(job)
    this.emit('jobQueued', job)
  }

  private async runJob(job: DownloadJob): Promise<void> {
    let finished = false
    const ctrl = new AbortController()
    this.inflight.set(job.id, { ctrl, job })
    const pausedAbort = (): boolean =>
      this.pauseAborted.has(job.id) && job.cancelRequested !== true
    const cancelled = (): boolean => job.cancelRequested === true || ctrl.signal.aborted
    const finishCancelled = (): void => {
      finished = true
      job.state = 'cancelled'
      job.error = undefined
      job.stateAt = Date.now()
      this.emit('jobCancelled', job)
    }
    try {
      job.state = 'running'
      job.stateAt = Date.now()
      this.emit('jobStart', job)
      await this.deps.rateLimiter.wait()
      if (job.cancelRequested) {
        finishCancelled()
        return
      }
      if (pausedAbort()) {
        finished = true
        this.requeue(job)
        return
      }
      const { outputPath } = (await this.deps.runner(job, (pct) => {
        if (finished) return
        if (pct !== job.progress) {
          job.progress = pct
          this.emit('jobProgress', job)
        }
      }, ctrl.signal)) ?? {}
      if (job.cancelRequested) {
        // 取消恰好在收尾前到达：按取消算（产物若已落盘保留，不删用户文件），
        // 仍记录 outputPath，便于 UI/日志定位已产出的文件
        job.outputPath = outputPath
        finishCancelled()
        return
      }
      // 暂停只在 runner 确实没跑完时回队；已经返回产物的按完成记账（再次下载会多落一份）
      finished = true
      job.state = 'done'
      job.progress = 100
      job.stateAt = Date.now()
      job.outputPath = outputPath
      this.emit('jobDone', job)
    } catch (err) {
      finished = true
      if (pausedAbort()) {
        this.requeue(job)
      } else if (cancelled() || (err instanceof Error && err.name === 'AbortError')) {
        finishCancelled()
      } else {
        job.state = 'failed'
        job.error = err instanceof Error ? err.message : String(err)
        job.stateAt = Date.now()
        this.emit('jobFailed', job)
      }
    } finally {
      this.pauseAborted.delete(job.id)
      this.inflight.delete(job.id)
    }
  }

  /** 取消任务：排队中直接移除；下载中中止传输。幂等：找不到（已完成/已取消/不存在）返回 false。 */
  cancel(id: string): boolean {
    const idx = this.queue.findIndex((j) => j.id === id)
    if (idx >= 0) {
      const [j] = this.queue.splice(idx, 1)
      j.state = 'cancelled'
      j.error = undefined
      this.emit('jobCancelled', j)
      return true
    }
    const inf = this.inflight.get(id)
    if (inf) {
      inf.job.cancelRequested = true
      inf.ctrl.abort()
      return true
    }
    return false
  }

  waitIdle(ms: number): Promise<void> {
    if (this.running === 0 && this.queue.length === 0) return Promise.resolve()
    return new Promise((resolve) => {
      const entry = () => { clearTimeout(t); resolve() }
      const t = setTimeout(() => {
        // 超时后移除已注册的 resolver，避免其残留、下次 idle 时被当 no-op 调用（累积泄漏）
        const i = this.idleResolvers.indexOf(entry)
        if (i >= 0) this.idleResolvers.splice(i, 1)
        resolve()
      }, ms)
      this.idleResolvers.push(entry)
    })
  }
}