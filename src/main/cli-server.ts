// 本地控制服务：让 `labremote` 命令行工具与正在运行的 GUI 共享同一份状态与连接池，
// 在终端里做的任何修改（添加线路、重新探测、开启 Tailscale、启动远程桌面）都会实时反映到 GUI。
//
// 安全性：只监听 127.0.0.1 随机端口，每次启动生成 256-bit 随机令牌，
// 写入 `<userData>/ctl.json`（权限 600，仅当前系统用户可读），每次请求常量时间校验 Bearer 令牌。
import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { promises as fs, existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { app, shell } from 'electron'
import { newId, type HostConfig, type HostRoute } from '../shared/types'
import { store } from './store'
import * as routes from './routes'
import * as ssh from './ssh'
import * as moon from './moonlight'
import * as device from './device'
import * as netHelper from './network-helper'
import * as mesh from './mesh-setup'
import * as meshRelay from './mesh-relay'
import * as setupAll from './setup-all'
import * as peersync from './peersync'
import * as sync from './sync'
import * as integ from './integrations'

interface CtlInfo {
  pid: number
  port: number
  token: string
  version: string
}

let server: http.Server | null = null
let ctlToken = ''
let ctlFile = ''
let showWindowFn: (() => void) | null = null

const VALID_ROUTE_KINDS = new Set<HostRoute['kind']>(['ipv6', 'easytier', 'tailscale', 'zerotier', 'custom'])

function visibleHosts(): HostConfig[] {
  const selfId = store.getSettings().deviceId
  return store.getFull().hosts.filter((h) => !selfId || h.deviceId !== selfId)
}

function resolveHost(target: string): HostConfig {
  const q = String(target ?? '').trim()
  const list = visibleHosts()
  if (!q) {
    if (list.length === 1) return list[0]
    throw new Error(`请指定主机名（可用：${list.map((h) => `${h.name} [${integ.aliasOf(h)}]`).join('、') || '无'}）`)
  }
  const ql = q.toLowerCase()
  const exact = list.find(
    (h) => h.id === q || h.name.toLowerCase() === ql || integ.aliasOf(h).toLowerCase() === ql || h.host.toLowerCase() === ql
  )
  if (exact) return exact
  const partial = list.filter((h) => h.name.toLowerCase().includes(ql) || integ.aliasOf(h).toLowerCase().includes(ql))
  if (partial.length === 1) return partial[0]
  if (partial.length > 1) throw new Error(`匹配到多台主机：${partial.map((h) => h.name).join('、')}，请写得更具体一些`)
  throw new Error(`找不到主机「${q}」（可用：${list.map((h) => `${h.name} [${integ.aliasOf(h)}]`).join('、') || '无'}）`)
}

function checkAuth(header: string | undefined): boolean {
  if (!header || !ctlToken) return false
  const m = /^Bearer\s+(\S+)$/.exec(header)
  if (!m) return false
  const a = Buffer.from(m[1], 'utf8')
  const b = Buffer.from(ctlToken, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let bytes = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      bytes += c.length
      if (bytes > 1024 * 1024) {
        req.destroy()
        reject(new Error('请求体过大'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'app.info':
      return { version: app.getVersion(), platform: process.platform, dataDir: store.dataDir, pid: process.pid }

    case 'window.show':
      showWindowFn?.()
      return { ok: true }

    case 'device.info':
      return device.info()

    case 'device.startTailscale': {
      const r = await netHelper.startTailscale()
      if (r.authUrl) await shell.openExternal(r.authUrl)
      if (r.status.state === 'running') void device.refresh().catch(() => {})
      return r
    }

    case 'device.configureTailscaleProxy': {
      const r = await netHelper.configureTailscaleProxy()
      if (r.status.state === 'running') void device.refresh().catch(() => {})
      return r
    }

    case 'device.fixClashVergeTun':
      return netHelper.fixClashVergeTun()

    case 'device.setupAll':
      return setupAll.setupThisDevice({
        mode: params.mode === 'client' || params.mode === 'host' ? params.mode : undefined,
        name: typeof params.name === 'string' ? params.name : undefined,
        forceReconfigure: params.forceReconfigure !== false,
        installSunshine: params.installSunshine !== false,
        sunshineUser: typeof params.sunshineUser === 'string' ? params.sunshineUser : undefined,
        sunshinePassword: typeof params.sunshinePassword === 'string' ? params.sunshinePassword : undefined,
        peers: Array.isArray(params.peers) ? params.peers.map(String) : undefined
      })

    case 'device.setPassphrase':
      return setupAll.setGroupPassphrase({
        passphrase: String(params.passphrase ?? ''),
        mode: params.mode === 'client' || params.mode === 'host' ? params.mode : undefined
      })

    case 'device.joinPassphrase':
      return setupAll.joinByPassphrase({
        passphrase: String(params.passphrase ?? ''),
        mode: params.mode === 'client' || params.mode === 'host' ? params.mode : undefined,
        name: typeof params.name === 'string' ? params.name : undefined,
        installSunshine: params.installSunshine !== false,
        sunshineUser: typeof params.sunshineUser === 'string' ? params.sunshineUser : undefined,
        sunshinePassword: typeof params.sunshinePassword === 'string' ? params.sunshinePassword : undefined,
        peers: Array.isArray(params.peers) ? params.peers.map(String) : undefined
      })

    case 'mesh.setup':
      return mesh.setupOneClickMesh({
        peers: Array.isArray(params.peers) ? params.peers.map(String) : undefined,
        forceReconfigure: params.forceReconfigure !== false,
        installSunshine: params.installSunshine !== false,
        sunshineUser: typeof params.sunshineUser === 'string' ? params.sunshineUser : undefined,
        sunshinePassword: typeof params.sunshinePassword === 'string' ? params.sunshinePassword : undefined
      })

    case 'device.setupSunshine':
      return device.setupSunshineCreds({
        username: typeof params.username === 'string' ? params.username : undefined,
        password: typeof params.password === 'string' ? params.password : undefined
      })

    case 'device.installSunshine':
      return device.installSunshine({
        username: typeof params.username === 'string' ? params.username : undefined,
        password: typeof params.password === 'string' ? params.password : undefined
      })

    case 'hosts.list': {
      const pub = store.getPublic()
      const selfId = store.getSettings().deviceId
      return pub.hosts
        .filter((h) => !selfId || h.deviceId !== selfId)
        .map((h) => ({
          id: h.id,
          name: h.name,
          alias: integ.aliasOf(h),
          host: h.host,
          port: h.port || 22,
          username: h.username,
          os: h.os ?? 'linux',
          moonlightEnabled: !!h.moonlight.enabled,
          activeRoute: routes.activeRoute(h.id),
          routes: routes.lastStatuses(h.id) ?? routes.candidates(h)
        }))
    }

    case 'net.probe': {
      const target = typeof params.target === 'string' ? params.target.trim() : ''
      const targets = target ? [resolveHost(target)] : visibleHosts()
      const results = await Promise.all(targets.map((h) => routes.probe(h.id, { force: true })))
      return results.map((r, i) => ({
        ...r,
        name: targets[i].name,
        alias: integ.aliasOf(targets[i]),
        activeRoute: routes.activeRoute(targets[i].id)
      }))
    }

    case 'route.list': {
      const h = resolveHost(String(params.target ?? ''))
      const res = await routes.probe(h.id, { force: true })
      return { host: h.name, alias: integ.aliasOf(h), active: routes.activeRoute(h.id), routes: res.routes ?? [], tailscale: res.tailscale }
    }

    case 'route.add': {
      const h = resolveHost(String(params.target ?? ''))
      const address = String(params.address ?? '').trim()
      if (!address) throw new Error('请提供线路地址')
      const rawKind = String(params.kind ?? 'custom').trim().toLowerCase() as HostRoute['kind']
      const kind: HostRoute['kind'] = VALID_ROUTE_KINDS.has(rawKind) ? rawKind : 'custom'
      const port = params.port !== undefined && params.port !== null && params.port !== '' ? Number(params.port) : undefined
      if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('端口无效')
      const label = typeof params.label === 'string' && params.label.trim() ? params.label.trim() : undefined

      const existing = [...(h.routes ?? [])]
      const idx = existing.findIndex((r) => r.address.trim() === address && (r.port || h.port || 22) === (port || h.port || 22))
      const entry: HostRoute = {
        id: idx >= 0 ? existing[idx].id : newId(),
        kind,
        address,
        port,
        label,
        auto: false
      }
      if (idx >= 0) existing[idx] = entry
      else existing.push(entry)
      store.patchHost(h.id, { routes: existing })
      const probed = await routes.probe(h.id)
      await integ.refreshSshConfigIfManaged().catch(() => {})
      return { host: h.name, added: entry, active: routes.activeRoute(h.id), routes: probed.routes ?? [] }
    }

    case 'route.remove': {
      const h = resolveHost(String(params.target ?? ''))
      const key = String(params.route ?? '').trim()
      if (!key) throw new Error('请指定要删除的线路地址或 ID')
      const before = h.routes ?? []
      const after = before.filter((r) => r.id !== key && r.address.trim() !== key)
      if (after.length === before.length) throw new Error(`没有找到线路「${key}」`)
      store.patchHost(h.id, { routes: after })
      const probed = await routes.probe(h.id)
      await integ.refreshSshConfigIfManaged().catch(() => {})
      return { host: h.name, removed: key, active: routes.activeRoute(h.id), routes: probed.routes ?? [] }
    }

    case 'route.learn': {
      const h = resolveHost(String(params.target ?? ''))
      const message = await routes.learnNow(h.id)
      const probed = await routes.probe(h.id)
      await integ.refreshSshConfigIfManaged().catch(() => {})
      return { host: h.name, message, active: routes.activeRoute(h.id), routes: probed.routes ?? [] }
    }

    case 'ssh.target': {
      const h = resolveHost(String(params.target ?? ''))
      await routes.ensureFresh(h.id)
      await integ.writeSshConfig()
      const active = routes.activeRoute(h.id)
      const direct = active && active.kind !== 'jump' ? active : null
      const identityFile = h.auth === 'key' && h.keyId ? join(store.dataDir, 'keys', `id_${h.keyId}`) : undefined
      return {
        id: h.id,
        name: h.name,
        alias: integ.aliasOf(h),
        address: direct ? direct.address : h.host,
        port: direct ? direct.port : h.port || 22,
        username: h.username,
        identityFile,
        knownHosts: join(store.dataDir, 'known_hosts'),
        routeLabel: active?.label ?? '直连',
        latency: active?.latency ?? null
      }
    }

    case 'ssh.exec': {
      const h = resolveHost(String(params.target ?? ''))
      const command = String(params.command ?? '').trim()
      if (!command) throw new Error('命令为空')
      const res = await ssh.exec(h.id, command, { timeoutMs: 120000 })
      return { host: h.name, ...res }
    }

    case 'desktop.start': {
      const h = resolveHost(String(params.target ?? ''))
      const appName = typeof params.app === 'string' && params.app.trim() ? params.app.trim() : undefined
      const message = await moon.stream(h.id, appName)
      return { host: h.name, message, active: routes.activeRoute(h.id) }
    }

    case 'desktop.pair': {
      const h = resolveHost(String(params.target ?? ''))
      const res = await moon.pair(h.id)
      return { host: h.name, ...res }
    }

    case 'relay.status': {
      const snap = await meshRelay.inspectRelays()
      if (!snap) return { running: false, relays: [], publicPeers: [], devicePeers: [] }
      return { running: true, relays: snap.connectors, publicPeers: snap.publicPeers, devicePeers: snap.devicePeers }
    }

    case 'relay.optimize': {
      return meshRelay.optimizeRelays({
        forceCycle: !!params.cycle,
        includeOnlineDiscovery: true,
        syncRemote: params.syncRemote !== false
      })
    }

    case 'sync.now': {
      const msgs: string[] = []
      const st = store.getSettings()
      if (st.syncDir && st.hasSyncPassword) {
        msgs.push(await sync.syncNow())
      }
      if (store.getFull().groupKey) {
        msgs.push(await peersync.syncAll())
      }
      return { message: msgs.join('；') || '当前未配置同步目录或设备组' }
    }

    case 'sys.writeSshConfig': {
      const path = await integ.writeSshConfig()
      return { path }
    }

    default:
      throw new Error(`未知命令：${method}`)
  }
}

export async function startCliServer(showWindow?: () => void): Promise<void> {
  showWindowFn = showWindow ?? null
  if (server) return
  ctlToken = randomBytes(32).toString('hex')
  ctlFile = join(store.dataDir, 'ctl.json')

  server = http.createServer((req, res) => {
    const reply = (status: number, body: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'POST' || req.url !== '/rpc') return reply(404, { ok: false, error: 'Not Found' })
    if (!checkAuth(req.headers.authorization)) return reply(401, { ok: false, error: 'Unauthorized' })
    void readBody(req)
      .then(async (raw) => {
        const parsed = JSON.parse(raw || '{}') as { method?: string; params?: Record<string, unknown> }
        if (!parsed.method) return reply(400, { ok: false, error: 'Missing method' })
        const data = await dispatch(parsed.method, parsed.params ?? {})
        reply(200, { ok: true, data })
      })
      .catch((e) => {
        reply(200, { ok: false, error: e instanceof Error ? e.message : String(e) })
      })
  })

  await new Promise<void>((resolve, reject) => {
    server!.once('error', reject)
    server!.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  const info: CtlInfo = { pid: process.pid, port, token: ctlToken, version: app.getVersion() }
  const tmp = ctlFile + '.tmp'
  await fs.writeFile(tmp, JSON.stringify(info, null, 2), { mode: 0o600 })
  await fs.rename(tmp, ctlFile)
}

export function stopCliServer(): void {
  if (server) {
    try {
      server.close()
    } catch {
      /* ignore */
    }
    server = null
  }
  if (ctlFile && existsSync(ctlFile)) {
    try {
      const raw = JSON.parse(readFileSync(ctlFile, 'utf8')) as Partial<CtlInfo>
      if (raw.pid === process.pid) unlinkSync(ctlFile)
    } catch {
      /* ignore */
    }
  }
}
