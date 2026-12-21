// 连接测试（在线检测、线路选择、IP 查找共用）
//
// 为什么不能只靠 TCP connect 判通：
// Clash / mihomo 等代理的 TUN 模式（stack: gvisor）会在本地虚拟网卡先秒回 TCP 三次握手，
// 再去拨号真实目标；目标不通时连接才会断开。只看 connect 事件会把完全不可达的校园网 IP / IPv6
// 误判成「1 ms 在线」，导致不切 Tailscale、Moonlight 连错地址。
// 因此 SSH 端口必须收到对端真实发来的「SSH-」握手头、Sunshine 端口必须收到「HTTP/」响应头才算通。
import net from 'node:net'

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

/**
 * SSH 端口探测：TCP 连上后必须收到对端发来的「SSH-」版本头（RFC 4253）才算连通。
 * 不会被 Clash gvisor TUN 的本地假握手误导，返回值也是真实的往返耗时。
 */
export function sshProbe(host: string, port: number, timeoutMs = 2500): Promise<number | null> {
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
