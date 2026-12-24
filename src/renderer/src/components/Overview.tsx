import { useCallback, useEffect, useRef, useState } from 'react'
import { OS_LABEL, type HostConfig, type MoonlightStatus, type SystemStats } from '../../../shared/types'
import type { MoonlightState } from '../../../shared/api'
import { api, errMsg, formatAgo, formatBytes, formatDuration } from '../api'
import { useApp } from '../context'
import { AsyncButton, Bar, Icon, Ring, Spinner, Tile, useUi } from './ui'
import { useDiscoveryActions } from './DiscoveryBar'
import { useMoonlightInstall } from './MoonlightInstall'
import { UsageCard } from './UsageCard'
import { usePolling } from '../usePolling'
import { hostPort, hostStatus, ROUTE_COLOR, ROUTE_ICON, hostFeatures } from '../hostStatus'

export function Overview({ host, visible }: { host: HostConfig; visible: boolean }) {
  const { probes, openTerminal, editHost } = useApp()
  const [stats, setStats] = useState<SystemStats | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const st = hostStatus(host, probes[host.id])
  const feats = hostFeatures(host)
  // 还没检测完的经跳板机主机先当作在线，免得一打开就显示离线
  const online = st.online || (!st.probed && !!host.jumpHostId)
  // IP 上现在是别的机器、又没有别的线路：不再反复去连它（顶部横幅会说明情况）
  const mismatch = st.mismatch

  const load = useCallback(async () => {
    try {
      const s = await api.monitor.stats(host.id)
      setStats(s)
      setError(null)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setLoading(false)
    }
  }, [host.id])

  usePolling(load, 4000, visible && online && !mismatch && feats.stats)

  // 地址变了（找到了新 IP）：立即重新读取，不保留旧地址的报错
  const addrRef = useRef(host.host)
  useEffect(() => {
    if (addrRef.current === host.host) return
    addrRef.current = host.host
    setError(null)
    if (visible) void load()
  }, [host.host, visible, load])

  useEffect(() => {
    if (!online && probes[host.id]) setLoading(false)
  }, [online, probes, host.id])

  // 离线或 IP 被别的机器占用时，不再显示上次读到的数据，免得误以为服务器还在跑
  const live = online && !mismatch ? stats : null

  return (
    <div className="panel scroll" style={{ display: visible ? undefined : 'none' }}>
      {!online && probes[host.id] && <OfflineCard host={host} />}
      {online && !mismatch && error && (
        <div className="card error-card">
          <div className="card-title">
            <Icon name="info" /> 无法读取服务器状态
          </div>
          <div className="muted pre">{error}</div>
          {/认证失败|密钥|密码|Permission denied|auth/i.test(error) && (
            <div className="muted small">
              通常是当前 SSH 公钥还没写入服务器的 <code>~/.ssh/authorized_keys</code>，或用户名 / 密码有误。点下方按钮可以直接部署公钥或修改登录方式。
            </div>
          )}
          <div className="row" style={{ flexWrap: 'wrap' }}>
            {/认证失败|密钥|密码|Permission denied|auth/i.test(error) && (
              <button className="btn primary" onClick={() => editHost(host, 'auth')}>
                <Icon name="key" size={14} /> 修改登录方式 / 部署公钥
              </button>
            )}
            <AsyncButton onClick={load}>重试</AsyncButton>
            <button className="btn" onClick={() => openTerminal({ hostId: host.id })}>
              打开终端看看
            </button>
            {!/认证失败|密钥|密码|Permission denied|auth/i.test(error) && (
              <button className="btn ghost" onClick={() => editHost(host, 'basic')}>
                编辑主机
              </button>
            )}
          </div>
        </div>
      )}
      {!feats.stats && online && !mismatch && (
        <div className="card">
          <div className="card-title">
            <Tile icon="monitor" color="indigo" /> {host.os ? OS_LABEL[host.os] : ''} 电脑
          </div>
          <div className="muted small">
            远程桌面、终端、文件、端口转发、VS Code 都可以用。CPU / 内存 / GPU 占用暂时只支持 Linux
            {host.os === 'windows' ? '；Windows 终端是 PowerShell，没有 tmux 持久会话' : ''}
          </div>
        </div>
      )}
      {loading && online && !stats && feats.stats && (
        <div className="card">
          <Spinner /> 正在连接 {st.route && st.route.kind !== 'jump' ? hostPort(st.route.address, st.route.port) : host.host}…
        </div>
      )}
      {live && <StatTiles stats={live} />}
      <div className="grid-2">
        {host.moonlight.enabled && <MoonlightCard host={host} />}
        {live && <SystemCard stats={live} />}
      </div>
      {live && live.gpus.length > 0 && <GpuCard stats={live} />}
      {live && host.isAdmin && <UsageCard host={host} visible={visible} />}
      {live && live.disks.length > 0 && (
        <div className="card">
          <div className="card-title">
            <Tile icon="disk" color="orange" /> 磁盘
          </div>
          <div className="disk-list">
            {live.disks.map((d) => (
              <div key={d.mount} className="disk">
                <div className="disk-head">
                  <span className="mono">{d.mount}</span>
                  <span className="muted">
                    {formatBytes(d.used)} / {formatBytes(d.size)}（剩余 {formatBytes(d.size - d.used)}）
                  </span>
                </div>
                <Bar value={d.used} max={d.size} warn={80} danger={92} />
              </div>
            ))}
          </div>
        </div>
      )}
      {st.probed && <RoutesCard host={host} />}
    </div>
  )
}

/** 连接线路：每条线路的检测结果；没有备用线路时提示怎样才能在校外连接 */
function RoutesCard({ host }: { host: HostConfig }) {
  const { probes, refreshProbes, config } = useApp()
  const { toast } = useUi()
  const jumpName = config.hosts.find((h) => h.id === host.jumpHostId)?.name ?? '跳板机'
  const p = probes[host.id]
  const st = hostStatus(host, p)
  const routes = p?.routes ?? []
  const hasAlt = routes.some((r) => r.kind !== 'lan' && r.kind !== 'jump')
  const active = st.route
  const slowRelay = active?.kind === 'tailscale' && (active.latency ?? 0) > 120
  const feats = hostFeatures(host)
  return (
    <div className="card routes-card">
      <div className="card-title">
        <Tile icon="route" color="teal" /> 连接线路
        <span className="muted small routes-mode">自动选择：主地址优先，校外自动挑延迟最低的线路</span>
        <span className="flex1" />
        <AsyncButton
          className="small ghost"
          title="立即重测所有线路的连通性与延迟"
          onClick={async () => {
            refreshProbes(true)
          }}
        >
          <Icon name="refresh" size={14} /> 刷新延迟
        </AsyncButton>
        {st.online && feats.stats && (
          <AsyncButton
            className="small"
            title="经当前线路连上服务器，读取它的公网 IPv6 / EasyTier / Tailscale / ZeroTier 地址，记为备用线路（会同步到其他电脑）"
            onClick={async () => {
              const msg = await api.net.learnRoutes(host.id)
              toast(msg, 'ok')
              refreshProbes(true)
            }}
          >
            <Icon name="refresh" size={14} /> 读取服务器地址
          </AsyncButton>
        )}
      </div>
      <div className="route-list">
        {routes.map((r) => {
          const isActive = st.online && active?.id === r.id
          const state = r.identity === 'mismatch' ? 'bad' : r.latency == null ? 'off' : 'ok'
          const tsPeer = r.kind === 'tailscale' ? p?.tailscale?.peer : undefined
          return (
            <div key={r.id} className={`route-row ${isActive ? 'active' : ''} ${state}`}>
              <Tile icon={ROUTE_ICON[r.kind]} color={ROUTE_COLOR[r.kind]} />
              <div className="route-main">
                <div className="route-name">
                  {r.kind === 'lan' ? '主地址' : r.label}
                  {r.auto && <span className="route-tag">自动记录</span>}
                  {tsPeer?.online && tsPeer.connection === 'direct' && <span className="route-tag ok">直连</span>}
                  {tsPeer?.online && tsPeer.connection === 'relay' && (
                    <span className="route-tag">中转{tsPeer.relay ? ` · ${tsPeer.relay}` : ''}</span>
                  )}
                  {isActive && <span className="route-tag current">正在使用</span>}
                </div>
                <div className="route-addr mono">{r.kind === 'jump' ? `经「${jumpName}」转到 ${hostPort(r.address, r.port)}` : hostPort(r.address, r.port)}</div>
              </div>
              <div className={`route-state ${state}`}>
                {state === 'bad'
                  ? '不是这台服务器'
                  : r.latency != null
                    ? `${r.latency} ms`
                    : r.kind === 'tailscale' && p?.tailscale && p.tailscale.localState !== 'running'
                      ? p.tailscale.localInstalled
                        ? '本机未启动'
                        : '本机未安装'
                      : tsPeer && !tsPeer.online
                        ? `对方离线${tsPeer.lastSeenAt ? ` · ${formatAgo(tsPeer.lastSeenAt)}` : ''}`
                        : '不通'}
              </div>
            </div>
          )
        })}
      </div>
      {p?.tailscale && p.tailscale.localState !== 'running' && (
        <div className="route-hint warn route-hint-action">
          <Icon name="info" size={14} />
          <span className="flex1">
            {!p.tailscale.localInstalled
              ? '这台主机有 Tailscale 线路，但这台电脑还没有安装 Tailscale'
              : p.tailscale.localState === 'needsLogin'
                ? '这台主机有 Tailscale 线路，但本机 Tailscale 还没有登录账号'
                : p.tailscale.localState === 'starting'
                  ? '本机 Tailscale 正在连接控制服务器，请稍候（或到「设置 → 本机」检查代理配置）'
                  : '这台主机有 Tailscale 线路，但本机 Tailscale 当前处于停止状态'}
          </span>
          {!p.tailscale.localInstalled ? (
            <AsyncButton className="small" onClick={() => api.device.tailscaleDownload()}>
              下载 Tailscale
            </AsyncButton>
          ) : (
            <AsyncButton
              className="small primary"
              onClick={async () => {
                toast(await api.device.startTailscale(), 'ok')
                refreshProbes()
              }}
            >
              {p.tailscale.localState === 'needsLogin' ? '登录 Tailscale' : '开启 Tailscale'}
            </AsyncButton>
          )}
        </div>
      )}
      {p?.tailscale?.localState === 'running' && p.tailscale.peer && !p.tailscale.peer.online && !st.online && (
        <div className="route-hint warn">
          <Icon name="info" size={14} />
          <span>
            「{host.name}」上的 Tailscale 当前离线
            {p.tailscale.peer.lastSeenAt ? `（上次在线：${formatAgo(p.tailscale.peer.lastSeenAt)}）` : ''}。请确认那台电脑已开机，且那边的
            Tailscale 与代理 TUN 配置正常
          </span>
        </div>
      )}
      {slowRelay && (
        <div className="route-hint warn">
          <Icon name="info" size={14} /> Tailscale 延迟较高，可能没能打通直连、走的是海外中转服务器。终端还能用，远程桌面会很卡
        </div>
      )}
      {host.moonlight.enabled && st.online && active?.kind === 'jump' && (
        <div className="route-hint warn">
          <Icon name="info" size={14} /> 现在只能经跳板机连接，远程桌面（Moonlight）用不了：它需要直接访问服务器
        </div>
      )}
      {!hasAlt && host.deviceId && (
        <div className="route-hint">
          <Icon name="info" size={14} />
          <span>
            这台电脑只有校园网地址。从别处连不进去时（宿舍网、无线网常常不让别的电脑主动连进来），两台电脑都装 Tailscale 并登录同一个账号，
            它会自动把 Tailscale 地址同步过来，连不上时自动切换
          </span>
        </div>
      )}
      {!hasAlt && !host.deviceId && (
        <div className="route-hint">
          <Icon name="info" size={14} />
          <span>
            现在只有校园网地址，离开校园网就连不上。想在校外也能连：在服务器上安装 Tailscale 并执行 <code>sudo tailscale up</code>
            ，这台电脑登录同一个 Tailscale 账号。之后连上服务器时会自动记下它的地址，校外自动切换过去（服务器有公网 IPv6 时也会自动记录）
          </span>
        </div>
      )}
    </div>
  )
}

function OfflineCard({ host }: { host: HostConfig }) {
  const { toast } = useUi()
  const { refreshProbes, discovery, probes, openSettings } = useApp()
  const disc = useDiscoveryActions(host)
  const scanning = discovery[host.id]?.status === 'scanning'
  const ts = probes[host.id]?.tailscale
  const canStartTs = !!ts && ts.localInstalled && ts.localState !== 'running'
  return (
    <div className="card offline-card">
      <div className="card-title">
        <span className="status-dot off" /> {(probes[host.id]?.routes?.length ?? 0) > 1 ? '所有线路都连不上' : `连不上 ${host.host}:${host.port}`}
      </div>
      <ul className="muted tips">
        {canStartTs && (
          <li>
            <b>本机 Tailscale 还没有启动</b>：点下面「开启 Tailscale」即可走 Tailscale 连接这台主机。
          </li>
        )}
        {ts?.localState === 'running' && ts.peer && !ts.peer.online && (
          <li>
            <b>对方 Tailscale 当前离线</b>
            {ts.peer.lastSeenAt ? `（上次在线：${formatAgo(ts.peer.lastSeenAt)}）` : ''}：请检查那台电脑是否开机，或那边的 Tailscale / 代理 TUN 设置。
          </li>
        )}
        <li>
          服务器可能还没开机，或者 IP 变了（校园网 DHCP 可能会重新分配地址）。
          {disc.disabledReason
            ? disc.disabledReason
            : host.autoDiscover === false
              ? '可以点「查找新 IP」按主机指纹找回它'
              : '连不上半分钟后会自动按主机指纹在网段里查找'}
        </li>
        <li>确认本机也连在校园网上；在校外需要先连学校 VPN，或者在「设置 → 本机」检查 Tailscale 与代理 TUN 兼容状态</li>
        {!host.mac && <li>在主机设置 → 高级里填写 MAC 地址，可以尝试网络唤醒</li>}
      </ul>
      <div className="row">
        {canStartTs && (
          <AsyncButton
            className="primary"
            onClick={async () => {
              toast(await api.device.startTailscale(), 'ok')
              refreshProbes()
            }}
          >
            {ts?.localState === 'needsLogin' ? '登录 Tailscale' : '开启 Tailscale'}
          </AsyncButton>
        )}
        <AsyncButton onClick={async () => refreshProbes(true)}>
          <Icon name="refresh" /> 重新检测
        </AsyncButton>
        <button className="btn ghost" onClick={() => openSettings('device')}>
          检查跨网与代理设置
        </button>
        {host.mac && (
          <AsyncButton className="primary" onClick={() => api.net.wake(host.id).then((m) => toast(m, 'ok'))}>
            <Icon name="power" /> 发送唤醒包
          </AsyncButton>
        )}
        {!disc.disabledReason && (
          <>
            <AsyncButton onClick={disc.start} disabled={scanning}>
              <Icon name="search" /> 查找新 IP
            </AsyncButton>
            <AsyncButton className="ghost" onClick={disc.custom} disabled={scanning}>
              指定范围…
            </AsyncButton>
          </>
        )}
      </div>
    </div>
  )
}

function Stat(props: { label: string; pct: number | null; sub: string; warn?: number; danger?: number; tone?: 'indigo' | 'green' }) {
  return (
    <div className="stat">
      <Ring value={props.pct ?? 0} warn={props.warn} danger={props.danger} tone={props.tone} />
      <div className="stat-text">
        <span className="stat-label">{props.label}</span>
        <span className="stat-value">
          {props.pct == null ? '—' : props.pct.toFixed(0)}
          <small>%</small>
        </span>
        <span className="stat-sub" title={props.sub}>
          {props.sub}
        </span>
      </div>
    </div>
  )
}

/** 概览顶部的环形指标：CPU、内存、GPU、根分区 */
function StatTiles({ stats }: { stats: SystemStats }) {
  const memUsed = stats.memTotal - stats.memAvailable
  const gpus = stats.gpus
  const gpuUtil = gpus.length ? gpus.reduce((a, g) => a + g.util, 0) / gpus.length : null
  const gpuMemUsed = gpus.reduce((a, g) => a + g.memUsed, 0)
  const gpuMemTotal = gpus.reduce((a, g) => a + g.memTotal, 0)
  const disk = stats.disks.find((d) => d.mount === '/') ?? stats.disks[0]
  return (
    <div className="stat-tiles">
      <Stat
        label={`CPU · ${stats.cpuCount} 核`}
        pct={stats.cpuPercent}
        sub={stats.cpuPercent == null ? '采样中…' : `负载 ${stats.load.map((l) => l.toFixed(2)).join(' ')}`}
      />
      <Stat
        label="内存"
        pct={stats.memTotal > 0 ? (memUsed / stats.memTotal) * 100 : 0}
        sub={`${formatBytes(memUsed)} / ${formatBytes(stats.memTotal)}`}
        warn={80}
        danger={92}
      />
      {gpus.length > 0 && (
        <Stat
          label={gpus.length > 1 ? `GPU · ${gpus.length} 块平均` : 'GPU'}
          pct={gpuUtil}
          sub={`显存 ${(gpuMemUsed / 1024).toFixed(1)} / ${(gpuMemTotal / 1024).toFixed(1)} GB`}
          warn={101}
          danger={101}
          tone="green"
        />
      )}
      {disk && (
        <Stat
          label={`磁盘 ${disk.mount}`}
          pct={disk.size > 0 ? (disk.used / disk.size) * 100 : 0}
          sub={`剩余 ${formatBytes(disk.size - disk.used)}`}
          warn={80}
          danger={92}
        />
      )}
    </div>
  )
}

function SystemCard({ stats }: { stats: SystemStats }) {
  return (
    <div className="card">
      <div className="card-title">
        <Tile icon="server" color="graphite" /> 系统 <span className="muted small">{stats.hostname}</span>
      </div>
      <div className="kv">
        <span>系统</span>
        <span>{stats.os}</span>
        <span>内核</span>
        <span className="mono">{stats.kernel}</span>
        <span>已运行</span>
        <span>{formatDuration(stats.uptimeSec)}</span>
        <span>登录会话</span>
        <span>{stats.loggedInUsers}</span>
        <span>负载</span>
        <span className="num">
          {stats.load.map((l) => l.toFixed(2)).join(' · ')} <span className="muted small">（1 / 5 / 15 分钟）</span>
        </span>
        {stats.swapTotal > 0 && (
          <>
            <span>Swap</span>
            <span className="num">
              {formatBytes(stats.swapTotal - stats.swapFree)} / {formatBytes(stats.swapTotal)}
            </span>
          </>
        )}
      </div>
    </div>
  )
}

function GpuCard({ stats }: { stats: SystemStats }) {
  return (
    <div className="card">
      <div className="card-title">
        <Tile icon="cpu" color="green" /> GPU {stats.gpus.length > 1 && <span className="muted small">{stats.gpus.length} 块</span>}
      </div>
      <div className="gpu-grid">
        {stats.gpus.map((g) => (
          <div key={g.uuid} className="gpu">
            <div className="gpu-name">
              <span className="mono">#{g.index}</span> {g.name}
              <span className="muted small">
                {' '}
                {g.temp}°C{g.power != null ? ` · ${g.power.toFixed(0)} W` : ''}
              </span>
            </div>
            <div className="metric-head">
              <span>利用率</span>
              <span className="muted">{g.util}%</span>
            </div>
            <Bar value={g.util} />
            <div className="metric-head">
              <span>显存</span>
              <span className="muted">
                {(g.memUsed / 1024).toFixed(1)} / {(g.memTotal / 1024).toFixed(1)} GB
              </span>
            </div>
            <Bar value={g.memUsed} max={g.memTotal} />
          </div>
        ))}
      </div>
      {stats.gpuProcs.length > 0 && (
        <table className="table compact">
          <thead>
            <tr>
              <th>GPU</th>
              <th>PID</th>
              <th>用户</th>
              <th>容器</th>
              <th>显存</th>
              <th>命令</th>
            </tr>
          </thead>
          <tbody>
            {/* 一个进程用了几张卡就有几行，PID 会重复，不能单独拿来当 key */}
            {stats.gpuProcs.map((p, i) => (
              <tr key={`${p.gpuIndex}-${p.pid}-${i}`}>
                <td>{p.gpuIndex ?? '-'}</td>
                <td className="mono">{p.pid}</td>
                <td>{p.user}</td>
                <td>{p.containerName ?? (p.container ? p.container : <span className="muted">宿主机</span>)}</td>
                <td>{p.memUsed} MB</td>
                <td className="mono ellipsis" title={p.command}>
                  {p.command}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

function MoonlightCard({ host }: { host: HostConfig }) {
  const { toast, confirm } = useUi()
  const { probes, streamingHosts } = useApp()
  const [ml, setMl] = useState<MoonlightStatus | null>(null)
  const [apps, setApps] = useState<string[]>([])
  const [app, setApp] = useState(host.moonlight.app || 'Desktop')
  const running = !!streamingHosts[host.id]
  const [lastError, setLastError] = useState<string | null>(null)
  const [pin, setPin] = useState<string | null>(null)
  const [pinNote, setPinNote] = useState<string | null>(null)
  const sunshineUp = probes[host.id]?.sunshine != null
  const sunshineBusy = !!probes[host.id]?.sunshineBusy
  const installer = useMoonlightInstall()

  useEffect(() => {
    void api.moonlight.status().then(setMl)
    const off1 = api.moonlight.onState((s: MoonlightState) => {
      if (s.hostId !== host.id) return
      if (s.error) setLastError(s.error)
    })
    const off2 = api.moonlight.onPaired((s) => {
      if (s.hostId !== host.id) return
      setPin(null)
      setPinNote(null)
      toast(s.ok ? 'Moonlight 配对成功' : 'Moonlight 配对未完成', s.ok ? 'ok' : 'error')
    })
    return () => {
      off1()
      off2()
    }
  }, [host.id, toast])

  useEffect(() => setApp(host.moonlight.app || 'Desktop'), [host.moonlight.app])

  // 串流地址跟着当前线路走（和主进程 routes.streamAddress 的规则一致）
  const route = hostStatus(host, probes[host.id]).route
  const explicit = host.moonlight.host?.trim()
  const streamAddr =
    explicit && explicit !== host.host ? explicit : !route || route.kind === 'lan' ? host.host : route.kind === 'jump' ? null : route.address

  const loadApps = async (): Promise<void> => {
    if (host.sunshine.username && host.sunshine.hasPassword) {
      setApps(await api.moonlight.sunshineApps(host.id))
    } else {
      const r = await api.moonlight.listApps(host.id)
      if (!r.paired) throw new Error('这台电脑还没有和服务器配对，请先点「配对」')
      setApps(r.apps)
    }
  }

  const pair = async (): Promise<void> => {
    setLastError(null)
    const r = await api.moonlight.pair(host.id)
    if (r.manualPin) {
      setPin(r.manualPin)
      setPinNote(r.message)
      return
    }
    toast(r.message, r.ok ? 'ok' : 'error')
    if (!r.ok) setLastError(r.message)
  }

  const restart = async (): Promise<void> => {
    if (!(await confirm('重启服务器上的 Sunshine？正在进行的串流会断开。'))) return
    toast(await api.moonlight.restartSunshine(host.id), 'ok')
  }

  return (
    <div className="card">
      <div className="card-title">
        <Tile icon="monitor" color="indigo" /> Moonlight 远程桌面
        {running && <span className="pill ok">串流中</span>}
        {!running && sunshineBusy && <span className="pill warn">桌面正被占用</span>}
      </div>
      {ml && !ml.found && (
        <div className="notice warn">
          {ml.hint}
          <div className="row">
            <AsyncButton
              className="primary"
              onClick={async () => {
                if (await installer.install()) setMl(await api.moonlight.status())
              }}
            >
              <Icon name="download" /> 一键安装
            </AsyncButton>
            <AsyncButton onClick={() => api.sys.openExternal('https://github.com/moonlight-stream/moonlight-qt/releases')}>
              <Icon name="link" /> 官网下载
            </AsyncButton>
            <AsyncButton onClick={() => api.settings.chooseMoonlight().then(() => api.moonlight.status().then(setMl))}>手动指定路径…</AsyncButton>
          </div>
          {installer.progress && <div className="install-progress">{installer.progress}</div>}
        </div>
      )}
      <div className="row">
        <select className="input flex1" value={app} onChange={(e) => setApp(e.target.value)}>
          {[...new Set([app, ...apps])].map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <AsyncButton onClick={loadApps} title="读取服务器上 Sunshine 配置的应用">
          <Icon name="refresh" />
        </AsyncButton>
        <AsyncButton
          className="primary alt"
          disabled={ml?.found === false}
          onClick={async () => {
            if (!running && sunshineBusy) {
              const ok = await confirm(
                `检测到当前已有人正在串流「${host.name}」的远程桌面，继续连接可能会把对方顶下线。仍要连接吗？`,
                { title: '桌面正被占用', okText: '仍要连接' }
              )
              if (!ok) return
            }
            setLastError(null)
            toast(await api.moonlight.stream(host.id, app), 'ok')
          }}
        >
          <Icon name="play" /> 开始串流
        </AsyncButton>
      </div>
      <div className="muted small">
        {host.moonlight.resolution || '默认分辨率'} · {host.moonlight.fps ? `${host.moonlight.fps} FPS` : '默认帧率'} ·{' '}
        {host.moonlight.bitrate ? `${(host.moonlight.bitrate / 1000).toFixed(0)} Mbps` : '自动码率'} ·{' '}
        {streamAddr ? `串流地址 ${streamAddr}${route && route.kind !== 'lan' && streamAddr === route.address ? `（${route.label}）` : ''}` : ''}
        {streamAddr === null && <span className="warn-text">现在只能经跳板机连接，远程桌面需要能直接访问服务器</span>}
        {streamAddr && !sunshineUp && probes[host.id] && <span className="warn-text"> · 47989 端口无响应，Sunshine 可能没运行</span>}
      </div>
      {pin && (
        <div className="notice">
          {pinNote || 'Moonlight 正在等待配对。请在 Sunshine 网页的 PIN 页面输入：'}
          <div className="pin">{pin}</div>
          <AsyncButton onClick={() => api.forward.openSunshineWeb(host.id)}>
            <Icon name="link" /> 打开 Sunshine 网页（经 SSH 隧道）
          </AsyncButton>
        </div>
      )}
      {lastError && (
        <div className="notice error">
          <div>Moonlight 很快就退出了，可能是这台电脑还没配对，或者 Sunshine 没有运行。最后的输出：</div>
          <pre className="log">{lastError}</pre>
        </div>
      )}
      <div className="row wrap">
        <AsyncButton onClick={pair} disabled={ml?.found === false} title="新电脑第一次使用时需要配对一次；填写了 Sunshine 账号可全自动完成">
          <Icon name="key" /> 配对这台电脑
        </AsyncButton>
        {(host.os !== 'macos' || !!host.sunshine.restartCmd) && (
          <AsyncButton onClick={restart}>
            <Icon name="refresh" /> 重启 Sunshine
          </AsyncButton>
        )}
        <AsyncButton onClick={() => api.forward.openSunshineWeb(host.id)} title="通过 SSH 隧道打开服务器上的 Sunshine 管理页">
          <Icon name="link" /> Sunshine 管理页
        </AsyncButton>
      </div>
    </div>
  )
}
