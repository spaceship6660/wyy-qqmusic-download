<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useDownloadCardStore, type DownloadCardRequest } from '../stores/downloadCard'
import { useDownloadStore, albumEnqueuedNotice, type UiLyricMode } from '../stores/download'
import { qualitiesFor, type Quality } from '../qualityOptions'
import { defaultPlaylistName, initialQuality } from '../downloadCardModel'
import { api } from '../api'

const card = useDownloadCardStore()
const store = useDownloadStore()
const emit = defineEmits<{ (e: 'enqueued', payload: { notice: string }): void }>()

const quality = ref<Quality>('flac')
const lyricMode = ref<UiLyricMode>('both')
const dir = ref('')
const defaultDir = ref('')
const wmp = ref(false)
const mode = ref<'new' | 'append'>('new')
const newName = ref('')
const appendPath = ref('')
const playlists = ref<Array<{ path: string; name: string; count: number }>>([])
const plExists = ref(true)
const plLoading = ref(false)
const resolved = ref<{ name: string; existed: boolean } | null>(null)
const error = ref('')
const busy = ref(false)
let resolveTimer: ReturnType<typeof setTimeout> | null = null

const req = computed(() => card.request)
const source = computed(() => req.value?.source ?? 'qq')
const visible = computed(() => qualitiesFor(source.value))
const LYRIC_MODES: Array<{ v: UiLyricMode; t: string }> = [
  { v: 'both', t: '内嵌+另存' }, { v: 'embed', t: '仅内嵌' },
  { v: 'lrc', t: '仅另存' }, { v: 'none', t: '不保存' },
]
const fallbackName = computed(() => (req.value ? defaultPlaylistName(req.value.context) : ''))

watch(() => card.request, async (r: DownloadCardRequest | null) => {
  if (!r) return
  quality.value = initialQuality(r.source, store.quality)
  lyricMode.value = store.lyricMode
  dir.value = store.downloadDir || store.defaultDownloadDir
  wmp.value = false
  mode.value = 'new'
  newName.value = ''
  appendPath.value = ''
  resolved.value = null
  error.value = ''
  const paths: any = await api.invoke('app:paths').catch(() => null)
  if (paths) {
    defaultDir.value = paths.defaultDownloadDir ?? ''
    store.setDefaultDownloadDir(defaultDir.value)
    if (!dir.value) dir.value = defaultDir.value
  }
}, { immediate: true })

async function loadPlaylists(): Promise<void> {
  plLoading.value = true
  try {
    const r: any = await api.invoke('wmp:playlists')
    playlists.value = r?.playlists ?? []
    plExists.value = !!r?.exists
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    plLoading.value = false
  }
}

function toggleWmp(): void {
  wmp.value = !wmp.value
  if (wmp.value && !playlists.value.length) void loadPlaylists()
}

function scheduleResolve(): void {
  if (resolveTimer) clearTimeout(resolveTimer)
  if (!wmp.value || mode.value !== 'new') {
    resolved.value = null
    return
  }
  resolveTimer = setTimeout(async () => {
    try {
      const r: any = await api.invoke('wmp:resolveTarget', {
        request: { mode: 'new', name: newName.value },
        fallbackName: fallbackName.value,
      })
      resolved.value = { name: r.name, existed: r.existed }
    } catch (e) {
      resolved.value = null
      error.value = e instanceof Error ? e.message : String(e)
    }
  }, 300)
}

watch([wmp, mode, newName], scheduleResolve)

function pickDir(e: Event): void {
  const input = e.target as HTMLInputElement
  const f = input.files?.[0]
  input.value = ''
  if (f) dir.value = api.getPathForFile(f)
}

function resetDir(): void {
  dir.value = defaultDir.value
}

function close(): void {
  if (busy.value) return
  card.close()
}

async function confirm(): Promise<void> {
  if (!req.value || busy.value) return
  error.value = ''
  if (!dir.value || !/^[A-Za-z]:[\\/]/.test(dir.value)) {
    error.value = '下载路径必须是完整的绝对路径（例如 F:\\Music\\download）'
    return
  }
  let playlist: any = undefined
  if (wmp.value) {
    if (mode.value === 'new') {
      playlist = { mode: 'new', name: resolved.value?.name || newName.value || fallbackName.value }
    } else {
      if (!appendPath.value) {
        error.value = '请选择一个已有歌单'
        return
      }
      playlist = { mode: 'append', path: appendPath.value }
    }
  }
  busy.value = true
  try {
    const saved: any = await api.invoke('settings:set', {
      quality: quality.value, lyricMode: lyricMode.value, downloadDir: dir.value,
    })
    const effectiveDir = saved?.downloadDir ?? dir.value
    await api.invoke('dl:enqueue', {
      tracks: req.value.tracks,
      quality: quality.value,
      lyricMode: lyricMode.value,
      source: req.value.source,
      album: req.value.album,
      downloadDir: effectiveDir,
      playlist,
    })
    store.setDownloadDir(effectiveDir)
    store.setQuality(quality.value)
    store.setLyricMode(lyricMode.value)
    const notice = req.value.album
      ? albumEnqueuedNotice(req.value.album, req.value.tracks.length)
      : `已加入 ${req.value.tracks.length} 首到下载队列`
    card.close()
    emit('enqueued', { notice })
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

onUnmounted(() => {
  if (resolveTimer) clearTimeout(resolveTimer)
  window.removeEventListener('keydown', onKey)
})

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape' && card.request && !busy.value) close()
}

onMounted(() => window.addEventListener('keydown', onKey))
</script>

<template>
  <div v-if="req" class="dl-card-mask" @click.self="close">
    <div class="dl-card" role="dialog" aria-modal="true">
      <header>
        <h3>下载设置</h3>
        <button class="x" :disabled="busy" @click="close">×</button>
      </header>

      <p class="summary">
        <template v-if="req.album?.kind === 'playlist'">《{{ req.album.dirName || req.album.name }}》</template>
        <template v-else-if="req.album">《{{ req.album.name }}》</template>
        <template v-else-if="req.context.kind !== 'manual'">《{{ req.context.name }}》</template>
        <template v-else>已选</template>
        · {{ req.tracks.length }} 首 · {{ req.source === 'qq' ? 'QQ' : '网易云' }}
      </p>

      <div v-if="req.partial" class="warn">{{ req.partial.message }}</div>

      <section class="row">
        <span class="label">码率</span>
        <label v-for="q in visible" :key="q.v" class="opt">
          <input type="radio" :checked="quality === q.v" @change="quality = q.v" /> {{ q.label }}
        </label>
      </section>

      <section class="row">
        <span class="label">歌词</span>
        <label v-for="m in LYRIC_MODES" :key="m.v" class="opt">
          <input type="radio" :checked="lyricMode === m.v" @change="lyricMode = m.v" /> {{ m.t }}
        </label>
      </section>

      <section class="row">
        <span class="label">下载路径</span>
        <input v-model="dir" class="path" spellcheck="false" />
        <label class="pick">选择目录<input type="file" webkitdirectory hidden @change="pickDir" /></label>
        <button class="ghost" @click="resetDir">恢复默认</button>
      </section>

      <section class="wmp">
        <label class="toggle">
          <input type="checkbox" :checked="wmp" @change="toggleWmp" /> 写入 WMP 歌单
        </label>
        <template v-if="wmp">
          <div class="row">
            <label class="opt"><input type="radio" :checked="mode === 'new'" @change="mode = 'new'" /> 新建歌单</label>
            <label class="opt"><input type="radio" :checked="mode === 'append'" @change="mode = 'append'" /> 追加到已有歌单</label>
          </div>
          <template v-if="mode === 'new'">
            <input v-model="newName" class="path" :placeholder="fallbackName" spellcheck="false" />
            <p class="hint">留空将使用「{{ fallbackName }}」；同名已存在会追加</p>
          </template>
          <template v-else>
            <div class="row">
              <select v-model="appendPath" class="path">
                <option value="">选择已有歌单</option>
                <option v-for="p in playlists" :key="p.path" :value="p.path">{{ p.name }} · {{ p.count }} 首</option>
              </select>
              <button class="ghost" :disabled="plLoading" @click="loadPlaylists">{{ plLoading ? '刷新中…' : '刷新' }}</button>
            </div>
            <p v-if="!plExists" class="hint">未找到 Windows Media Player 歌单文件夹</p>
            <p v-else-if="!playlists.length" class="hint">暂无已有歌单，请用新建</p>
          </template>
          <p class="final" v-if="mode === 'new' && resolved">
            将{{ resolved.existed ? '追加到已有' : '新建' }}「{{ resolved.name }}」
          </p>
          <p class="final" v-else-if="mode === 'append' && appendPath">
            将追加到「{{ playlists.find((p) => p.path === appendPath)?.name || '' }}」
          </p>
          <p class="hint">只在下载成功后写入；WMP 正停在该歌单时切走再切回即可看到。</p>
        </template>
      </section>

      <p v-if="error" class="err">{{ error }}</p>

      <footer>
        <button class="ghost" :disabled="busy" @click="close">取消</button>
        <button class="primary" :disabled="busy" @click="confirm">
          {{ busy ? '加入队列中…' : `开始下载 (${req.tracks.length} 首)` }}
        </button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.dl-card-mask { position: fixed; inset: 0; background: rgba(0,0,0,.28); z-index: 50; display: flex; align-items: center; justify-content: center; }
.dl-card { width: min(560px, calc(100vw - 40px)); max-height: calc(100vh - 60px); overflow: auto; background: #fff; border-radius: 12px; padding: 16px 18px; box-shadow: 0 18px 50px rgba(0,0,0,.25); font-size: 13px; }
.dl-card header { display: flex; align-items: center; justify-content: space-between; }
.dl-card h3 { margin: 0; font-size: 16px; }
.x { border: none; background: transparent; font-size: 20px; color: #999; cursor: pointer; }
.summary { color: #555; margin: 6px 0 12px; }
.row { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; margin: 8px 0; }
.label { width: 62px; color: #666; flex-shrink: 0; }
.opt { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
.opt input { accent-color: #31c27c; }
.path { flex: 1; min-width: 180px; padding: 6px 8px; border: 1px solid #d0d0d0; border-radius: 6px; font-size: 13px; }
.pick, .ghost { padding: 5px 10px; border: 1px solid #d0d0d0; border-radius: 6px; background: #fff; cursor: pointer; font-size: 12px; white-space: nowrap; }
.pick { color: #31c27c; border-color: #31c27c; }
.wmp { border-top: 1px solid #eee; margin-top: 12px; padding-top: 12px; }
.toggle { display: flex; align-items: center; gap: 6px; font-weight: 600; cursor: pointer; }
.toggle input { accent-color: #31c27c; }
.hint { color: #888; font-size: 12px; margin: 4px 0; }
.final { color: #31c27c; font-weight: 600; margin: 6px 0; }
.warn { background: #fff7e0; border: 1px solid #f0d58a; color: #8a6100; border-radius: 8px; padding: 8px 10px; white-space: pre-line; }
.err { color: #d32f2f; }
footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.primary { background: #31c27c; border: none; color: #fff; border-radius: 6px; padding: 7px 18px; cursor: pointer; font-size: 13px; }
.primary:disabled, .ghost:disabled { opacity: .6; cursor: not-allowed; }
</style>