// EasyTier 中继自动择优、热切换与切网秒级恢复：
// - 不需要管理员权限、不重启 easytier-core 服务，直接通过本地 RPC (`easytier-cli connector add/remove`) 热更新中继；
// - 维护共享的国内可中转公共节点池（避开禁中转、限速和 30%+ 丢包的劣化节点），并支持从社区监控 API + AliDNS DoH 动态发现补充节点；
// - 监听物理网卡 IP 变化（如 Wi-Fi ↔ 手机热点）与睡眠唤醒，立即重建失效中继连接并重探线路，避免卡顿 60 秒；
// - 后台低频巡检：检测到高丢包 / 高延迟 / 劣化中继时自动热切到健康中继。
import { execFile } from 'node:child_process'
import { networkInterfaces } from 'node:os'
import { net } from 'electron'
import type { EasyTierRelayOptimizeResult } from '../shared/types'
import { store } from './store'
import { exec as sshExec } from './ssh'
import { clearSshBackoff, tcpProbe } from './tcp'
import { activeRoute, probe as probeHost } from './routes'
import { clearEasyTierCache, findEasyTierCli } from './network-helper'
import { DEFAULT_EASYTIER_PEERS } from './mesh-setup'

/** 曾经默认配置但实测高丢包/高抖动的旧节点：当有 >=2 个更优中继在线时自动热移除 */
export const LEGACY_DEGRADED_RELAYS = ['tcp://47.97.161.109:11010'] as const

const UPTIME_STATUS_URL = 'https://info.qtet.cn/uptime/api/status-page/easytier'
const UPTIME_HEARTBEAT_URL = 'https://info.qtet.cn/uptime/api/status-page/heartbeat/easytier'
const ALIDNS_DOH = 'https://dns.alidns.com/resolve'

const TARGET_RELAY_COUNT = 3
const MIN_HEALTHY_RELAYS = 2
const BAD_LOSS_PCT = 5
const BAD_LATENCY_MS = 200
const WATCHDOG_INTERVAL_MS = 90_000
const WATCHDOG_COOLDOWN_MS = 3 * 60_000
const NET_POLL_MS = 4_000
const LIVE_CATALOG_TTL_MS = 30 * 60_000

interface RawConnector {
  url?: string | { url?: string }
  status?: number
}

interface RawPeer {
  ipv4?: string
  hostname?: string
  cost?: string
  lat_ms?: string | number
  loss_rate?: string | number
  tunnel_proto?: string
  nat_type?: string
}

export interface RelaySnapshot {
  cli: string
  /** 多实例模式下的全部实例名（如 ['personal', 'shared-xxx']）；单实例模式为空数组 */
  instances: string[]
  connectors: { uri: string; status: number }[]
  publicPeers: { hostname: string; latMs?: number; lossPct?: number; tunnel?: string }[]
  devicePeers: { ipv4: string; hostname: string; cost: string; latMs?: number; lossPct?: number }[]
}

function runCli(cli: string, args: string[], timeoutMs = 4000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cli, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      const raw: unknown = err ? (err as { code?: unknown }).code : 0
      resolve({ code: typeof raw === 'number' ? raw : err ? 1 : 0, stdout: stdout ?? '', stderr: stderr ?? '' })
    })
  })
}

function parseNum(v: string | number | undefined): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v !== 'string') return undefined
  const n = Number.parseFloat(v.replace(/%/g, '').trim())
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : undefined
}

export function parseRelayUri(uri: string): { proto: string; host: string; port: number } | null {
  const m = /^(tcp|udp|wg|ws|wss):\/\/([^:/\s]+):(\d{1,5})$/i.exec(uri.trim())
  if (!m) return null
  const port = Number(m[3])
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  return { proto: m[1].toLowerCase(), host: m[2], port }
}

export function isIpv4Literal(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
}

export function isFakeOrPrivateIp(ip: string): boolean {
  return (
    /^198\.(18|19)\./.test(ip) ||
    /^127\./.test(ip) ||
    /^10\./.test(ip) ||
    /^192\.168\./.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)
  )
}

/** 兼容 EasyTier 单实例（扁平数组）与多实例（[{ instance_name, result: [...] }]）JSON 输出 */
function unwrapMultiJson<T>(raw: unknown): { items: T[]; instances: string[] } {
  if (!Array.isArray(raw)) return { items: [], instances: [] }
  const first = raw[0] as Record<string, unknown> | undefined
  if (first && typeof first === 'object' && typeof first.instance_name === 'string' && Array.isArray(first.result)) {
    const instances: string[] = []
    const items: T[] = []
    for (const entry of raw as { instance_name?: string; result?: T[] }[]) {
      if (entry.instance_name) instances.push(entry.instance_name)
      if (Array.isArray(entry.result)) items.push(...entry.result)
    }
    return { items, instances }
  }
  return { items: raw as T[], instances: [] }
}

/** 纯解析函数：解析 `easytier-cli -o json connector list` 与 `peer` 输出（兼容单实例与多实例） */
export function parseRelaySnapshot(cli: string, connJson: string, peerJson: string): RelaySnapshot {
  const connByUri = new Map<string, number>()
  const instSet = new Set<string>()
  try {
    const parsed = unwrapMultiJson<RawConnector>(JSON.parse(connJson))
    for (const n of parsed.instances) instSet.add(n)
    for (const item of parsed.items) {
      const uri = typeof item?.url === 'string' ? item.url : item?.url?.url
      if (!uri) continue
      const clean = uri.trim()
      const st = typeof item.status === 'number' ? item.status : -1
      const prev = connByUri.get(clean)
      if (prev === undefined || (prev !== 0 && st === 0)) connByUri.set(clean, st)
    }
  } catch {
    /* ignore */
  }
  const connectors: RelaySnapshot['connectors'] = [...connByUri.entries()].map(([uri, status]) => ({ uri, status }))

  const pubByHost = new Map<string, RelaySnapshot['publicPeers'][number]>()
  const devByIp = new Map<string, RelaySnapshot['devicePeers'][number]>()
  try {
    const parsed = unwrapMultiJson<RawPeer>(JSON.parse(peerJson))
    for (const n of parsed.instances) instSet.add(n)
    for (const p of parsed.items) {
      const cost = (p.cost ?? '').trim()
      if (cost.toLowerCase() === 'local') continue
      const ip = (p.ipv4 ?? '').trim()
      const host = (p.hostname ?? '').trim()
      const latMs = parseNum(p.lat_ms)
      const lossPct = parseNum(p.loss_rate)
      if (!ip || /^PublicServer_/i.test(host)) {
        if (host && !pubByHost.has(host)) pubByHost.set(host, { hostname: host, latMs, lossPct, tunnel: p.tunnel_proto || undefined })
      } else {
        const prev = devByIp.get(ip)
        if (!prev || (latMs !== undefined && (prev.latMs === undefined || latMs < prev.latMs))) {
          devByIp.set(ip, { ipv4: ip, hostname: host, cost, latMs, lossPct })
        }
      }
    }
  } catch {
    /* ignore */
  }

  return { cli, instances: [...instSet], connectors, publicPeers: [...pubByHost.values()], devicePeers: [...devByIp.values()] }
}

/** 对单实例或多实例 EasyTier 统一执行 connector 操作 */
async function runConnectorOp(cli: string, instances: string[], subArgs: string[], timeoutMs = 4000): Promise<boolean> {
  if (instances.length <= 1) {
    return (await runCli(cli, subArgs, timeoutMs)).code === 0
  }
  let anyOk = false
  for (const name of instances) {
    const r = await runCli(cli, ['-n', name, ...subArgs], timeoutMs)
    if (r.code === 0) anyOk = true
  }
  return anyOk
}

/** 读取当前 EasyTier 的连接器与节点延迟/丢包快照 */
export async function inspectRelays(): Promise<RelaySnapshot | null> {
  const cli = await findEasyTierCli()
  if (!cli) return null
  const [cRes, pRes] = await Promise.all([runCli(cli, ['-o', 'json', 'connector', 'list'], 3500), runCli(cli, ['-o', 'json', 'peer'], 3500)])
  if (cRes.code !== 0 && pRes.code !== 0) return null
  return parseRelaySnapshot(cli, cRes.code === 0 ? cRes.stdout : '[]', pRes.code === 0 ? pRes.stdout : '[]')
}

async function resolveIpv4ViaDoH(host: string): Promise<string | null> {
  if (isIpv4Literal(host)) return isFakeOrPrivateIp(host) ? null : host
  try {
    const res = await net.fetch(`${ALIDNS_DOH}?name=${encodeURIComponent(host)}&type=A`, {
      headers: { Accept: 'application/dns-json', 'User-Agent': 'LabRemote' }
    })
    if (!res.ok) return null
    const data = (await res.json()) as { Answer?: { type?: number; data?: string }[] }
    const ans = (data.Answer ?? []).find((a) => a.type === 1 && typeof a.data === 'string' && isIpv4Literal(a.data) && !isFakeOrPrivateIp(a.data))
    return ans?.data ?? null
  } catch {
    return null
  }
}

let liveCatalogCache: { at: number; uris: string[] } | null = null

/** 从社区状态页动态抓取国内「可中转 + 高在线率」节点，并经 AliDNS DoH 解析为直连 IP（防止 Clash fake-ip 污染） */
export async function fetchLiveRelayCandidates(): Promise<string[]> {
  if (liveCatalogCache && Date.now() - liveCatalogCache.at < LIVE_CATALOG_TTL_MS) {
    return liveCatalogCache.uris
  }
  try {
    const [spRes, hbRes] = await Promise.all([
      net.fetch(UPTIME_STATUS_URL, { headers: { 'User-Agent': 'LabRemote' } }),
      net.fetch(UPTIME_HEARTBEAT_URL, { headers: { 'User-Agent': 'LabRemote' } })
    ])
    if (!spRes.ok || !hbRes.ok) return []
    const sp = (await spRes.json()) as { publicGroupList?: { name?: string; monitorList?: { id?: number | string; name?: string }[] }[] }
    const hb = (await hbRes.json()) as {
      uptimeList?: Record<string, number>
      heartbeatList?: Record<string, { status?: number; ping?: number }[]>
    }
    const upMap = hb.uptimeList ?? {}
    const hbMap = hb.heartbeatList ?? {}
    const raw: { host: string; port: number; ping: number }[] = []

    for (const g of sp.publicGroupList ?? []) {
      const gname = g.name ?? ''
      if (/海外|控制台|web/i.test(gname)) continue
      for (const m of g.monitorList ?? []) {
        const name = m.name ?? ''
        // 严格过滤掉禁中转 / 限速节点
        if (/禁中转|禁止中转|不中转|禁中继|限速/i.test(name)) continue
        const um = /tcp:\/\/([a-zA-Z0-9.-]+):(\d{2,5})/i.exec(name)
        if (!um) continue
        const mid = String(m.id ?? '')
        const up24 = upMap[`${mid}_24`] ?? 0
        const beats = hbMap[mid] ?? []
        const last = beats[beats.length - 1]
        if (last?.status !== 1 || up24 < 0.95) continue
        const ping = typeof last.ping === 'number' ? last.ping : 999
        if (ping > 120) continue
        raw.push({ host: um[1], port: Number(um[2]), ping })
      }
    }
    raw.sort((a, b) => a.ping - b.ping)
    const uris: string[] = []
    const seen = new Set<string>()
    for (const item of raw.slice(0, 6)) {
      const ip = await resolveIpv4ViaDoH(item.host)
      if (!ip) continue
      const uri = `tcp://${ip}:${item.port}`
      if (!seen.has(uri)) {
        seen.add(uri)
        uris.push(uri)
      }
    }
    liveCatalogCache = { at: Date.now(), uris }
    return uris
  } catch {
    return []
  }
}

async function probeRelayUri(uri: string): Promise<number | null> {
  const parsed = parseRelayUri(uri)
  if (!parsed) return null
  const r1 = await tcpProbe(parsed.host, parsed.port, 2200)
  if (r1 === null) return null
  const r2 = await tcpProbe(parsed.host, parsed.port, 2200)
  return r2 !== null ? Math.round((r1 + r2) / 2) : r1
}

/** 构造物理网卡地址指纹（忽略虚拟网卡与代理 TUN，用于感知 Wi-Fi ↔ 手机热点切换） */
export function physicalNetFingerprint(ifs = networkInterfaces()): string {
  const VIRTUAL = /^(lo|lo\d*|utun|tun|tap|wg|tailscale|meta|mihomo|clash|flclash|singbox|docker|br-|veth|virbr|cni|flannel|awdl|llw|anpi|ap\d|bridge|vmnet|vboxnet|zt)/i
  const addrs: string[] = []
  for (const [name, list] of Object.entries(ifs)) {
    if (VIRTUAL.test(name)) continue
    for (const a of list ?? []) {
      if (a.internal) continue
      const ip = a.address.split('%')[0]
      if (a.family === 'IPv4') {
        if (/^(127\.|169\.254\.|198\.(18|19)\.|10\.126\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip)) continue
        addrs.push(`${name}:4:${ip}`)
      } else if (a.family === 'IPv6') {
        if (/^(::1|fe80:|fd7a:115c:|fdfe:dcba:)/i.test(ip)) continue
        addrs.push(`${name}:6:${ip.split(':').slice(0, 4).join(':')}`)
      }
    }
  }
  return addrs.sort().join('|')
}

function summarizeSnapshot(snap: RelaySnapshot, added: string[], removed: string[], cycled: boolean, syncedHosts: string[]): string {
  const bestPeer = snap.devicePeers
    .filter((p) => p.latMs !== undefined)
    .sort((a, b) => (a.latMs ?? 9999) - (b.latMs ?? 9999))[0]
  const parts: string[] = []
  if (added.length) parts.push(`新增 ${added.length} 个优质中继`)
  if (removed.length) parts.push(`移除 ${removed.length} 个劣化中继`)
  if (cycled) parts.push('已刷新中继连接')
  if (syncedHosts.length) parts.push(`已同步到 ${syncedHosts.join('、')}`)
  if (!parts.length) parts.push('当前中继已是较优状态')
  if (bestPeer) {
    const mode = bestPeer.cost === 'p2p' ? 'P2P 直连' : `中继(${bestPeer.cost})`
    parts.push(`${bestPeer.hostname}：${mode} ${bestPeer.latMs} ms`)
  } else if (snap.publicPeers.length) {
    const bestPub = snap.publicPeers.filter((p) => p.latMs !== undefined).sort((a, b) => (a.latMs ?? 9999) - (b.latMs ?? 9999))[0]
    if (bestPub) parts.push(`最快中继 ${bestPub.latMs} ms`)
  }
  return parts.join('；')
}

/** 顺手把优质中继热同步到当前 SSH 可达的远端 Linux/macOS 主机（免 sudo、免重启） */
async function syncRelaysToReachableHosts(addUris: string[], removeUris: string[]): Promise<string[]> {
  const safeAdd = addUris.filter((u) => !!parseRelayUri(u))
  const safeRm = removeUris.filter((u) => !!parseRelayUri(u))
  if (!safeAdd.length && !safeRm.length) return []
  const synced: string[] = []
  const myDevId = store.getSettings().deviceId
  const hosts = store
    .getFull()
    .hosts.filter((h) => h.deviceId !== myDevId && !h.isSharedHost && !h.sharedGroupId && h.os !== 'windows' && !!activeRoute(h.id))
  const addCmds = safeAdd.map((u) => `"$ET" connector add '${u}' >/dev/null 2>&1 || true`).join('\n')
  const rmCmds = safeRm.map((u) => `"$ET" connector remove '${u}' >/dev/null 2>&1 || true`).join('\n')
  const script = `ET=$(command -v easytier-cli 2>/dev/null || ls "$HOME/.local/easytier/easytier-cli" /usr/local/bin/easytier-cli /usr/bin/easytier-cli 2>/dev/null | head -n 1)
[ -n "$ET" ] || exit 0
${addCmds}
${rmCmds}
echo OK`

  await Promise.all(
    hosts.map(async (h) => {
      try {
        const r = await sshExec(h.id, `sh -c ${JSON.stringify(script)}`, { timeoutMs: 8000 })
        if (r.code === 0 && r.stdout.includes('OK')) synced.push(h.name)
      } catch {
        /* 某台主机暂不可达时静默忽略 */
      }
    })
  )
  return synced
}

export interface OptimizeRelaysOptions {
  /** 网络切换/唤醒后重建现有连接器，避免旧 TCP 套接字卡死 60 秒 */
  forceCycle?: boolean
  /** 当内置池可用节点不足时，允许向社区状态页拉取在线可中转节点 */
  includeOnlineDiscovery?: boolean
  /** 同步把优质中继热应用到当前可达的其他 Linux/macOS 设备（手动优化时开启） */
  syncRemote?: boolean
}

let inFlight: Promise<EasyTierRelayOptimizeResult> | null = null

export function optimizeRelays(opts: OptimizeRelaysOptions = {}): Promise<EasyTierRelayOptimizeResult> {
  if (inFlight) return inFlight
  inFlight = doOptimizeRelays(opts).finally(() => {
    inFlight = null
  })
  return inFlight
}

async function doOptimizeRelays(opts: OptimizeRelaysOptions): Promise<EasyTierRelayOptimizeResult> {
  const snap0 = await inspectRelays()
  if (!snap0) {
    return {
      ok: false,
      added: [],
      removed: [],
      cycled: false,
      relays: [],
      publicPeers: [],
      devicePeers: [],
      message: '本机 EasyTier 未运行，暂无法优化中继'
    }
  }

  const cli = snap0.cli
  const customPeers = (store.getFull().meshPeers ?? []).filter((u) => !LEGACY_DEGRADED_RELAYS.includes(u as (typeof LEGACY_DEGRADED_RELAYS)[number]))
  const customSet = new Set(customPeers)
  const corePool = [...new Set([...customPeers, ...DEFAULT_EASYTIER_PEERS])]

  // 并发探测内置共享池的 TCP 可达性
  const coreProbes = await Promise.all(corePool.map(async (uri) => ({ uri, rtt: await probeRelayUri(uri) })))
  let reachable = coreProbes.filter((x): x is { uri: string; rtt: number } => x.rtt !== null)

  // 若内置池可达节点少于 2 个，或显式允许在线发现，从社区状态页补充国内可中转节点
  if (reachable.length < MIN_HEALTHY_RELAYS || opts.includeOnlineDiscovery) {
    const liveUris = (await fetchLiveRelayCandidates()).filter((u) => !corePool.includes(u))
    if (liveUris.length) {
      const extraProbes = await Promise.all(liveUris.slice(0, 4).map(async (uri) => ({ uri, rtt: await probeRelayUri(uri) })))
      reachable = [...reachable, ...extraProbes.filter((x): x is { uri: string; rtt: number } => x.rtt !== null)]
    }
  }

  // 优先保留共享核心池节点（确保多台设备有共同中继可互通），再按探测延迟排序
  const desired = [
    ...reachable.filter((x) => corePool.includes(x.uri)).sort((a, b) => a.rtt - b.rtt),
    ...reachable.filter((x) => !corePool.includes(x.uri)).sort((a, b) => a.rtt - b.rtt)
  ]
    .slice(0, Math.max(TARGET_RELAY_COUNT, customPeers.length))
    .map((x) => x.uri)

  const curUris = new Set(snap0.connectors.map((c) => c.uri))
  const added: string[] = []
  const removed: string[] = []
  let cycled = false

  const instances = snap0.instances

  // 1. 先热加入缺失的优质中继（保证新中继先连上，再清理旧中继，全程不断网）
  for (const uri of desired) {
    if (!curUris.has(uri)) {
      if (await runConnectorOp(cli, instances, ['connector', 'add', uri], 4000)) {
        added.push(uri)
        curUris.add(uri)
      }
    }
  }

  // 2. 切网/唤醒时逐个重建旧连接器：EasyTier 2.6.x 连续 0ms remove+add 会竞态丢掉连接器，
  //    因此每次只重建一个并间隔 600ms，全程保证其余中继在线不断网，最后核对 connector list 补漏。
  if (opts.forceCycle) {
    const toCycle = [...curUris].filter((u) => !added.includes(u))
    for (const uri of toCycle) {
      await runConnectorOp(cli, instances, ['connector', 'remove', uri], 3000)
      await new Promise((r) => setTimeout(r, 600))
      await runConnectorOp(cli, instances, ['connector', 'add', uri], 4000)
      cycled = true
    }
    // 兜底核对：确保所有期望中继都在 connector list 中
    const checkAfter = await inspectRelays()
    if (checkAfter) {
      const present = new Set(checkAfter.connectors.map((c) => c.uri))
      for (const uri of desired) {
        if (!present.has(uri)) {
          await runConnectorOp(cli, instances, ['connector', 'add', uri], 4000)
        }
      }
    }
  }

  if (added.length || cycled) {
    await new Promise((r) => setTimeout(r, 2500))
  }

  // 3. 复检连接状态，安全移除劣化/断连的旧中继（至少保留 MIN_HEALTHY_RELAYS 个健康中继，且绝不删用户自定义节点）
  const snap1 = (await inspectRelays()) ?? snap0
  const healthyPublicCount = snap1.publicPeers.filter((p) => (p.lossPct ?? 0) <= BAD_LOSS_PCT && (p.latMs ?? 999) <= BAD_LATENCY_MS).length
  const connectedCount = snap1.connectors.filter((c) => c.status === 0).length
  let activeLeft = connectedCount

  for (const c of snap1.connectors) {
    if (customSet.has(c.uri)) continue
    const isLegacy = LEGACY_DEGRADED_RELAYS.includes(c.uri as (typeof LEGACY_DEGRADED_RELAYS)[number])
    const isDisconnected = c.status !== 0
    if (isLegacy && healthyPublicCount >= MIN_HEALTHY_RELAYS && activeLeft > MIN_HEALTHY_RELAYS) {
      if (await runConnectorOp(cli, instances, ['connector', 'remove', c.uri], 3000)) {
        removed.push(c.uri)
        activeLeft--
      }
    } else if (isDisconnected && activeLeft >= MIN_HEALTHY_RELAYS && !corePool.includes(c.uri)) {
      if (await runConnectorOp(cli, instances, ['connector', 'remove', c.uri], 3000)) removed.push(c.uri)
    }
  }

  // 4. 手动优化时顺手把优质中继热同步到可达的远端设备（兼容还在跑旧版本的远端机器）
  const syncedHosts = opts.syncRemote ? await syncRelaysToReachableHosts(desired, removed.filter((u) => LEGACY_DEGRADED_RELAYS.includes(u as (typeof LEGACY_DEGRADED_RELAYS)[number]))) : []

  clearEasyTierCache()
  const finalSnap = (removed.length ? await inspectRelays() : snap1) ?? snap1
  return {
    ok: true,
    added,
    removed,
    cycled,
    syncedHosts: syncedHosts.length ? syncedHosts : undefined,
    relays: finalSnap.connectors,
    publicPeers: finalSnap.publicPeers,
    devicePeers: finalSnap.devicePeers,
    message: summarizeSnapshot(finalSnap, added, removed, cycled, syncedHosts)
  }
}

// ---------- 后台自动监控：切网秒级恢复 + 周期质量巡检 ----------

let netTimer: NodeJS.Timeout | null = null
let watchdogTimer: NodeJS.Timeout | null = null
let startupTimer: NodeJS.Timeout | null = null
let netDebounce: NodeJS.Timeout | null = null
let lastFingerprint = ''
let lastWatchdogOptAt = 0

/** 外部（如电源唤醒）或网卡变化监听触发的快速切网恢复 */
export function notifyNetworkChanged(): void {
  if (netDebounce) clearTimeout(netDebounce)
  netDebounce = setTimeout(() => {
    netDebounce = null
    clearSshBackoff()
    clearEasyTierCache()
    void optimizeRelays({ forceCycle: true })
      .catch(() => {})
      .finally(() => {
        for (const h of store.getFull().hosts) {
          void probeHost(h.id, { force: true }).catch(() => {})
        }
      })
  }, 1500)
}

async function watchdogTick(): Promise<void> {
  if (Date.now() - lastWatchdogOptAt < WATCHDOG_COOLDOWN_MS) return
  const snap = await inspectRelays().catch(() => null)
  if (!snap) return
  const hasLegacy = snap.connectors.some((c) => LEGACY_DEGRADED_RELAYS.includes(c.uri as (typeof LEGACY_DEGRADED_RELAYS)[number]))
  const healthyPublic = snap.publicPeers.filter((p) => (p.lossPct ?? 0) <= BAD_LOSS_PCT && (p.latMs ?? 999) <= BAD_LATENCY_MS)
  const hasBadPublic = snap.publicPeers.some((p) => (p.lossPct ?? 0) > BAD_LOSS_PCT || (p.latMs ?? 0) > BAD_LATENCY_MS)
  const hasSlowRelayPeer = snap.devicePeers.some((p) => p.cost !== 'p2p' && (p.latMs ?? 0) > 180)
  const missingCore = DEFAULT_EASYTIER_PEERS.some((u) => !snap.connectors.some((c) => c.uri === u))
  if (hasLegacy || healthyPublic.length < MIN_HEALTHY_RELAYS || hasBadPublic || hasSlowRelayPeer || missingCore) {
    lastWatchdogOptAt = Date.now()
    await optimizeRelays({ includeOnlineDiscovery: healthyPublic.length < MIN_HEALTHY_RELAYS }).catch(() => {})
  }
}

export function startRelayMonitor(): void {
  if (netTimer) return
  lastFingerprint = physicalNetFingerprint()

  // 启动 8 秒后做一次温和优化（自动把旧设备从劣化节点热切到新节点，零弹窗、不重启服务）
  startupTimer = setTimeout(() => {
    startupTimer = null
    void optimizeRelays({ includeOnlineDiscovery: false }).catch(() => {})
  }, 8000)

  // 每 4 秒纯本地检测物理网卡 IP 是否切换（Wi-Fi ↔ 手机热点），零网络开销
  netTimer = setInterval(() => {
    const fp = physicalNetFingerprint()
    if (fp && fp !== lastFingerprint) {
      lastFingerprint = fp
      notifyNetworkChanged()
    }
  }, NET_POLL_MS)

  // 每 90 秒巡检一次中继延迟与丢包
  watchdogTimer = setInterval(() => {
    void watchdogTick()
  }, WATCHDOG_INTERVAL_MS)
}

export function stopRelayMonitor(): void {
  if (startupTimer) clearTimeout(startupTimer)
  if (netTimer) clearInterval(netTimer)
  if (watchdogTimer) clearInterval(watchdogTimer)
  if (netDebounce) clearTimeout(netDebounce)
  startupTimer = netTimer = watchdogTimer = netDebounce = null
}
