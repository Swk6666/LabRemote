// 实验室共享组与公用服务器只读广播（方案 2 · 双网隔离）：
//
// 安全与隔离边界：
// 1. 共享组使用独立 scrypt 域分隔密钥、独立 EasyTier 虚拟网段（10.126.127..246.0/24）与独立端口（11011+），
//    与每个人的个人私网（10.126.126.0/24，端口 11010）彻底物理隔离；
// 2. 只有显式开启「公用服务器模式」的机器（如实验室共享 GPU 机 bit-MS-7F04）才会在其共享网 IP 的 47996 端口
//    暴露只读名片（GET /card），且必须通过共享组密钥派生的 HMAC-SHA256 时间戳签名校验（±5 分钟防重放）；
// 3. 名片仅包含公开只读信息（名称、系统、校园网 IP、共享 EasyTier IP、IPv6、SSH 端口、主机指纹、Sunshine 可用与占用状态），
//    绝不携带任何 SSH 私钥、登录密码、Sunshine 密码或他人的个人主机配置；
// 4. 成员的个人电脑加入共享组后作为纯访客客户端，不在共享网上监听 47995 或 47996，互相完全不可见。
import http from 'node:http'
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { hostname, userInfo } from 'node:os'
import type { HostConfig, HostRoute, LocalDevice, SharedGroupInfo, SharedHostCard, SharedHostServerInfo, SharedKeyChange } from '../shared/types'
import { DEFAULT_MOONLIGHT, DEFAULT_SUNSHINE, newId } from '../shared/types'
import { store, type SharedGroupFull, type SharedHostServerFull } from './store'
import { clearEasyTierCache, fixClashVergeTun, getEasyTierStatus, getProxyTunStatus } from './network-helper'
import {
  applyEasyTierNetworks,
  deriveAdminId,
  deriveAdminVaultCredentials,
  deriveSharedGroup,
  emitSetupProgress,
  syncEasyTierNetworks
} from './mesh-setup'
import { ensureMeshSyncServer, stopMeshSyncServer } from './mesh-sync'
import {
  canAutoInstallSunshine,
  deviceId,
  enableSsh,
  ensureSunshineRunningIfInstalled,
  hasGraphicalDesktop,
  info as deviceInfo,
  installSunshine,
  localHostKey,
  localLearnInfo,
  localOs,
  pickPrimary,
  setupSunshineCreds,
  sshPort as localSshPort,
  sunshineHasLocalCreds,
  sunshineInstalled
} from './device'
import { generateKey } from './keys'
import { deployPublicKey } from './ssh'
import { clearLocalPendingPairings, getLocalSunshineCreds, submitLocalSunshinePin, type LocalSunshineCreds } from './sunshine'
import { inspectLocalSunshine, tcpProbe } from './tcp'
import { probe as probeHost } from './routes'

export const SHARED_CARD_PORT = 47996
const AUTH_WINDOW_MS = 5 * 60_000
const REQUEST_TIMEOUT_MS = 3500
const MAX_BODY_BYTES = 256 * 1024

function cardAuthKey(groupKey: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(groupKey, 'base64'), Buffer.from('labremote-shared-card'), Buffer.from('v1'), 32))
}

export function signSharedCardHeader(groupKey: string, payload: string, now = Date.now()): string {
  const ts = String(now)
  const mac = createHmac('sha256', cardAuthKey(groupKey)).update(`${ts}:${payload}`).digest('hex')
  return `${ts}.${mac}`
}

export function verifySharedCardHeader(groupKey: string, header: string | undefined, payload: string, now = Date.now()): boolean {
  if (!header) return false
  const dot = header.indexOf('.')
  if (dot <= 0) return false
  const tsStr = header.slice(0, dot)
  const macHex = header.slice(dot + 1)
  const ts = Number(tsStr)
  if (!Number.isFinite(ts) || Math.abs(now - ts) > AUTH_WINDOW_MS) return false
  const expected = createHmac('sha256', cardAuthKey(groupKey)).update(`${tsStr}:${payload}`).digest()
  let actual: Buffer
  try {
    actual = Buffer.from(macHex, 'hex')
  } catch {
    return false
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** 构造本机公用服务器的只读名片（绝不含密码、私钥或个人配置） */
async function buildLocalSharedCard(srv: SharedHostServerFull, sharedIp: string): Promise<SharedHostCard> {
  const port = srv.sshPort || localSshPort()
  const [learn, sshUp, sunInst, sunInfo] = await Promise.all([
    localLearnInfo().catch(() => ({ v4: [], v6: [] })),
    tcpProbe('127.0.0.1', port, 1200),
    sunshineInstalled().catch(() => false),
    srv.shareDesktop ? inspectLocalSunshine(47989, 1200).catch(() => null) : Promise.resolve(null)
  ])
  const hk = sshUp !== null ? await localHostKey(port).catch(() => null) : null
  const lanIp = pickPrimary(learn)
  const ipv6 = learn.v6[0]?.address
  return {
    groupId: srv.groupId,
    groupName: srv.groupName,
    deviceId: deviceId(),
    name: srv.displayName || hostname(),
    os: localOs(),
    hostname: hostname(),
    defaultUsername: srv.defaultUsername || userInfo().username,
    sshPort: port,
    hostKeyFingerprint: hk?.fingerprint,
    hostKey: hk?.hostKey,
    lanIp,
    sharedIp,
    ipv6,
    sunshineInstalled: srv.shareDesktop && (sunInst || sunInfo !== null),
    sunshineRunning: srv.shareDesktop && sunInfo !== null,
    sunshineBusy: srv.shareDesktop && !!sunInfo?.streaming,
    autoPairReady: srv.shareDesktop && !!getLocalSunshineCreds() && sunInfo !== null,
    adminId: srv.adminVault?.adminId,
    updatedAt: Date.now()
  }
}

/** 根据当前个人口令派生的不可逆摘要，自动识别本机是否为该公用服务器的管理员（绝无明文口令比对） */
export function isAdminForCard(card: Pick<SharedHostCard, 'adminId'>): boolean {
  const gk = store.getFull().groupKey
  if (!gk || !card.adminId) return false
  return deriveAdminId(gk) === card.adminId
}

// ---------- 公用服务器只读名片广播服务（仅绑定在共享网 IP:47996） ----------

let cardServer: http.Server | null = null
let boundSharedIp = ''
let boundGroupId = ''

function readSmallBody(req: http.IncomingMessage, maxBytes = 4096): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > maxBytes) {
        req.destroy()
        reject(new Error('body too large'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export interface SharedPairHandlers {
  getCreds?: () => LocalSunshineCreds | null
  clearPending?: (creds: LocalSunshineCreds) => Promise<void>
  submitPin?: (creds: LocalSunshineCreds, pin: string, clientName: string) => Promise<{ ok: boolean; error?: string }>
}

export function createSharedCardHttpServer(
  getServerCfg: () => SharedHostServerFull | undefined,
  getCard: (srv: SharedHostServerFull) => Promise<SharedHostCard>,
  pairHandlers?: SharedPairHandlers
): http.Server {
  const getCreds = pairHandlers?.getCreds ?? getLocalSunshineCreds
  const clearPending = pairHandlers?.clearPending ?? clearLocalPendingPairings
  const submitPinLocal = pairHandlers?.submitPin ?? submitLocalSunshinePin

  return http.createServer(async (req, res) => {
    const srv = getServerCfg()
    if (!srv) {
      res.writeHead(403)
      res.end()
      return
    }
    const authHeader = typeof req.headers['x-labremote-shared-auth'] === 'string' ? req.headers['x-labremote-shared-auth'] : undefined

    if (req.method === 'GET' && req.url === '/card') {
      if (!verifySharedCardHeader(srv.groupKey, authHeader, `GET:/card:${srv.groupId}`)) {
        res.writeHead(403)
        res.end()
        return
      }
      try {
        const card = await getCard(srv)
        const body = JSON.stringify(card)
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-LabRemote-Shared-Auth': signSharedCardHeader(srv.groupKey, body)
        })
        res.end(body)
      } catch {
        res.writeHead(500)
        res.end()
      }
      return
    }

    // 清理 Sunshine 残留 409 挂起配对会话（仅限持有共享组密钥且开启了远程桌面共享的服务器）
    if (req.method === 'POST' && req.url === '/pair-clear') {
      if (!srv.shareDesktop || !verifySharedCardHeader(srv.groupKey, authHeader, `POST:/pair-clear:${srv.groupId}`)) {
        res.writeHead(403)
        res.end()
        return
      }
      const creds = getCreds()
      if (!creds) {
        const body = JSON.stringify({ ok: false, noCreds: true })
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-LabRemote-Shared-Auth': signSharedCardHeader(srv.groupKey, body) })
        res.end(body)
        return
      }
      await clearPending(creds).catch(() => {})
      const body = JSON.stringify({ ok: true })
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-LabRemote-Shared-Auth': signSharedCardHeader(srv.groupKey, body) })
      res.end(body)
      return
    }

    // 代同共享组成员在本机向 Sunshine 提交 4 位配对 PIN（绝不对外暴露 Sunshine 管理员密码或其他管理接口）
    if (req.method === 'POST' && req.url === '/pair-pin') {
      if (!srv.shareDesktop) {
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
      if (!verifySharedCardHeader(srv.groupKey, authHeader, `POST:/pair-pin:${srv.groupId}:${raw}`)) {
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
        const body = JSON.stringify({ ok: false, noCreds: true, error: '公用服务器尚未在本机保存 Sunshine 账号' })
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-LabRemote-Shared-Auth': signSharedCardHeader(srv.groupKey, body) })
        res.end(body)
        return
      }
      try {
        const r = await submitPinLocal(creds, pin, clientName || 'LabRemote')
        const body = JSON.stringify(r)
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-LabRemote-Shared-Auth': signSharedCardHeader(srv.groupKey, body) })
        res.end(body)
      } catch (e) {
        const body = JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) })
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-LabRemote-Shared-Auth': signSharedCardHeader(srv.groupKey, body) })
        res.end(body)
      }
      return
    }

    res.writeHead(404)
    res.end()
  })
}

export function stopSharedCardServer(): void {
  if (cardServer) {
    try {
      cardServer.close()
    } catch {
      /* ignore */
    }
    cardServer = null
    boundSharedIp = ''
    boundGroupId = ''
  }
}

/** 若本机开启了公用服务器模式，确保仅在共享网 EasyTier IP 上监听 47996 只读名片接口 */
export async function ensureSharedCardServer(): Promise<string | null> {
  const srv = store.getSharedHostServer()
  if (!srv) {
    stopSharedCardServer()
    return null
  }
  const et = await getEasyTierStatus(false).catch(() => null)
  const mesh = et?.sharedMeshes?.find((m) => m.groupId === srv.groupId && m.running && m.ip)
  const ip = mesh?.ip ?? ''
  if (!ip) {
    stopSharedCardServer()
    return null
  }
  if (cardServer && boundSharedIp === ip && boundGroupId === srv.groupId) return ip

  stopSharedCardServer()
  const httpSrv = createSharedCardHttpServer(
    () => store.getSharedHostServer(),
    (s) => buildLocalSharedCard(s, ip)
  )
  return new Promise((resolve) => {
    httpSrv.once('error', () => {
      try {
        httpSrv.close()
      } catch {
        /* ignore */
      }
      resolve(null)
    })
    httpSrv.listen(SHARED_CARD_PORT, ip, () => {
      cardServer = httpSrv
      boundSharedIp = ip
      boundGroupId = srv.groupId
      resolve(ip)
    })
  })
}

// ---------- 客户端扫描共享组内公用服务器名片 ----------

export async function fetchSharedCard(
  ip: string,
  group: Pick<SharedGroupFull, 'id' | 'groupKey'>,
  port = SHARED_CARD_PORT,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<SharedHostCard | null> {
  const reqAuth = signSharedCardHeader(group.groupKey, `GET:/card:${group.id}`)
  const resp = await new Promise<{ status: number; auth?: string; body: string } | null>((resolve) => {
    const req = http.request(
      {
        host: ip,
        port,
        path: '/card',
        method: 'GET',
        headers: { 'X-LabRemote-Shared-Auth': reqAuth }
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
            auth: typeof res.headers['x-labremote-shared-auth'] === 'string' ? res.headers['x-labremote-shared-auth'] : undefined,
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
  if (!verifySharedCardHeader(group.groupKey, resp.auth, resp.body)) return null
  try {
    const card = JSON.parse(resp.body) as SharedHostCard
    if (!card || card.groupId !== group.id || !card.deviceId || !card.sharedIp) return null
    return card
  } catch {
    return null
  }
}

/** 经共享公用机 47996 只读名片接口核实其 Sunshine 当前是否真的在实时串流（避免挂起会话误报） */
export async function querySharedHostSunshineBusy(host: HostConfig): Promise<boolean | null> {
  const ep = resolveSharedEndpoint(host)
  if (!ep) return null
  const card = await fetchSharedCard(ep.ip, ep.group, SHARED_CARD_PORT, 1500).catch(() => null)
  return card ? !!card.sunshineBusy : null
}

function resolveSharedEndpoint(host: HostConfig): { ip: string; group: SharedGroupFull } | null {
  if (!host.sharedGroupId) return null
  const group = store.getSharedGroups().find((g) => g.id === host.sharedGroupId)
  if (!group) return null
  const prefix = `10.126.${group.subnet}.`
  const etRoutes = (host.routes ?? []).filter((r) => r.kind === 'easytier' && r.address?.trim())
  const ip =
    etRoutes.find((r) => r.address.trim().startsWith(prefix))?.address.trim() ||
    etRoutes[0]?.address.trim() ||
    host.host?.trim()
  if (!ip) return null
  return { ip, group }
}

/** 该主机是否属于已加入的共享组（可尝试经 47996 HMAC 接口免密码自动配对 Moonlight） */
export function canSharedAutoPair(host: HostConfig): boolean {
  return resolveSharedEndpoint(host) !== null
}

async function postSharedSigned(
  ip: string,
  group: Pick<SharedGroupFull, 'id' | 'groupKey'>,
  path: string,
  payloadStr: string,
  signPayload: string,
  port = SHARED_CARD_PORT,
  timeoutMs = 22000
): Promise<{ status: number; json?: Record<string, unknown> } | null> {
  const reqAuth = signSharedCardHeader(group.groupKey, signPayload)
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
          'X-LabRemote-Shared-Auth': reqAuth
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
            auth: typeof res.headers['x-labremote-shared-auth'] === 'string' ? res.headers['x-labremote-shared-auth'] : undefined,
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
  if (!verifySharedCardHeader(group.groupKey, resp.auth, resp.body)) return { status: 403 }
  try {
    return { status: 200, json: JSON.parse(resp.body) as Record<string, unknown> }
  } catch {
    return { status: 500 }
  }
}

/** 经共享服务器 47996 接口清理 Sunshine 残留挂起配对会话（免密码） */
export async function clearSharedHostPendingPairings(host: HostConfig, port = SHARED_CARD_PORT): Promise<boolean> {
  const ep = resolveSharedEndpoint(host)
  if (!ep) return false
  const r = await postSharedSigned(ep.ip, ep.group, '/pair-clear', '', `POST:/pair-clear:${ep.group.id}`, port, 5000)
  return !!(r && r.status === 200 && r.json?.ok === true)
}

/** 经共享服务器 47996 HMAC 接口代提交 4 位 Moonlight 配对 PIN（客户端绝不接触服务器 Sunshine 密码） */
export async function submitSharedHostPin(
  host: HostConfig,
  pin: string,
  clientName: string,
  port = SHARED_CARD_PORT
): Promise<{ ok: boolean; unsupported?: boolean; noCreds?: boolean; error?: string }> {
  const ep = resolveSharedEndpoint(host)
  if (!ep) return { ok: false, unsupported: true }
  const payload = JSON.stringify({ pin, name: clientName })
  const r = await postSharedSigned(ep.ip, ep.group, '/pair-pin', payload, `POST:/pair-pin:${ep.group.id}:${payload}`, port, 22000)
  if (!r) return { ok: false, error: '无法连接公用服务器的配对服务（47996），请确认共享网在线' }
  if (r.status === 404 || r.status === 405) return { ok: false, unsupported: true }
  if (r.status === 403) return { ok: false, error: '共享组鉴权失败，或公用服务器未开启远程桌面共享' }
  if (r.status !== 200 || !r.json) return { ok: false, error: `配对代理返回异常（HTTP ${r.status}）` }
  if (r.json.noCreds === true) return { ok: false, noCreds: true, error: String(r.json.error || '公用服务器尚未在本机保存 Sunshine 账号') }
  return {
    ok: r.json.ok === true,
    error: typeof r.json.error === 'string' ? r.json.error : undefined
  }
}

// ---------- 公用机的主机指纹变了：先问用户，不自动采用 ----------

export const sharedEvents = new EventEmitter()
/** 等用户确认的变化（按主机 ID） */
const keyChanges = new Map<string, { info: SharedKeyChange; card: SharedHostCard }>()
/** 用户选了「不更新」的指纹：这次运行期间不再问 */
const ignoredKeys = new Set<string>()

export function pendingKeyChanges(): SharedKeyChange[] {
  const hosts = store.getFull().hosts
  return [...keyChanges.values()].map((c) => c.info).filter((c) => hosts.some((h) => h.id === c.hostId && h.hostKeyFingerprint === c.oldFingerprint))
}

function setKeyChange(h: HostConfig, card: SharedHostCard | null): void {
  const old = keyChanges.get(h.id)
  if (!card) {
    if (keyChanges.delete(h.id)) sharedEvents.emit('key-changes')
    return
  }
  const newFingerprint = card.hostKeyFingerprint!
  if (ignoredKeys.has(`${h.id} ${newFingerprint}`)) return
  const info: SharedKeyChange = {
    hostId: h.id,
    groupName: card.groupName,
    oldFingerprint: h.hostKeyFingerprint!,
    newFingerprint,
    address: card.lanIp || card.sharedIp
  }
  keyChanges.set(h.id, { info, card })
  if (JSON.stringify(old?.info) !== JSON.stringify(info)) sharedEvents.emit('key-changes')
}

/** 用户的回答。accept：确认是同一台，改用新的指纹和地址；fingerprint 是用户看到的那个，防止问的时候又变了 */
export function answerKeyChange(hostId: string, fingerprint: string, accept: boolean): void {
  const c = keyChanges.get(hostId)
  if (!c || c.info.newFingerprint !== fingerprint) throw new Error('这台公用机的指纹又变了，请重新核对')
  keyChanges.delete(hostId)
  if (accept) {
    store.setHostKey(hostId, c.card.hostKeyFingerprint, c.card.hostKey)
    reconcileAdoptedHost(c.card, [c.card])
  } else ignoredKeys.add(`${hostId} ${fingerprint}`)
  sharedEvents.emit('key-changes')
}

/**
 * 根据公用机最新的名片，更新本机已接入主机的校园网 IP / 共享网线路（绝不触碰用户自己的密钥、用户名与容器端口）。
 * 名片只能证明对方知道共享口令，不能证明它就是那台公用机：主机指纹和记录的不一样时整张名片都不采用，等用户确认。
 * all 是这一轮扫到的所有名片
 */
function reconcileAdoptedHost(card: SharedHostCard, all: SharedHostCard[]): { host?: HostConfig; keyChanged: boolean } {
  const matched = store.getFull().hosts.filter((h) => h.sharedGroupId === card.groupId && h.deviceId === card.deviceId)
  // 只有连宿主机原生 SSH 端口的才能和名片比指纹（容器端口如 2222 有自己独立的主机指纹）
  const pinned = matched.filter((h) => h.hostKeyFingerprint && card.hostKeyFingerprint && h.port === card.sshPort)
  const suspects = pinned.filter((h) => h.hostKeyFingerprint !== card.hostKeyFingerprint)
  if (suspects.length) {
    for (const h of suspects) {
      // 同时有另一张名片拿得出正确的指纹：那张才是真的，这张不用理会
      if (!all.some((c) => c.deviceId === card.deviceId && c.hostKeyFingerprint === h.hostKeyFingerprint)) setKeyChange(h, card)
    }
    return { host: matched[0], keyChanged: true }
  }
  for (const h of matched) setKeyChange(h, null)
  for (const h of matched) {
    let changed = false
    const next: HostConfig = structuredClone(h)
    if (card.lanIp && next.host !== card.lanIp) {
      next.host = card.lanIp
      next.knownIps = [card.lanIp, ...(next.knownIps ?? []).filter((x) => x !== card.lanIp)].slice(0, 8)
      changed = true
    } else if (!next.host && card.sharedIp) {
      next.host = card.sharedIp
      changed = true
    }
    const routes = [...(next.routes ?? [])]
    const upsertRoute = (kind: HostRoute['kind'], address: string | undefined, label: string): void => {
      if (!address) return
      const idx = routes.findIndex((r) => r.auto && r.kind === kind)
      if (idx >= 0) {
        if (routes[idx].address !== address) {
          routes[idx] = { ...routes[idx], address, learnedAt: Date.now() }
          changed = true
        }
      } else {
        routes.push({ id: newId(), kind, address, label, auto: true, learnedAt: Date.now() })
        changed = true
      }
    }
    upsertRoute('easytier', card.sharedIp, `${card.groupName || '共享网'} EasyTier`)
    if (card.ipv6) upsertRoute('ipv6', card.ipv6, 'IPv6')
    if (changed) next.routes = routes
    // 还没有记录过指纹（用户重置了指纹）：用名片上的
    if (card.hostKeyFingerprint && next.port === card.sshPort && !next.hostKeyFingerprint) {
      next.hostKeyFingerprint = card.hostKeyFingerprint
      next.hostKey = card.hostKey
      changed = true
    }
    // 若名片的不可逆 adminId 与本机个人口令匹配，自动授予管理员标记（无需手动去主机设置里勾选）
    if (isAdminForCard(card) && !next.isAdmin) {
      next.isAdmin = true
      changed = true
    }
    if (changed) store.putHost(next)
  }
  return { host: matched[0], keyChanged: false }
}

/** 扫描一个或全部已加入共享组内的公用服务器名片 */
export async function scanSharedGroups(groupId?: string): Promise<SharedHostCard[]> {
  const groups = groupId ? store.getSharedGroups().filter((g) => g.id === groupId) : store.getSharedGroups()
  if (!groups.length) return []
  const et = await getEasyTierStatus(true).catch(() => null)
  if (!et?.running || !et.sharedMeshes?.length) return []

  const results: SharedHostCard[] = []
  await Promise.all(
    groups.map(async (g) => {
      const mesh = et.sharedMeshes?.find((m) => m.groupId === g.id && m.running)
      if (!mesh?.peers?.length) return
      const peerIps = [...new Set(mesh.peers.map((p) => p.ipv4).filter((ip) => !!ip && ip !== mesh.ip))]
      const cards = (await Promise.all(peerIps.map((ip) => fetchSharedCard(ip, g).catch(() => null)))).filter((c) => c !== null)
      for (const card of cards) {
        const { host: adopted, keyChanged } = reconcileAdoptedHost(card, cards)
        results.push({
          ...card,
          groupName: g.name || card.groupName,
          alreadyAdopted: !!adopted,
          adoptedHostId: adopted?.id,
          hostKeyChanged: keyChanged
        })
      }
    })
  )
  return results.sort((a, b) => a.name.localeCompare(b.name))
}

// ---------- 成员端操作：加入共享组 / 退出共享组 / 接入公用机 ----------

export async function joinSharedGroup(opts: {
  name?: string
  passphrase: string
}): Promise<{ group: SharedGroupInfo; cards: SharedHostCard[]; message: string }> {
  const group = deriveSharedGroup(opts.passphrase, opts.name)
  // 若检测到 Clash Verge 且尚未配置共存，顺手自动修复（无需密码）
  const tun = await getProxyTunStatus().catch(() => null)
  if (tun?.detected && tun.canAutoFix && !tun.compatible) {
    emitSetupProgress({ phase: 'clash', message: '正在安全配置 Clash Verge TUN 共存…' })
    await fixClashVergeTun()
  }

  store.upsertSharedGroup(group)
  emitSetupProgress({ phase: 'service', message: `正在接入共享网络「${group.name}」（10.126.${group.subnet}.0/24）…` })
  await applyEasyTierNetworks({ includePersonal: !!store.getFull().groupKey, forceReconfigure: false })

  // 等待共享组节点上线后立刻扫描公用服务器名片（最多等 5 秒）
  emitSetupProgress({ phase: 'sync', message: `正在扫描「${group.name}」内在线的公用服务器…` })
  let cards: SharedHostCard[] = []
  for (let i = 0; i < 6; i++) {
    cards = await scanSharedGroups(group.id).catch(() => [])
    if (cards.length > 0) break
    await new Promise((r) => setTimeout(r, 900))
  }

  const { groupKey: _gk, ...pubGroup } = group
  void refreshPendingSharedMeshes(false).catch(() => [])
  const message = cards.length
    ? `已加入共享组「${group.name}」，发现 ${cards.length} 台在线公用机（${cards.map((c) => c.name).join('、')}）`
    : `已加入共享组「${group.name}」（虚拟网段 10.126.${group.subnet}.0/24）。公用机开启共享服务后点击「扫描公用机」即可自动发现`
  emitSetupProgress({ phase: 'done', message })
  return { group: pubGroup, cards, message }
}

export async function leaveSharedGroup(groupId: string, removeHosts = false): Promise<{ message: string }> {
  const existed = store.getSharedGroup(groupId)
  store.removeSharedGroup(groupId, removeHosts)
  // 如果本机还有个人组或其他共享组/公用服务，则重写配置并重启 EasyTier 移除对应共享网卡
  const hasAnyMesh = !!store.getFull().groupKey || store.getSharedGroups().length > 0 || !!store.getSharedHostServer()
  if (hasAnyMesh) {
    await applyEasyTierNetworks({ includePersonal: !!store.getFull().groupKey, forceReconfigure: false }).catch(() => {})
  }
  void refreshPendingSharedMeshes(false).catch(() => [])
  return { message: `已退出共享组${existed ? `「${existed.name}」` : ''}${removeHosts ? '并清理其主机列表' : ''}` }
}

/** 一键将发现的公用服务器（或该机器上你自己的容器端口，如 2222）接入侧边栏共享分组 */
export async function adoptSharedHost(opts: {
  card: SharedHostCard
  name?: string
  username: string
  port?: number
  keyId?: string
  deployPassword?: string
}): Promise<{ host: HostConfig; keyDeployed: boolean; message: string }> {
  const card = opts.card
  const username = opts.username.trim()
  if (!username) throw new Error('请填写登录用户名')
  const port = opts.port && opts.port > 0 && opts.port <= 65535 ? Math.floor(opts.port) : card.sshPort || 22

  // 默认使用用户自己的密钥；如果没有密钥就自动为本人生成一把独立 ed25519 密钥
  let keyId = opts.keyId
  if (!keyId) {
    const existing = store.getFull().keys[0]
    keyId = existing ? existing.id : generateKey('我的 SSH 密钥').id
  }
  const key = store.getKey(keyId)
  if (!key) throw new Error('所选 SSH 密钥不存在')

  const isContainerPort = port !== card.sshPort
  const routes: HostRoute[] = [
    {
      id: newId(),
      kind: 'easytier',
      address: card.sharedIp,
      label: `${card.groupName || '共享网'} EasyTier`,
      auto: true,
      learnedAt: Date.now()
    }
  ]
  if (card.ipv6) {
    routes.push({ id: newId(), kind: 'ipv6', address: card.ipv6, label: 'IPv6', auto: true, learnedAt: Date.now() })
  }

  const host: HostConfig = {
    id: newId(),
    name: (opts.name ?? '').trim() || (isContainerPort ? `${card.name} (:${port})` : card.name),
    host: card.lanIp || card.sharedIp,
    port,
    username,
    auth: 'key',
    keyId: key.id,
    dockerCmd: 'docker',
    tmux: card.os === 'linux',
    autoDiscover: true,
    knownIps: card.lanIp ? [card.lanIp] : [],
    routes,
    autoRoutes: true,
    os: card.os,
    deviceId: card.deviceId,
    sharedGroupId: card.groupId,
    isSharedHost: true,
    isAdmin: isAdminForCard(card) || undefined,
    hostKeyFingerprint: isContainerPort ? undefined : card.hostKeyFingerprint,
    hostKey: isContainerPort ? undefined : card.hostKey,
    moonlight: { ...DEFAULT_MOONLIGHT, enabled: !isContainerPort && card.sunshineInstalled },
    sunshine: { ...DEFAULT_SUNSHINE },
    forwards: [],
    snippets: [],
    notes: isContainerPort ? `共享机 ${card.name} 上的专属端口` : `来自共享组「${card.groupName}」`
  }

  store.putHost(host)

  let keyDeployed = false
  if (opts.deployPassword) {
    // 先快速探测选出最优可达线路，再部署本人的公钥（密码仅用于本次写入 authorized_keys，绝不保存）
    await probeHost(host.id, { force: true }).catch(() => {})
    await deployPublicKey(host.id, key.publicKey, opts.deployPassword)
    keyDeployed = true
  } else {
    void probeHost(host.id, { force: true }).catch(() => {})
  }

  const masked = store.getPublic().hosts.find((h) => h.id === host.id) ?? host
  const message = keyDeployed
    ? `已接入「${host.name}」并自动部署了你的专属 SSH 公钥，之后直接免密登录`
    : `已接入「${host.name}」到「${card.groupName}」分组（使用你的密钥 ${key.name}）`
  return { host: masked, keyDeployed, message }
}

// ---------- 公用服务器端操作：一键将本机设为实验室公用共享服务器 ----------

export async function enableSharedServer(opts: {
  groupName?: string
  passphrase: string
  displayName?: string
  defaultUsername?: string
  sshPort?: number
  shareDesktop?: boolean
  installSunshine?: boolean
  /** 可选：绑定管理员个人口令（仅派生并保存不可逆 adminId 与零知识密文中转凭据，绝不存明文与解密密钥） */
  adminPassphrase?: string
}): Promise<{ server: SharedHostServerInfo; device: LocalDevice; message: string }> {
  const prev = store.getSharedHostServer()
  const group = deriveSharedGroup(opts.passphrase, opts.groupName)
  const port = opts.sshPort && opts.sshPort > 0 && opts.sshPort <= 65535 ? Math.floor(opts.sshPort) : localSshPort()
  const shareDesktop = opts.shareDesktop !== false
  const adminVault = opts.adminPassphrase?.trim() ? deriveAdminVaultCredentials(opts.adminPassphrase) : prev?.adminVault

  const srv: SharedHostServerFull = {
    groupId: group.id,
    groupName: group.name,
    groupKey: group.groupKey,
    subnet: group.subnet,
    portOffset: group.portOffset,
    displayName: (opts.displayName ?? '').trim() || hostname(),
    defaultUsername: (opts.defaultUsername ?? '').trim() || userInfo().username,
    sshPort: port,
    shareDesktop,
    adminVault
  }

  // 1. Clash Verge TUN 共存
  const tun = await getProxyTunStatus().catch(() => null)
  if (tun?.detected && tun.canAutoFix && !tun.compatible) {
    emitSetupProgress({ phase: 'clash', message: '正在安全配置 Clash Verge TUN 共存…' })
    await fixClashVergeTun()
  }

  // 2. 保存公用服务器配置（绝不写入个人同步配置 config.json）并启动共享组 EasyTier
  store.setSharedHostServer(srv)
  emitSetupProgress({ phase: 'service', message: `正在启动公用服务器共享网络「${srv.groupName}」（10.126.${srv.subnet}.0/24）…` })
  const status = await applyEasyTierNetworks({
    includePersonal: !!store.getFull().groupKey,
    forceReconfigure: false
  })

  // 3. 确保本机 SSH 运行（如未开）
  if ((await tcpProbe('127.0.0.1', port, 1000)) === null) {
    await enableSsh().catch(() => {})
  }

  // 4. 如允许远程桌面，确保 Sunshine 运行或按需安装；全新未初始化的 Sunshine 自动生成本机账号以开启成员免密配对
  if (shareDesktop) {
    if (await sunshineInstalled().catch(() => false)) {
      await ensureSunshineRunningIfInstalled().catch(() => false)
    } else if (opts.installSunshine !== false && canAutoInstallSunshine() && hasGraphicalDesktop()) {
      await installSunshine({
        onProgress: (p) => emitSetupProgress({ phase: 'sunshine', received: p.received, total: p.total, message: p.message })
      }).catch(() => {})
    }
    if ((await sunshineInstalled().catch(() => false)) && !getLocalSunshineCreds() && !(await sunshineHasLocalCreds().catch(() => true))) {
      await setupSunshineCreds().catch(() => {})
    }
  }

  // 5. 启动只读名片广播服务（仅绑定共享网 IP:47996），若绑定了管理员零知识锚点则同时启动 47995 密文中转
  clearEasyTierCache()
  const boundIp = await ensureSharedCardServer()
  if (srv.adminVault) await ensureMeshSyncServer().catch(() => null)
  const mesh = status.sharedMeshes?.find((m) => m.groupId === srv.groupId)
  const sharedIp = boundIp || mesh?.ip
  const serverInfo: SharedHostServerInfo = {
    groupId: srv.groupId,
    groupName: srv.groupName,
    subnet: srv.subnet,
    portOffset: srv.portOffset,
    displayName: srv.displayName,
    defaultUsername: srv.defaultUsername,
    sshPort: srv.sshPort,
    shareDesktop: srv.shareDesktop,
    hasAdminVault: !!srv.adminVault,
    autoPairReady: srv.shareDesktop && !!getLocalSunshineCreds(),
    running: !!sharedIp,
    sharedIp
  }

  const dev = await deviceInfo()
  const vaultHint = srv.adminVault ? '，并已开启管理员零知识同步锚点（新电脑输管理员口令即可自动拉回整套设备并识别管理员身份）' : ''
  const message = sharedIp
    ? `本机已作为「${srv.groupName}」公用服务器上线（共享网 IP：${sharedIp}）${vaultHint}`
    : `已保存公用服务器配置，正在等待共享网络上线（10.126.${srv.subnet}.0/24）`
  emitSetupProgress({ phase: 'done', message })
  return { server: serverInfo, device: dev, message }
}

/** 为运行中的公用服务器绑定或清除管理员个人口令（零明文：仅保存不可逆校验与零知识密文中转凭据） */
export async function setSharedServerAdmin(adminPassphrase: string | null): Promise<{ device: LocalDevice; message: string }> {
  const srv = store.getSharedHostServer()
  if (!srv) throw new Error('本机尚未开启公用服务器模式')
  const next: SharedHostServerFull = {
    ...srv,
    adminVault: adminPassphrase?.trim() ? deriveAdminVaultCredentials(adminPassphrase) : undefined
  }
  store.setSharedHostServer(next)
  await applyEasyTierNetworks({ includePersonal: !!store.getFull().groupKey, forceReconfigure: false })
  clearEasyTierCache()
  await ensureSharedCardServer().catch(() => null)
  if (next.adminVault || store.getFull().groupKey) {
    await ensureMeshSyncServer().catch(() => null)
  } else {
    stopMeshSyncServer()
  }
  const dev = await deviceInfo()
  return {
    device: dev,
    message: next.adminVault
      ? '已绑定管理员零知识同步锚点：你在任意新电脑输入该个人口令，即可自动拉回全部设备并识别管理员身份（本机不存明文口令与解密密钥）'
      : '已解除公用服务器的管理员锚点绑定'
  }
}

export async function disableSharedServer(): Promise<{ device: LocalDevice; message: string }> {
  const prev = store.getSharedHostServer()
  stopSharedCardServer()
  store.setSharedHostServer(null)
  if (!store.getFull().groupKey) stopMeshSyncServer()
  const hasAnyMesh = !!store.getFull().groupKey || store.getSharedGroups().length > 0
  if (hasAnyMesh) {
    await applyEasyTierNetworks({ includePersonal: !!store.getFull().groupKey, forceReconfigure: false }).catch(() => {})
  }
  const dev = await deviceInfo()
  return { device: dev, message: prev ? `已关闭「${prev.groupName}」公用服务器模式` : '本机未开启公用服务器模式' }
}

// ---------- 后台维护：保持公用机只读广播在线 + 定期刷新已接入公用机的最新地址 + 检测同步到的待拉起共享网卡 ----------

let pendingMeshesCache: SharedGroupInfo[] = []
let checkingPending = false

function toPublicGroup(g: SharedGroupFull): SharedGroupInfo {
  const { groupKey: _gk, ...pub } = g
  return pub
}

/** 当前已同步到配置里、但本机 EasyTier 尚未运行的共享组列表 */
export function pendingSharedMeshes(): SharedGroupInfo[] {
  return [...pendingMeshesCache]
}

/**
 * 检查是否有从其他设备同步下来的新共享组尚未在本机 EasyTier 中启动：
 * - 若有缺失且本机已安装 EasyTier，先免提权把校验过的 shared-<id>.toml 落盘（下次开机也能自动拉起）；
 * - 若列表有变化，推送给界面弹出「一键拉起共享网卡」提示条。
 */
export async function refreshPendingSharedMeshes(writeMissingConfigs = true): Promise<SharedGroupInfo[]> {
  if (checkingPending) return pendingSharedMeshes()
  checkingPending = true
  try {
    const groups = store.getSharedGroups()
    let missing: SharedGroupInfo[] = []
    if (groups.length) {
      const et = await getEasyTierStatus(true).catch(() => null)
      const runningIds = new Set((et?.sharedMeshes ?? []).filter((m) => m.running && m.ip).map((m) => m.groupId))
      const rawMissing = groups.filter((g) => !runningIds.has(g.id))
      if (rawMissing.length > 0 && writeMissingConfigs && et?.installed) {
        await syncEasyTierNetworks({ includePersonal: !!store.getFull().groupKey, forceReconfigure: false }).catch(() => null)
      }
      missing = rawMissing.map(toPublicGroup)
    }
    const prevKey = pendingMeshesCache.map((g) => g.id).sort().join(',')
    const nextKey = missing.map((g) => g.id).sort().join(',')
    pendingMeshesCache = missing
    if (prevKey !== nextKey) sharedEvents.emit('pending-meshes')
    return pendingSharedMeshes()
  } finally {
    checkingPending = false
  }
}

/** 一键拉起所有已同步但尚未运行的共享组 EasyTier 网卡，并立即扫描上线公用机 */
export async function applyPendingSharedMeshes(): Promise<{ message: string; cards: SharedHostCard[] }> {
  const groups = store.getSharedGroups()
  if (!groups.length) {
    pendingMeshesCache = []
    sharedEvents.emit('pending-meshes')
    return { message: '当前没有已加入的共享组', cards: [] }
  }
  const tun = await getProxyTunStatus().catch(() => null)
  if (tun?.detected && tun.canAutoFix && !tun.compatible) {
    emitSetupProgress({ phase: 'clash', message: '正在安全配置 Clash Verge TUN 共存…' })
    await fixClashVergeTun()
  }
  emitSetupProgress({
    phase: 'service',
    message: `正在拉起共享组网络（${groups.map((g) => g.name).join('、')}）…`
  })
  await applyEasyTierNetworks({ includePersonal: !!store.getFull().groupKey, forceReconfigure: false })
  clearEasyTierCache()
  emitSetupProgress({ phase: 'sync', message: '共享网卡已启动，正在扫描在线公用服务器…' })
  let cards: SharedHostCard[] = []
  for (let i = 0; i < 5; i++) {
    cards = await scanSharedGroups().catch(() => [])
    if (cards.length > 0) break
    await new Promise((r) => setTimeout(r, 900))
  }
  const stillMissing = await refreshPendingSharedMeshes(false).catch(() => [])
  const message = stillMissing.length
    ? `已重启 EasyTier，共享组（${stillMissing.map((g) => g.name).join('、')}）正在等待虚拟网卡上线…`
    : `已拉起共享组网络（${groups.map((g) => g.name).join('、')}）${cards.length ? `，发现 ${cards.length} 台在线公用机` : ''}`
  emitSetupProgress({ phase: 'done', message })
  return { message, cards }
}

let sharedTimer: NodeJS.Timeout | null = null
let onConfigChanged: (() => void) | null = null
let lastSharedGroupSig = ''

export function startSharedMeshLoop(): void {
  if (sharedTimer) return
  lastSharedGroupSig = store.getSharedGroups().map((g) => g.id).sort().join(',')
  onConfigChanged = () => {
    const sig = store.getSharedGroups().map((g) => g.id).sort().join(',')
    if (sig !== lastSharedGroupSig) {
      lastSharedGroupSig = sig
      void refreshPendingSharedMeshes(true).catch(() => [])
    }
  }
  store.on('config-changed', onConfigChanged)
  void ensureSharedCardServer().catch(() => null)
  if (store.getSharedHostServer()?.adminVault) void ensureMeshSyncServer().catch(() => null)
  setTimeout(() => {
    void refreshPendingSharedMeshes(true).catch(() => [])
  }, 4_000)
  // 启动后 12 秒做一次静默共享组扫描（刷新公用机 IP），之后每 2 分钟巡检一次
  setTimeout(() => {
    void ensureSharedCardServer().catch(() => null)
    if (store.getSharedHostServer()?.adminVault) void ensureMeshSyncServer().catch(() => null)
    if (store.getSharedGroups().length) void scanSharedGroups().catch(() => [])
  }, 12_000)
  sharedTimer = setInterval(() => {
    void ensureSharedCardServer().catch(() => null)
    if (store.getSharedHostServer()?.adminVault) void ensureMeshSyncServer().catch(() => null)
    void refreshPendingSharedMeshes(true).catch(() => [])
    if (store.getSharedGroups().length) void scanSharedGroups().catch(() => [])
  }, 120_000)
}

export function stopSharedMeshLoop(): void {
  if (sharedTimer) clearInterval(sharedTimer)
  sharedTimer = null
  if (onConfigChanged) {
    store.off('config-changed', onConfigChanged)
    onConfigChanged = null
  }
  stopSharedCardServer()
}
