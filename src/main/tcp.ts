// 连接测试（在线检测、线路选择、IP 查找共用）
//
// 为什么不能只靠 TCP connect 判通：
// Clash / mihomo 等代理的 TUN 模式（stack: gvisor）会在本地虚拟网卡先秒回 TCP 三次握手，
// 再去拨号真实目标；目标不通时连接才会断开。只看 connect 事件会把完全不可达的校园网 IP / IPv6
// 误判成「1 ms 在线」，导致不切 Tailscale、Moonlight 连错地址。
// 因此 SSH 端口必须收到对端真实发来的「SSH-」握手头、Sunshine 端口必须收到「HTTP/」响应头才算通。
import { execFile } from 'node:child_process'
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

/**
 * Sunshine HTTP 端口探测（默认 47989）：发一个轻量的 GET /serverinfo，收到 HTTP/ 响应头才算连通。
 * 同样避免被代理软件的 gvisor TUN 误判为在线。
 */
export function sunshineProbe(host: string, port = 47989, timeoutMs = 2500): Promise<number | null> {
  return new Promise((resolve) => {
    if (!host) return resolve(null)
    const start = Date.now()
    let settled = false
    let buf = ''
    const sock = net.connect({ host, port })
    const timer = setTimeout(() => done(null), timeoutMs)
    const done = (v: number | null): void => {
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
      buf += chunk.toString('latin1')
      if (buf.startsWith('HTTP/')) return done(Math.max(1, Date.now() - start))
      if (buf.length >= 16) done(null)
    })
    sock.once('end', () => done(null))
    sock.once('close', () => done(null))
    sock.once('error', () => done(null))
  })
}
