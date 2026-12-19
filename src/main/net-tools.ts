// 在线检测与网络唤醒 (Wake-on-LAN)
import net from 'node:net'
import dgram from 'node:dgram'
import type { ProbeResult } from '../shared/types'
import { store } from './store'
import { execScript } from './ssh'

/** TCP 连接测试，返回耗时毫秒，失败返回 null */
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

export async function probeHost(hostId: string): Promise<ProbeResult> {
  const h = store.getHost(hostId)
  const [ssh, sunshine] = await Promise.all([
    h.jumpHostId ? Promise.resolve(null) : tcpProbe(h.host, h.port || 22),
    h.moonlight.enabled ? tcpProbe(h.moonlight.host || h.host, 47989) : Promise.resolve(null)
  ])
  return { hostId, ssh, sunshine, checkedAt: Date.now(), address: h.host }
}

function parseMac(mac: string): Buffer {
  const hex = mac.replace(/[^0-9a-fA-F]/g, '')
  if (hex.length !== 12) throw new Error(`MAC 地址格式不正确：${mac}`)
  return Buffer.from(hex, 'hex')
}

function magicPacket(mac: string): Buffer {
  const m = parseMac(mac)
  const buf = Buffer.alloc(6 + 16 * 6, 0xff)
  for (let i = 0; i < 16; i++) m.copy(buf, 6 + i * 6)
  return buf
}

function sendUdp(packet: Buffer, addresses: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4')
    sock.once('error', (e) => {
      sock.close()
      reject(e)
    })
    sock.bind(() => {
      sock.setBroadcast(true)
      let pending = addresses.length * 2
      const finish = (): void => {
        if (--pending === 0) {
          sock.close()
          resolve()
        }
      }
      for (const a of addresses) for (const port of [9, 7]) sock.send(packet, port, a, finish)
    })
  })
}

/** 发送唤醒包：本机直接广播；如果配置了中继主机，则让中继主机（同一子网内常开的机器）代发 */
export async function wake(hostId: string): Promise<string> {
  const h = store.getHost(hostId)
  if (!h.mac) throw new Error('没有填写服务器的 MAC 地址')
  const targets = ['255.255.255.255', ...(h.wolBroadcast ? [h.wolBroadcast] : [])]
  const msgs: string[] = []
  if (h.wolRelayHostId) {
    const mac = parseMac(h.mac).toString('hex')
    const py = `import socket
p = b'\\xff' * 6 + bytes.fromhex('${mac}') * 16
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
for a in ${JSON.stringify(targets)}:
    for port in (9, 7):
        s.sendto(p, (a, port))
print('sent')
`
    const script = `if command -v python3 >/dev/null 2>&1; then python3 - <<'PYEOF'\n${py}PYEOF\nelif command -v wakeonlan >/dev/null 2>&1; then wakeonlan ${h.mac} && echo sent\nelse echo 'no python3/wakeonlan' >&2; exit 1; fi\n`
    const r = await execScript(h.wolRelayHostId, script, { timeoutMs: 15000 })
    if (!r.stdout.includes('sent')) throw new Error(`中继主机发送失败：${r.stderr || r.stdout}`)
    msgs.push(`已通过「${store.getHost(h.wolRelayHostId).name}」发送唤醒包`)
  }
  try {
    await sendUdp(magicPacket(h.mac), targets)
    msgs.push('已从本机广播唤醒包')
  } catch (e) {
    msgs.push(`本机广播失败：${(e as Error).message}`)
  }
  return msgs.join('；') + '。服务器开机通常需要 30~90 秒'
}
