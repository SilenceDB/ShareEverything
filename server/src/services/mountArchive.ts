/**
 * ShareEverything - 磁盘资源发布与 Web 分享平台
 *
 * @author SilenceDB
 * @license Apache-2.0
 * SPDX-License-Identifier: Apache-2.0
 * Copyright 2026 SilenceDB
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { WriteStream } from 'node:fs'
import type { Readable } from 'node:stream'
import { config } from '../config.js'
import { AppError } from '../utils/fs.js'
import { createArchiveStream, type ArchivePlan, type ZipMode } from '../utils/zip.js'
import { acquireSlot } from './archive.js'

/**
 * 磁盘发布的目录打包任务（内存态）。
 *
 * 界面把「压缩」与「下载」拆成两个阶段：先在服务端把 ZIP 压好并展示进度，
 * 压满后自动切到下载。和公开分享的后台任务（services/archive.ts，落库 + 临时文件）
 * 相比，这里的任务只服务于当前登录会话的一次性交互，所以不落库：
 * 任务表只存在于进程内存，取消即删，过期自动清理，避免为此改历史库结构。
 *
 * 打包字节流仍复用 createArchiveStream()，只是 pipe 的目标换成了临时文件。
 * 压完的文件走 streamFile()，天然支持 Range 断点续传。
 */

export type MountJobStatus = 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'CANCELED'

export interface MountArchiveJob {
  id: string
  mountId: string
  userId: string
  sub: string
  mode: ZipMode
  zipName: string
  status: MountJobStatus
  fileCount: number
  dirCount: number
  totalBytes: number
  zipBytes: number | null
  processedFiles: number
  processedBytes: number
  error: string | null
  createdAt: number
  expiresAt: number
  zipPath: string | null
  plan: ArchivePlan
  abort: AbortController
  stream?: Readable
  out?: WriteStream
}

export interface MountArchiveJobDto {
  id: string
  mountId: string
  sub: string
  mode: ZipMode
  zipName: string
  status: MountJobStatus
  fileCount: number
  dirCount: number
  totalBytes: number
  zipBytes: number | null
  processedFiles: number
  processedBytes: number
  percent: number
  error: string | null
  expiresAt: number
}

export interface CreateMountJobInput {
  mountId: string
  userId: string
  sub: string
  mode: ZipMode
  zipName: string
  plan: ArchivePlan
}

const jobs = new Map<string, MountArchiveJob>()

function jobDir(): string {
  return path.join(config.archiveRoot, 'mounts')
}

function jobZipPath(id: string): string {
  return path.join(jobDir(), `${id}.zip`)
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** 删除任务留下的临时文件；Windows 上写流句柄释放有延迟，多试两次 */
async function removeJobFiles(id: string): Promise<void> {
  const base = path.join(jobDir(), id)
  for (let i = 0; i < 3; i++) {
    await fsp.rm(`${base}.zip`, { force: true }).catch(() => {})
    await fsp.rm(`${base}.zip.part`, { force: true }).catch(() => {})
    if (i < 2) await delay(60)
  }
}

export function mountJobDto(job: MountArchiveJob): MountArchiveJobDto {
  let percent = 0
  if (job.status === 'READY') {
    percent = 100
  } else if (job.status === 'RUNNING') {
    if (job.totalBytes > 0) {
      // 数据读完还要写中央目录 / 收尾，压缩阶段最多停在 99，压满后才跳入下载
      percent = Math.min(99, Math.round((job.processedBytes * 100) / job.totalBytes))
    } else if (job.fileCount > 0) {
      percent = Math.min(99, Math.round((job.processedFiles * 100) / job.fileCount))
    }
  }
  return {
    id: job.id,
    mountId: job.mountId,
    sub: job.sub,
    mode: job.mode,
    zipName: job.zipName,
    status: job.status,
    fileCount: job.fileCount,
    dirCount: job.dirCount,
    totalBytes: job.totalBytes,
    zipBytes: job.zipBytes,
    processedFiles: job.processedFiles,
    processedBytes: job.processedBytes,
    percent,
    error: job.error,
    expiresAt: job.expiresAt,
  }
}

/**
 * 建一个打包任务。同一用户对同一目标、同一档位复用已有任务：
 * 已经压好的直接返回（秒开），正在压的共享同一份进度。
 */
export function createMountArchiveJob(input: CreateMountJobInput): MountArchiveJobDto {
  const now = Date.now()
  const ttl = Math.max(1, config.archiveJobTtlHours) * 3600_000

  for (const j of jobs.values()) {
    if (
      j.mountId !== input.mountId ||
      j.userId !== input.userId ||
      j.sub !== input.sub ||
      j.mode !== input.mode
    ) {
      continue
    }
    if (j.expiresAt <= now) continue
    if (j.status === 'QUEUED' || j.status === 'RUNNING') return mountJobDto(j)
    if (j.status === 'READY' && j.zipPath && fs.existsSync(j.zipPath)) return mountJobDto(j)
  }

  const busy = [...jobs.values()].filter((j) => j.status === 'QUEUED' || j.status === 'RUNNING').length
  if (busy >= Math.max(1, config.archiveMaxJobs)) {
    throw new AppError('当前打包任务已满，请稍后再试', 429)
  }

  const job: MountArchiveJob = {
    id: crypto.randomUUID(),
    mountId: input.mountId,
    userId: input.userId,
    sub: input.sub,
    mode: input.mode,
    zipName: input.zipName,
    status: 'QUEUED',
    fileCount: input.plan.fileCount,
    dirCount: input.plan.dirCount,
    totalBytes: input.plan.totalBytes,
    zipBytes: null,
    processedFiles: 0,
    processedBytes: 0,
    error: null,
    createdAt: now,
    expiresAt: now + ttl,
    zipPath: null,
    plan: input.plan,
    abort: new AbortController(),
  }
  jobs.set(job.id, job)
  void runJob(job)
  return mountJobDto(job)
}

/** 取任务并校验归属（仅本人、仅对应发布项）；过期或不存在一律 404 */
export function getMountArchiveJob(mountId: string, userId: string, jobId: string): MountArchiveJob {
  const job = jobs.get(jobId)
  if (!job || job.mountId !== mountId || job.userId !== userId) {
    throw new AppError('打包任务不存在', 404)
  }
  if (job.expiresAt <= Date.now() && job.status !== 'QUEUED' && job.status !== 'RUNNING') {
    void disposeJob(job)
    throw new AppError('打包任务不存在', 404)
  }
  return job
}

async function disposeJob(job: MountArchiveJob): Promise<void> {
  jobs.delete(job.id)
  if (job.status === 'QUEUED' || job.status === 'RUNNING') {
    job.status = 'CANCELED'
    job.abort.abort()
    job.stream?.destroy()
    job.out?.destroy()
  }
  await removeJobFiles(job.id)
}

/** 取消并删除任务：正在压缩的会立刻中止，临时文件一并清理 */
export async function cancelMountArchiveJob(
  mountId: string,
  userId: string,
  jobId: string,
): Promise<void> {
  const job = getMountArchiveJob(mountId, userId, jobId)
  jobs.delete(job.id)
  job.status = 'CANCELED'
  job.abort.abort()
  job.stream?.destroy()
  job.out?.destroy()
  await removeJobFiles(job.id)
}

/** 真正干活的地方：把 ZIP 写到临时文件，进度通过 onProgress 实时更新在内存任务上 */
async function runJob(job: MountArchiveJob): Promise<void> {
  let release: (() => void) | null = null
  let out: WriteStream | null = null
  let outClosed: Promise<void> = Promise.resolve()
  try {
    release = await acquireSlot()
    if (job.abort.signal.aborted) return

    job.status = 'RUNNING'
    const finalPath = jobZipPath(job.id)
    const tmpPath = `${finalPath}.part`
    await fsp.mkdir(path.dirname(finalPath), { recursive: true })
    // 排队期间任务可能已被取消
    if (job.abort.signal.aborted) return

    out = fs.createWriteStream(tmpPath)
    job.out = out
    outClosed = new Promise<void>((resolve) => {
      out!.once('close', () => resolve())
    })

    const signal = job.abort.signal
    await new Promise<void>((resolve, reject) => {
      const stream = createArchiveStream(job.plan, {
        signal,
        onProgress: (filesDone, bytesDone) => {
          job.processedFiles = filesDone
          job.processedBytes = bytesDone
        },
      })
      job.stream = stream

      const onAbort = () => {
        stream.destroy()
        out?.destroy(new Error('ARCHIVE_ABORTED'))
        reject(new Error('ARCHIVE_ABORTED'))
      }
      const cleanup = () => signal.removeEventListener('abort', onAbort)
      signal.addEventListener('abort', onAbort, { once: true })
      stream.on('error', (err) => {
        cleanup()
        reject(err)
      })
      out!.on('error', (err) => {
        cleanup()
        reject(err)
      })
      out!.on('finish', () => {
        cleanup()
        resolve()
      })
      stream.pipe(out!)
    })

    // 等文件句柄真正释放，再改名（Windows 上句柄没关就改名会报占用）
    await outClosed
    if (signal.aborted) return

    const stat = await fsp.stat(tmpPath)
    await fsp.rename(tmpPath, finalPath)
    job.zipPath = finalPath
    job.zipBytes = stat.size
    job.processedFiles = job.fileCount
    job.processedBytes = job.totalBytes
    job.status = 'READY'
  } catch (e: any) {
    // 用户取消导致的错误不算失败，状态保持 CANCELED
    if (!job.abort.signal.aborted && job.status !== 'CANCELED') {
      job.status = 'FAILED'
      job.error = e?.message ?? '打包失败'
    }
  } finally {
    job.stream = undefined
    job.out = undefined
    if (out) {
      if (!out.closed) {
        out.destroy()
        await Promise.race([outClosed, delay(300)])
      }
    }
    if (job.status !== 'READY') {
      // 失败 / 取消：把 .part 和半成品都清掉
      await removeJobFiles(job.id)
    }
    release?.()
  }
}

/** 清理过期任务，并清掉进程异常退出留下的孤儿文件 */
export async function cleanupMountArchiveJobs(): Promise<number> {
  const now = Date.now()
  let removed = 0
  for (const job of [...jobs.values()]) {
    if (job.status === 'QUEUED' || job.status === 'RUNNING') continue
    if (job.expiresAt > now) continue
    jobs.delete(job.id)
    await removeJobFiles(job.id)
    removed++
  }

  try {
    const dir = jobDir()
    const cutoff = Date.now() - Math.max(1, config.archiveJobTtlHours) * 3600_000
    const names = await fsp.readdir(dir)
    for (const name of names) {
      const abs = path.join(dir, name)
      const st = await fsp.stat(abs).catch(() => null)
      if (st && st.mtimeMs < cutoff) await fsp.rm(abs, { force: true }).catch(() => {})
    }
  } catch {
    /* 目录还不存在，跳过 */
  }
  return removed
}

/** 启动时 mounts 目录里不可能有活任务，全部是上次进程留下的，直接清空 */
async function purgeMountArchiveFiles(): Promise<void> {
  try {
    const dir = jobDir()
    const names = await fsp.readdir(dir)
    for (const name of names) {
      await fsp.rm(path.join(dir, name), { force: true, recursive: true }).catch(() => {})
    }
  } catch {
    /* 目录还不存在，跳过 */
  }
}

export function startMountArchiveCleanup(): void {
  void purgeMountArchiveFiles()
  const ms = Math.max(1, config.archiveCleanupIntervalMinutes) * 60_000
  const timer = setInterval(() => {
    void cleanupMountArchiveJobs()
  }, ms)
  timer.unref?.()
}
