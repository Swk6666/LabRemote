import { useState } from 'react'
import type { HostConfig } from '../../../shared/types'
import { api } from '../api'
import { useApp } from '../context'
import { AsyncButton, Icon, Spinner, useUi } from './ui'
import { hostStatus } from '../hostStatus'

const FOUND_BANNER_MS = 10 * 60_000

const hhmm = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** 「查找新 IP」相关操作，横幅和离线卡片共用 */
export function useDiscoveryActions(host: HostConfig) {
  const { prompt } = useUi()
  const disabledReason = host.jumpHostId
    ? '经跳板机连接的主机暂不支持查找新 IP'
    : !host.hostKeyFingerprint
      ? '还没有成功连接过这台主机，没有记录主机指纹'
      : ''
  return {
    disabledReason,
    start: (): Promise<unknown> => api.discovery.start(host.id),
    custom: async (): Promise<void> => {
      const def = await api.discovery.defaultRanges(host.id)
      const r = await prompt('要查找的范围，用逗号分隔，例如 10.1.2.0/24, 10.1.3.10-10.1.3.200（一次最多 4096 个地址）', {
        title: '在指定范围查找服务器',
        defaultValue: def,
        okText: '开始查找'
      })
      if (r?.trim()) await api.discovery.start(host.id, r.trim())
    }
  }
}

/** 主机页顶部的横幅：正在查找 / 已找到 / IP 被别的机器占用 / 没找到 */
export function DiscoveryBar({ host }: { host: HostConfig }) {
  const { probes, discovery } = useApp()
  const { start, custom, disabledReason } = useDiscoveryActions(host)
  const [dismissed, setDismissed] = useState(0)
  const p = probes[host.id]
  const d = discovery[host.id]
  // 有备用线路能连上时不在这里提示：经那条线路会直接读到服务器的新地址
  const st = hostStatus(host, p)
  const mismatch = st.mismatch
  const offline = st.probed && !st.online && !host.jumpHostId

  const actions = !disabledReason && (
    <>
      <AsyncButton className="small" onClick={start}>
        <Icon name="search" size={14} /> {d && d.status !== 'found' ? '再查一次' : '查找新 IP'}
      </AsyncButton>
      <AsyncButton className="small ghost" onClick={custom}>
        指定范围…
      </AsyncButton>
    </>
  )

  if (d?.status === 'scanning') {
    const pct = d.total ? Math.round((d.scanned / d.total) * 100) : 0
    return (
      <div className="disc-bar info">
        <Spinner />
        <div className="disc-text">
          <div>
            <b>正在查找服务器的新 IP</b>
            {d.reason === 'mismatch' ? `（${d.oldIp} 上现在是别的机器）` : d.reason === 'offline' ? `（${d.oldIp} 连不上）` : ''}
          </div>
          <div className="muted small">
            范围 {d.ranges} · 已查 {d.scanned}/{d.total} · {d.sshHosts} 台开着 SSH · 按主机指纹确认，只读取公钥，不会登录别的机器
          </div>
          <div className="bar disc-progress">
            <div className="bar-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
        <AsyncButton className="small ghost" onClick={() => api.discovery.cancel(host.id)}>
          取消
        </AsyncButton>
      </div>
    )
  }

  const lastMiss = d && (d.status === 'notFound' || d.status === 'error') && d.oldIp === host.host ? d : undefined
  const missText = lastMiss
    ? `${hhmm(lastMiss.finishedAt ?? lastMiss.startedAt)} 在 ${lastMiss.ranges} 中按指纹查找过：${lastMiss.message ?? '没有找到'}` +
      (lastMiss.nextAutoAt ? `。${hhmm(lastMiss.nextAutoAt)} 会再自动查找一次` : '')
    : ''

  if (mismatch) {
    return (
      <div className="disc-bar error">
        <Icon name="alert" />
        <div className="disc-text">
          <b>{host.host} 上现在是另一台机器（主机指纹和记录的不一致）</b>
          <div className="muted small">
            {missText ||
              '多半是服务器的 IP 被重新分配，旧地址给了别人。为了安全不会连接它。' +
                (host.autoDiscover === false ? '可以点「查找新 IP」按指纹找回服务器。' : '')}
            {' '}如果确认是服务器重装了系统，到主机设置 → 高级里重置指纹。
          </div>
        </div>
        {actions}
      </div>
    )
  }

  if (offline && lastMiss) {
    return (
      <div className="disc-bar warn">
        <Icon name="alert" />
        <div className="disc-text">
          <b>连不上 {host.host}，也没有在网段里找到它</b>
          <div className="muted small">{missText}</div>
        </div>
        {actions}
      </div>
    )
  }
  // 「已找到」的提示优先级最低：之后又连不上或 IP 又被占用时，显示新的警告
  if (!offline && d?.status === 'found' && d.finishedAt && d.finishedAt > dismissed && Date.now() - d.finishedAt < FOUND_BANNER_MS && host.host === d.foundIp) {
    return (
      <div className="disc-bar ok">
        <Icon name="check" />
        <div className="disc-text">
          <b>已找到服务器的新 IP</b>
          <div className="muted small">{d.message}</div>
        </div>
        <button className="btn small ghost icon-only" title="关闭" onClick={() => setDismissed(Date.now())}>
          <Icon name="x" size={14} />
        </button>
      </div>
    )
  }

  return null
}
