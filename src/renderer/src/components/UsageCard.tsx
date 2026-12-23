// 概览里的「谁在用」：按人列出启动的进程和占用。只有在主机设置里勾选了「这台机器由我管理」才显示
import { useState } from 'react'
import type { HostConfig, HostUsage, UsagePerson, UsageRow } from '../../../shared/types'
import { api, errMsg, formatBytes, formatDuration } from '../api'
import { usePolling } from '../usePolling'
import { AsyncButton, Icon, Spinner, Tile } from './ui'

const cores = (cpu: number): string => (cpu >= 100 ? `${(cpu / 100).toFixed(1)} 核` : `${cpu.toFixed(cpu > 0 && cpu < 10 ? 1 : 0)}%`)
const vram = (mb: number): string => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`)

export function UsageCard({ host, visible }: { host: HostConfig; visible: boolean }) {
  const [usage, setUsage] = useState<HostUsage | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = async (): Promise<void> => {
    try {
      setUsage(await api.monitor.usage(host.id))
      setError(null)
    } catch (e) {
      setError(errMsg(e))
    }
  }
  usePolling(load, 8000, visible)

  return (
    <div className="card usage-card">
      <div className="card-title">
        <Tile icon="eye" color="purple" /> 谁在用
        <span className="muted small">谁启动了什么、占用多少</span>
      </div>
      {error && (
        <div className="row">
          <span className="muted small flex1">读取失败：{error}</span>
          <AsyncButton className="small" onClick={load}>
            重试
          </AsyncButton>
        </div>
      )}
      {!usage && !error && (
        <div className="muted small">
          <Spinner /> 正在读取…
        </div>
      )}
      {usage?.people.map((p) => (
        <Person key={p.id} p={p} />
      ))}
      {usage && !usage.people.length && <div className="muted small">现在没有人在用这台机器</div>}
      {!!usage?.otherAccounts.length && (
        <div className="muted small">
          另有其他系统账号的进程，当前账号没有权限看是谁启动的：{usage.otherAccounts.map((o) => `${o.user}（${o.count} 个）`).join('、')}
        </div>
      )}
    </div>
  )
}

function Person({ p }: { p: UsagePerson }) {
  const [open, setOpen] = useState(false)
  const idleCount = p.idle.reduce((a, r) => a + r.pids.length, 0)
  return (
    <div className="usage-person">
      <div className="usage-head">
        <b>{p.name}</b>
        {p.desktop && <span className="pill ok">正在用远程桌面</span>}
        {p.via === 'addr' && (
          <span className="pill" title="没有登录记录可查，按来源地址推断">
            按地址推断
          </span>
        )}
        {p.via === 'key' && (
          <span className="pill" title="不是从新版 LabRemote 启动的，显示的是登录密钥的备注">
            按登录密钥
          </span>
        )}
        {p.detail && <span className="muted small ellipsis">{p.detail}</span>}
        <span className="flex1" />
        <span className="usage-total num">
          CPU {cores(p.cpu)} · 内存 {formatBytes(p.mem)}
          {p.gpuMem > 0 && ` · 显存 ${vram(p.gpuMem)}`}
        </span>
      </div>
      {(p.rows.length > 0 || open) && (
        <table className="table compact usage-table">
          <thead>
            <tr>
              <th>进程</th>
              <th>在哪启动的</th>
              <th>CPU</th>
              <th>内存</th>
              <th>显存</th>
              <th>已运行</th>
            </tr>
          </thead>
          <tbody>
            {(open ? [...p.rows, ...p.idle] : p.rows).map((r) => (
              <Row key={`${r.where}\n${r.label}`} r={r} />
            ))}
          </tbody>
        </table>
      )}
      {idleCount > 0 && (
        <button className="btn ghost small usage-more" onClick={() => setOpen(!open)}>
          <Icon name={open ? 'up' : 'layers'} size={13} />
          {open ? '收起' : `${p.rows.length ? '另有 ' : ''}${idleCount} 个几乎不占资源的进程`}
        </button>
      )}
    </div>
  )
}

function Row({ r }: { r: UsageRow }) {
  return (
    <tr>
      <td className="mono ellipsis" title={`PID ${r.pids.slice(0, 20).join('、')}${r.pids.length > 20 ? ' …' : ''}`}>
        {r.label}
        {r.pids.length > 1 && <span className="muted"> ×{r.pids.length}</span>}
      </td>
      <td className="ellipsis" title={r.where}>
        {r.where}
      </td>
      <td className="num">{cores(r.cpu)}</td>
      <td className="num">{formatBytes(r.mem)}</td>
      <td className="num" title={r.gpus.length ? `GPU ${r.gpus.map((i) => `#${i}`).join('、')}` : undefined}>
        {r.gpuMem > 0 ? vram(r.gpuMem) : <span className="muted">—</span>}
      </td>
      <td className="num">{formatDuration(r.ageSec)}</td>
    </tr>
  )
}
