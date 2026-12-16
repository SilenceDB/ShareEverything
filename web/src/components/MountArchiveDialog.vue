<!--
  ShareEverything - 磁盘资源发布与 Web 分享平台

  @author SilenceDB
  @license Apache-2.0
  SPDX-License-Identifier: Apache-2.0
  Copyright 2026 SilenceDB
-->

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus'
import {
  api,
  type ArchiveMode,
  type ArchivePlanResult,
  type MountArchiveJobInfo,
} from '../api'
import { nativeDownload, startDownload } from '../utils/downloader'
import type { TransferControl } from '../utils/uploader'
import { humanSize } from '../utils/format'

/**
 * 磁盘发布的目录下载弹窗：把「压缩」与「下载」拆成直观的两步。
 *
 *   1. 压缩：服务端按选定档位把目录打成 ZIP，轮询展示实时进度，随时可以取消；
 *   2. 下载：压缩完成后（进度满）自动切入下载，同样显示进度与速度。
 *
 * 压缩任务只活在服务端内存中（services/mountArchive.ts），取消或关闭弹窗即清理。
 * 压缩结果是磁盘上的普通文件，所以下载阶段天然支持 Range 断点续传。
 */
const props = defineProps<{
  modelValue: boolean
  mountId: string
  /** 相对挂载根的子路径；空串表示整个目录本身 */
  sub: string
  /** 列表里显示的名称，用来生成压缩包文件名 */
  name: string
}>()

const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>()

const { t } = useI18n()

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v),
})

type Phase = 'plan' | 'packing' | 'downloading'
const phase = ref<Phase>('plan')

const mode = ref<ArchiveMode>('smart')
const plan = ref<ArchivePlanResult | null>(null)
const planLoading = ref(false)
const planError = ref('')

const job = ref<MountArchiveJobInfo | null>(null)
const jobError = ref('')
let pollTimer: number | undefined

const control = ref<TransferControl | null>(null)
const downloading = ref(false)
/** 浏览器不支持流式落盘、已交给原生下载：压缩结果留给浏览器读，不立即删除 */
const handedToBrowser = ref(false)
const loaded = ref(0)
const total = ref(0)
const speed = ref(0)
const downError = ref('')

/** 正在删除服务端任务的请求数：删完之前不允许立刻重新发起，避免复用/删掉同一个任务 */
const pendingDiscards = ref(0)
let planSeq = 0

const modeOptions = computed<Array<{ value: ArchiveMode; label: string }>>(() => [
  { value: 'smart', label: t('share.mode.smart') },
  { value: 'store', label: t('share.mode.store') },
  { value: 'deflate', label: t('share.mode.deflate') },
])

const zipName = computed(
  () => `${(props.name || 'archive').replace(/[\\/:*?"<>|]/g, '_')}.zip`,
)
const packPercent = computed(() => job.value?.percent ?? 0)
const downPercent = computed(() =>
  total.value ? Math.min(100, Math.round((loaded.value * 100) / total.value)) : 0,
)
const canStart = computed(
  () =>
    !!plan.value &&
    !plan.value.truncated &&
    !planLoading.value &&
    phase.value === 'plan' &&
    pendingDiscards.value === 0,
)

const truncatedText = computed(() => {
  const p = plan.value
  if (!p?.truncated) return ''
  if (p.truncatedBy === 'files') return t('share.truncatedFiles', { n: p.limits.maxFiles })
  if (p.truncatedBy === 'bytes') {
    return t('share.truncatedBytes', { size: humanSize(p.limits.maxTotalBytes) })
  }
  return t('share.truncatedDepth', { n: p.limits.maxDepth })
})

async function loadPlan() {
  if (!props.mountId) return
  const seq = ++planSeq
  planError.value = ''
  jobError.value = ''
  downError.value = ''
  planLoading.value = true
  plan.value = null
  try {
    const res = await api.mounts.archivePlan(props.mountId, props.sub, mode.value)
    // 快速换档位时只认最后一次请求的结果
    if (seq === planSeq) plan.value = res
  } catch (e: any) {
    if (seq === planSeq) planError.value = e.message
  } finally {
    if (seq === planSeq) planLoading.value = false
  }
}

function stopPolling() {
  if (pollTimer !== undefined) {
    window.clearInterval(pollTimer)
    pollTimer = undefined
  }
}

/** 删除一个不在 job.value 里的任务（例如弹窗关闭瞬间才创建出来的），同样受 pendingDiscards 保护 */
function removeDetached(jobId: string) {
  pendingDiscards.value++
  void api.mounts.jobs
    .remove(props.mountId, jobId)
    .catch(() => {})
    .finally(() => {
      pendingDiscards.value--
    })
}

/** 删除服务端任务（同时清掉临时压缩文件）；job.value 要等请求结束才清空，避免竞态 */
async function discardJob() {
  const j = job.value
  if (!j) return
  pendingDiscards.value++
  try {
    await api.mounts.jobs.remove(props.mountId, j.id).catch(() => {})
    if (job.value?.id === j.id) job.value = null
  } finally {
    pendingDiscards.value--
  }
}

async function startPacking() {
  if (!canStart.value) return
  stopPolling()
  jobError.value = ''
  downError.value = ''
  job.value = null
  phase.value = 'packing'
  try {
    const created = await api.mounts.jobs.create(props.mountId, props.sub, mode.value)
    // 等待响应期间弹窗被关掉 / 用户已取消：把刚建出来的任务顺手取消
    if (!props.modelValue || phase.value !== 'packing') {
      removeDetached(created.id)
      return
    }
    job.value = created
    if (created.status === 'READY') {
      onJobReady(created)
      return
    }
    if (created.status === 'FAILED') {
      jobError.value = created.error || t('share.archiveFailed')
      void discardJob()
      phase.value = 'plan'
      return
    }
    pollTimer = window.setInterval(() => void pollJob(), 400)
    void pollJob()
  } catch (e: any) {
    if (!props.modelValue || phase.value !== 'packing') return
    phase.value = 'plan'
    jobError.value = e.message
  }
}

async function pollJob() {
  const current = job.value
  if (!current) return
  try {
    const j = await api.mounts.jobs.status(props.mountId, current.id)
    // 响应回来时用户可能已经取消或关闭，丢弃过期结果
    if (phase.value !== 'packing' || !job.value || job.value.id !== j.id) return
    job.value = j
    if (j.status === 'READY') {
      stopPolling()
      onJobReady(j)
    } else if (j.status === 'FAILED') {
      stopPolling()
      phase.value = 'plan'
      jobError.value = j.error || t('share.archiveFailed')
      void discardJob()
    }
  } catch (e: any) {
    if (phase.value !== 'packing' || !job.value) return
    stopPolling()
    phase.value = 'plan'
    jobError.value = e.message
    void discardJob()
  }
}

/** 压缩进度满了：自动进入下载阶段 */
function onJobReady(j: MountArchiveJobInfo) {
  phase.value = 'downloading'
  handedToBrowser.value = false
  downError.value = ''
  startDownloadJob(j)
}

function startDownloadJob(j: MountArchiveJobInfo) {
  downError.value = ''
  loaded.value = 0
  total.value = Number(j.zipBytes ?? 0)
  speed.value = 0
  downloading.value = true

  const url = api.mounts.jobs.fileUrl(props.mountId, j.id)
  control.value = startDownload(url, j.zipName || zipName.value, {
    onUpdate: (s) => {
      loaded.value = s.loaded
      if (s.size) total.value = s.size
      speed.value = s.speed
      if (s.status === 'error') {
        downloading.value = false
        downError.value = s.error ?? t('common.downloadFailed')
        // 压缩结果已失效：丢掉任务，回到压缩前重新来（错误文案在预检区展示）
        if (s.errorStatus === 404 || s.errorStatus === 410) {
          jobError.value = downError.value
          phase.value = 'plan'
          void discardJob()
        }
      }
      if (s.status === 'done' || s.status === 'canceled') downloading.value = false
    },
    onDone: () => {
      downloading.value = false
      ElMessage.success(t('common.downloadDone'))
      // 下载完成即清理服务端的压缩结果，并自动关闭弹窗
      void discardJob()
      phase.value = 'plan'
      visible.value = false
    },
    // 浏览器不支持流式落盘（Firefox / Safari）：交回原生下载；
    // 压缩结果先留着，避免浏览器还没开始读就被删掉，交给过期清理兜底
    onFallback: () => {
      handedToBrowser.value = true
      downloading.value = false
      nativeDownload(url)
      phase.value = 'plan'
      job.value = null
      visible.value = false
    },
  })
}

function retryDownload() {
  const j = job.value
  if (!j) return
  downError.value = ''
  startDownloadJob(j)
}

async function cancelPacking() {
  stopPolling()
  jobError.value = ''
  await discardJob()
  if (props.modelValue) phase.value = 'plan'
}

async function cancelDownloading() {
  control.value?.cancel()
  control.value = null
  downloading.value = false
  downError.value = ''
  loaded.value = 0
  total.value = 0
  speed.value = 0
  await discardJob()
  if (props.modelValue) phase.value = 'plan'
}

function resetState() {
  stopPolling()
  control.value?.cancel()
  control.value = null
  downloading.value = false
  handedToBrowser.value = false
  loaded.value = 0
  total.value = 0
  speed.value = 0
  downError.value = ''
  jobError.value = ''
  job.value = null
  phase.value = 'plan'
  planError.value = ''
  planLoading.value = false
  plan.value = null
  // 让还在飞的预检响应失效
  planSeq++
}

function onClosed() {
  stopPolling()
  control.value?.cancel()
  control.value = null
  const active = phase.value
  const current = job.value
  const keepForBrowser = handedToBrowser.value
  // 压缩中 / 下载中关闭弹窗：取消服务端任务，别让服务器白压；
  // 已经交给浏览器原生下载的保留文件，交给过期清理
  if (current && !keepForBrowser && (active === 'packing' || active === 'downloading')) {
    removeDetached(current.id)
  }
  resetState()
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) {
      onClosed()
      return
    }
    resetState()
    // 每次打开都回到默认档位：上一次选「高压缩」不该悄悄影响下一次。
    // 改了档位就交给下面的 mode watcher 去重新预检，避免这里再调一次。
    if (mode.value !== 'smart') mode.value = 'smart'
    else void loadPlan()
  },
)

watch(mode, () => {
  // 换档位要重新预检：压缩后大小与可压缩文件数都变了
  if (props.modelValue && phase.value === 'plan') void loadPlan()
})

onUnmounted(() => {
  stopPolling()
  control.value?.cancel()
})
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="t('mounts.downloadTitle')"
    width="min(460px, 92vw)"
    :close-on-click-modal="phase === 'plan'"
  >
    <div class="target">
      <span class="label">{{ t('mounts.downloadTarget') }}</span>
      <span class="name" :title="name">{{ name }}</span>
    </div>

    <div class="steps">
      <span
        class="step"
        :class="{ active: phase === 'packing' || phase === 'downloading', done: phase === 'downloading' }"
      >
        <span class="dot">1</span>{{ t('mounts.stepPack') }}
      </span>
      <span class="arrow">→</span>
      <span class="step" :class="{ active: phase === 'downloading' }">
        <span class="dot">2</span>{{ t('mounts.stepDownload') }}
      </span>
    </div>

    <!-- 第一步之前：预检 + 压缩档位 -->
    <template v-if="phase === 'plan'">
      <div v-if="planLoading" class="hint">{{ t('share.planning') }}</div>
      <el-alert v-else-if="planError" type="error" :closable="false" :title="planError" />

      <template v-else-if="plan">
        <div class="stat">
          <span>{{ t('share.statFiles', plan.fileCount) }}</span>
          <span v-if="plan.dirCount">· {{ t('share.statDirs', plan.dirCount) }}</span>
          <span>· {{ t('share.statTotal', { size: humanSize(plan.totalBytes) }) }}</span>
        </div>
        <div class="stat sub">
          {{
            t('share.zipApprox', {
              size: plan.zipBytes != null ? humanSize(plan.zipBytes) : t('share.zipUnknown'),
            })
          }}
          <template v-if="plan.skipped"> · {{ t('share.skipped', plan.skipped) }}</template>
        </div>

        <el-alert
          v-if="plan.truncated"
          class="warn"
          type="warning"
          :closable="false"
          :title="truncatedText"
        />

        <div class="row">
          <span class="label">{{ t('share.modeLabel') }}</span>
          <el-select v-model="mode" size="small" class="mode">
            <el-option v-for="o in modeOptions" :key="o.value" :label="o.label" :value="o.value" />
          </el-select>
        </div>
        <div class="hint">
          {{ plan.suggestAsync ? t('mounts.downloadLargeHint') : t('mounts.downloadHint') }}
        </div>
      </template>

      <el-alert v-if="jobError" class="warn" type="error" :closable="false" :title="jobError" />
    </template>

    <!-- 第一步：压缩进度（可取消） -->
    <template v-else-if="phase === 'packing'">
      <div v-if="plan" class="stat">
        <span>{{ t('share.statFiles', job?.fileCount ?? plan.fileCount) }}</span>
        <span v-if="job?.dirCount ?? plan.dirCount">
          · {{ t('share.statDirs', job?.dirCount ?? plan.dirCount) }}
        </span>
        <span>
          · {{ t('share.statTotal', { size: humanSize(job?.totalBytes ?? plan.totalBytes) }) }}
        </span>
      </div>
      <el-progress class="bar" :percentage="packPercent" :stroke-width="10" :striped="true" />
      <div class="hint">
        <template v-if="job">
          {{ job.status === 'QUEUED' ? t('share.queued') : t('mounts.packPhase') }} ·
          {{ t('share.jobProgress', { done: job.processedFiles, total: job.fileCount }) }} ·
          {{
            t('mounts.packBytes', {
              done: humanSize(job.processedBytes),
              total: humanSize(job.totalBytes),
            })
          }}
        </template>
        <template v-else>{{ t('share.queued') }}</template>
      </div>
      <div class="hint">{{ t('mounts.packHint') }}</div>
    </template>

    <!-- 第二步：压缩完成，自动进入下载 -->
    <template v-else>
      <div class="phase-title">{{ t('mounts.downloadPhase') }}</div>
      <el-progress class="bar" :percentage="downPercent" :stroke-width="10" />
      <div class="hint">
        {{ t('share.downloading', { size: humanSize(loaded) }) }}
        <template v-if="total"> {{ t('share.ofTotal', { size: humanSize(total) }) }}</template>
        <template v-if="speed"> {{ t('share.speed', { speed: humanSize(speed) }) }}</template>
        · {{ t('share.resumable') }}
      </div>
      <el-alert v-if="downError" class="warn" type="error" :closable="false" :title="downError" />
    </template>

    <template #footer>
      <template v-if="phase === 'plan'">
        <el-button @click="visible = false">{{ t('common.close') }}</el-button>
        <el-button type="primary" :disabled="!canStart" :loading="planLoading" @click="startPacking">
          {{ t('share.packAndDownload') }}
        </el-button>
      </template>
      <template v-else-if="phase === 'packing'">
        <el-button :loading="pendingDiscards > 0" @click="cancelPacking">
          {{ t('share.cancelPack') }}
        </el-button>
      </template>
      <template v-else>
        <el-button @click="cancelDownloading">{{ t('common.cancel') }}</el-button>
        <el-button v-if="downError && job" type="primary" @click="retryDownload">
          {{ t('mounts.retryDownload') }}
        </el-button>
      </template>
    </template>
  </el-dialog>
</template>

<style scoped>
.target {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-bottom: 12px;
  font-size: 13px;
}
.target .name {
  font-weight: 600;
  color: #303133;
  word-break: break-all;
}
.steps {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
  font-size: 12px;
  color: #909399;
}
.steps .step {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.steps .dot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #e4e7ed;
  color: #909399;
  font-size: 11px;
}
.steps .step.active {
  color: #409eff;
}
.steps .step.active .dot {
  background: #409eff;
  color: #fff;
}
.steps .step.done {
  color: #67c23a;
}
.steps .step.done .dot {
  background: #67c23a;
  color: #fff;
}
.steps .arrow {
  color: #c0c4cc;
}
.stat {
  font-size: 13px;
  color: #303133;
  margin-bottom: 4px;
}
.stat.sub {
  font-size: 12px;
  color: #909399;
  margin-bottom: 12px;
}
.label {
  font-size: 12px;
  color: #606266;
}
.row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}
.mode {
  flex: 1;
}
.hint {
  font-size: 12px;
  color: #909399;
  line-height: 1.6;
  margin: 6px 0;
}
.warn {
  margin-bottom: 10px;
}
.bar {
  margin: 10px 0;
}
.phase-title {
  font-size: 13px;
  font-weight: 600;
  color: #303133;
}
</style>
