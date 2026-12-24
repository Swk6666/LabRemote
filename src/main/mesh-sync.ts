// EasyTier 内网直连加密同步：
// 即使 Mac 等控制端未开启 SSH、也没有第三台中转机，同一设备组里的电脑只要接入 EasyTier 虚拟网，
// 就能通过绑定在 EasyTier 虚拟网卡 IP 上的固定端口（47995）直接交换 AES-256-GCM 加密的同步信箱。
// 安全边界：
// 1. 仅绑定本机 EasyTier 虚拟 IP（绝不监听 0.0.0.0 或校园网/公网网卡）；
// 2. 所有请求与响应均带设备组密钥派生的 HMAC-SHA256 时间戳签名（±5 分钟防重放，timingSafeEqual）；
// 3. 载荷为与 ~/.labremote/sync.lrs 完全一致的 AES-256-GCM 密文（updatedAt 作为 AAD）。
import http from 'node:http'
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { HostConfig } from '../shared/types'
import { store } from './store'
import { getEasyTierStatus, getPersonalEasyTierPeers } from './network-helper'
import { openMailbox, parseMailbox, sealMailbox } from './peersync'
import { clearLocalPendingPairings, getLocalSunshineCreds, submitLocalSunshinePin, type LocalSunshineCreds } from './sunshine'
import { inspectLocalSunshine } from './tcp'

export const MESH_SYNC_PORT = 47995
const MAX_BODY_BYTES = 2 * 1024 * 1024
const AUTH_WINDOW_MS = 5 * 60_000
const REQUEST_TIMEOUT_MS = 3500

function authKey(groupKey: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(groupKey, 'base64'), Buffer.from('labremote-mesh-sync'), Buffer.from('v1'), 32))
}

export function signMeshBodyWithKey(key: Buffer, body: string, now = Date.now()): string {
  const ts = String(now)
  const mac = createHmac('sha256', key).update(`${ts}:${body}`).digest('hex')
  return `${ts}.${mac}`
}

export function verifyMeshBodyWithKey(key: Buffer, header: string | undefined, body: string, now = Date.now()): boolean {
  if (!header) return false
  const dot = header.indexOf('.')
  if (dot <= 0) return false
  const tsStr = header.slice(0, dot)
  const macHex = header.slice(dot + 1)
  const ts = Number(tsStr)
  if (!Number.isFinite(ts) || Math.abs(now - ts) > AUTH_WINDOW_MS) return false
  const expected = createHmac('sha256', key).update(`${tsStr}:${body}`).digest()
  let actual: Buffer
  try {
    actual = Buffer.from(macHex, 'hex')
  } catch {
    return false
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export function signMeshBody(groupKey: string, body: string, now = Date.now()): string {
  return signMeshBodyWithKey(authKey(groupKey), body, now)
}

export function verifyMeshBody(groupKey: string, header: string | undefined, body: string, now = Date.now()): boolean {
  return verifyMeshBodyWithKey(authKey(groupKey), header, body, now)
}

function defaultVaultPath(): string {
  return join(store.dataDir || process.cwd(), 'admin-vault.lrs')
}

async function readVaultText(vaultPath: string): Promise<string | null> {
  try {
    return await fs.readFile(vaultPath, 'utf8')
  } catch {
    return null
  }
}

async function writeVaultText(vaultPath: string, content: string): Promise<void> {
  const tmp = `${vaultPath}.tmp`
  await fs.writeFile(tmp, content, { mode: 0o600 })
  await fs.rename(tmp, vaultPath)
}

export interface MeshSyncHandlers {
  onPulled?: (device: string, conflicts: number) => void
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

export interface MeshPairHandlers {
  getCreds?: () => LocalSunshineCreds | null
  clearPending?: (creds: LocalSunshineCreds) => Promise<void>
  submitPin?: (creds: LocalSunshineCreds, pin: string, clientName: string) => Promise<{ ok: boolean; error?: string }>
}

function readSmallBody(req: http.IncomingMessage, maxBytes = 4096): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > maxBytes) {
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

export function createMeshSyncHttpServer(
  onPulled?: MeshSyncHandlers['onPulled'],
  vaultFilePath?: string,
  pairHandlers?: MeshPairHandlers
): http.Server {
  const getCreds = pairHandlers?.getCreds ?? getLocalSunshineCreds
  const clearPending = pairHandlers?.clearPending ?? clearLocalPendingPairings
  const submitPinLocal = pairHandlers?.submitPin ?? submitLocalSunshinePin

  return http.createServer(async (req, res) => {
    const groupKey = store.getFull().groupKey
    const vaultAuth = !groupKey ? store.getSharedHostServer()?.adminVault?.authKey : undefined
    const activeKey = groupKey ? authKey(groupKey) : vaultAuth ? Buffer.from(vaultAuth, 'base64') : null
    if (!activeKey) {
      res.writeHead(403)
      res.end()
      return
    }
    if (req.method === 'GET' && req.url === '/sunshine-status') {
      const authHeader = typeof req.headers['x-labremote-auth'] === 'string' ? req.headers['x-labremote-auth'] : undefined
      if (!verifyMeshBodyWithKey(activeKey, authHeader, 'GET:/sunshine-status')) {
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
        'X-LabRemote-Auth': signMeshBodyWithKey(activeKey, reply)
      })
      res.end(reply)
      return
    }
    // 个人设备组内免 SSH 隧道自动配对 Moonlight（仅个人成员机开启；公用机零知识锚点模式禁止，公用机走 47996）
    if (req.method === 'POST' && req.url === '/pair-clear') {
      const authHeader = typeof req.headers['x-labremote-auth'] === 'string' ? req.headers['x-labremote-auth'] : undefined
      if (!groupKey || !verifyMeshBody(groupKey, authHeader, 'POST:/pair-clear')) {
        res.writeHead(403)
        res.end()
        return
      }
      const creds = getCreds()
      if (!creds) {
        const reply = JSON.stringify({ ok: false, noCreds: true })
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-LabRemote-Auth': signMeshBody(groupKey, reply) })
        res.end(reply)
        return
      }
      await clearPending(creds).catch(() => {})
      const reply = JSON.stringify({ ok: true })
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-LabRemote-Auth': signMeshBody(groupKey, reply) })
      res.end(reply)
      return
    }
    if (req.method === 'POST' && req.url === '/pair-pin') {
      if (!groupKey) {
        res.writeHead(403)
        res.end()
        return
      }
      let raw = ''
      try {
        raw = await readSmallBody(req, 4096)
      } catch {
        res.writeHead(413)
        res.end()
        return
      }
      const authHeader = typeof req.headers['x-labremote-auth'] === 'string' ? req.headers['x-labremote-auth'] : undefined
      if (!verifyMeshBody(groupKey, authHeader, `POST:/pair-pin:${raw}`)) {
        res.writeHead(403)
        res.end()
        return
      }
      let pin = ''
      let clientName = ''
      try {
        const parsed = JSON.parse(raw) as { pin?: unknown; name?: unknown }
        pin = typeof parsed?.pin === 'string' ? parsed.pin.trim() : ''
        clientName = typeof parsed?.name === 'string' ? parsed.name.replace(/[\r\n\t\x00-\x1f]/g, ' ').trim().slice(0, 64) : ''
      } catch {
        res.writeHead(400)
        res.end()
        return
      }
      if (!/^\d{4}$/.test(pin)) {
        res.writeHead(400)
        res.end()
        return
      }
      const creds = getCreds()
      if (!creds) {
        const reply = JSON.stringify({ ok: false, noCreds: true, error: '远端电脑尚未在本机保存 Sunshine 账号' })
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-LabRemote-Auth': signMeshBody(groupKey, reply) })
        res.end(reply)
        return
      }
      try {
        const r = await submitPinLocal(creds, pin, clientName || 'LabRemote')
        const reply = JSON.stringify(r)
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-LabRemote-Auth': signMeshBody(groupKey, reply) })
        res.end(reply)
      } catch (e) {
        const reply = JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) })
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-LabRemote-Auth': signMeshBody(groupKey, reply) })
        res.end(reply)
      }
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
    if (!verifyMeshBodyWithKey(activeKey, authHeader, raw)) {
      res.writeHead(403)
      res.end()
      return
    }

    // 零知识密文锚点模式（公用服务器仅中转管理员客户端加密后的密文，本身无法解密任何主机、密钥或密码）
    if (!groupKey) {
      const vPath = vaultFilePath ?? defaultVaultPath()
      const prevRaw = await readVaultText(vPath)
      const prevBox = parseMailbox(prevRaw)
      const inBox = parseMailbox(raw)
      let applied = false
      if (inBox && inBox.updatedAt > 0 && (!prevBox || inBox.updatedAt >= prevBox.updatedAt)) {
        try {
          await writeVaultText(vPath, raw)
          applied = true
        } catch {
          res.writeHead(500)
          res.end()
          return
        }
      }
      const reply = prevRaw ?? (applied ? raw : '{}')
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-LabRemote-Auth': signMeshBodyWithKey(activeKey, reply),
        'X-LabRemote-Applied': applied ? '1' : '0',
        'X-LabRemote-Vault': '1'
      })
      res.end(reply)
      return
    }

    let applied = false
    const box = parseMailbox(raw)
    if (box) {
      try {
        const remoteCfg = openMailbox(box, groupKey)
        const r = store.applyRemote(remoteCfg)
        applied = r.changed
        if (r.changed || r.conflicts) onPulled?.(box.device, r.conflicts)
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

/** 确保在当前 EasyTier 虚拟网卡 IP 上监听同步端口（仅绑定虚拟网卡 IP，不对外暴露；支持个人设备组与公用服务器零知识密文锚点） */
export async function ensureMeshSyncServer(): Promise<string | null> {
  const hasKey = !!store.getFull().groupKey || !!store.getSharedHostServer()?.adminVault?.authKey
  if (!hasKey) {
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
  const srv = createMeshSyncHttpServer((dev, conflicts) => handlers.onPulled?.(dev, conflicts))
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

/** 向指定 EasyTier 节点发起一次双向加密信箱同步（自动兼容零知识密文锚点：拉回合并后再推回合并结果） */
export async function syncMeshPeer(ip: string, port = MESH_SYNC_PORT, allowVaultPush = true): Promise<MeshPeerResult> {
  const local = store.getFull()
  if (!local.groupKey) return 'unreachable'
  const groupKey = local.groupKey
  const body = sealMailbox(local)
  const auth = signMeshBody(groupKey, body)

  const resp = await new Promise<{ status: number; auth?: string; applied: boolean; vault: boolean; body: string } | null>((resolve) => {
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
            vault: res.headers['x-labremote-vault'] === '1',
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
    const r = store.applyRemote(remoteCfg)
    if (resp.vault && allowVaultPush && r.push && store.getFull().updatedAt > 0) {
      const merged = store.getFull()
      const nextTs = Math.max(merged.updatedAt, box.updatedAt + 1)
      const pushBody = sealMailbox({ ...merged, updatedAt: nextTs })
      const pushAuth = signMeshBody(groupKey, pushBody)
      await new Promise<void>((resolve) => {
        const req = http.request(
          {
            host: ip,
            port,
            path: '/mailbox',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(pushBody),
              'X-LabRemote-Auth': pushAuth
            }
          },
          (res2) => {
            res2.resume()
            res2.on('end', () => resolve())
          }
        )
        req.setTimeout(REQUEST_TIMEOUT_MS, () => {
          req.destroy()
          resolve()
        })
        req.on('error', () => resolve())
        req.end(pushBody)
      })
    }
    if (r.changed || r.conflicts) {
      handlers.onPulled?.(box.device, r.conflicts)
      return 'pulled'
    }
    if (resp.vault && r.push) return 'pushed'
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

function resolvePersonalMeshIp(host: HostConfig): { ip: string; groupKey: string } | null {
  if (host.sharedGroupId || host.isSharedHost) return null
  const groupKey = store.getFull().groupKey
  if (!groupKey) return null
  const etRoutes = (host.routes ?? []).filter((r) => r.kind === 'easytier' && r.address?.trim())
  const ip =
    etRoutes.find((r) => r.address.trim().startsWith('10.126.126.'))?.address.trim() ||
    etRoutes[0]?.address.trim() ||
    (host.host?.trim().startsWith('10.126.126.') ? host.host.trim() : '')
  if (!ip) return null
  return { ip, groupKey }
}

/** 该个人主机是否支持通过个人 EasyTier 47995 HMAC 接口自动提交配对 PIN（无需 SSH 隧道） */
export function canMeshAutoPair(host: HostConfig): boolean {
  return resolvePersonalMeshIp(host) !== null
}

async function postMeshSigned(
  ip: string,
  groupKey: string,
  path: string,
  payloadStr: string,
  signPayload: string,
  port = MESH_SYNC_PORT,
  timeoutMs = 22000
): Promise<{ status: number; json?: Record<string, unknown> } | null> {
  const auth = signMeshBody(groupKey, signPayload)
  const resp = await new Promise<{ status: number; auth?: string; body: string } | null>((resolve) => {
    const req = http.request(
      {
        host: ip,
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payloadStr),
          'X-LabRemote-Auth': auth
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => {
          size += c.length
          if (size <= 64 * 1024) chunks.push(c)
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
    req.end(payloadStr)
  })
  if (!resp) return null
  if (resp.status !== 200) return { status: resp.status }
  if (!verifyMeshBody(groupKey, resp.auth, resp.body)) return { status: 403 }
  try {
    return { status: 200, json: JSON.parse(resp.body) as Record<string, unknown> }
  } catch {
    return { status: 500 }
  }
}

export async function clearMeshHostPendingPairings(host: HostConfig, port = MESH_SYNC_PORT): Promise<boolean> {
  const ep = resolvePersonalMeshIp(host)
  if (!ep) return false
  const r = await postMeshSigned(ep.ip, ep.groupKey, '/pair-clear', '', 'POST:/pair-clear', port, 5000)
  return !!(r && r.status === 200 && r.json?.ok === true)
}

export async function submitMeshHostPin(
  host: HostConfig,
  pin: string,
  clientName: string,
  port = MESH_SYNC_PORT
): Promise<{ ok: boolean; unsupported?: boolean; noCreds?: boolean; error?: string }> {
  const ep = resolvePersonalMeshIp(host)
  if (!ep) return { ok: false, unsupported: true }
  const payload = JSON.stringify({ pin, name: clientName })
  const r = await postMeshSigned(ep.ip, ep.groupKey, '/pair-pin', payload, `POST:/pair-pin:${payload}`, port, 22000)
  if (!r) return { ok: false, error: '无法连接远端电脑的个人网配对接口（47995）' }
  if (r.status === 404 || r.status === 405) return { ok: false, unsupported: true }
  if (r.status === 403) return { ok: false, error: '个人设备组鉴权失败' }
  if (r.status !== 200 || !r.json) return { ok: false, error: `个人网配对接口返回异常（HTTP ${r.status}）` }
  if (r.json.noCreds === true) return { ok: false, noCreds: true, error: String(r.json.error || '远端电脑尚未在本机保存 Sunshine 账号') }
  return {
    ok: r.json.ok === true,
    error: typeof r.json.error === 'string' ? r.json.error : undefined
  }
}
