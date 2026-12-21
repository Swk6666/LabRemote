// IP 自动发现：校园网 DHCP 给服务器换了 IP 时，按记录的主机指纹在网段里把它找回来，并更新配置（会同步到其他电脑）。
//
// 安全性：对每台开着 SSH 端口的机器只做到「拿到主机公钥」这一步就断开（相当于 ssh-keyscan），
// 不会进入认证，不会把密钥或密码发给任何指纹不符的机器。指纹是 SHA256，不会认错。
import os from 'node:os'
import { EventEmitter } from 'node:events'
import { Client } from 'ssh2'
import { Notification } from 'electron'
import type { DiscoveryState, HostConfig, ProbeResult } from '../shared/types'
import { store } from './store'
import { dropShared, fingerprintOf, sshEvents } from './ssh'
import { sshProbe } from './tcp'

export const discoveryEvents = new EventEmitter()

/** 一次最多查找的地址数（相当于 /20） */
const MAX_ADDRESSES = 4096
const TCP_TIMEOUT = 1200
const TCP_CONCURRENCY = 48
const KEYSCAN_TIMEOUT = 6000
const KEYSCAN_CONCURRENCY = 6
/** 连续几次检测不到才自动查找（检测间隔 15 秒） */
const OFFLINE_PROBES_BEFORE_SCAN = 2
/** 没找到时的自动重试间隔：10 分钟起，每次翻倍，最多 2 小时 */
const BACKOFF_START = 10 * 60_000
const BACKOFF_MAX = 2 * 3600_000
/** 指纹不符时，隔多久再确认一次这个 IP 上是不是又换回了我们的服务器 */
const MISMATCH_RECHECK = 60_000
/** 一直在线时，也隔一段时间确认一次身份（防止两次检测之间 IP 正好被换给别的机器） */
const IDENTITY_RECHECK = 10 * 60_000

// ---------- IPv4 ----------
export function ipToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim())
  if (!m) return null
  const p = m.slice(1).map(Number)
  if (p.some((x) => x > 255)) return null
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]
}

export function intToIp(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
}

export const isIPv4 = (s: string | undefined): boolean => !!s && ipToInt(s) !== null

const SPLIT = /[\s,，;；]+/

interface Range {
  start: number
  end: number
}

/** 解析查找范围：10.1.2.0/24、10.1.2.10-10.1.2.200、10.1.2.10-200、单个 IP；用逗号、空格或换行分隔 */
export function parseRanges(text: string): Range[] {
  const out: Range[] = []
  for (const t of text.split(SPLIT).filter(Boolean)) {
    let m: RegExpExecArray | null
    if ((m = /^([\d.]+)\/(\d{1,2})$/.exec(t))) {
      const base = ipToInt(m[1])
      const bits = Number(m[2])
      if (base === null || bits > 32) throw new Error(`无法识别的范围：${t}`)
      if (bits < 16) throw new Error(`范围太大：${t}（一次最多 ${MAX_ADDRESSES} 个地址，约 /20）`)
      const size = 2 ** (32 - bits)
      const netAddr = Math.floor(base / size) * size
      // 去掉网络号和广播地址（/31、/32 除外）
      out.push(size > 2 ? { start: netAddr + 1, end: netAddr + size - 2 } : { start: netAddr, end: netAddr + size - 1 })
    } else if ((m = /^([\d.]+)-([\d.]+)$/.exec(t))) {
      const a = ipToInt(m[1])
      let b = ipToInt(m[2])
      // 10.1.2.10-200 这种简写
      if (b === null && a !== null && /^\d{1,3}$/.test(m[2]) && Number(m[2]) <= 255) b = Math.floor(a / 256) * 256 + Number(m[2])
      if (a === null || b === null || b < a) throw new Error(`无法识别的范围：${t}`)
      out.push({ start: a, end: b })
    } else {
      const a = ipToInt(t)
      if (a === null) throw new Error(`无法识别的范围：${t}（写法示例：10.1.2.0/24 或 10.1.2.10-10.1.2.200）`)
      out.push({ start: a, end: a })
    }
  }
  const total = out.reduce((n, r) => n + r.end - r.start + 1, 0)
  if (total > MAX_ADDRESSES) throw new Error(`范围太大：共 ${total} 个地址，一次最多 ${MAX_ADDRESSES} 个`)
  return out
}

const slash24 = (ip: string): string | null => {
  const n = ipToInt(ip)
  return n === null ? null : `${intToIp(Math.floor(n / 256) * 256)}/24`
}

/** 默认查找范围：当前 IP 和用过的 IP 所在的 /24，加上主机设置里的额外范围 */
export function defaultRangeText(h: HostConfig): string {
  const parts: string[] = []
  for (const ip of [h.host, ...(h.knownIps ?? [])]) {
    const r = slash24(ip)
    if (r) parts.push(r)
  }
  if (h.discoverRanges) parts.push(...h.discoverRanges.split(SPLIT).filter(Boolean))
  return [...new Set(parts)].join(', ')
}

/** 查找顺序：之前用过的 IP 优先，其余按与原 IP 的距离由近到远（不含原 IP 本身） */
function candidates(h: HostConfig, ranges: Range[]): number[] {
  const cur = ipToInt(h.host)
  const known = [...new Set((h.knownIps ?? []).map(ipToInt).filter((n): n is number => n !== null && n !== cur))]
  const set = new Set<number>()
  for (const r of ranges) for (let i = r.start; i <= r.end; i++) if (i !== cur) set.add(i)
  for (const k of known) set.delete(k)
  const ref = cur ?? 0
  const rest = [...set].sort((a, b) => Math.abs(a - ref) - Math.abs(b - ref))
  return [...known, ...rest]
}

/**
 * 只读取对方的主机公钥（相当于 ssh-keyscan）。hostVerifier 返回 false 让握手在认证之前中止，
 * authHandler 也返回 false，保证不会向对方发送任何凭据。
 */
export function keyscan(host: string, port: number, timeoutMs = KEYSCAN_TIMEOUT): Promise<string | null> {
  return new Promise((resolve) => {
    const c = new Client()
    let fp: string | null = null
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        c.end()
      } catch {
        /* ignore */
      }
      resolve(fp)
    }
    const timer = setTimeout(finish, timeoutMs)
    c.on('error', finish)
    c.on('close', finish)
    c.on('ready', finish)
    try {
      c.connect({
        host,
        port,
        username: 'labremote-keyscan',
        readyTimeout: timeoutMs,
        tryKeyboard: false,
        authHandler: () => false,
        hostVerifier: (key: Buffer) => {
          fp = fingerprintOf(key)
          return false
        }
      })
    } catch {
      finish()
    }
  })
}

function limiter(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0
  const queue: (() => void)[] = []
  return (fn) =>
    new Promise((resolve, reject) => {
      const run = (): void => {
        active++
        fn()
          .then(resolve, reject)
          .finally(() => {
            active--
            queue.shift()?.()
          })
      }
      if (active < n) run()
      else queue.push(run)
    })
}

// ---------- 查找 ----------
interface Job {
  cancelled: boolean
  promise: Promise<DiscoveryState>
}
const jobs = new Map<string, Job>()
const lastStates = new Map<string, DiscoveryState>()

function emit(s: DiscoveryState): void {
  const copy = { ...s }
  lastStates.set(s.hostId, copy)
  discoveryEvents.emit('state', copy)
}

export function states(): DiscoveryState[] {
  return [...lastStates.values()]
}

export function cancel(hostId: string): void {
  const j = jobs.get(hostId)
  if (j) j.cancelled = true
}

export interface DiscoverOptions {
  ranges?: string
  trigger: DiscoveryState['trigger']
  reason: DiscoveryState['reason']
}

export function discover(hostId: string, opts: DiscoverOptions): Promise<DiscoveryState> {
  const running = jobs.get(hostId)
  if (running) return running.promise
  const h = store.getHost(hostId)
  if (!h.hostKeyFingerprint) throw new Error('还没有成功连接过这台主机，没有记录主机指纹，无法确认哪台机器是它')
  if (h.jumpHostId) throw new Error('经跳板机连接的主机暂不支持自动查找新 IP')
  const text = opts.ranges?.trim() || defaultRangeText(h)
  if (!text) throw new Error('主机地址不是 IP，请指定查找范围，例如 10.1.2.0/24')
  const list = candidates(h, parseRanges(text))
  const job: Job = { cancelled: false, promise: Promise.resolve(null as unknown as DiscoveryState) }
  job.promise = run(h, list, text, opts, job).finally(() => jobs.delete(hostId))
  jobs.set(hostId, job)
  return job.promise
}

async function run(live: HostConfig, list: number[], rangeText: string, opts: DiscoverOptions, job: Job): Promise<DiscoveryState> {
  // store 返回的是活对象，找到后地址会被改掉：先记下查找开始时的值
  const h = { ...live }
  const port = h.port || 22
  const expected = h.hostKeyFingerprint!
  const state: DiscoveryState = {
    hostId: h.id,
    status: 'scanning',
    trigger: opts.trigger,
    reason: opts.reason,
    ranges: rangeText,
    total: list.length,
    scanned: 0,
    sshHosts: 0,
    oldIp: h.host,
    startedAt: Date.now()
  }
  emit(state)

  let lastEmit = 0
  const progress = (): void => {
    if (Date.now() - lastEmit < 250) return
    lastEmit = Date.now()
    emit(state)
  }

  let found: string | null = null
  let idx = 0
  const scanLimit = limiter(KEYSCAN_CONCURRENCY)
  const scans: Promise<void>[] = []
  const worker = async (): Promise<void> => {
    while (!job.cancelled && !found && idx < list.length) {
      const ip = intToIp(list[idx++])
      const open = (await sshProbe(ip, port, TCP_TIMEOUT)) !== null
      state.scanned++
      if (open) {
        state.sshHosts++
        scans.push(
          scanLimit(async () => {
            if (found || job.cancelled) return
            if ((await keyscan(ip, port)) === expected && !found) found = ip
          })
        )
      }
      progress()
    }
  }
  await Promise.all(Array.from({ length: Math.min(TCP_CONCURRENCY, list.length) }, worker))
  await Promise.all(scans)

  state.finishedAt = Date.now()
  if (found) {
    applyNewIp(h.id, found, h.host)
    state.status = 'found'
    state.foundIp = found
    state.message = `服务器的 IP 从 ${h.host} 变成了 ${found}，已自动更新${store.getSettings().syncDir ? '，并会同步到其他电脑' : ''}`
    if (opts.trigger === 'auto' && Notification.isSupported()) {
      new Notification({ title: `已找到「${h.name}」的新 IP`, body: `${h.host} → ${found}，已自动更新配置` }).show()
    }
  } else if (job.cancelled) {
    state.status = 'cancelled'
    state.message = '已取消'
  } else {
    state.status = 'notFound'
    state.message =
      `查找了 ${state.total} 个地址，其中 ${state.sshHosts} 台开着 SSH 端口，主机指纹都对不上。` +
      '服务器可能没开机，或者换到了别的网段（可以在主机设置里添加查找范围）'
    if (opts.trigger === 'auto') state.nextAutoAt = watches.get(h.id)?.nextAutoAt
  }
  emit(state)
  return state
}

/**
 * 不用扫描就知道了新 IP（经备用线路连上服务器，直接读到了它的地址）：和查找到时一样更新，并通知界面
 */
export function adoptIp(hostId: string, ip: string, oldIp: string, how: string): void {
  if (jobs.has(hostId)) cancel(hostId)
  applyNewIp(hostId, ip, oldIp)
  const h = store.getHost(hostId)
  const now = Date.now()
  emit({
    hostId,
    status: 'found',
    trigger: 'auto',
    reason: 'offline',
    ranges: '',
    total: 0,
    scanned: 0,
    sshHosts: 0,
    oldIp,
    foundIp: ip,
    message: `${how}：${oldIp} → ${ip}，已自动更新${store.getSettings().syncDir ? '，并会同步到其他电脑' : ''}`,
    startedAt: now,
    finishedAt: now
  })
  if (Notification.isSupported()) new Notification({ title: `「${h.name}」的 IP 变了`, body: `${oldIp} → ${ip}，已自动更新配置` }).show()
}

/** 主地址最近一次核对指纹的结果（线路规划用） */
export function lanIdentity(hostId: string, address: string): 'ok' | 'mismatch' | undefined {
  const w = watches.get(hostId)
  return w && w.identityHost === address ? w.identity : undefined
}

/** 更新主机地址：旧 IP 记入 knownIps，Moonlight 单独填的同一地址也一起改 */
function applyNewIp(hostId: string, ip: string, oldIp: string): void {
  const cur = store.getHost(hostId)
  const known = [oldIp, ...(cur.knownIps ?? [])].filter((x) => isIPv4(x) && x !== ip)
  const patch: Partial<HostConfig> = { host: ip, knownIps: [...new Set(known)].slice(0, 5) }
  if (cur.moonlight.host && cur.moonlight.host === oldIp) patch.moonlight = { ...cur.moonlight, host: ip }
  store.patchHost(hostId, patch)
  dropShared(hostId)
  for (const x of store.getFull().hosts) if (x.jumpHostId === hostId) dropShared(x.id)
  // 查找时已经核对过指纹，新地址直接记为已确认；还在进行中的旧检测拿着旧的 Watch，结果会被丢弃
  watches.set(hostId, { fails: 0, wasOnline: true, identity: 'ok', identityHost: ip, identityAt: Date.now(), backoff: 0, nextAutoAt: 0 })
}

// ---------- 自动触发 ----------
interface Watch {
  fails: number
  wasOnline: boolean | null
  identity?: 'ok' | 'mismatch'
  identityHost?: string
  identityAt: number
  backoff: number
  nextAutoAt: number
  /** 正在读取主机公钥，避免同一台主机并发检查 */
  checking?: boolean
  /** 上次检测时有备用线路能用（那样就不扫描网段） */
  altOk?: boolean
}
const watches = new Map<string, Watch>()

function watchOf(id: string): Watch {
  let w = watches.get(id)
  if (!w) watches.set(id, (w = { fails: 0, wasOnline: null, identityAt: 0, backoff: 0, nextAutoAt: 0 }))
  return w
}

/** 本机有没有联网（只有回环网卡时不去查找） */
function hasNetwork(): boolean {
  return Object.values(os.networkInterfaces()).some((list) => list?.some((i) => i.family === 'IPv4' && !i.internal))
}

/** addr：触发判断时针对的地址；地址已经变了（比如刚找到新 IP）就不再查找 */
function maybeAuto(h: HostConfig, addr: string, w: Watch, reason: 'offline' | 'mismatch'): void {
  if (h.autoDiscover === false || !h.hostKeyFingerprint || h.jumpHostId || !isIPv4(h.host)) return
  if (h.host !== addr || watches.get(h.id) !== w) return
  if (jobs.has(h.id) || Date.now() < w.nextAutoAt || !hasNetwork()) return
  w.backoff = w.backoff ? Math.min(w.backoff * 2, BACKOFF_MAX) : BACKOFF_START
  w.nextAutoAt = Date.now() + w.backoff
  try {
    void discover(h.id, { trigger: 'auto', reason }).catch(() => {})
  } catch {
    /* 范围无效等：等用户手动处理 */
  }
}

/**
 * 每次在线检测后调用（opts.altOk：有指纹核对过的备用线路能连上）：
 * - 连续检测不到 → 自动查找
 * - 端口能连上，但刚从离线恢复 / 第一次检测 / 地址变了 / 距上次确认超过 10 分钟 → 读一次主机公钥，确认对方真的是我们的服务器；
 *   不是的话（IP 被分给了别的机器）→ 标记 mismatch 并自动查找
 */
export async function observe(r: ProbeResult, opts: { altOk?: boolean } = {}): Promise<ProbeResult> {
  let h: HostConfig
  try {
    h = store.getHost(r.hostId)
  } catch {
    return r
  }
  const addr = h.host
  // 检测期间地址被改了（例如刚找到新 IP）：这次结果属于旧地址，不再处理
  if (h.jumpHostId || !isIPv4(addr) || (r.address !== undefined && r.address !== addr)) return r
  const w = watchOf(h.id)
  w.altOk = !!opts.altOk
  const current = (): boolean => {
    try {
      return store.getHost(r.hostId).host === addr && watches.get(r.hostId) === w
    } catch {
      return false
    }
  }
  if (r.ssh !== null) {
    w.fails = 0
    const expected = h.hostKeyFingerprint
    const age = Date.now() - w.identityAt
    const recheck =
      w.identityHost !== addr || w.wasOnline === false || age > (w.identity === 'mismatch' ? MISMATCH_RECHECK : IDENTITY_RECHECK)
    if (expected && recheck && !w.checking) {
      w.checking = true
      try {
        const fp = await keyscan(addr, h.port || 22, 5000)
        // 等待期间地址变了就丢弃：结果是旧地址的
        if (fp && current()) {
          w.identity = fp === expected ? 'ok' : 'mismatch'
          w.identityHost = addr
          w.identityAt = Date.now()
        }
      } finally {
        w.checking = false
      }
    }
    if (!current()) return r
    if (w.identityHost === addr && w.identity) r.identity = w.identity
    // 有备用线路能连上时不扫描网段：routes.ts 会经那条线路直接读服务器的新地址
    if (r.identity === 'mismatch' && !opts.altOk) maybeAuto(h, addr, w, 'mismatch')
    else if (r.identity === 'ok') {
      w.backoff = 0
      w.nextAutoAt = 0
    }
  } else {
    w.fails++
    if (w.fails >= OFFLINE_PROBES_BEFORE_SCAN && !opts.altOk) maybeAuto(h, addr, w, 'offline')
  }
  w.wasOnline = r.ssh !== null
  return r
}

/** 真正连接时发现指纹不符，也说明 IP 可能被分给了别的机器 */
export function initDiscovery(): void {
  sshEvents.on('hostKeyMismatch', (hostId: string, address: string) => {
    let h: HostConfig
    try {
      h = store.getHost(hostId)
    } catch {
      return
    }
    if (h.host !== address) return
    const w = watchOf(hostId)
    w.identity = 'mismatch'
    w.identityHost = address
    w.identityAt = Date.now()
    if (!w.altOk) maybeAuto(h, address, w, 'mismatch')
  })
}
