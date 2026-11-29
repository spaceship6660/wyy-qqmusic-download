import { describe, it, expect, vi } from 'vitest'
import { DownloadQueue, DownloadJob } from '../src/main/downloader/queue'

const job = (id: string, source: 'qq' | 'netease' = 'qq'): DownloadJob => ({
  id, source, track: { id, name: `歌曲${id}`, artist: '测试', album: '', cover: '' }, quality: '320',
  state: 'queued', progress: 0,
})

describe('DownloadQueue', () => {
  it('按并发数执行并依次完成', async () => {
    let active = 0
    let peak = 0
    const order: string[] = []
    const q = new DownloadQueue({
      concurrency: 2,
      rateLimiter: { wait: async () => {} } as any,
      runner: async (j) => {
        active++
        peak = Math.max(peak, active)
        order.push(j.track.id)
        await new Promise((r) => setTimeout(r, 20))
        active--
      },
    })
    const done = vi.fn()
    q.on('jobDone', done)
    q.enqueue([job('a'), job('b'), job('c'), job('d')])
    await q.waitIdle(1000)
    expect(order.length).toBe(4)
    expect(peak).toBe(2)
    expect(done).toHaveBeenCalledTimes(4)
  })

  it('失败任务标 failed 带原因，其余继续', async () => {
    const q = new DownloadQueue({
      concurrency: 1,
      rateLimiter: { wait: async () => {} } as any,
      runner: async (j) => { if (j.track.id === 'bad') throw new Error('炸了') },
    })
    const failed = vi.fn()
    const done = vi.fn()
    q.on('jobFailed', failed)
    q.on('jobDone', done)
    q.enqueue([job('bad'), job('ok')])
    await q.waitIdle(5000)
    expect(failed).toHaveBeenCalledTimes(1)
    expect((failed.mock.calls[0][0] as DownloadJob).error).toBe('炸了')
    expect(done).toHaveBeenCalledTimes(1)
    expect((done.mock.calls[0][0] as DownloadJob).id).toBe('ok')
    expect((done.mock.calls[0][0] as DownloadJob).state).toBe('done')
  })

  it('runner 前先过限速器', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const runCount = vi.fn()
    const q = new DownloadQueue({
      concurrency: 3,
      rateLimiter: { wait: async () => { await gate } } as any,
      runner: async () => { runCount() },
    })
    q.enqueue([job('x1'), job('x2')])
    await new Promise((r) => setTimeout(r, 10))
    expect(runCount).toHaveBeenCalledTimes(0)
    release()
    await q.waitIdle(1000)
    expect(runCount).toHaveBeenCalledTimes(2)
  })

  it('source 透传给 runner', async () => {
    const seen: string[] = []
    const q = new DownloadQueue({
      concurrency: 2,
      rateLimiter: { wait: async () => {} } as any,
      runner: async (j) => { seen.push(j.source) },
    })
    q.enqueue([job('qq1', 'qq'), job('ne1', 'netease')])
    await q.waitIdle(3000)
    expect(seen.sort()).toEqual(['netease', 'qq'])
  })

  it('取消排队中的任务：移除并广播 cancelled，不执行；重复取消返回 false', async () => {
    const started: string[] = []
    const q = new DownloadQueue({
      concurrency: 1,
      rateLimiter: { wait: async () => {} } as any,
      runner: async (j) => {
        started.push(j.id)
        await new Promise((r) => setTimeout(r, 5))
      },
    })
    const cancelled: string[] = []
    q.on('jobCancelled', (j: DownloadJob) => cancelled.push(`${j.id}:${j.state}`))
    q.enqueue([job('a'), job('b'), job('c')])
    expect(q.cancel('b')).toBe(true)
    await q.waitIdle(3000)
    expect(started).toEqual(['a', 'c'])
    expect(cancelled).toEqual(['b:cancelled'])
    expect(q.cancel('b')).toBe(false)
    expect(q.cancel('zzz')).toBe(false)
  })

  it('取消下载中的任务：中止 runner 并广播 cancelled（不判失败）', async () => {
    const failed: string[] = []
    const q = new DownloadQueue({
      concurrency: 1,
      rateLimiter: { wait: async () => {} } as any,
      runner: async (_j, _report, signal) => {
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('boom')))
        })
      },
    })
    const states: string[] = []
    q.on('jobCancelled', (j: DownloadJob) => states.push(`${j.id}:${j.state}`))
    q.on('jobFailed', (j: DownloadJob) => failed.push(j.id))
    q.enqueue([job('a')])
    await new Promise((r) => setTimeout(r, 20)) // 等 runner 跑起来
    expect(q.cancel('a')).toBe(true)
    await q.waitIdle(3000)
    expect(states).toEqual(['a:cancelled'])
    expect(failed).toEqual([])
  })

  it('setConcurrency 调高后立即补调度排队任务（无需等运行中任务结束）', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started: string[] = []
    const q = new DownloadQueue({
      concurrency: 1,
      rateLimiter: { wait: async () => {} } as any,
      runner: async (j) => {
        started.push(j.id)
        if (j.id === 'a') await gate
      },
    })
    q.enqueue([job('a'), job('b')])
    await new Promise((r) => setTimeout(r, 10))
    expect(started).toEqual(['a']) // 并发 1：b 还在排队
    q.setConcurrency(2)
    await new Promise((r) => setTimeout(r, 10))
    expect(started).toEqual(['a', 'b']) // 立即补调度，无需等 a 结束
    release()
    await q.waitIdle(3000)
  })

  it('has：排队/下载中为 true，完成后 false（供重试去重）', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const q = new DownloadQueue({
      concurrency: 1,
      rateLimiter: { wait: async () => {} } as any,
      runner: async () => { await gate },
    })
    q.enqueue([job('a'), job('b')])
    expect(q.has('a')).toBe(true) // 下载中
    expect(q.has('b')).toBe(true) // 排队中
    expect(q.has('z')).toBe(false)
    release()
    await q.waitIdle(3000)
    expect(q.has('a')).toBe(false)
    expect(q.has('b')).toBe(false)
  })

  it('按来源暂停：在途任务回队（不判失败/取消），其它来源继续；恢复后自动续跑', async () => {
    const attempts = new Map<string, number>()
    const started: string[] = []
    const done: string[] = []
    const failed: string[] = []
    const cancelled: string[] = []
    const q = new DownloadQueue({
      concurrency: 2,
      rateLimiter: { wait: async () => {} } as any,
      runner: async (j, _report, signal) => {
        attempts.set(j.id, (attempts.get(j.id) ?? 0) + 1)
        started.push(j.id)
        if (j.source === 'qq' && attempts.get(j.id) === 1) {
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')))
          })
        }
      },
    })
    const paused: Array<{ source: string; reason: string }> = []
    const resumed: Array<{ source: string }> = []
    q.on('paused', (p: { source: string; reason: string }) => paused.push(p))
    q.on('resumed', (p: { source: string }) => resumed.push(p))
    q.on('jobDone', (j: DownloadJob) => done.push(j.id))
    q.on('jobFailed', (j: DownloadJob) => failed.push(j.id))
    q.on('jobCancelled', (j: DownloadJob) => cancelled.push(j.id))

    q.enqueue([job('q1', 'qq'), job('n1', 'netease'), job('q2', 'qq')])
    await new Promise((r) => setTimeout(r, 20))
    expect(started).toEqual(expect.arrayContaining(['q1', 'n1']))

    expect(q.pause('qq', '登录过期')).toBe(true)
    expect(q.pause('qq', '重复暂停')).toBe(false)
    await new Promise((r) => setTimeout(r, 20))
    // 在途 QQ 任务回队，既不失败也不取消；网易云已完成、不受影响
    expect(cancelled).toEqual([])
    expect(failed).toEqual([])
    expect(q.has('q1')).toBe(true)
    expect(q.has('q2')).toBe(true)
    expect(done).toEqual(['n1'])
    expect(paused).toEqual([{ source: 'qq', reason: '登录过期' }])

    expect(q.resume('qq')).toBe(true)
    expect(q.resume('qq')).toBe(false)
    await q.waitIdle(1000)
    expect(done.sort()).toEqual(['n1', 'q1', 'q2'])
    expect(failed).toEqual([])
    expect(cancelled).toEqual([])
    expect(resumed).toEqual([{ source: 'qq' }])
  })

  it('暂停在入队前生效：只拦该来源，其它来源照常调度，恢复后补跑', async () => {
    const started: string[] = []
    const q = new DownloadQueue({
      concurrency: 1,
      rateLimiter: { wait: async () => {} } as any,
      runner: async (j) => { started.push(j.id) },
    })
    q.pause('qq', '登录过期')
    q.enqueue([job('q1', 'qq'), job('n1', 'netease'), job('n2', 'netease')])
    await new Promise((r) => setTimeout(r, 20))
    expect(started).toEqual(['n1', 'n2'])
    q.resume('qq')
    await q.waitIdle(1000)
    expect(started).toEqual(['n1', 'n2', 'q1'])
  })

  it('暂停期间取消任务：从队列移除并广播 cancelled（幂等）', async () => {
    const started: string[] = []
    const cancelled: string[] = []
    const q = new DownloadQueue({
      concurrency: 1,
      rateLimiter: { wait: async () => {} } as any,
      runner: async (j) => { started.push(j.id) },
    })
    q.on('jobCancelled', (j: DownloadJob) => cancelled.push(j.id))
    q.pause('qq', '登录过期')
    q.enqueue([job('q1', 'qq')])
    expect(q.cancel('q1')).toBe(true)
    expect(q.cancel('q1')).toBe(false)
    expect(q.has('q1')).toBe(false)
    expect(cancelled).toEqual(['q1'])
    expect(started).toEqual([])
  })

  it('入队即广播 jobQueued：并发已满时排队中的任务也能被渲染侧看到', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const q = new DownloadQueue({
      concurrency: 1,
      rateLimiter: { wait: async () => { await gate } } as any,
      runner: async () => { await new Promise((r) => setTimeout(r, 5)) },
    })
    const queued: string[] = []
    q.on('jobQueued', (j: DownloadJob) => queued.push(j.id))
    q.enqueue([job('a'), job('b'), job('c')])
    expect(queued).toEqual(['a', 'b', 'c']) // 三个都在排队事件里，而不是只有被调度的 a
    release()
    await q.waitIdle(3000)
  })

  it('stateAt 只在状态变化时更新，进度不更新', async () => {
    vi.useFakeTimers()
    try {
      const q = new DownloadQueue({
        concurrency: 1,
        rateLimiter: { wait: async () => {} } as any,
        runner: async (_job, report) => {
          report(30)
          await new Promise((r) => setTimeout(r, 1000))
          report(60)
          await new Promise((r) => setTimeout(r, 1000))
          return { outputPath: 'x' }
        },
      })
      const j = job('s1')
      q.enqueue([j])
      const t0 = j.stateAt
      expect(typeof t0).toBe('number')
      await vi.advanceTimersByTimeAsync(0)
      expect(j.state).toBe('running')
      const t1 = j.stateAt
      expect(t1).toBeGreaterThanOrEqual(t0!)
      await vi.advanceTimersByTimeAsync(1000)
      expect(j.progress).toBeGreaterThan(0)
      expect(j.stateAt).toBe(t1)
      await vi.advanceTimersByTimeAsync(2000)
      expect(j.state).toBe('done')
      expect(j.stateAt).toBeGreaterThanOrEqual(t1!)
    } finally {
      vi.useRealTimers()
    }
  })
})