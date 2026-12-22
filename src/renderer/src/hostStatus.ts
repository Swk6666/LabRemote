// 从检测结果得出主机的在线状态和当前线路（侧边栏、主机页、概览共用）
import type { HostConfig, ProbeResult, RouteKind, RouteStatus } from '../../shared/types'

export interface HostStatus {
  /** 已经检测过 */
  probed: boolean
  /** 有线路能连上 */
  online: boolean
  /** 主地址上现在是别的机器，而且没有别的线路可用 */
  mismatch: boolean
  /** 当前选用的线路 */
  route?: RouteStatus
  /** 主地址连不上（或被占用），正在用备用线路 */
  fallback: boolean
  latency: number | null
}

export function hostStatus(host: HostConfig, p: ProbeResult | undefined): HostStatus {
  if (!p) return { probed: false, online: false, mismatch: false, fallback: false, latency: null }
  const route = p.routes?.find((r) => r.id === p.route)
  const online = p.ssh != null
  const onLan = !route || route.kind === 'lan'
  return {
    probed: true,
    online,
    mismatch: online && onLan && p.identity === 'mismatch',
    route,
    fallback: online && !onLan && !(route?.kind === 'jump' && host.jumpHostId && !host.routes?.length),
    latency: p.ssh
  }
}

/** 「在线 · Tailscale · 35 ms」 */
export function statusText(s: HostStatus): string {
  if (!s.probed) return '检测中'
  if (s.mismatch) return 'IP 被占用'
  if (!s.online) return '离线'
  const via = s.route && s.route.kind !== 'lan' ? ` · ${s.route.label}` : ''
  return `在线${via} · ${s.latency} ms`
}

export const ROUTE_ICON: Record<RouteKind, string> = {
  lan: 'server',
  ipv6: 'globe',
  easytier: 'mesh',
  tailscale: 'mesh',
  zerotier: 'mesh',
  custom: 'plug',
  jump: 'layers'
}

export const ROUTE_COLOR: Record<RouteKind, string> = {
  lan: 'blue',
  ipv6: 'teal',
  easytier: 'green',
  tailscale: 'indigo',
  zerotier: 'orange',
  custom: 'gray',
  jump: 'purple'
}

/** 「地址:端口」，IPv6 加方括号 */
export function hostPort(address: string, port: number): string {
  return `${address.includes(':') ? `[${address}]` : address}:${port}`
}

/** 侧边栏里显示的主机：去掉本机自己（仅隐藏本机在「我的设备」里的个人条目，保留共享组或专属容器条目） */
export function visibleHosts(hosts: HostConfig[], localDeviceId: string | undefined): HostConfig[] {
  return localDeviceId ? hosts.filter((h) => h.deviceId !== localDeviceId || !!h.isSharedHost || !!h.sharedGroupId) : hosts
}

/** 这台主机能用哪些功能：tmux、容器、资源占用只支持 Linux */
export function hostFeatures(h: HostConfig): { tmux: boolean; docker: boolean; stats: boolean } {
  const linux = !h.os || h.os === 'linux'
  return { tmux: h.os !== 'windows', docker: linux, stats: linux }
}
