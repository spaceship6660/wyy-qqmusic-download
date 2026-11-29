<script setup lang="ts">
import { computed, ref } from 'vue'
import type { UiQueueJob } from '../stores/download'
import { useDownloadStore } from '../stores/download'
import { labelForQuality } from '../qualityOptions'
import { api } from '../api'

const store = useDownloadStore()

type DTab = 'all' | 'active' | 'done' | 'error'
const dtab = ref<DTab>('all')
const retrying = ref(new Set<string>())

// 「我的下载」页：顶部 tab 分类（全部 / 下载中 / 已完成 / 错误）+ 失败重试 + 清空历史
// 顺序统一走 store.orderedQueue（下载中 → 排队中 → 已结束，组内越新越上）
const active = computed(() => store.orderedQueue.filter((j) => j.state === 'queued' || j.state === 'running'))
const doneList = computed(() => store.orderedQueue.filter((j) => j.state === 'done'))
const errorList = computed(() => store.orderedQueue.filter((j) => j.state === 'failed'))
const hasHistory = computed(() => store.queue.some((j) => j.state === 'done' || j.state === 'failed' || j.state === 'cancelled'))
const shown = computed<UiQueueJob[]>(() => {
  if (dtab.value === 'active') return active.value
  if (dtab.value === 'done') return doneList.value
  if (dtab.value === 'error') return errorList.value
  return store.orderedQueue
})

const STATE_TEXT: Record<string, string> = {
  queued: '排队中',
  running: '下载中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
}
const SOURCE_TEXT: Record<string, string> = { qq: 'QQ', netease: '网易云' }

async function openDir(outputPath?: string): Promise<void> {
  if (!outputPath) return
  try {
    await api.invoke('fs:openDir', outputPath)
  } catch {
    // 主进程 fs:openDir 找不到路径时忽略，用户可自行打开下载目录
  }
}

/** 失败重试：按原参数重新入队（同 id，行内状态原地更新） */
async function retry(jobId: string): Promise<void> {
  if (retrying.value.has(jobId)) return
  retrying.value.add(jobId)
  try {
    await api.invoke('dl:retry', { jobId })
  } catch (e) {
    window.alert(e instanceof Error ? e.message : String(e))
  } finally {
    retrying.value.delete(jobId)
  }
}

/** 取消下载：排队中直接移除，下载中中止传输（幂等，已结束的忽略） */
async function cancel(jobId: string): Promise<void> {
  try {
    await api.invoke('dl:cancel', { jobId })
  } catch {
    // 通道异常才到这里（找不到任务返回 false 不抛错），忽略
  }
}

/** 清空历史：只清记录，不删除已下载文件；正在下载/排队中的保留 */
async function clearHistory(): Promise<void> {
  if (!window.confirm('只清空下载记录，不删除已下载文件。继续？')) return
  try {
    await api.invoke('dl:clearHistory')
    store.clearHistoryLocal()
  } catch (e) {
    window.alert(e instanceof Error ? e.message : String(e))
  }
}
</script>

<template>
  <div class="download-page">
    <header class="top">
      <h2>我的下载</h2>
      <button v-if="hasHistory" class="ghost" @click="clearHistory">清空历史</button>
    </header>

    <div v-if="store.qqPausedReason" class="paused-banner">{{ store.qqPausedReason }}</div>

    <div class="dtabs">
      <button :class="{ active: dtab === 'all' }" @click="dtab = 'all'">全部（{{ store.queue.length }}）</button>
      <button :class="{ active: dtab === 'active' }" @click="dtab = 'active'">下载中（{{ active.length }}）</button>
      <button :class="{ active: dtab === 'done' }" @click="dtab = 'done'">已完成（{{ doneList.length }}）</button>
      <button :class="{ active: dtab === 'error' }" @click="dtab = 'error'">错误（{{ errorList.length }}）</button>
    </div>

    <div v-if="shown.length" class="list">
      <div v-for="j in shown" :key="j.id" class="row" :class="j.state">
        <div class="head">
          <span class="src" :class="j.source">{{ SOURCE_TEXT[j.source] ?? j.source }}</span>
          <span class="song-name" :title="j.name">{{ j.name }}</span>
          <span class="artist" v-if="j.artist">- {{ j.artist }}</span>
          <span class="state" :class="j.state">{{ STATE_TEXT[j.state] ?? j.state }}</span>
          <button
            v-if="j.state === 'queued' || j.state === 'running'"
            class="cancel-btn"
            title="取消下载"
            @click="cancel(j.id)"
          >取消</button>
        </div>
        <div class="bar" v-if="j.state === 'queued' || j.state === 'running'"><div class="bar-inner" :style="{ width: `${Math.min(100, Math.max(0, j.progress))}%` }"></div></div>
        <div class="foot" v-if="j.error || j.downgraded || j.anonFallback || j.playlistNote || j.playlistWarning || (j.stale && j.state === 'failed') || (j.state === 'done' && j.outputPath) || j.state === 'failed'">
          <!-- 失败行不标降级：那次产物已被删除，徽标声称的落档没有写进任何文件（匿名兜底那条标的是「试过」，
               失败行仍成立，故不跟着一起收口） -->
          <span v-if="j.downgraded && j.state !== 'failed'" class="downgrade">已降级为 {{ labelForQuality(j.finalQuality) }}</span>
          <span v-if="j.anonFallback" class="anonfb" title="登录态直链被拒，自动改走匿名下载完成">已切匿名下载</span>
          <span v-if="j.playlistNote" class="pl-note">{{ j.playlistNote }}</span>
          <span v-if="j.playlistWarning" class="pl-warn">{{ j.playlistWarning }}</span>
          <span v-if="j.error" class="error">{{ j.error }}</span>
          <span v-if="j.stale && j.state === 'failed'" class="stale">历史记录，需重新勾选下载</span>
          <button v-if="j.state === 'failed' && !j.stale" class="retry-btn" :disabled="retrying.has(j.id)" @click="retry(j.id)">
            {{ retrying.has(j.id) ? '重试中…' : '重试' }}
          </button>
          <button v-if="j.state === 'done' && j.outputPath" class="open-btn" @click="openDir(j.outputPath)">打开目录</button>
        </div>
      </div>
    </div>
    <div v-else class="empty">{{ dtab === 'all' ? '还没有下载记录——在 QQ 音乐 / 网易云页勾选歌曲后点「下载选中」' : '该分类暂无记录' }}</div>
  </div>
</template>

<style scoped>
.download-page { display: flex; flex-direction: column; gap: 10px; }
.top { display: flex; align-items: center; gap: 12px; }
.top h2 { font-size: 18px; margin: 0; }
.paused-banner {
  font-size: 13px;
  color: #8a6100;
  background: #fff7e0;
  border: 1px solid #f0d58a;
  border-radius: 8px;
  padding: 9px 12px;
}
.dtabs { display: flex; gap: 6px; }
.dtabs button {
  padding: 5px 18px;
  font-size: 13px;
  border: 1px solid #d0d0d0;
  border-radius: 16px;
  background: #fff;
  color: #666;
  cursor: pointer;
}
.dtabs button.active { background: #31c27c; color: #fff; border-color: #31c27c; font-weight: 600; }
.list { display: flex; flex-direction: column; gap: 8px; }
.row { background: #fff; border-radius: 8px; padding: 10px 12px; }
.row.failed { border-left: 3px solid #d33; }
.row.done { border-left: 3px solid #31c27c; }
.head { display: flex; align-items: center; gap: 8px; font-size: 13px; }
.src { font-size: 11px; color: #31c27c; border: 1px solid #31c27c; border-radius: 4px; padding: 1px 5px; flex-shrink: 0; }
.src.netease { color: #e60026; border-color: #e60026; }
.song-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.artist { color: #777; flex-shrink: 0; }
.state { margin-left: auto; font-size: 12px; color: #666; flex-shrink: 0; }
.state.running { color: #31c27c; }
.state.failed { color: #d33; }
.state.cancelled { color: #999; }
.row.cancelled { border-left: 3px solid #ccc; opacity: 0.75; }
.cancel-btn {
  flex-shrink: 0;
  font-size: 12px;
  color: #999;
  background: #fff;
  border: 1px solid #d0d0d0;
  border-radius: 5px;
  padding: 2px 10px;
  cursor: pointer;
}
.cancel-btn:hover { color: #d32f2f; border-color: #d32f2f; }
.bar { height: 5px; background: #eef0f2; border-radius: 3px; margin: 8px 0 4px; overflow: hidden; }
.bar-inner { height: 100%; background: #31c27c; transition: width 0.3s; }
.foot { display: flex; gap: 10px; font-size: 12px; }
.downgrade { color: #d9930e; }
.anonfb { color: #5b8def; }
.pl-note { color: #31c27c; }
.pl-warn { color: #d9930e; }
.stale { color: #999; }
.error { color: #d32f2f; word-break: break-all; }
.foot { display: flex; align-items: center; gap: 10px; font-size: 12px; min-height: 22px; }
.open-btn { margin-left: auto; border: 1px solid #d0d0d0; border-radius: 5px; background: #fff; font-size: 12px; padding: 2px 10px; cursor: pointer; }
.open-btn:hover { border-color: #31c27c; color: #31c27c; }
.retry-btn {
  border: 1px solid #d32f2f;
  border-radius: 5px;
  background: #fff;
  color: #d32f2f;
  font-size: 12px;
  padding: 2px 12px;
  cursor: pointer;
  flex-shrink: 0;
}
.retry-btn:hover:not(:disabled) { background: #fdecea; }
.retry-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.empty { color: #888; font-size: 13px; padding: 18px 0; }
button.ghost { border: 1px solid #d0d0d0; border-radius: 6px; background: #fff; font-size: 12px; padding: 3px 12px; cursor: pointer; }
button.ghost:hover { border-color: #d33; color: #d33; }
</style>