// 连接测试（在线检测、线路选择、IP 查找共用）
//
// 为什么不能只靠 TCP connect 判通：
// Clash / mihomo 等代理的 TUN 模式（stack: gvisor）会在本地虚拟网卡先秒回 TCP 三次握手，
// 再去拨号真实目标；目标不通时连接才会断开。只看 connect 事件会把完全不可达的校园网 IP / IPv6
// 误判成「1 ms 在线」，导致不切 Tailscale、Moonlight 连错地址。
// 因此 SSH 端口必须收到对端真实发来的「SSH-」握手头、Sunshine 端口必须收到「HTTP/」响应头才算通。
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import net from 'node:net'

/** 单包 ICMP Ping 测实时网络 RTT（毫秒）：绝不触碰 22 端口，零 OpenSSH 限流风险；失败返回 null */
export function icmpPing(host: string, timeoutMs = 1500): Promise<number | null> {
  return new Promise((resolve) => {
    const clean = host.trim().replace(/^\[|\]$/g, '')
    if (!clean || !/^[a-zA-Z0-9.:-]+$/.test(clean)) return resolve(null)
    const isV6 = clean.includes(':')
    const sec = Math.max(1, Math.ceil(timeoutMs / 1000))
    let cmd = 'ping'
    let args: string[]
    if (process.platform === 'win32') {
      args = [isV6 ? '-6' : '-4', '-n', '1', '-w', String(timeoutMs), clean]
    } else if (process.platform === 'darwin') {
      cmd = isV6 ? 'ping6' : 'ping'
      args = isV6 ? ['-c', '1', clean] : ['-c', '1', '-t', String(sec), clean]
    } else {
      args = [isV6 ? '-6' : '-4', '-c', '1', '-W', String(sec), clean]
    }
    execFile(cmd, args, { timeout: timeoutMs + 500, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null)
      const m = /(?:time|时间)[=<]\s*([\d.]+)\s*ms/i.exec(stdout ?? '')
      if (!m) return resolve(null)
      const ms = Number.parseFloat(m[1])
      resolve(Number.isFinite(ms) ? Math.max(1, Math.round(ms)) : null)
    })
  })
}

/** 裸 TCP 连接测试（适合 127.0.0.1 等回环地址检测），返回耗时毫秒，失败返回 null */
export function tcpProbe(host: string, port: number, timeoutMs = 1500): Promise<number | null> {
  return new Promise((resolve) => {
    if (!host) return resolve(null)
    const start = Date.now()
    let settled = false
    const sock = net.connect({ host, port })
    const timer = setTimeout(() => done(null), timeoutMs)
    const done = (v: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      resolve(v)
    }
    sock.once('connect', () => done(Date.now() - start))
    sock.once('error', () => done(null))
  })
}

export interface SshProbeOptions {
  /** 跳过 OpenSSH PerSourcePenalties 静默退避（手动点「重新检测」或马上建立连接时为 true） */
  bypassBackoff?: boolean
}

/** 检测到远端 sshd 连上即秒断且 0 字节（常见于 Ubuntu 24.04 OpenSSH PerSourcePenalties / fail2ban）后的静默退避时长 */
const SSH_PENALTY_BACKOFF_MS = 90_000
const sshPenaltyUntil = new Map<string, number>()

export function clearSshBackoff(host?: string, port?: number): void {
  if (host && port) sshPenaltyUntil.delete(`${host}:${port}`)
  else sshPenaltyUntil.clear()
}

export function sshBackoffRemaining(host: string, port: number): number {
  const until = sshPenaltyUntil.get(`${host}:${port}`)
  return until ? Math.max(0, until - Date.now()) : 0
}

/**
 * SSH 端口探测：TCP 连上后必须收到对端发来的「SSH-」版本头（RFC 4253）才算连通。
 * 不会被 Clash gvisor TUN 的本地假握手误导，返回值也是真实的往返耗时。
 * 当远端连上 22 端口却立刻返回 0 字节断开（OpenSSH PerSourcePenalties 限流特征）时自动静默退避 90 秒，
 * 避免继续探测把 sshd 惩罚窗口越续越久。
 */
export function sshProbe(host: string, port: number, timeoutMs = 2500, opts: SshProbeOptions = {}): Promise<number | null> {
  return new Promise((resolve) => {
    if (!host) return resolve(null)
    const key = `${host}:${port}`
    if (!opts.bypassBackoff) {
      const until = sshPenaltyUntil.get(key)
      if (until && Date.now() < until) return resolve(null)
    }
    const start = Date.now()
    let settled = false
    let connected = false
    let timedOut = false
    let buf = ''
    const sock = net.connect({ host, port })
    const timer = setTimeout(() => {
      timedOut = true
      done(null)
    }, timeoutMs)
    const done = (v: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (v !== null) {
        sshPenaltyUntil.delete(key)
      } else if (connected && !buf.length && !timedOut && Date.now() - start >= 5) {
        sshPenaltyUntil.set(key, Date.now() + SSH_PENALTY_BACKOFF_MS)
      }
      sock.destroy()
      resolve(v)
    }
    sock.once('connect', () => {
      connected = true
    })
    sock.on('data', (chunk: Buffer) => {
      buf += chunk.toString('latin1')
      if (/(^|\r?\n)SSH-/.test(buf)) return done(Math.max(1, Date.now() - start))
      if (buf.length > 1024) done(null)
    })
    sock.once('end', () => done(null))
    sock.once('close', () => done(null))
    sock.once('error', () => done(null))
  })
}

export interface SunshineInspectResult {
  latency: number
  /** Sunshine /serverinfo 报告的 BUSY / currentgame!=0（包含正在串流与断开后挂起两种情况） */
  busy: boolean
  /** /serverinfo 中声明的 Sunshine HTTP 基础端口（默认 47989，用于推算 UDP 串流端口） */
  externalPort?: number
}

export interface LocalSunshineStatus {
  latency: number
  /** 当前确实有客户端正在实时串流（排除断开后残留的挂起会话假阳性） */
  streaming: boolean
  /** /serverinfo 仍有挂起会话，但当前并无客户端在实时串流 */
  suspended: boolean
}

/** 纯解析函数：从 Sunshine HTTP /serverinfo 响应体判断桌面状态与基础端口 */
export function parseSunshineServerInfo(httpText: string): { ok: boolean; busy: boolean; externalPort?: number } {
  if (!httpText.startsWith('HTTP/')) return { ok: false, busy: false }
  const stateBusy = /<state>\s*SUNSHINE_SERVER_BUSY\s*<\/state>/i.test(httpText)
  const gameMatch = /<currentgame>\s*([^<\s]+)\s*<\/currentgame>/i.exec(httpText)
  const gameBusy = !!(gameMatch && gameMatch[1] !== '0')
  const portMatch = /<ExternalPort>\s*(\d+)\s*<\/ExternalPort>/i.exec(httpText)
  const extPort = portMatch ? Number.parseInt(portMatch[1], 10) : undefined
  return {
    ok: true,
    busy: stateBusy || gameBusy,
    externalPort: extPort && extPort > 0 && extPort < 65536 ? extPort : undefined
  }
}

/**
 * Sunshine 实时串流广播期间动态绑定的 UDP 端口（视频 +9 / 控制 +10 / 音频 +11）。
 * 依据 Sunshine stream.cpp 的 broadcast_ctx_t 生命周期：仅在 CLIENT CONNECTED 后绑定，
 * CLIENT DISCONNECTED 后立即释放；即使挂起应用未退出（/serverinfo 仍为 BUSY），这三个 UDP 端口也已关闭。
 */
export function sunshineStreamUdpPorts(basePort = 47989): number[] {
  const base = Number.isInteger(basePort) && basePort > 0 && basePort <= 65500 ? basePort : 47989
  return [base + 9, base + 10, base + 11]
}

/** 解析 Linux /proc/net/udp 或 /proc/net/udp6，检查本地地址是否绑定了目标 UDP 端口 */
export function hasProcNetUdpPort(content: string, ports: number[]): boolean {
  if (!content || !ports.length) return false
  const want = new Set(ports)
  const lines = content.split(/\r?\n/)
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].trim().split(/\s+/)
    if (parts.length < 2) continue
    const localAddr = parts[1]
    const colon = localAddr.lastIndexOf(':')
    if (colon <= 0) continue
    const port = Number.parseInt(localAddr.slice(colon + 1), 16)
    if (want.has(port)) return true
  }
  return false
}

/** 解析 macOS (netstat -an -p udp) 或 Windows (netstat -ano -p UDP) 输出，检查本地地址是否绑定了目标 UDP 端口 */
export function hasNetstatUdpPort(stdout: string, ports: number[], platform: NodeJS.Platform = process.platform): boolean {
  if (!stdout || !ports.length) return false
  const want = new Set(ports)
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!/^udp/i.test(line)) continue
    const parts = line.split(/\s+/)
    const localAddr = platform === 'win32' ? parts[1] : parts[3]
    if (!localAddr) continue
    const sep = platform === 'win32' ? localAddr.lastIndexOf(':') : localAddr.lastIndexOf('.')
    if (sep <= 0) continue
    const port = Number.parseInt(localAddr.slice(sep + 1), 10)
    if (want.has(port)) return true
  }
  return false
}

/** 检查本机 Sunshine 当前是否真的有活跃 UDP 串流会话（返回 null 表示当前环境无法检测） */
export async function isLocalSunshineStreaming(basePort = 47989): Promise<boolean | null> {
  const ports = sunshineStreamUdpPorts(basePort)
  if (process.platform === 'linux') {
    const [udp4, udp6] = await Promise.all([
      readFile('/proc/net/udp', 'utf8').catch(() => null),
      readFile('/proc/net/udp6', 'utf8').catch(() => null)
    ])
    if (udp4 === null && udp6 === null) return null
    return (udp4 !== null && hasProcNetUdpPort(udp4, ports)) || (udp6 !== null && hasProcNetUdpPort(udp6, ports))
  }
  const cmd = 'netstat'
  const args = process.platform === 'win32' ? ['-ano', '-p', 'UDP'] : ['-an', '-p', 'udp']
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 1500, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve(null)
      resolve(hasNetstatUdpPort(stdout, ports, process.platform))
    })
  })
}

/** 检测本机 Sunshine 运行状态与真实占用情况（结合 /serverinfo 与内核活跃 UDP 串流端口，消除挂起会话假阳性） */
export async function inspectLocalSunshine(port = 47989, timeoutMs = 1200): Promise<LocalSunshineStatus | null> {
  const info = await sunshineInspect('127.0.0.1', port, timeoutMs).catch(() => null)
  if (!info) return null
  if (!info.busy) return { latency: info.latency, streaming: false, suspended: false }
  const active = await isLocalSunshineStreaming(info.externalPort ?? port).catch(() => null)
  if (active === false) return { latency: info.latency, streaming: false, suspended: true }
  return { latency: info.latency, streaming: true, suspended: false }
}

/**
 * Sunshine HTTP 端口探测（默认 47989）：发一个轻量的 GET /serverinfo，收到 HTTP/ 响应头才算连通，
 * 并顺手解析 <state>SUNSHINE_SERVER_BUSY</state> / <currentgame>（零密码开销）。
 */
export function sunshineInspect(host: string, port = 47989, timeoutMs = 2500): Promise<SunshineInspectResult | null> {
  return new Promise((resolve) => {
    if (!host) return resolve(null)
    const start = Date.now()
    let settled = false
    let firstByteMs: number | null = null
    let buf = ''
    const sock = net.connect({ host, port })
    const timer = setTimeout(() => {
      if (firstByteMs !== null && buf.startsWith('HTTP/')) {
        const parsed = parseSunshineServerInfo(buf)
        done({ latency: firstByteMs, busy: parsed.busy, externalPort: parsed.externalPort })
      } else {
        done(null)
      }
    }, timeoutMs)
    const done = (v: SunshineInspectResult | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      resolve(v)
    }
    sock.once('connect', () => {
      sock.write('GET /serverinfo HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
    })
    sock.on('data', (chunk: Buffer) => {
      if (firstByteMs === null) firstByteMs = Math.max(1, Date.now() - start)
      buf += chunk.toString('latin1')
      if (buf.length >= 16 && !buf.startsWith('HTTP/')) return done(null)
      if (/<\/root>/i.test(buf) || buf.length > 8192) {
        const parsed = parseSunshineServerInfo(buf)
        return done(parsed.ok ? { latency: firstByteMs, busy: parsed.busy, externalPort: parsed.externalPort } : null)
      }
    })
    sock.once('end', () => {
      const parsed = parseSunshineServerInfo(buf)
      done(parsed.ok && firstByteMs !== null ? { latency: firstByteMs, busy: parsed.busy, externalPort: parsed.externalPort } : null)
    })
    sock.once('close', () => {
      const parsed = parseSunshineServerInfo(buf)
      done(parsed.ok && firstByteMs !== null ? { latency: firstByteMs, busy: parsed.busy, externalPort: parsed.externalPort } : null)
    })
    sock.once('error', () => done(null))
  })
}

/** 仅返回 Sunshine 延迟（毫秒），保留向后兼容签名 */
export async function sunshineProbe(host: string, port = 47989, timeoutMs = 2500): Promise<number | null> {
  const r = await sunshineInspect(host, port, timeoutMs)
  return r ? r.latency : null
}
