// EasyTier 内网直连加密同步：
// 即使 Mac 等控制端未开启 SSH、也没有第三台中转机，同一设备组里的电脑只要接入 EasyTier 虚拟网，
// 就能通过绑定在 EasyTier 虚拟网卡 IP 上的固定端口（47995）直接交换 AES-256-GCM 加密的同步信箱。
// 安全边界：
// 1. 仅绑定本机 EasyTier 虚拟 IP（绝不监听 0.0.0.0 或校园网/公网网卡）；
// 2. 所有请求与响应均带设备组密钥派生的 HMAC-SHA256 时间戳签名（±5 分钟防重放，timingSafeEqual）；
// 3. 载荷为与 ~/.labremote/sync.lrs 完全一致的 AES-256-GCM 密文（updatedAt 作为 AAD）。
import http from 'node:http'
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'
import { store } from './store'
import { getEasyTierStatus, getPersonalEasyTierPeers } from './network-helper'
import { openMailbox, parseMailbox, sealMailbox } from './peersync'
import { inspectLocalSunshine } from './tcp'

export const MESH_SYNC_PORT = 47995
const MAX_BODY_BYTES = 2 * 1024 * 1024
const AUTH_WINDOW_MS = 5 * 60_000
const REQUEST_TIMEOUT_MS = 3500

function authKey(groupKey: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(groupKey, 'base64'), Buffer.from('labremote-mesh-sync'), Buffer.from('v1'), 32))
}

export function signMeshBody(groupKey: string, body: string, now = Date.now()): string {
  const ts = String(now)
  const mac = createHmac('sha256', authKey(groupKey)).update(`${ts}:${body}`).digest('hex')
  return `${ts}.${mac}`
}

export function verifyMeshBody(groupKey: string, header: string | undefined, body: string, now = Date.now()): boolean {
  if (!header) return false
  const dot = header.indexOf('.')
  if (dot <= 0) return false
  const tsStr = header.slice(0, dot)
  const macHex = header.slice(dot + 1)
  const ts = Number(tsStr)
  if (!Number.isFinite(ts) || Math.abs(now - ts) > AUTH_WINDOW_MS) return false
  const expected = createHmac('sha256', authKey(groupKey)).update(`${tsStr}:${body}`).digest()
  let actual: Buffer
  try {
    actual = Buffer.from(macHex, 'hex')
  } catch {
    return false
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export interface MeshSyncHandlers {
  onPulled?: (device: string) => void
}

let server: http.Server | null = null
let boundIp = ''
let handlers: MeshSyncHandlers = {}

export function setMeshSyncHandlers(h: MeshSyncHandlers): void {
  handlers = h
}

function readReqBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY_BYTES) {
        req.destroy()
        reject(new Error('payload too large'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function createMeshSyncHttpServer(onPulled?: (device: string) => void): http.Server {
  return http.createServer(async (req, res) => {
    const groupKey = store.getFull().groupKey
    if (!groupKey) {
      res.writeHead(403)
      res.end()
      return
    }
    if (req.method === 'GET' && req.url === '/sunshine-status') {
      const authHeader = typeof req.headers['x-labremote-auth'] === 'string' ? req.headers['x-labremote-auth'] : undefined
      if (!verifyMeshBody(groupKey, authHeader, 'GET:/sunshine-status')) {
        res.writeHead(403)
        res.end()
        return
      }
      const info = await inspectLocalSunshine(47989, 1200).catch(() => null)
      const reply = JSON.stringify({
        running: info !== null,
        streaming: !!info?.streaming,
        suspended: !!info?.suspended
      })
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-LabRemote-Auth': signMeshBody(groupKey, reply)
      })
      res.end(reply)
      return
    }
    if (req.method !== 'POST' || req.url !== '/mailbox') {
      res.writeHead(404)
      res.end()
      return
    }
    let raw = ''
    try {
      raw = await readReqBody(req)
    } catch {
      res.writeHead(413)
      res.end()
      return
    }
    const authHeader = typeof req.headers['x-labremote-auth'] === 'string' ? req.headers['x-labremote-auth'] : undefined
    if (!verifyMeshBody(groupKey, authHeader, raw)) {
      res.writeHead(403)
      res.end()
      return
    }

    let applied = false
    const box = parseMailbox(raw)
    if (box) {
      try {
        const remoteCfg = openMailbox(box, groupKey)
        if (box.updatedAt > store.getFull().updatedAt) {
          await store.replaceConfig(remoteCfg, 'sync-pull')
          applied = true
          onPulled?.(box.device)
        }
      } catch {
        res.writeHead(403)
        res.end()
        return
      }
    }

    const latest = store.getFull()
    if (!latest.groupKey) {
      res.writeHead(403)
      res.end()
      return
    }
    const reply = sealMailbox(latest)
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'X-LabRemote-Auth': signMeshBody(latest.groupKey, reply),
      'X-LabRemote-Applied': applied ? '1' : '0'
    })
    res.end(reply)
  })
}

export function stopMeshSyncServer(): void {
  if (server) {
    try {
      server.close()
    } catch {
      /* ignore */
    }
    server = null
    boundIp = ''
  }
}

/** 确保在当前 EasyTier 虚拟网卡 IP 上监听同步端口（仅绑定虚拟网卡 IP，不对外暴露） */
export async function ensureMeshSyncServer(): Promise<string | null> {
  const groupKey = store.getFull().groupKey
  if (!groupKey) {
    stopMeshSyncServer()
    return null
  }
  const et = await getEasyTierStatus(false).catch(() => null)
  const ip = et?.running && et.ip ? et.ip : ''
  if (!ip) {
    stopMeshSyncServer()
    return null
  }
  if (server && boundIp === ip) return ip

  stopMeshSyncServer()
  const srv = createMeshSyncHttpServer((dev) => handlers.onPulled?.(dev))
  return new Promise((resolve) => {
    srv.once('error', () => {
      try {
        srv.close()
      } catch {
        /* ignore */
      }
      resolve(null)
    })
    srv.listen(MESH_SYNC_PORT, ip, () => {
      server = srv
      boundIp = ip
      resolve(ip)
    })
  })
}

export type MeshPeerResult = 'pulled' | 'pushed' | 'same' | 'foreign' | 'unreachable'

/** 向指定 EasyTier 节点发起一次双向加密信箱同步 */
export async function syncMeshPeer(ip: string, port = MESH_SYNC_PORT): Promise<MeshPeerResult> {
  const local = store.getFull()
  if (!local.groupKey) return 'unreachable'
  const groupKey = local.groupKey
  const body = sealMailbox(local)
  const auth = signMeshBody(groupKey, body)

  const resp = await new Promise<{ status: number; auth?: string; applied: boolean; body: string } | null>((resolve) => {
    const req = http.request(
      {
        host: ip,
        port,
        path: '/mailbox',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'X-LabRemote-Auth': auth
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => {
          size += c.length
          if (size <= MAX_BODY_BYTES) chunks.push(c)
        })
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            auth: typeof res.headers['x-labremote-auth'] === 'string' ? res.headers['x-labremote-auth'] : undefined,
            applied: res.headers['x-labremote-applied'] === '1',
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy()
      resolve(null)
    })
    req.on('error', () => resolve(null))
    req.end(body)
  })

  if (!resp) return 'unreachable'
  if (resp.status === 403) return 'foreign'
  if (resp.status !== 200) return 'unreachable'
  if (!verifyMeshBody(groupKey, resp.auth, resp.body)) return 'foreign'
  const box = parseMailbox(resp.body)
  if (!box) return resp.applied ? 'pushed' : 'same'

  try {
    const remoteCfg = openMailbox(box, groupKey)
    if (box.updatedAt > store.getFull().updatedAt) {
      await store.replaceConfig(remoteCfg, 'sync-pull')
      handlers.onPulled?.(box.device)
      return 'pulled'
    }
  } catch {
    return 'foreign'
  }
  return resp.applied ? 'pushed' : 'same'
}

/** 仅扫描个人设备组（personal 实例）内的在线对端并同步配置，绝不触碰任何共享组节点 */
export async function syncMeshPeers(): Promise<{ reached: number; pulled: number; pushed: number; foreign: number; foreignPeers: string[] }> {
  const out = { reached: 0, pulled: 0, pushed: 0, foreign: 0, foreignPeers: [] as string[] }
  if (!store.getFull().groupKey) return out
  await ensureMeshSyncServer().catch(() => null)
  const personal = await getPersonalEasyTierPeers(true).catch(() => ({ ip: undefined, peers: [] }))
  if (!personal.ip || !personal.peers.length) return out

  const labelByIp = new Map<string, string>()
  for (const p of personal.peers) {
    if (p.ipv4 && p.ipv4 !== personal.ip && !labelByIp.has(p.ipv4)) {
      labelByIp.set(p.ipv4, p.hostname?.trim() || p.ipv4)
    }
  }
  const ips = [...labelByIp.keys()]
  for (const ip of ips) {
    const r = await syncMeshPeer(ip).catch(() => 'unreachable' as MeshPeerResult)
    if (r === 'unreachable') continue
    if (r === 'foreign') {
      out.foreign++
      out.foreignPeers.push(labelByIp.get(ip) || ip)
      continue
    }
    out.reached++
    if (r === 'pulled') out.pulled++
    else if (r === 'pushed') out.pushed++
  }
  return out
}

/** 查询个人设备组对端（47995）本机 Sunshine 的实时串流状态（HMAC 鉴权，零密码、区分活跃串流与断开后挂起会话） */
export async function queryMeshSunshineStatus(
  ip: string,
  port = MESH_SYNC_PORT,
  timeoutMs = 1500
): Promise<{ running: boolean; streaming: boolean; suspended: boolean } | null> {
  const groupKey = store.getFull().groupKey
  if (!groupKey || !ip) return null
  const auth = signMeshBody(groupKey, 'GET:/sunshine-status')
  const resp = await new Promise<{ status: number; auth?: string; body: string } | null>((resolve) => {
    const req = http.request(
      {
        host: ip,
        port,
        path: '/sunshine-status',
        method: 'GET',
        headers: { 'X-LabRemote-Auth': auth }
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => {
          size += c.length
          if (size <= 16 * 1024) chunks.push(c)
        })
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            auth: typeof res.headers['x-labremote-auth'] === 'string' ? res.headers['x-labremote-auth'] : undefined,
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      resolve(null)
    })
    req.on('error', () => resolve(null))
    req.end()
  })
  if (!resp || resp.status !== 200) return null
  if (!verifyMeshBody(groupKey, resp.auth, resp.body)) return null
  try {
    const parsed = JSON.parse(resp.body) as { running?: unknown; streaming?: unknown; suspended?: unknown }
    if (typeof parsed?.streaming !== 'boolean') return null
    return {
      running: Boolean(parsed.running),
      streaming: parsed.streaming,
      suspended: Boolean(parsed.suspended)
    }
  } catch {
    return null
  }
}
