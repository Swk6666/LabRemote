import { useState } from 'react'
import type { HostConfig } from '../../../shared/types'
import { api } from '../api'
import { useApp } from '../context'
import { AsyncButton, Icon, useUi } from './ui'
import { Overview } from './Overview'
import { DockerPanel } from './DockerPanel'
import { FilesPanel } from './FilesPanel'
import { ForwardsPanel } from './ForwardsPanel'
import { SnippetsPanel } from './SnippetsPanel'
import { SessionsPanel } from './SessionsPanel'
import { DiscoveryBar } from './DiscoveryBar'
import { KeyChangeBar, SharedMeshBar } from './KeyChangeBar'
import { useMoonlightInstall } from './MoonlightInstall'
import { hostFeatures, hostPort, hostStatus, statusText } from '../hostStatus'

type Sub = 'overview' | 'sessions' | 'docker' | 'files' | 'forwards' | 'snippets'

const SUBS: [Sub, string, string][] = [
  ['overview', '概览', 'activity'],
  ['sessions', '终端会话', 'layers'],
  ['docker', '容器', 'box'],
  ['files', '文件', 'folder'],
  ['forwards', '端口转发', 'plug'],
  ['snippets', '快捷命令', 'zap']
]

export function HostView({ host }: { host: HostConfig }) {
  const { probes, streamingHosts, discovery, openTerminal, ensureRealName, editHost } = useApp()
  const { toast, confirm } = useUi()
  const installer = useMoonlightInstall()
  const [sub, setSub] = useState<Sub>('overview')
  const ownStreaming = !!streamingHosts[host.id]

  // 远程桌面：没装 Moonlight 就先装上（问一句），如果检测到桌面正被他人占用则先提醒防止误顶下线
  const openDesktop = async (): Promise<void> => {
    if (!(await ensureRealName(host.id))) return
    if (!ownStreaming && probes[host.id]?.sunshineBusy) {
      const ok = await confirm(
        `检测到当前已有人正在串流「${host.name}」的远程桌面，继续连接可能会把对方顶下线。仍要连接吗？`,
        { title: '桌面正被占用', okText: '仍要连接' }
      )
      if (!ok) return
    }
    if (!(await api.moonlight.status()).found) {
      const ok = await confirm('这台电脑还没有装 Moonlight（远程桌面的客户端）。现在自动下载安装？要下载几十 MB，不需要管理员权限。', {
        title: '安装 Moonlight',
        okText: '安装'
      })
      if (!ok || !(await installer.install())) return
      if (!(await api.moonlight.status()).found) return
    }
    toast(await api.moonlight.stream(host.id), 'ok')
  }
  // 每个子页面第一次打开后保持挂载，切换回来不丢状态
  const [visited, setVisited] = useState<Set<Sub>>(new Set(['overview']))
  const p = probes[host.id]
  const st = hostStatus(host, p)
  const { online, mismatch } = st
  const via = st.online && st.route && st.route.kind !== 'lan' && st.route.kind !== 'jump' ? st.route : null
  const scanning = discovery[host.id]?.status === 'scanning'
  const feats = hostFeatures(host)
  // Windows 没有 tmux；容器只在 Linux 上显示
  const subs = SUBS.filter(([k]) => (k !== 'sessions' || feats.tmux) && (k !== 'docker' || feats.docker))

  const go = (s: Sub): void => {
    setSub(s)
    setVisited((v) => new Set(v).add(s))
  }

  return (
    <div className="host-view">
      <div className="host-head">
        <div className="host-head-info">
          <div className="host-title">
            {host.name}
            {(host.isSharedHost || host.sharedGroupId) && <span className="pill info">公用机</span>}
            {mismatch ? (
              <span className="pill off" title="这个 IP 上现在是另一台机器">
                IP 被占用
              </span>
            ) : (
              <span
                className={`pill ${online ? (st.fallback ? 'info' : 'ok') : p ? 'off' : ''}`}
                title={st.fallback ? `${host.host} 连不上，已自动改用${st.route?.label}` : undefined}
              >
                {statusText(st)}
              </span>
            )}
            {scanning && <span className="pill warn">正在查找新 IP…</span>}
            {host.moonlight.enabled && p && (
              <>
                <span className={`pill ${p.sunshine != null ? 'ok' : 'off'}`}>{p.sunshine != null ? 'Sunshine 可用' : 'Sunshine 未响应'}</span>
                {ownStreaming ? (
                  <span className="pill ok" title="本机当前正在串流这台机器的远程桌面">
                    串流中
                  </span>
                ) : (
                  p.sunshine != null &&
                  p.sunshineBusy && (
                    <span className="pill warn" title="检测到当前已有其他客户端正在串流这台机器的远程桌面">
                      桌面正被占用
                    </span>
                  )
                )}
              </>
            )}
          </div>
          <div className="host-sub">
            {host.username}@{via ? hostPort(via.address, via.port) : `${host.host}:${host.port}`}
            {host.notes ? ` · ${host.notes}` : ''}
          </div>
        </div>
        <div className="host-actions">
          <button
            className="btn primary"
            onClick={() => openTerminal({ hostId: host.id })}
            title={host.tmux === false || !feats.tmux ? '打开普通终端' : '打开 tmux 持久终端：断网或关闭标签后程序继续运行'}
          >
            <Icon name="terminal" /> SSH 终端
          </button>
          {host.moonlight.enabled && (
            <AsyncButton className="primary alt" onClick={openDesktop}>
              <Icon name="monitor" /> {installer.progress ?? '远程桌面'}
            </AsyncButton>
          )}
          <AsyncButton onClick={() => api.sys.openVSCode(host.id)} title="用 VS Code Remote-SSH 打开（需安装 Remote - SSH 扩展）">
            <Icon name="code" /> VS Code
          </AsyncButton>
          <AsyncButton onClick={() => api.sys.openSystemTerminal(host.id)} title="在系统终端中用 ssh 打开">
            <Icon name="terminal" /> 系统终端
          </AsyncButton>
          {host.mac && (
            <AsyncButton onClick={() => api.net.wake(host.id).then((m) => toast(m, 'ok'))} title="发送 Wake-on-LAN 唤醒包">
              <Icon name="power" /> 唤醒
            </AsyncButton>
          )}
          <button className="btn ghost icon-only" title="编辑主机" onClick={() => editHost(host)}>
            <Icon name="settings" />
          </button>
        </div>
      </div>
      <SharedMeshBar host={host} />
      <KeyChangeBar host={host} />
      <DiscoveryBar host={host} />
      <div className="subnav">
        <div className="subnav-track">
          {subs.map(([k, label, icon]) => (
            <button key={k} className={`subnav-btn ${sub === k ? 'active' : ''}`} onClick={() => go(k)}>
              <Icon name={icon} size={14} /> {label}
            </button>
          ))}
        </div>
      </div>
      <div className="host-body">
        {visited.has('overview') && <Overview host={host} visible={sub === 'overview'} />}
        {visited.has('sessions') && <SessionsPanel host={host} visible={sub === 'sessions'} />}
        {visited.has('docker') && <DockerPanel host={host} visible={sub === 'docker'} />}
        {visited.has('files') && <FilesPanel host={host} visible={sub === 'files'} />}
        {visited.has('forwards') && <ForwardsPanel host={host} visible={sub === 'forwards'} />}
        {visited.has('snippets') && <SnippetsPanel host={host} visible={sub === 'snippets'} />}
      </div>
    </div>
  )
}
