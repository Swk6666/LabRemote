// 多线路自动选择：像 ToDesk / UU 远程那样，能直连就直连，连不上再换别的路。
//
// 一台主机的线路（按优先级）：
//   1. 主地址（主机设置里的地址，通常是校园网 IP）
//   2. 公网 IPv6（教育网一般有，家里宽带有 IPv6 时可以直连）
//   3. Tailscale / ZeroTier 的虚拟地址（它们自己会打洞，打不通走中转）
//   4. 手动添加的备用地址（学校 VPN 下的地址、frp 映射等）
//   5. 跳板机
// 2、3 是连上服务器时自动读出来记下的（会随配置同步到其他电脑）。
//
// 安全性：除主地址外，每条线路第一次用之前都会读取主机公钥核对指纹（只到握手，不会登录）；
// 真正连接时 ssh.ts 也会核对指纹，对不上就换下一条，不会把密钥交给别的机器。
import { EventEmitter } from 'node:events'
import type { HostConfig, HostRoute, ProbeResult, RouteKind, RouteStatus } from '../shared/types'
import { store } from './store'
import { icmpPing, sshProbe, sunshineInspect, sunshineStreamUdpPorts, type SunshineInspectResult } from './tcp'
import { activeSharedTarget, exec, setRoutePlanner, sshEvents, type ConnectTarget } from './ssh'
import { adoptIp, isIPv4, ipToInt, keyscan, lanIdentity, observe } from './discovery'
import { getEasyTierStatus, getTailscaleOverviewFor } from './network-helper'

export const routeEvents = new EventEmitter()

const PROBE_TIMEOUT = 2500
/** 后台定时探测的最小间隔：避免高频未认证连接触发 Ubuntu 24.04 OpenSSH PerSourcePenalties */
const BACKGROUND_PROBE_COOLDOWN = 45_000
/** 规划连接时，上次检测结果在这个时间内就直接用 */
const PLAN_FRESH = 30_000
/** 备用线路的身份确认：正常 10 分钟一次，指纹不符时 1 分钟后再看 */
const IDENTITY_RECHECK = 10 * 60_000
const MISMATCH_RECHECK = 60_000
/** 连上后读取服务器地址的间隔；主地址不通、正靠备用线路连着时更频繁一些 */
const LEARN_INTERVAL = 30 * 60_000
const LEARN_INTERVAL_DEGRADED = 2 * 60_000

const KIND_ORDER: Record<RouteKind, number> = { lan: 0, ipv6: 1, easytier: 2, tailscale: 3, zerotier: 4, custom: 5, jump: 6 }

export const KIND_LABEL: Record<RouteKind, string> = {
  lan: '直连',
  ipv6: 'IPv6',
  easytier: 'EasyTier',
  tailscale: 'Tailscale',
  zerotier: 'ZeroTier',
  custom: '备用地址',
  jump: '经跳板机'
}

export function routeLabel(kind: RouteKind, custom?: string): string {
  return custom?.trim() || KIND_LABEL[kind]
}

/** 一台主机的所有线路，按优先级排好 */
export function candidates(h: HostConfig): RouteStatus[] {
  const port = h.port || 22
  const list: RouteStatus[] = []
  if (h.host) list.push({ id: 'lan', kind: 'lan', label: KIND_LABEL.lan, address: h.host.trim(), port, latency: null })
  const extra = (h.routes ?? [])
    .filter((r) => r.address?.trim() && r.address.trim() !== h.host)
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
  for (const r of extra)
    list.push({ id: r.id, kind: r.kind, label: routeLabel(r.kind, r.label), address: r.address.trim(), port: r.port || port, latency: null, auto: r.auto })
  if (h.jumpHostId) list.push({ id: 'jump', kind: 'jump', label: KIND_LABEL.jump, address: h.host, port, latency: null })
  return list
}

// ---------- 状态 ----------
interface HostState {
  at: number
  statuses: RouteStatus[]
  active: RouteStatus | null
  /** 上次按规划连接失败了：下次规划重新检测 */
  failed?: boolean
}
const hostStates = new Map<string, HostState>()
const lastProbeResults = new Map<string, ProbeResult>()

/** Sunshine 真实串流校验注入（避免循环依赖 moonlight / shared-mesh / mesh-sync） */
export interface SunshineLiveChecker {
  isOwnStream?: (hostId: string) => boolean
  queryShared?: (h: HostConfig) => Promise<boolean | null>
  queryMesh?: (ip: string) => Promise<{ running: boolean; streaming: boolean; suspended: boolean } | null>
}
let liveChecker: SunshineLiveChecker = {}

export function setSunshineLiveChecker(c: SunshineLiveChecker): void {
  liveChecker = { ...liveChecker, ...c }
}

const SUNSHINE_LIVE_CACHE_MS = 10_000
const sunshineLiveCache = new Map<string, { busy: boolean; at: number }>()

export function invalidateSunshineBusyCache(hostId?: string): void {
  if (hostId) sunshineLiveCache.delete(hostId)
  else sunshineLiveCache.clear()
}

/**
 * 核实 Sunshine `/serverinfo` 返回 BUSY 时，是否真的有人正在实时串流：
 * 1. 本机自己正在串流该主机 → 不算「被他人占用」（返回 false，界面由 streamingHosts 显示「串流中」）；
 * 2. 优先走公用机 47996 / 个人组 47995 鉴权接口直接读远端内核活跃 UDP 串流端口（零 SSH 开销）；
 * 3. 若已有活跃的已认证 SSH 共享连接且远端是 Linux，复用该通道查 /proc/net/udp(6)（绝不新开 SSH 连接）；
 * 4. 上述核验均不可用时回退为 `/serverinfo` 的原始判定。
 */
async function resolveSunshineBusy(
  h: HostConfig,
  active: RouteStatus | null,
  sunInfo: SunshineInspectResult | null,
  force = false
): Promise<boolean> {
  if (!sunInfo || !sunInfo.busy) {
    sunshineLiveCache.delete(h.id)
    return false
  }
  if (liveChecker.isOwnStream?.(h.id)) return false

  const cached = !force ? sunshineLiveCache.get(h.id) : undefined
  if (cached && Date.now() - cached.at < SUNSHINE_LIVE_CACHE_MS) return cached.busy

  let verified: boolean | null = null
  if (h.sharedGroupId && liveChecker.queryShared) {
    verified = await liveChecker.queryShared(h).catch(() => null)
  }
  if (verified === null && !h.sharedGroupId && liveChecker.queryMesh) {
    const etIp =
      (active?.kind === 'easytier' ? active.address : undefined) ??
      h.routes?.find((r) => r.kind === 'easytier')?.address?.trim()
    if (etIp) {
      const m = await liveChecker.queryMesh(etIp).catch(() => null)
      if (m) verified = m.streaming
    }
  }
  if (verified === null && h.os === 'linux' && activeSharedTarget(h.id)) {
    const hexRe = sunshineStreamUdpPorts(sunInfo.externalPort ?? 47989)
      .map((p) => p.toString(16).toUpperCase().padStart(4, '0'))
      .join('|')
    const cmd = `if [ -r /proc/net/udp ] || [ -r /proc/net/udp6 ]; then awk 'FNR>1 {split($2,a,":"); if (toupper(a[2]) ~ /^(${hexRe})$/) found=1} END {print found ? "BUSY" : "IDLE"}' /proc/net/udp /proc/net/udp6 2>/dev/null; fi`
    const out = await exec(h.id, cmd, { timeoutMs: 2000 }).catch(() => null)
    const token = out?.stdout?.trim()
    if (token === 'BUSY') verified = true
    else if (token === 'IDLE') verified = false
  }
  if (verified !== null) {
    sunshineLiveCache.set(h.id, { busy: verified, at: Date.now() })
    return verified
  }
  return sunInfo.busy
}

/** 备用线路的身份确认缓存：key 里带上期望的指纹，重置指纹后自动作废 */
const identities = new Map<string, { identity: 'ok' | 'mismatch'; at: number; reachable: boolean }>()
const identityKey = (fp: string, address: string, port: number): string => `${fp}|${address}|${port}`

/** 当前选用的线路（没检测过返回 null） */
export function activeRoute(hostId: string): RouteStatus | null {
  return hostStates.get(hostId)?.active ?? null
}

export function lastStatuses(hostId: string): RouteStatus[] | null {
  return hostStates.get(hostId)?.statuses ?? null
}

/** notify：线路变化不是界面检测发现的（而是连接时发现的），通知界面重新检测 */
function setState(hostId: string, statuses: RouteStatus[], active: RouteStatus | null, notify = true): void {
  const prev = hostStates.get(hostId)?.active
  hostStates.set(hostId, { at: Date.now(), statuses, active })
  const changed = (prev?.id ?? null) !== (active?.id ?? null) || prev?.address !== active?.address
  if (!changed) return
  // active：任何变化（~/.ssh/config 跟着改）；changed：连接时发现的变化（界面重新检测）
  routeEvents.emit('active', hostId, active)
  if (notify) routeEvents.emit('changed', hostId, active)
}

/** 跳板机本身能不能连上（用跳板机自己的线路；跳板机还有跳板机时往下查，最多 3 层） */
async function jumpReach(jumpHostId: string, depth = 0, force = false): Promise<number | null> {
  let j: HostConfig
  try {
    j = store.getHost(jumpHostId)
  } catch {
    return null
  }
  if (depth > 3) return null
  const lat = await Promise.all(
    candidates(j).map((c) =>
      c.kind === 'jump' ? jumpReach(j.jumpHostId!, depth + 1, force) : sshProbe(c.address, c.port, PROBE_TIMEOUT, { bypassBackoff: force })
    )
  )
  const ok = lat.filter((x): x is number => x !== null)
  return ok.length ? Math.min(...ok) : null
}

/** 读取本机 EasyTier 对端实时 RTT（纯本地 RPC，绝不触碰远端 22 端口） */
async function easyTierLatencyMap(): Promise<{ running: boolean; map: Map<string, number> }> {
  const map = new Map<string, number>()
  const et = await getEasyTierStatus(false).catch(() => null)
  if (!et?.running) return { running: false, map }
  for (const p of et.peers ?? []) {
    if (p.ipv4 && typeof p.latencyMs === 'number' && Number.isFinite(p.latencyMs) && p.latencyMs > 0) {
      map.set(p.ipv4, Math.max(1, Math.round(p.latencyMs)))
    }
  }
  return { running: true, map }
}

/** 对已有在线线路做零 SSH 限流风险的实时 RTT 测量（EasyTier 本地 RPC → ICMP Ping） */
async function liveRouteRtt(s: RouteStatus, etMap: Map<string, number>): Promise<number | null> {
  if (s.kind === 'easytier') {
    const etLat = etMap.get(s.address)
    if (etLat !== undefined) return etLat
  }
  if (s.kind === 'jump') return null
  return icmpPing(s.address, 1500)
}

async function measure(h: HostConfig, list: RouteStatus[], force = false): Promise<void> {
  const live = !force ? activeSharedTarget(h.id) : null
  const prevStatuses = hostStates.get(h.id)?.statuses
  const hasEt = list.some((s) => s.kind === 'easytier')
  const etInfo = hasEt ? await easyTierLatencyMap() : { running: false, map: new Map<string, number>() }
  await Promise.all(
    list.map(async (s) => {
      if (s.kind === 'jump') {
        s.latency = await jumpReach(h.jumpHostId!, 0, force)
        return
      }
      // 后台轮询时，如果该线路已有活跃的认证 SSH 长连接，不重复碰 22 端口，改用零限流风险的实时 RTT 更新延迟
      if (live && s.address === live.address && s.port === live.port) {
        const prev = prevStatuses?.find((p) => p.address === s.address && p.port === s.port)
        const fresh = await liveRouteRtt(s, etInfo.map)
        s.latency = fresh ?? prev?.latency ?? 1
        return
      }
      const sshLat = await sshProbe(s.address, s.port, PROBE_TIMEOUT, { bypassBackoff: force })
      if (sshLat === null) {
        s.latency = null
        return
      }
      // SSH 已确认连通时，EasyTier 线路优先显示真实网络 RTT，避免首包 sshd 冷启动把延迟拉成虚高
      const etLat = s.kind === 'easytier' ? etInfo.map.get(s.address) : undefined
      s.latency = etLat !== undefined ? Math.min(sshLat, etLat) : sshLat
    })
  )
}

/** 主地址的指纹由 IP 查找模块（discovery.ts）核对；它不管的情况（经跳板机的主机、地址是主机名）由这里核对 */
const discoveryHandlesLan = (h: HostConfig): boolean => !h.jumpHostId && isIPv4(h.host)

/** 读取主机公钥核对指纹（有缓存；从不通变通、超过 10 分钟、或上次不符 1 分钟后才重新读） */
async function verify(h: HostConfig, s: RouteStatus, useCacheOnly: boolean): Promise<void> {
  if (s.kind === 'jump' || !h.hostKeyFingerprint) return
  if (s.kind === 'lan' && discoveryHandlesLan(h)) return
  const key = identityKey(h.hostKeyFingerprint, s.address, s.port)
  const e = identities.get(key)
  if (s.latency === null) {
    if (e) e.reachable = false
    if (e) s.identity = e.identity
    return
  }
  const age = e ? Date.now() - e.at : Infinity
  const fresh = e && e.reachable && age < (e.identity === 'mismatch' ? MISMATCH_RECHECK : IDENTITY_RECHECK)
  if (fresh || useCacheOnly) {
    if (e) s.identity = e.identity
    return
  }
  const fp = await keyscan(s.address, s.port, 5000)
  if (!fp) {
    if (e) s.identity = e.identity
    return
  }
  const identity = fp === h.hostKeyFingerprint ? 'ok' : 'mismatch'
  identities.set(key, { identity, at: Date.now(), reachable: true })
  s.identity = identity
}

/**
 * 自动选路：
 * 1. 主地址（校园网直连）可用且指纹无误时始终优先；
 * 2. 主地址不可用时，在所有可用备用线路（IPv6 / EasyTier / Tailscale / ZeroTier / 手动地址）里
 *    自动挑选实测延迟最低的那一条（例如 10 ms 的 EasyTier 自动胜过 600 ms 的 Tailscale）；
 *    带滞回防抖：当前正在用的备用线路仍通时，只有新线路快 >=20 ms 且至少快 25% 才切换；
 * 3. 上述都不通时才退回跳板机；
 * 4. 主地址指纹不符且没有别的路时仍报告主地址（界面显示「IP 被占用」）。
 */
export function choose(statuses: RouteStatus[], prevActive?: RouteStatus | null): RouteStatus | null {
  const lan = statuses.find((s) => s.id === 'lan')
  if (lan && lan.latency !== null && lan.identity !== 'mismatch') return lan

  const alts = statuses
    .filter((s) => s.kind !== 'lan' && s.kind !== 'jump' && s.latency !== null && s.identity !== 'mismatch')
    .sort((a, b) => a.latency! - b.latency! || KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
  if (alts.length) {
    const best = alts[0]
    if (prevActive && prevActive.kind !== 'lan' && prevActive.kind !== 'jump') {
      const cur = alts.find((s) => s.id === prevActive.id && s.address === prevActive.address)
      if (cur && best.id !== cur.id) {
        const curLat = cur.latency!
        const bestLat = best.latency!
        if (curLat - bestLat < 20 || bestLat > curLat * 0.75) return cur
      }
    }
    return best
  }

  const jump = statuses.find((s) => s.kind === 'jump' && s.latency !== null)
  if (jump) return jump
  return lan && lan.latency !== null ? lan : null
}

/** 主地址现在用不了（不通或指纹不符） */
function lanBroken(hostId: string): boolean {
  const lan = hostStates.get(hostId)?.statuses.find((s) => s.id === 'lan')
  return !lan || lan.latency === null || lan.identity === 'mismatch'
}

/** 在 45 秒完整 SSH 探测冷却期内，做轻量高频实时延迟刷新（仅用 EasyTier 本地 RPC + ICMP/Sunshine，绝不碰 22 端口） */
async function refreshLiveCached(hostId: string, cached: ProbeResult): Promise<ProbeResult | null> {
  const routes = cached.routes
  if (!routes?.length || !cached.route) return cached
  const active = routes.find((r) => r.id === cached.route)
  if (!active || active.latency === null || active.kind === 'jump') return cached
  const hasEt = routes.some((r) => r.kind === 'easytier')
  const etInfo = hasEt ? await easyTierLatencyMap() : { running: false, map: new Map<string, number>() }
  // 如果当前走 EasyTier 但对端已从 EasyTier 掉线，返回 null 立即触发一次完整重探/切线
  if (active.kind === 'easytier' && etInfo.running && !etInfo.map.has(active.address)) {
    return null
  }
  const updatedRoutes = await Promise.all(
    routes.map(async (r) => {
      if (r.latency === null || r.kind === 'jump') return r
      if (r.kind === 'easytier') {
        const etLat = etInfo.map.get(r.address)
        if (etLat !== undefined) return { ...r, latency: etLat }
      }
      if (r.id === active.id) {
        const pingMs = await icmpPing(r.address, 1500)
        if (pingMs !== null) return { ...r, latency: pingMs }
      }
      return r
    })
  )
  const nextActive = updatedRoutes.find((r) => r.id === active.id) ?? active
  const h = (() => {
    try {
      return store.getHost(hostId)
    } catch {
      return null
    }
  })()
  let sunLat = cached.sunshine
  let sunBusy = cached.sunshineBusy
  if (h?.moonlight.enabled) {
    const target = streamAddressFor(h, nextActive)
    if (target) {
      const sunRes = await sunshineInspect(target, 47989, 1500).catch(() => null)
      if (sunRes) {
        sunLat = sunRes.latency
        sunBusy = await resolveSunshineBusy(h, nextActive, sunRes, false)
      }
    }
  }
  const next: ProbeResult = {
    ...cached,
    ssh: nextActive.latency ?? cached.ssh,
    sunshine: sunLat,
    sunshineBusy: sunBusy,
    routes: updatedRoutes
  }
  lastProbeResults.set(hostId, next)
  const st = hostStates.get(hostId)
  if (st) {
    hostStates.set(hostId, { ...st, statuses: updatedRoutes, active: nextActive })
  }
  return next
}

/**
 * 定时检测（前台每 5 秒高频刷新实时 RTT，完整 22 端口多线路探测保持 45 秒冷却以防 OpenSSH 限流；手动刷新或线路变化传 force=true 立即全量重测）：
 * 测所有线路 → 核对备用线路的指纹 → 主地址交给 IP 自动查找模块 → 选线路 → 测 Sunshine 端口
 */
export async function probe(hostId: string, opts: { force?: boolean; depth?: number } = {}): Promise<ProbeResult> {
  const force = !!opts.force
  const depth = opts.depth ?? 0
  const cached = !force && depth === 0 ? lastProbeResults.get(hostId) : undefined
  if (cached && Date.now() - cached.checkedAt < BACKGROUND_PROBE_COOLDOWN) {
    const refreshed = await refreshLiveCached(hostId, cached).catch(() => cached)
    if (refreshed) return refreshed
  }
  const h = { ...store.getHost(hostId) }
  const statuses = candidates(h)
  await measure(h, statuses, force)
  await Promise.all(statuses.map((s) => verify(h, s, false)))
  const altOk = statuses.some((s) => s.kind !== 'lan' && s.kind !== 'jump' && s.latency !== null && s.identity === 'ok')

  const lan = statuses.find((s) => s.id === 'lan')
  let r: ProbeResult = { hostId, ssh: lan?.latency ?? null, sunshine: null, checkedAt: Date.now(), address: h.host }
  r = await observe(r, { altOk })
  if (lan && r.identity) lan.identity = r.identity

  // 检测期间主地址被改了（刚找到新 IP）：这次结果作废，按新地址再测一次
  if (store.getHost(hostId).host !== h.host && depth < 2) return probe(hostId, { force: true, depth: depth + 1 })

  const active = choose(statuses, hostStates.get(hostId)?.active)
  setState(hostId, statuses, active, false)
  // 主地址不归 IP 查找模块管（经跳板机的主机、地址是主机名）时，用这里核对的结果
  if (lan && !r.identity && lan.identity && active?.id === 'lan') r.identity = lan.identity
  r.ssh = active?.latency ?? null
  r.route = active?.id
  r.routes = statuses

  const tsRoute = statuses.find((s) => s.kind === 'tailscale')
  const [sunInfo, tsOverview] = await Promise.all([
    h.moonlight.enabled
      ? (() => {
          const target = streamAddressFor(h, active)
          return target ? sunshineInspect(target, 47989, PROBE_TIMEOUT) : Promise.resolve(null)
        })()
      : Promise.resolve(null),
    tsRoute ? getTailscaleOverviewFor(tsRoute.address).catch(() => undefined) : Promise.resolve(undefined)
  ])
  r.sunshine = sunInfo ? sunInfo.latency : null
  r.sunshineBusy = await resolveSunshineBusy(h, active, sunInfo, force)
  if (tsOverview) r.tailscale = tsOverview
  lastProbeResults.set(hostId, r)
  // 主地址不通、但别的线路能连上：读一下服务器现在的地址（IP 变了的话就地更新，不用扫描网段）
  if (active && active.id !== 'lan' && active.kind !== 'jump' && lanBroken(hostId)) scheduleLearn(hostId, true)
  return r
}

/**
 * 连接前的线路规划：上次检测 10 秒内就沿用，否则快速重测（只测端口，指纹用缓存，真正连接时 ssh.ts 还会核对）。
 * 返回能连通的线路（按优先级）；一条都不通时返回主地址（或跳板机），让错误信息和以前一样。
 */
async function plan(hostId: string): Promise<ConnectTarget[]> {
  const h = { ...store.getHost(hostId) }
  const all = candidates(h)
  const fallback = (): ConnectTarget[] => {
    const t = all.find((s) => s.kind === 'jump') ?? all.find((s) => s.id === 'lan')
    return t ? [toTarget(t)] : []
  }
  // 只有一个地址：不用检测，和以前完全一样
  if (all.length <= 1) return fallback()

  const st = hostStates.get(hostId)
  let statuses: RouteStatus[]
  if (st && !st.failed && Date.now() - st.at < PLAN_FRESH && sameRoutes(st.statuses, all)) {
    statuses = st.statuses
  } else {
    statuses = all
    await measure(h, statuses, true)
    await Promise.all(statuses.map((s) => verify(h, s, true)))
    const lan = statuses.find((s) => s.id === 'lan')
    if (lan && discoveryHandlesLan(h)) lan.identity = lanIdentity(hostId, lan.address)
    setState(hostId, statuses, choose(statuses, st?.active))
  }
  const usable = statuses
    .filter((s) => s.latency !== null && s.identity !== 'mismatch')
    .sort((a, b) => {
      // 主地址优先，其次备用线路按延迟从低到高，跳板机最后
      const rank = (s: RouteStatus): number => (s.kind === 'lan' ? 0 : s.kind === 'jump' ? 2 : 1)
      return rank(a) - rank(b) || a.latency! - b.latency! || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
    })
  return usable.length ? usable.map(toTarget) : fallback()
}

function sameRoutes(a: RouteStatus[], b: RouteStatus[]): boolean {
  return a.length === b.length && a.every((x, i) => x.id === b[i].id && x.address === b[i].address && x.port === b[i].port)
}

function toTarget(s: RouteStatus): ConnectTarget {
  return { id: s.id, kind: s.kind, address: s.address, port: s.port }
}

// ---------- Moonlight / 外部工具用的地址 ----------
function streamAddressFor(h: HostConfig, active: RouteStatus | null): string | null {
  const explicit = h.moonlight.host?.trim()
  if (explicit && explicit !== h.host) return explicit
  if (!active || active.id === 'lan') return h.host
  if (active.kind === 'jump') return null
  return active.address
}

/** 线路状态太旧（或还没检测过）时重新测一下，给 Moonlight、系统终端这类外部程序用 */
export async function ensureFresh(hostId: string): Promise<void> {
  const st = hostStates.get(hostId)
  if (!st || st.failed || Date.now() - st.at > PLAN_FRESH) await plan(hostId).catch(() => {})
}

/**
 * Moonlight 串流地址：单独填了串流地址就用它；否则跟着当前线路走。
 * 只能经跳板机连上时没法串流（Moonlight 要用 UDP，SSH 隧道转不了）。
 */
export function streamAddress(hostId: string): string {
  const h = store.getHost(hostId)
  const active = activeRoute(hostId)
  const a = streamAddressFor(h, active)
  if (a === null)
    throw new Error('现在只能经跳板机连到服务器。Moonlight 串流需要能直接访问服务器（UDP），可以在服务器上装 Tailscale，或者连学校 VPN 后再试')
  if (!a) throw new Error('没有设置 Moonlight 连接地址')
  return a
}

// ---------- 自动记录服务器的地址 ----------
export const LEARN_SCRIPT = `ip -o -4 addr show scope global 2>/dev/null
echo __LR_V6__
ip -o -6 addr show scope global 2>/dev/null
echo __LR_TS__
command -v tailscale >/dev/null 2>&1 && tailscale ip -4 2>/dev/null | head -n 1
echo __LR_ET__
for b in "$(command -v easytier-cli 2>/dev/null)" "$HOME/.local/easytier/easytier-cli" /usr/local/bin/easytier-cli /usr/bin/easytier-cli; do
  [ -n "$b" ] && [ -x "$b" ] && "$b" node 2>/dev/null | grep -i 'Virtual IP' && break
done
echo __LR_END__
`

export interface IfAddr {
  iface: string
  address: string
  flags: string
}

export interface LearnInfo {
  v4: IfAddr[]
  v6: IfAddr[]
  tailscale?: string
  easytier?: string
  /** 远端多实例 EasyTier 的全部虚拟 IPv4（例如同时存在个人网 10.126.126.x 与共享网 10.126.<127..246>.x） */
  easytiers?: string[]
}

/** 解析 `ip -o addr` 的输出 */
export function parseLearn(out: string): LearnInfo {
  const [v4Part = '', rest = ''] = out.split('__LR_V6__')
  const [v6Part = '', tsRest = ''] = rest.split('__LR_TS__')
  const [tsPart = '', etRest = ''] = tsRest.split('__LR_ET__')
  const etPart = etRest.split('__LR_END__')[0]
  const parse = (text: string): IfAddr[] =>
    text
      .split('\n')
      .map((l) => /^\d+:\s+(\S+)\s+inet6?\s+([0-9a-fA-F:.]+)\/\d+\s*(.*)$/.exec(l.trim()))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ iface: m[1].replace(/@.*$/, ''), address: m[2].toLowerCase(), flags: m[3] }))
  const ts = /(100\.\d{1,3}\.\d{1,3}\.\d{1,3})/.exec(tsPart.split('__LR_END__')[0])?.[1]
  const easytiers = [...new Set([...etPart.matchAll(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/g)].map((m) => m[1]))]
  const et = easytiers.find((ip) => ip.startsWith('10.126.126.')) ?? easytiers[0]
  return { v4: parse(v4Part), v6: parse(v6Part), tailscale: ts, easytier: et, easytiers: easytiers.length ? easytiers : undefined }
}

/**
 * docker、网桥、虚拟机、各种隧道 / 代理网卡上的地址都不是「这台机器在校园网里的地址」。
 * 后半部分是 Windows（vEthernet、VMware…、代理软件的 Meta / Clash / Wintun）和 macOS（awdl、bridge、feth…）的网卡名
 */
export const VIRTUAL_IFACE =
  /^(lo|docker|br-|veth|virbr|vmnet|vboxnet|cni|flannel|cali|kube|tun|tap|wg|tailscale|zt|easytier|et_|utun|lxc|lxd|lxcbr|podman|incus|vethernet|vmware|virtualbox|bluetooth|蓝牙|meta|clash|mihomo|sing|wintun|npcap|loopback|isatap|teredo|local area connection\*|本地连接\*|awdl|llw|anpi|ap\d|bridge|gif|stf|feth|zerotier)/i

export const inCgnat = (ip: string): boolean => {
  const n = ipToInt(ip)
  return n !== null && n >= ipToInt('100.64.0.0')! && n <= ipToInt('100.127.255.255')!
}

/** 公网 IPv6（2000::/3），排除临时地址、过期地址 */
function pickIpv6(info: LearnInfo, keep?: string): string | undefined {
  const list = info.v6.filter(
    (a) =>
      /^[23][0-9a-f]{0,3}:/.test(a.address) &&
      !VIRTUAL_IFACE.test(a.iface) &&
      !/\b(temporary|deprecated|tentative|dadfailed)\b/.test(a.flags)
  )
  if (keep && list.some((a) => a.address === keep)) return keep
  // 优先选不会随隐私扩展变化的地址
  return (list.find((a) => /mngtmpaddr|permanent/.test(a.flags) || !/dynamic/.test(a.flags)) ?? list[0])?.address
}

/** 根据主机类型（个人设备 vs 共享公用机）从远端 EasyTier 虚拟 IP 列表里挑出匹配网段的地址，避免互相覆盖 */
function pickEasyTierAddr(h: HostConfig, info: LearnInfo, prevAddr?: string, sharedSubnet?: number): string | undefined {
  const all = [...new Set([...(info.easytiers ?? []), ...(info.easytier ? [info.easytier] : [])])]
  if (h.sharedGroupId || h.isSharedHost) {
    if (sharedSubnet !== undefined) {
      const prefix = `10.126.${sharedSubnet}.`
      return all.find((ip) => ip.startsWith(prefix)) ?? prevAddr
    }
    if (prevAddr) {
      const m = /^(10\.126\.\d+\.)/.exec(prevAddr)
      if (m && m[1] !== '10.126.126.') {
        return all.find((ip) => ip.startsWith(m[1])) ?? prevAddr
      }
      return prevAddr
    }
    return all.find((ip) => /^10\.126\.(12[7-9]|1[3-9]\d|2[0-4]\d)\./.test(ip))
  }
  const personalIp = all.find((ip) => ip.startsWith('10.126.126.'))
  if (personalIp) return personalIp
  if (prevAddr?.startsWith('10.126.126.')) return prevAddr
  return info.easytier ?? info.v4.find((a) => /^(easytier|et_)/i.test(a.iface))?.address
}

/** 根据读到的地址算出新的自动线路；返回 null 表示没有变化 */
export function nextRoutes(h: HostConfig, info: LearnInfo, opts: { sharedSubnet?: number } = {}): HostRoute[] | null {
  const old = h.routes ?? []
  const manual = old.filter((r) => !r.auto)
  const prevOf = (kind: HostRoute['kind']): HostRoute | undefined => old.find((r) => r.auto && r.kind === kind)
  const now = Date.now()
  const learned: HostRoute[] = []
  const add = (kind: HostRoute['kind'], address: string | undefined): void => {
    if (!address || address === h.host || manual.some((m) => m.address === address)) return
    const prev = prevOf(kind)
    learned.push({
      id: `auto-${kind}`,
      kind,
      address,
      ...(prev?.label ? { label: prev.label } : {}),
      auto: true,
      learnedAt: prev?.address === address ? (prev.learnedAt ?? now) : now
    })
  }
  add('ipv6', pickIpv6(info, prevOf('ipv6')?.address))
  add('easytier', pickEasyTierAddr(h, info, prevOf('easytier')?.address, opts.sharedSubnet))
  add('tailscale', info.tailscale ?? info.v4.find((a) => /^tailscale/i.test(a.iface) && inCgnat(a.address))?.address)
  add('zerotier', info.v4.find((a) => /^zt/i.test(a.iface))?.address)
  const autoOld = old.filter((r) => r.auto)
  const same = autoOld.length === learned.length && learned.every((r) => autoOld.some((o) => o.kind === r.kind && o.address === r.address))
  return same ? null : [...learned, ...manual]
}

/**
 * 主地址用不了时，服务器多半是换了 IP：从它自己的网卡地址里找新的校园网 IP。
 * 很保守：只在物理网卡上找，必须和旧地址在同一个 /16，而且恰好只有一个候选。
 */
export function newLanIp(h: HostConfig, info: LearnInfo): string | null {
  if (!isIPv4(h.host) || info.v4.some((a) => a.address === h.host)) return null
  const oldN = ipToInt(h.host)!
  const cands = info.v4.filter((a) => {
    const n = ipToInt(a.address)
    return n !== null && !VIRTUAL_IFACE.test(a.iface) && !inCgnat(a.address) && n >>> 16 === oldN >>> 16
  })
  const uniq = [...new Set(cands.map((a) => a.address))]
  return uniq.length === 1 ? uniq[0] : null
}

const lastLearn = new Map<string, number>()
const learning = new Set<string>()

function scheduleLearn(hostId: string, degraded: boolean): void {
  let h: HostConfig
  try {
    h = store.getHost(hostId)
  } catch {
    return
  }
  if (h.autoRoutes === false && !degraded) return
  if (!learnable(h)) return
  if (learning.has(hostId)) return
  if (Date.now() - (lastLearn.get(hostId) ?? 0) < (degraded ? LEARN_INTERVAL_DEGRADED : LEARN_INTERVAL)) return
  lastLearn.set(hostId, Date.now())
  setTimeout(() => void learn(hostId).catch(() => {}), 1000)
}

/**
 * 读取地址的脚本适用于 Linux（ip 命令）。
 * 即使是加入「我的设备」的 Linux 电脑，如果它那边还没升级或未打开 LabRemote，主动连上时也允许补读 EasyTier / Tailscale 等新线路
 */
function learnable(h: HostConfig): boolean {
  return !h.os || h.os === 'linux'
}

/** 读取服务器的网卡地址：更新自动线路；主地址不通时顺便找回新 IP */
export async function learn(hostId: string): Promise<LearnInfo | null> {
  if (!learnable(store.getHost(hostId))) return null
  if (learning.has(hostId)) return null
  learning.add(hostId)
  try {
    const r = await exec(hostId, 'sh -s', { stdin: LEARN_SCRIPT, timeoutMs: 15000 })
    if (!r.stdout.includes('__LR_END__')) return null
    const info = parseLearn(r.stdout)
    const h = store.getHost(hostId)
    if (h.autoRoutes !== false) {
      const sharedSubnet = h.sharedGroupId ? store.getSharedGroup(h.sharedGroupId)?.subnet : undefined
      const next = nextRoutes(h, info, { sharedSubnet })
      if (next) store.patchHost(hostId, { routes: next })
    }
    if (lanBroken(hostId)) {
      const ip = newLanIp(h, info)
      if (ip) adoptIp(hostId, ip, h.host, `经${activeRoute(hostId)?.label ?? '备用线路'}连上服务器后读到了它的新 IP`)
    }
    return info
  } finally {
    learning.delete(hostId)
  }
}

/** 界面或 CLI 触发「读取服务器地址」：立即读一次，返回说明文字 */
export async function learnNow(hostId: string): Promise<string> {
  const h0 = store.getHost(hostId)
  if (h0.os && h0.os !== 'linux') return '只能直接读取 Linux 服务器的地址。在这台电脑上打开 LabRemote →「设置 → 本机」加入我的设备，地址会自动更新'
  lastLearn.set(hostId, Date.now())
  const info = await learn(hostId)
  if (!info) throw new Error('没有读到服务器的网卡地址（服务器上需要有 ip 命令）')
  const h = store.getHost(hostId)
  const auto = (h.routes ?? []).filter((r) => r.auto)
  if (h.autoRoutes === false) return '已关闭「自动记录备用线路」，没有保存读到的地址'
  if (!auto.length)
    return '服务器上没有公网 IPv6，也没有装 EasyTier / Tailscale / ZeroTier。想在校外连接，可以安装 EasyTier 或 Tailscale'
  return '已记录备用线路：' + auto.map((r) => `${routeLabel(r.kind)} ${r.address}`).join('，')
}

export function initRoutes(): void {
  setRoutePlanner(plan)
  sshEvents.on('connected', (hostId: string, t: ConnectTarget) => {
    const st = hostStates.get(hostId)
    if (st) {
      st.failed = false
      const s = st.statuses.find((x) => x.id === t.id)
      // 优先级更高的线路刚才没连上（已标记为不通），实际用的是这一条
      if (s && st.active?.id !== s.id && (!st.active || st.active.latency === null || st.active.identity === 'mismatch')) {
        if (s.latency === null) s.latency = 0
        setState(hostId, st.statuses, s)
      }
    }
    scheduleLearn(hostId, t.kind !== 'lan' && t.kind !== 'jump' && lanBroken(hostId))
  })
  sshEvents.on('connectFailed', (hostId: string, t: ConnectTarget, mismatch: boolean, retryable: boolean) => {
    // 认证失败之类的错误和线路无关，不影响线路选择
    if (!retryable) return
    const st = hostStates.get(hostId)
    if (st) {
      st.failed = true
      const s = st.statuses.find((x) => x.id === t.id && x.address === t.address)
      if (s) {
        s.latency = null
        if (mismatch) s.identity = 'mismatch'
      }
    }
    if (mismatch && t.kind !== 'jump') {
      try {
        const h = store.getHost(hostId)
        // 主地址（discovery 负责的情况）已经通过 hostKeyMismatch 事件交给 IP 查找模块
        if (t.kind === 'lan' && discoveryHandlesLan(h)) return
        if (h.hostKeyFingerprint)
          identities.set(identityKey(h.hostKeyFingerprint, t.address, t.port), { identity: 'mismatch', at: Date.now(), reachable: true })
      } catch {
        /* 主机已删除 */
      }
    }
  })
}
