// TCP 连接测试（在线检测、线路选择、IP 查找共用）
import net from 'node:net'

/** TCP 连接测试，返回耗时毫秒，失败返回 null。支持 IPv6 地址 */
export function tcpProbe(host: string, port: number, timeoutMs = 1500): Promise<number | null> {
  return new Promise((resolve) => {
    if (!host) return resolve(null)
    const start = Date.now()
    const sock = net.connect({ host, port })
    const done = (v: number | null): void => {
      sock.destroy()
      resolve(v)
    }
    sock.setTimeout(timeoutMs, () => done(null))
    sock.once('connect', () => done(Date.now() - start))
    sock.once('error', () => done(null))
  })
}
