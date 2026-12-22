// 传输队列界面：文件页底部的「传输」区域，以及侧边栏打开的全部传输列表
import { useEffect, useState } from 'react'
import type { TransferJob } from '../../../shared/types'
import { api, errMsg, formatBytes, formatDuration } from '../api'
import { useApp } from '../context'
import { Empty, Icon, Modal, Tile, useUi } from './ui'

const ORDER: Record<TransferJob['status'], number> = { running: 0, waiting: 1, queued: 2, paused: 3, failed: 4, done: 5, cancelled: 6 }

export const isActive = (j: TransferJob): boolean => j.status === 'running' || j.status === 'waiting' || j.status === 'queued'
const isEnded = (j: TransferJob): boolean => j.status === 'done' || j.status === 'cancelled'

function sortJobs(list: TransferJob[]): TransferJob[] {
  return [...list].sort((a, b) =>
    ORDER[a.status] !== ORDER[b.status] ? ORDER[a.status] - ORDER[b.status] : isEnded(a) ? (b.finishedAt ?? 0) - (a.finishedAt ?? 0) : a.createdAt - b.createdAt
  )
}

function eta(sec: number): string {
  if (sec < 60) return `${Math.max(1, sec)} 秒`
  return formatDuration(sec)
}

const sizeText = (j: TransferJob): string => `${formatBytes(j.transferred)} / ${formatBytes(j.total)}`

function statusText(j: TransferJob, now: number): string {
  const files = j.files > 1 ? ` · ${j.filesDone}/${j.files} 个文件` : ''
  switch (j.status) {
    case 'running':
      if (j.scanning) return '正在列出文件…'
      if (j.verifying) return `正在核对两边内容（sha256）…${files}`
      return `${j.speed ? `${formatBytes(j.speed)}/s` : j.transferred ? '正在传输…' : '正在连接…'}${j.eta != null && j.speed ? ` · 剩余 ${eta(j.eta)}` : ''} · ${sizeText(j)}${files}`
    case 'queued':
      return `排队中${j.transferred ? ` · 已传 ${sizeText(j)}` : ''}`
    case 'paused':
      return `${j.interrupted ? '应用关闭时中断' : '已暂停'}${j.total ? ` · 已传 ${sizeText(j)}，继续会从断点接着传` : ''}`
    case 'waiting': {
      const s = j.nextRetryAt ? Math.max(0, Math.ceil((j.nextRetryAt - now) / 1000)) : 0
      return `网络断开，${s} 秒后自动重连（第 ${j.retries} 次）· 已传 ${sizeText(j)}`
    }
    case 'done': {
      const took = j.startedAt && j.finishedAt ? Math.round((j.finishedAt - j.startedAt) / 1000) : 0
      if (j.skipped && !j.files) return '已有同名文件，全部跳过，没有传输'
      return `已完成 · ${formatBytes(j.total)}${j.files > 1 ? ` · ${j.files} 个文件` : ''}${j.skipped ? ` · 跳过 ${j.skipped} 个同名文件` : ''}${took ? ` · 用时 ${eta(took)}` : ''}${j.resumed ? ' · 断点续传，已校验' : ''}`
    }
    case 'failed':
      return `出错：${j.error ?? '未知错误'}${j.transferred ? `（已传 ${sizeText(j)}，重试会接着传）` : ''}`
    case 'cancelled':
      return '已取消'
  }
}

function JobRow({ job: j, showHost }: { job: TransferJob; showHost?: boolean }) {
  const { toast, confirm } = useUi()
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (j.status !== 'waiting') return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [j.status])
  const up = j.direction === 'up'
  const pct = j.total ? Math.min(100, (j.transferred / j.total) * 100) : j.status === 'done' ? 100 : 0
  const act = (fn: () => Promise<unknown>) => () => void fn().catch((e) => toast(errMsg(e), 'error'))
  const where = up ? `→ ${showHost ? `${j.hostName}:` : ''}${j.dest}` : `${showHost ? `← ${j.hostName}，` : ''}保存到 ${j.dest}`

  return (
    <div className={`xfer ${j.status}`}>
      <Tile icon={up ? 'upload' : 'download'} color={up ? 'blue' : 'green'} />
      <div className="xfer-main">
        <div className="xfer-title">
          <b title={j.name}>{j.name}</b>
          <span className="muted mono" title={where}>
            {where}
          </span>
        </div>
        {!isEnded(j) && (
          <div className="bar">
            <div className={`bar-fill ${j.status === 'failed' ? 'danger' : j.status === 'waiting' || j.status === 'paused' ? 'warn' : ''}`} style={{ width: `${pct}%` }} />
          </div>
        )}
        <div className="xfer-status">
          {statusText(j, now)}
          {j.status === 'running' && j.current && !j.scanning && j.files > 1 && <span className="mono muted"> · {j.current}</span>}
        </div>
      </div>
      <div className="xfer-actions">
        {(j.status === 'running' || j.status === 'queued' || j.status === 'waiting') && (
          <button className="btn ghost small icon-only" title="暂停" onClick={act(() => api.transfer.pause(j.id))}>
            <Icon name="pause" size={14} />
          </button>
        )}
        {(j.status === 'paused' || j.status === 'failed' || j.status === 'waiting') && (
          <button
            className="btn ghost small icon-only"
            title={j.status === 'failed' ? '重试（从断点接着传）' : j.status === 'waiting' ? '立即重试' : '继续'}
            onClick={act(() => api.transfer.resume(j.id))}
          >
            <Icon name={j.status === 'paused' ? 'play' : 'refresh'} size={14} />
          </button>
        )}
        {j.status === 'done' && !up && (
          <button className="btn ghost small icon-only" title="在文件管理器中显示" onClick={act(() => api.transfer.reveal(j.id))}>
            <Icon name="folder" size={14} />
          </button>
        )}
        {!isEnded(j) && j.status !== 'failed' ? (
          <button
            className="btn ghost small icon-only"
            title="取消"
            onClick={act(async () => {
              if (j.transferred > 0 && !(await confirm('取消后会删除没传完的临时文件，已经传完的文件保留。确定取消？', { okText: '取消传输', danger: true })))
                return
              await api.transfer.cancel(j.id)
            })}
          >
            <Icon name="x" size={14} />
          </button>
        ) : (
          <button
            className="btn ghost small icon-only"
            title={j.status === 'failed' ? '移除（删除没传完的临时文件）' : '从列表移除'}
            onClick={act(() => api.transfer.remove(j.id))}
          >
            <Icon name={j.status === 'failed' ? 'trash' : 'x'} size={14} />
          </button>
        )}
      </div>
    </div>
  )
}

export function TransferList({ jobs, showHost }: { jobs: TransferJob[]; showHost?: boolean }) {
  return (
    <div className="xfer-list">
      {sortJobs(jobs).map((j) => (
        <JobRow key={j.id} job={j} showHost={showHost} />
      ))}
    </div>
  )
}

/** 一句话汇总：2 个进行中 · 12.3 MB/s */
export function summary(jobs: TransferJob[]): string {
  const active = jobs.filter(isActive)
  const speed = active.reduce((a, j) => a + (j.status === 'running' ? j.speed : 0), 0)
  const paused = jobs.filter((j) => j.status === 'paused' || j.status === 'failed').length
  const parts: string[] = []
  if (active.length) parts.push(`${active.length} 个进行中`)
  if (speed) parts.push(`${formatBytes(speed)}/s`)
  if (paused) parts.push(`${paused} 个暂停或出错`)
  return parts.join(' · ') || '全部完成'
}

/** 文件页底部：这台主机的传输 */
export function TransferDock({ hostId }: { hostId: string }) {
  const { transfers, openTransfers } = useApp()
  const { toast } = useUi()
  const jobs = transfers.filter((j) => j.hostId === hostId)
  if (!jobs.length) return null
  const others = transfers.filter((j) => j.hostId !== hostId && isActive(j)).length
  return (
    <div className="xfer-dock">
      <div className="xfer-dock-head">
        <Icon name="layers" size={14} />
        <b>传输</b>
        <span className="muted small">{summary(jobs)}</span>
        <span className="flex1" />
        {others > 0 && (
          <button className="btn ghost small" onClick={openTransfers}>
            其他主机 {others} 个
          </button>
        )}
        {jobs.some(isEnded) && (
          <button className="btn ghost small" onClick={() => api.transfer.clearFinished().catch((e) => toast(errMsg(e), 'error'))}>
            清除已完成
          </button>
        )}
      </div>
      <TransferList jobs={jobs} />
    </div>
  )
}

/** 全部传输（侧边栏打开） */
export function TransfersModal({ onClose }: { onClose: () => void }) {
  const { transfers } = useApp()
  const { toast } = useUi()
  return (
    <Modal
      title="传输"
      width={720}
      onClose={onClose}
      footer={
        <>
          <span className="muted small flex1">暂停、断网或关掉应用后再继续，都会从断点接着传</span>
          {transfers.some(isEnded) && (
            <button className="btn" onClick={() => api.transfer.clearFinished().catch((e) => toast(errMsg(e), 'error'))}>
              清除已完成
            </button>
          )}
          <button className="btn primary" onClick={onClose}>
            完成
          </button>
        </>
      }
    >
      {transfers.length ? <TransferList jobs={transfers} showHost /> : <Empty>没有传输任务。在主机的「文件」页上传或下载后会显示在这里</Empty>}
    </Modal>
  )
}
