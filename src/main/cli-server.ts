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
import {
  emptyHost,
  newId,
  type Appearance,
  type HostConfig,
  type HostRoute,
  type LocalSettings,
  type PortForward
} from '../shared/types'
import { store } from './store'
import { markEnv, requireRealName } from './marker'
import { isRealName, normalizeName } from '../shared/real-name'
import * as routes from './routes'
import * as ssh from './ssh'
import * as keys from './keys'
import * as fwd from './forward'
import * as netTools from './net-tools'
import * as sunshine from './sunshine'
import * as moon from './moonlight'
import * as device from './device'
import * as netHelper from './network-helper'
import * as mesh from './mesh-setup'
import * as meshRelay from './mesh-relay'
import * as setupAll from './setup-all'
import * as sharedMesh from './shared-mesh'
import * as peersync from './peersync'
import * as sync from './sync'
import * as integ from './integrations'
import * as updater from './updater'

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
  return store.getFull().hosts.filter((h) => !selfId || h.deviceId !== selfId || !!h.isSharedHost || !!h.sharedGroupId)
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

function resolveKey(target: string): { id: string; name: string; publicKey: string } {
  const q = String(target ?? '').trim()
  const list = store.getFull().keys
  if (!q) {
    if (list.length === 1) return list[0]
    throw new Error(`请指定密钥 ID 或名称（可用：${list.map((k) => `${k.name} [${k.id}]`).join('、') || '无'}）`)
  }
  const ql = q.toLowerCase()
  const exact = list.find((k) => k.id === q || k.name.toLowerCase() === ql)
  if (exact) return exact
  const partial = list.filter((k) => k.name.toLowerCase().includes(ql) || k.id.toLowerCase().includes(ql))
  if (partial.length === 1) return partial[0]
  if (partial.length > 1) throw new Error(`匹配到多个密钥：${partial.map((k) => `${k.name}[${k.id}]`).join('、')}`)
  throw new Error(`找不到密钥「${q}」`)
}

/** --web ask|open|off：终端里出现网页地址时怎么办 */
function webPagesOf(v: unknown): HostConfig['webPages'] {
  if (v === 'ask') return undefined
  if (v === 'open' || v === 'off') return v
  throw new Error('--web 只能是 ask（提示在本机打开）、open（直接打开）或 off（不提示）')
}

function resolveForward(h: HostConfig, target: string): PortForward {
  const q = String(target ?? '').trim()
  const list = h.forwards ?? []
  if (!q) throw new Error(`请指定端口转发 ID 或名称（可用：${list.map((f) => `${f.name} [${f.id}]`).join('、') || '无'}）`)
  const ql = q.toLowerCase()
  const found =
    list.find((f) => f.id === q || f.name.toLowerCase() === ql || String(f.localPort) === q) ??
    list.find((f) => f.name.toLowerCase().includes(ql))
  if (!found) throw new Error(`主机「${h.name}」上找不到端口转发「${q}」`)
  return found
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
      const groupName = new Map((pub.sharedGroups ?? []).map((g) => [g.id, g.name]))
      return pub.hosts
        .filter((h) => !selfId || h.deviceId !== selfId || !!h.isSharedHost || !!h.sharedGroupId)
        .map((h) => ({
          id: h.id,
          name: h.name,
          alias: integ.aliasOf(h),
          host: h.host,
          port: h.port || 22,
          username: h.username,
          os: h.os ?? 'linux',
          isSharedHost: !!(h.isSharedHost || h.sharedGroupId),
          sharedGroupId: h.sharedGroupId,
          sharedGroupName: h.sharedGroupId ? groupName.get(h.sharedGroupId) : undefined,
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
      requireRealName(h.id)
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
        setEnv: await integ.sshMark(h),
        routeLabel: active?.label ?? '直连',
        latency: active?.latency ?? null
      }
    }

    case 'ssh.exec': {
      const h = resolveHost(String(params.target ?? ''))
      const command = String(params.command ?? '').trim()
      if (!command) throw new Error('命令为空')
      requireRealName(h.id)
      const res = await ssh.exec(h.id, command, { timeoutMs: 120000, env: markEnv(h.id) })
      return { host: h.name, ...res }
    }

    case 'desktop.start': {
      const h = resolveHost(String(params.target ?? ''))
      requireRealName(h.id)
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

    case 'shared.list': {
      return {
        groups: store.getPublic().sharedGroups ?? [],
        server: (await device.info()).sharedServer ?? null
      }
    }

    case 'shared.join': {
      return sharedMesh.joinSharedGroup({
        name: typeof params.name === 'string' ? params.name : undefined,
        passphrase: String(params.passphrase ?? '')
      })
    }

    case 'shared.leave': {
      return sharedMesh.leaveSharedGroup(String(params.groupId ?? ''), !!params.removeHosts)
    }

    case 'shared.scan': {
      const cards = await sharedMesh.scanSharedGroups(typeof params.groupId === 'string' ? params.groupId : undefined)
      return { cards }
    }

    case 'shared.applyMeshes': {
      return sharedMesh.applyPendingSharedMeshes()
    }

    case 'shared.serverEnable': {
      return sharedMesh.enableSharedServer({
        groupName: typeof params.groupName === 'string' ? params.groupName : undefined,
        passphrase: String(params.passphrase ?? ''),
        displayName: typeof params.displayName === 'string' ? params.displayName : undefined,
        defaultUsername: typeof params.defaultUsername === 'string' ? params.defaultUsername : undefined,
        sshPort: typeof params.sshPort === 'number' ? params.sshPort : undefined,
        shareDesktop: params.shareDesktop !== false,
        installSunshine: params.installSunshine !== false,
        adminPassphrase: typeof params.adminPassphrase === 'string' && params.adminPassphrase.trim() ? params.adminPassphrase : undefined
      })
    }

    case 'shared.serverAdmin': {
      const pw = typeof params.adminPassphrase === 'string' && params.adminPassphrase.trim() ? params.adminPassphrase : null
      return sharedMesh.setSharedServerAdmin(pw)
    }

    case 'shared.serverDisable': {
      return sharedMesh.disableSharedServer()
    }

    case 'shared.adopt': {
      const target = String(params.target ?? '').trim()
      const username = String(params.username ?? '').trim()
      if (!target) throw new Error('请指定要接入的公用机名称或共享网 IP')
      if (!username) throw new Error('请通过 --user 指定登录用户名')
      const cards = await sharedMesh.scanSharedGroups(typeof params.groupId === 'string' ? params.groupId : undefined)
      const ql = target.toLowerCase()
      const card =
        cards.find((c) => c.name.toLowerCase() === ql || c.sharedIp === target || c.lanIp === target || c.deviceId === target) ??
        cards.find((c) => c.name.toLowerCase().includes(ql) || c.hostname.toLowerCase().includes(ql))
      if (!card) {
        throw new Error(
          cards.length
            ? `未匹配到公用机「${target}」（当前在线：${cards.map((c) => `${c.name}[${c.sharedIp}]`).join('、')}）`
            : '当前未扫描到在线的公用服务器，请确认已加入共享组且公用机在线'
        )
      }
      const keyId = typeof params.key === 'string' && params.key.trim() ? resolveKey(params.key).id : undefined
      return sharedMesh.adoptSharedHost({
        card,
        name: typeof params.name === 'string' && params.name.trim() ? params.name.trim() : undefined,
        username,
        port: typeof params.port === 'number' && Number.isFinite(params.port) ? params.port : undefined,
        keyId,
        deployPassword: typeof params.password === 'string' && params.password ? params.password : undefined
      })
    }

    // ---- 全局设置（100% 覆盖 GUI 设置面板） ----
    case 'settings.get': {
      const pub = store.getPublic()
      return {
        settings: store.getSettings(),
        meshPeers: pub.meshPeers ?? [],
        inDeviceGroup: !!pub.inDeviceGroup,
        passphraseEnabled: !!pub.passphraseEnabled,
        sharedGroups: pub.sharedGroups ?? []
      }
    }

    case 'settings.update': {
      const patch: Partial<LocalSettings> = {}
      if (params.appearance === 'system' || params.appearance === 'light' || params.appearance === 'dark') {
        patch.appearance = params.appearance as Appearance
      }
      if (params.terminalFontSize !== undefined) {
        const sz = Number(params.terminalFontSize)
        if (!Number.isInteger(sz) || sz < 10 || sz > 28) throw new Error('terminalFontSize 需在 10 ~ 28 之间')
        patch.terminalFontSize = sz
      }
      if (typeof params.sshAliasPrefix === 'string') patch.sshAliasPrefix = params.sshAliasPrefix
      if (typeof params.autoSync === 'boolean') patch.autoSync = params.autoSync
      if (typeof params.streamBall === 'boolean') patch.streamBall = params.streamBall
      if (typeof params.moonlightPath === 'string') patch.moonlightPath = params.moonlightPath || undefined
      if (typeof params.memberName === 'string') {
        patch.memberName = normalizeName(params.memberName)
        if (!isRealName(patch.memberName)) throw new Error('真名要填两个或三个汉字')
      }
      if (Object.keys(patch).length) {
        store.updateSettings(patch)
        if (patch.autoSync !== undefined) sync.startAutoSync()
        if (patch.memberName) await integ.refreshSshConfigIfManaged().catch(() => {})
      }
      if (Array.isArray(params.meshPeers)) {
        store.setMeshPeers(params.meshPeers.map(String))
      }
      return {
        settings: store.getSettings(),
        meshPeers: store.getPublic().meshPeers ?? []
      }
    }

    // ---- 主机增删改查 / 指纹 / 唤醒 ----
    case 'host.show': {
      const h = resolveHost(String(params.target ?? ''))
      const pub = store.getPublic().hosts.find((x) => x.id === h.id) ?? h
      return {
        host: pub,
        alias: integ.aliasOf(h),
        activeRoute: routes.activeRoute(h.id),
        routes: routes.lastStatuses(h.id) ?? routes.candidates(h)
      }
    }

    case 'host.add': {
      const name = String(params.name ?? '').trim()
      const hostAddr = String(params.host ?? '').trim()
      const username = String(params.username ?? '').trim()
      if (!name || !hostAddr || !username) throw new Error('用法：请提供 --name、--host、--user')
      const port = params.port !== undefined ? Number(params.port) : 22
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH 端口无效')
      const h = emptyHost()
      h.name = name
      h.host = hostAddr
      h.port = port
      h.username = username
      h.auth = params.auth === 'password' ? 'password' : 'key'
      if (h.auth === 'key') {
        if (typeof params.key === 'string' && params.key.trim()) h.keyId = resolveKey(params.key).id
        else h.keyId = store.getFull().keys[0]?.id
      }
      if (typeof params.password === 'string' && params.password) h.password = params.password
      if (typeof params.dockerCmd === 'string' && params.dockerCmd.trim()) h.dockerCmd = params.dockerCmd.trim()
      if (typeof params.tmux === 'boolean') h.tmux = params.tmux
      if (params.webPages !== undefined) h.webPages = webPagesOf(params.webPages)
      if (typeof params.alias === 'string' && params.alias.trim()) h.alias = params.alias.trim()
      if (typeof params.notes === 'string') h.notes = params.notes
      if (typeof params.mac === 'string' && params.mac.trim()) h.mac = params.mac.trim()
      if (typeof params.sharedGroupId === 'string' && params.sharedGroupId.trim()) {
        h.sharedGroupId = params.sharedGroupId.trim()
        h.isSharedHost = true
      }
      if (typeof params.isSharedHost === 'boolean') h.isSharedHost = params.isSharedHost || undefined
      if (typeof params.moonlightEnabled === 'boolean') h.moonlight.enabled = params.moonlightEnabled
      if (typeof params.sunshineUser === 'string' && params.sunshineUser.trim()) h.sunshine.username = params.sunshineUser.trim()
      if (typeof params.sunshinePassword === 'string' && params.sunshinePassword) h.sunshine.password = params.sunshinePassword
      if (params.sunshinePort !== undefined) h.sunshine.webPort = Number(params.sunshinePort) || 47990
      if (typeof params.jump === 'string' && params.jump.trim()) h.jumpHostId = resolveHost(params.jump).id
      const saved = store.saveHost(h)
      void routes.probe(saved.id, { force: true }).catch(() => {})
      return saved
    }

    case 'host.edit': {
      const orig = resolveHost(String(params.target ?? ''))
      const draft: HostConfig = structuredClone(orig)
      if (typeof params.name === 'string' && params.name.trim()) draft.name = params.name.trim()
      if (typeof params.host === 'string' && params.host.trim()) draft.host = params.host.trim()
      if (params.port !== undefined) {
        const port = Number(params.port)
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH 端口无效')
        draft.port = port
      }
      if (typeof params.username === 'string' && params.username.trim()) draft.username = params.username.trim()
      if (params.auth === 'key' || params.auth === 'password') draft.auth = params.auth
      if (typeof params.key === 'string' && params.key.trim()) {
        draft.keyId = resolveKey(params.key).id
        draft.auth = 'key'
      }
      if (params.password === null) draft.password = null
      else if (typeof params.password === 'string' && params.password) draft.password = params.password
      if (typeof params.dockerCmd === 'string' && params.dockerCmd.trim()) draft.dockerCmd = params.dockerCmd.trim()
      if (typeof params.tmux === 'boolean') draft.tmux = params.tmux
      if (params.webPages !== undefined) draft.webPages = webPagesOf(params.webPages)
      if (typeof params.alias === 'string') draft.alias = params.alias.trim() || undefined
      if (typeof params.notes === 'string') draft.notes = params.notes
      if (typeof params.mac === 'string') draft.mac = params.mac.trim() || undefined
      if (typeof params.autoRoutes === 'boolean') draft.autoRoutes = params.autoRoutes
      if (typeof params.autoDiscover === 'boolean') draft.autoDiscover = params.autoDiscover
      if (params.sharedGroupId === null || params.sharedGroupId === 'none' || params.sharedGroupId === '') {
        delete draft.sharedGroupId
      } else if (typeof params.sharedGroupId === 'string') {
        draft.sharedGroupId = params.sharedGroupId.trim()
        draft.isSharedHost = true
      }
      if (typeof params.isSharedHost === 'boolean') draft.isSharedHost = params.isSharedHost || undefined
      if (typeof params.isAdmin === 'boolean') draft.isAdmin = params.isAdmin || undefined
      if (typeof params.moonlightEnabled === 'boolean') draft.moonlight.enabled = params.moonlightEnabled
      if (typeof params.moonlightApp === 'string' && params.moonlightApp.trim()) draft.moonlight.app = params.moonlightApp.trim()
      if (typeof params.resolution === 'string') draft.moonlight.resolution = params.resolution
      if (params.fps !== undefined) draft.moonlight.fps = Number(params.fps) || 60
      if (params.bitrate !== undefined) draft.moonlight.bitrate = Number(params.bitrate) || 0
      if (params.displayMode === '' || params.displayMode === 'borderless' || params.displayMode === 'fullscreen' || params.displayMode === 'windowed') {
        draft.moonlight.displayMode = params.displayMode
      }
      if (typeof params.sunshineUser === 'string') draft.sunshine.username = params.sunshineUser.trim()
      if (params.sunshinePassword === null) draft.sunshine.password = null
      else if (typeof params.sunshinePassword === 'string' && params.sunshinePassword) draft.sunshine.password = params.sunshinePassword
      if (params.sunshinePort !== undefined) draft.sunshine.webPort = Number(params.sunshinePort) || 47990
      if (params.jump === null || params.jump === 'none' || params.jump === '') delete draft.jumpHostId
      else if (typeof params.jump === 'string' && params.jump.trim()) draft.jumpHostId = resolveHost(params.jump).id
      const saved = store.saveHost(draft)
      ssh.dropShared(saved.id)
      return saved
    }

    case 'host.delete': {
      const h = resolveHost(String(params.target ?? ''))
      ssh.dropShared(h.id)
      fwd.stopAllForHost(h.id)
      store.deleteHost(h.id)
      return { deleted: h.name, id: h.id }
    }

    case 'host.resetKey': {
      const h = resolveHost(String(params.target ?? ''))
      store.setHostKey(h.id, undefined, undefined)
      ssh.dropShared(h.id)
      return { host: h.name, message: `已清除「${h.name}」的已保存主机指纹` }
    }

    case 'host.wake': {
      const h = resolveHost(String(params.target ?? ''))
      const message = await netTools.wake(h.id)
      return { host: h.name, message }
    }

    // ---- SSH 密钥管理 ----
    case 'keys.list':
      return store.getPublic().keys

    case 'keys.generate': {
      const name = String(params.name ?? '').trim() || 'LabRemote 密钥'
      return keys.generateKey(name)
    }

    case 'keys.importFile': {
      const filePath = String(params.path ?? '').trim()
      if (!filePath) throw new Error('请指定私钥文件路径')
      const passphrase = typeof params.passphrase === 'string' && params.passphrase ? params.passphrase : undefined
      return keys.importKeyFile(filePath, passphrase)
    }

    case 'keys.deploy': {
      const h = resolveHost(String(params.target ?? ''))
      const key = resolveKey(String(params.key ?? h.keyId ?? ''))
      const password = String(params.password ?? '')
      if (!password) throw new Error('请通过 --password 提供一次性登录密码用于写入 authorized_keys')
      await ssh.deployPublicKey(h.id, key.publicKey, password)
      return { host: h.name, key: key.name, message: `已把公钥「${key.name}」部署到 ${h.username}@${h.host}` }
    }

    case 'keys.delete': {
      const key = resolveKey(String(params.key ?? ''))
      store.deleteKey(key.id)
      return { deleted: key.name, id: key.id }
    }

    // ---- 本机被控与邀请码 ----
    case 'device.share':
      return device.share({
        name: typeof params.name === 'string' ? params.name : undefined,
        sunshineUser: typeof params.sunshineUser === 'string' ? params.sunshineUser : undefined,
        sunshinePassword: typeof params.sunshinePassword === 'string' ? params.sunshinePassword : undefined
      })

    case 'device.unshare':
      return device.unshare()

    case 'device.authorizeKey':
      return device.authorizeKey()

    case 'device.enableSsh':
      return { message: await device.enableSsh() }

    case 'device.createInvite':
      return sync.createInvite()

    case 'device.joinInvite': {
      const code = String(params.code ?? '').trim()
      const pin = String(params.pin ?? '').trim()
      if (!code || !pin) throw new Error('请提供邀请码与 8 位配对码')
      return sync.joinWithCode(code, pin)
    }

    // ---- 端口转发管理 ----
    case 'forward.list': {
      const h = resolveHost(String(params.target ?? ''))
      const active = fwd.listActive().filter((a) => a.hostId === h.id)
      const activeIds = new Set(active.map((a) => a.forwardId))
      return {
        host: h.name,
        forwards: h.forwards.map((f) => ({ ...f, active: activeIds.has(f.id) }))
      }
    }

    case 'forward.add': {
      const h = resolveHost(String(params.target ?? ''))
      const localPort = Number(params.localPort)
      const remotePort = Number(params.remotePort)
      if (!Number.isInteger(localPort) || localPort < 0 || localPort > 65535) throw new Error('本地端口无效')
      if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) throw new Error('远端端口无效')
      const item: PortForward = {
        id: newId(),
        name: String(params.name ?? '').trim() || `端口 ${remotePort}`,
        localPort,
        remoteHost: String(params.remoteHost ?? '127.0.0.1').trim() || '127.0.0.1',
        remotePort,
        scheme: params.scheme === 'https' || params.scheme === 'none' ? params.scheme : 'http',
        autoStart: !!params.autoStart
      }
      store.patchHost(h.id, { forwards: [...h.forwards, item] })
      return item
    }

    case 'forward.remove': {
      const h = resolveHost(String(params.target ?? ''))
      const item = resolveForward(h, String(params.forward ?? ''))
      fwd.stopForward(h.id, item.id)
      store.patchHost(h.id, { forwards: h.forwards.filter((f) => f.id !== item.id) })
      return { host: h.name, removed: item.name }
    }

    case 'forward.start': {
      const h = resolveHost(String(params.target ?? ''))
      const item = resolveForward(h, String(params.forward ?? ''))
      return fwd.startById(h.id, item.id)
    }

    case 'forward.stop': {
      const h = resolveHost(String(params.target ?? ''))
      const item = resolveForward(h, String(params.forward ?? ''))
      fwd.stopForward(h.id, item.id)
      return { host: h.name, stopped: item.name }
    }

    // ---- 同步目录 / 导入导出 ----
    case 'sync.status': {
      const st = store.getSettings()
      const pub = store.getPublic()
      return {
        syncDir: st.syncDir ?? null,
        autoSync: st.autoSync,
        hasSyncPassword: st.hasSyncPassword,
        lastSyncAt: st.lastSyncAt ?? null,
        lastSyncMessage: st.lastSyncMessage ?? null,
        peerSyncAt: st.peerSyncAt ?? null,
        peerSyncMessage: st.peerSyncMessage ?? null,
        inDeviceGroup: !!pub.inDeviceGroup,
        passphraseEnabled: !!pub.passphraseEnabled
      }
    }

    case 'sync.setup': {
      const dir = String(params.dir ?? '').trim()
      const password = String(params.password ?? '')
      if (!dir || !password) throw new Error('请提供同步目录路径与加密密码')
      return { message: await sync.setupSync(dir, password) }
    }

    case 'sync.disable': {
      sync.disableSync()
      return { message: '已关闭目录同步' }
    }

    case 'sync.export': {
      const password = String(params.password ?? '')
      if (!password) throw new Error('请提供导出加密密码')
      if (typeof params.out === 'string' && params.out.trim()) {
        await sync.exportToFile(params.out.trim(), password)
        return { path: params.out.trim(), message: `已导出加密配置到 ${params.out.trim()}` }
      }
      return { text: await sync.exportToText(password) }
    }

    case 'sync.import': {
      const source = String(params.source ?? '').trim()
      const password = String(params.password ?? '')
      if (!source || !password) throw new Error('请提供配置码或文件路径及解密密码')
      const res = existsSync(source)
        ? await sync.importFrom({ kind: 'file', path: source }, password, false)
        : await sync.importFrom({ kind: 'text', text: source }, password, false)
      return res
    }

    case 'backup.list':
      return { backups: store.listBackups() }

    case 'backup.restore': {
      const file = String(params.file ?? '').trim()
      if (!file) throw new Error('请提供要恢复的备份文件名')
      const hosts = Array.isArray(params.hosts) ? params.hosts.map(String) : undefined
      return store.mergeFromBackup(file, hosts)
    }

    // ---- 全局快捷命令 ----
    case 'snippets.list':
      return store.getPublic().globalSnippets

    case 'snippets.add': {
      const name = String(params.name ?? '').trim()
      const command = String(params.command ?? '').trim()
      if (!name || !command) throw new Error('请提供快捷命令名称和命令内容')
      const item = { id: newId(), name, command }
      store.setGlobalSnippets([...store.getFull().globalSnippets, item])
      return item
    }

    case 'snippets.remove': {
      const q = String(params.target ?? '').trim().toLowerCase()
      const list = store.getFull().globalSnippets
      const hit = list.find((s) => s.id.toLowerCase() === q || s.name.toLowerCase() === q)
      if (!hit) throw new Error(`找不到全局快捷命令「${params.target}」`)
      store.setGlobalSnippets(list.filter((s) => s.id !== hit.id))
      return { removed: hit.name }
    }

    // ---- 远端 Sunshine 快捷管理 ----
    case 'sunshine.restart': {
      const h = resolveHost(String(params.target ?? ''))
      const message = await moon.restartSunshine(h.id)
      return { host: h.name, message }
    }

    case 'sunshine.apps': {
      const h = resolveHost(String(params.target ?? ''))
      const apps = await sunshine.listSunshineApps(h.id)
      return { host: h.name, apps }
    }

    // ---- 自动更新 ----
    case 'updater.state':
      return updater.getUpdateState()

    case 'updater.check':
      return updater.checkForUpdates({ silent: false })

    case 'updater.install':
      return updater.downloadAndInstall()

    case 'updater.cancel':
      updater.cancelUpdate()
      return { ok: true }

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
