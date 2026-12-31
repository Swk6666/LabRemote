// 跨网连接与代理 TUN 兼容助手：
// 1. Tailscale 状态检测（本机是否在线、对端在线/离线与直连/中转信息）、一键启动、Linux 代理配置
// 2. 代理 TUN 模式兼容检测与 Clash Verge Rev 一键安全配置（备份、保留用户原有置顶规则、校验回滚）
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostOS, LocalEasyTierStatus, LocalProxyTunStatus, LocalTailscaleStatus, SharedMeshStatus, TailscalePeerInfo } from '../shared/types'
import { tcpProbe } from './tcp'

/** EasyTier 国内公共中继 IP：在系统路由表层绕过代理 TUN，避免中转链路多绕一层。
 * 注意：不要把 STUN 服务器 IP 放进 route-exclude-address，否则 STUN 走物理网卡测出端口 A、
 * 而发给对端公网 IP 的打洞包经 TUN 映射成端口 B（A ≠ B）会直接破坏 P2P 打洞；
 * 应让 STUN 与打洞包走同一条 TUN DIRECT 路径，并配合 endpoint-independent-nat: true 保持端口一致。 */
export const EASYTIER_EXCLUDE_CIDRS = [
  '47.103.35.100/32',
  '183.230.36.171/32',
  '101.251.179.30/32',
  '47.97.161.109/32'
] as const

/** 旧版曾错误排除的国内 STUN IP：会导致 EasyTier STUN 与打洞包走不同出口而端口不一致，修复时主动清理 */
export const DEPRECATED_STUN_EXCLUDE_CIDRS = ['111.206.174.3/32', '106.13.248.6/32'] as const

/** 代理 TUN 模式必须排除的网段：私网段 + Tailscale + 教育网 IPv6 + EasyTier 引导节点 */
export const REQUIRED_EXCLUDE_CIDRS = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  'fd7a:115c:a1e0::/48',
  '2001:da8::/32',
  ...EASYTIER_EXCLUDE_CIDRS
] as const

/**
 * Clash Verge fake-ip 白名单（返回真实 IP，不分配 198.18.x.x 假 IP）：
 * 防止切换配置或重启 Clash 后 ToDesk、Tailscale、EasyTier、STUN、国内 Linux 镜像源卡死在过期假 IP 上。
 */
export const REQUIRED_FAKE_IP_FILTERS = [
  '*.lan',
  '*.local',
  '+.ts.net',
  '+.todesk.com',
  '+.easytier.cn',
  '+.easytier.top',
  'stun.*',
  '+.stun.*.*',
  'cn.archive.ubuntu.com',
  'mirrors.tuna.tsinghua.edu.cn',
  'mirrors.ustc.edu.cn',
  'mirrors.aliyun.com',
  'mirrors.cloud.tencent.com',
  'mirrors.163.com',
  'mirrors.huaweicloud.com',
  'mirrors.bfsu.edu.cn'
] as const

const SCRIPT_BEGIN = '// >>> LabRemote (Tailscale UDP 直连，保留上方所有自定义规则优先级) >>>'
const SCRIPT_END = '// <<< LabRemote <<<'

export function currentOs(): HostOS {
  return process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'
}

export function tailscaleUdpRules(os: HostOS): string[] {
  const portRules = [
    'DST-PORT,11010,DIRECT',
    'SRC-PORT,11010,DIRECT',
    'AND,((NETWORK,udp),(DST-PORT,3478)),DIRECT',
    'AND,((NETWORK,udp),(SRC-PORT,41641)),DIRECT',
    'AND,((NETWORK,udp),(DST-PORT,41641)),DIRECT'
  ]
  const domesticDirectRules = [
    'DOMAIN-SUFFIX,todesk.com,DIRECT',
    'DOMAIN,cn.archive.ubuntu.com,DIRECT',
    'DOMAIN,mirrors.aliyun.com,DIRECT',
    'DOMAIN,mirrors.cloud.tencent.com,DIRECT',
    'DOMAIN,mirrors.163.com,DIRECT',
    'DOMAIN,mirrors.huaweicloud.com,DIRECT',
    'DOMAIN-SUFFIX,cn,DIRECT'
  ]
  if (os === 'macos') {
    return [
      'PROCESS-NAME,easytier-core,DIRECT',
      ...portRules,
      'AND,((PROCESS-NAME,io.tailscale.ipn.macsys.network-extension),(NETWORK,udp)),DIRECT',
      'AND,((PROCESS-NAME,Tailscale),(NETWORK,udp)),DIRECT',
      ...domesticDirectRules
    ]
  }
  if (os === 'windows') {
    return [
      'PROCESS-NAME,easytier-core.exe,DIRECT',
      ...portRules,
      'AND,((PROCESS-NAME,tailscaled.exe),(NETWORK,udp)),DIRECT',
      'AND,((PROCESS-NAME,tailscale-ipn.exe),(NETWORK,udp)),DIRECT',
      ...domesticDirectRules
    ]
  }
  return ['PROCESS-NAME,easytier-core,DIRECT', ...portRules, 'AND,((PROCESS-NAME,tailscaled),(NETWORK,udp)),DIRECT', ...domesticDirectRules]
}

export function clashTunSnippet(os: HostOS = currentOs()): string {
  const cidrs = REQUIRED_EXCLUDE_CIDRS.map((c) => `    - ${c}`).join('\n')
  const fips = REQUIRED_FAKE_IP_FILTERS.map((f) => `    - "${f}"`).join('\n')
  const rules = tailscaleUdpRules(os).map((r) => `  - ${r}`).join('\n')
  return `# 1. 保持 TUN 常开，开启 Full-Cone (EIN) 打洞并排除内网与跨网虚拟网段（strict-route: false）
tun:
  enable: true
  strict-route: false
  endpoint-independent-nat: true
  route-exclude-address:
${cidrs}

# 2. fake-ip 过滤（避免远程软件与国内镜像源卡在旧假 IP 上）
dns:
  fake-ip-filter:
${fips}

# 3. 跨网直连、远程软件与国内镜像直连（放在普通分流规则之前，用户自定义置顶规则之后）
rules:
${rules}`
}

function run(cmd: string, args: string[], timeoutMs = 10000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const raw: unknown = err ? (err as { code?: unknown }).code : 0
      const code = typeof raw === 'number' ? raw : raw === 'ENOENT' ? 127 : err ? 1 : 0
      resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' })
    })
  })
}

async function which(name: string): Promise<string | null> {
  const r = await run(process.platform === 'win32' ? 'where' : 'which', [name], 4000)
  if (r.code !== 0) return null
  return r.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null
}

// ---------- Tailscale ----------

export async function findTailscaleCli(): Promise<string | null> {
  const candidates: string[] = []
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale')
  } else if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    candidates.push(join(pf, 'Tailscale', 'tailscale.exe'), join(pf86, 'Tailscale', 'tailscale.exe'))
  } else {
    candidates.push('/usr/bin/tailscale', '/usr/local/bin/tailscale')
  }
  for (const c of candidates) if (existsSync(c)) return c
  return which('tailscale')
}

export function tailscaleDownloadUrl(): string {
  return 'https://tailscale.com/download'
}

// ---------- EasyTier ----------

export async function findEasyTierCli(): Promise<string | null> {
  const home = homedir()
  const candidates: string[] = []
  if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files'
    const local = process.env['LOCALAPPDATA'] ?? join(home, 'AppData', 'Local')
    candidates.push(
      join(home, '.local', 'easytier', 'easytier-cli.exe'),
      join(pf, 'EasyTier', 'easytier-cli.exe'),
      join(local, 'EasyTier', 'easytier-cli.exe')
    )
  } else {
    candidates.push(join(home, '.local', 'easytier', 'easytier-cli'), '/usr/local/bin/easytier-cli', '/usr/bin/easytier-cli', '/opt/homebrew/bin/easytier-cli')
  }
  for (const c of candidates) if (existsSync(c)) return c
  return which('easytier-cli')
}

function splitEasyTierSections(text: string): Map<string, string> {
  const sections = new Map<string, string>()
  const headerRe = /^==\s+(\S+)\s+\([^)]+\)\s+==\s*$/gm
  const matches = [...text.matchAll(headerRe)]
  if (!matches.length) {
    sections.set('default', text)
    return sections
  }
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]
    const name = m[1]
    const start = (m.index ?? 0) + m[0].length
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? text.length) : text.length
    sections.set(name, text.slice(start, end))
  }
  return sections
}

function parseSingleNodeAndPeer(nodeOut: string, peerOut: string): {
  running: boolean
  ip?: string
  hostname?: string
  peers: NonNullable<LocalEasyTierStatus['peers']>
} {
  const ip = /\|\s*Virtual IP\s*\|\s*(\d+\.\d+\.\d+\.\d+)/i.exec(nodeOut)?.[1]
  const hostname = /\|\s*Hostname\s*\|\s*([^\s|]+)/i.exec(nodeOut)?.[1]
  const peers: NonNullable<LocalEasyTierStatus['peers']> = []
  for (const line of peerOut.split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue
    const cols = line
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim())
    if (cols.length < 4) continue
    const ipv4 = /^(\d+\.\d+\.\d+\.\d+)/.exec(cols[0])?.[1]
    if (!ipv4 || cols[2].toLowerCase() === 'local') continue
    const lat = Number.parseFloat(cols[3])
    peers.push({
      ipv4,
      hostname: cols[1],
      cost: cols[2],
      latencyMs: Number.isFinite(lat) ? Math.round(lat * 10) / 10 : undefined
    })
  }
  return { running: !!ip, ip, hostname, peers }
}

/** 纯解析函数：解析 `easytier-cli node`、`peer` 与可选 `node config` 的单实例 / 多实例输出 */
export function parseEasyTierOutputs(nodeOut: string, peerOut: string, configOut = ''): Omit<LocalEasyTierStatus, 'installed'> {
  const nodeSecs = splitEasyTierSections(nodeOut)
  const peerSecs = splitEasyTierSections(peerOut)
  const configSecs = configOut ? splitEasyTierSections(configOut) : new Map<string, string>()
  const names = new Set([...nodeSecs.keys(), ...peerSecs.keys()])

  let personal: (ReturnType<typeof parseSingleNodeAndPeer> & { networkName?: string }) | null = null
  const sharedMeshes: SharedMeshStatus[] = []
  const peerByIp = new Map<string, NonNullable<LocalEasyTierStatus['peers']>[number]>()

  for (const name of names) {
    const parsed = parseSingleNodeAndPeer(nodeSecs.get(name) ?? '', peerSecs.get(name) ?? '')
    const cfgText = configSecs.get(name) ?? (names.size === 1 ? configSecs.get('default') : undefined) ?? ''
    const cfgInst = /^\s*instance_name\s*=\s*"([^"]+)"/m.exec(cfgText)?.[1]
    const cfgNet = /^\s*network_name\s*=\s*"([^"]+)"/m.exec(cfgText)?.[1]
    const effectiveName = name === 'default' && cfgInst ? cfgInst : name
    for (const p of parsed.peers) {
      const prev = peerByIp.get(p.ipv4)
      if (!prev || (p.latencyMs !== undefined && (prev.latencyMs === undefined || p.latencyMs < prev.latencyMs))) {
        peerByIp.set(p.ipv4, p)
      }
    }
    if (effectiveName.startsWith('shared-')) {
      sharedMeshes.push({
        groupId: effectiveName.slice('shared-'.length),
        instanceName: effectiveName,
        running: parsed.running,
        ip: parsed.ip,
        hostname: parsed.hostname,
        networkName: cfgNet,
        peers: parsed.peers.length ? parsed.peers : undefined
      })
    } else if (!personal || effectiveName === 'personal') {
      personal = { ...parsed, networkName: cfgNet }
    }
  }

  const allPeers = [...peerByIp.values()]
  const running = !!(personal?.running || sharedMeshes.some((m) => m.running))
  return {
    running,
    ip: personal?.ip,
    hostname: personal?.hostname,
    networkName: personal?.networkName,
    peers: allPeers.length ? allPeers : undefined,
    sharedMeshes: sharedMeshes.length ? sharedMeshes : undefined
  }
}

/** 仅读取「个人设备组」实例（personal 或旧单实例）的虚拟 IP 与对端列表，严格隔离共享网络 */
export async function getPersonalEasyTierPeers(force = false): Promise<{ ip?: string; peers: NonNullable<LocalEasyTierStatus['peers']> }> {
  const cli = await findEasyTierCli()
  if (!cli) return { peers: [] }
  const status = await getEasyTierStatus(force).catch(() => null)
  if (!status?.running || !status.ip) return { peers: [] }
  if (!status.sharedMeshes?.length) return { ip: status.ip, peers: status.peers ?? [] }
  const [n, pRes] = await Promise.all([run(cli, ['-n', 'personal', 'node'], 3000), run(cli, ['-n', 'personal', 'peer'], 3000)])
  if (n.code !== 0) return { ip: status.ip, peers: [] }
  const parsed = parseSingleNodeAndPeer(n.stdout, pRes.code === 0 ? pRes.stdout : '')
  return { ip: parsed.ip, peers: parsed.peers }
}

let etCache: { at: number; status: LocalEasyTierStatus } | null = null
let etInFlight: Promise<LocalEasyTierStatus> | null = null
const ET_CACHE_MS = 3000

export function clearEasyTierCache(): void {
  etCache = null
}

export async function getEasyTierStatus(force = false): Promise<LocalEasyTierStatus> {
  if (!force && etCache && Date.now() - etCache.at < ET_CACHE_MS) return etCache.status
  if (!force && etInFlight) return etInFlight
  const p = (async (): Promise<LocalEasyTierStatus> => {
    const cli = await findEasyTierCli()
    if (!cli) {
      const status: LocalEasyTierStatus = { installed: false, running: false }
      etCache = { at: Date.now(), status }
      return status
    }
    const [n, pRes, cfgRes] = await Promise.all([
      run(cli, ['node'], 3000),
      run(cli, ['peer'], 3000),
      run(cli, ['node', 'config'], 3000)
    ])
    const parsed =
      n.code === 0 ? parseEasyTierOutputs(n.stdout, pRes.code === 0 ? pRes.stdout : '', cfgRes.code === 0 ? cfgRes.stdout : '') : { running: false }
    const status: LocalEasyTierStatus = { installed: true, ...parsed }
    etCache = { at: Date.now(), status }
    return status
  })()
  etInFlight = p
  try {
    return await p
  } finally {
    if (etInFlight === p) etInFlight = null
  }
}

interface TailscaleSnapshot {
  at: number
  status: LocalTailscaleStatus
  peers: Map<string, TailscalePeerInfo>
}

interface RawTailscaleJson {
  BackendState?: string
  AuthURL?: string
  TailscaleIPs?: string[]
  Health?: string[]
  CurrentTailnet?: { Name?: string }
  Self?: { Online?: boolean; TailscaleIPs?: string[] }
  Peer?: Record<
    string,
    {
      TailscaleIPs?: string[]
      Online?: boolean
      LastSeen?: string
      CurAddr?: string
      Relay?: string
    }
  >
}

let tsCache: TailscaleSnapshot | null = null
let tsInFlight: Promise<TailscaleSnapshot> | null = null
const TS_CACHE_MS = 5000

export function clearTailscaleCache(): void {
  tsCache = null
}

function readTailscaledProxyConfigured(): boolean {
  if (process.platform !== 'linux') return false
  try {
    const text = readFileSync('/etc/systemd/system/tailscaled.service.d/proxy.conf', 'utf8')
    return /HTTPS_PROXY\s*=/i.test(text)
  } catch {
    return false
  }
}

/** 探测本机可用的本地 HTTP 代理（Clash Verge mixed-port 或环境变量），用于 Linux 下给 tailscaled 配代理 */
export async function detectLocalProxyUrl(): Promise<string | undefined> {
  const ports: number[] = []
  for (const envName of ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY']) {
    const val = process.env[envName]?.trim()
    const m = /^https?:\/\/(?:127\.0\.0\.1|localhost):(\d{2,5})\/?$/i.exec(val ?? '')
    if (m) ports.push(Number(m[1]))
  }
  const cvDir = findClashVergeDir()
  if (cvDir) {
    for (const file of ['clash-verge.yaml', 'config.yaml']) {
      try {
        const text = readFileSync(join(cvDir, file), 'utf8')
        const m = /^mixed-port:\s*(\d{2,5})\s*$/m.exec(text) ?? /^port:\s*(\d{2,5})\s*$/m.exec(text)
        if (m) ports.push(Number(m[1]))
      } catch {
        /* ignore */
      }
    }
  }
  ports.push(7897, 7890)
  for (const port of [...new Set(ports)]) {
    if (port > 0 && port < 65536 && (await tcpProbe('127.0.0.1', port, 400)) !== null) {
      return `http://127.0.0.1:${port}/`
    }
  }
  return undefined
}

/** 纯解析函数（方便单元测试） */
export function parseTailscaleJson(raw: RawTailscaleJson): { status: LocalTailscaleStatus; peers: Map<string, TailscalePeerInfo> } {
  const peers = new Map<string, TailscalePeerInfo>()
  for (const p of Object.values(raw.Peer ?? {})) {
    const online = !!p.Online
    const lastSeenAt = !online && p.LastSeen && !p.LastSeen.startsWith('0001-') ? Date.parse(p.LastSeen) : undefined
    const info: TailscalePeerInfo = {
      online,
      lastSeenAt: lastSeenAt && Number.isFinite(lastSeenAt) ? lastSeenAt : undefined,
      connection: p.CurAddr ? 'direct' : p.Relay ? 'relay' : undefined,
      relay: p.Relay || undefined
    }
    for (const ip of p.TailscaleIPs ?? []) peers.set(ip.toLowerCase(), info)
  }

  const ips = raw.TailscaleIPs ?? raw.Self?.TailscaleIPs ?? []
  const ipv4 = ips.find((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x)) ?? ips[0]
  const health = (raw.Health ?? []).filter(Boolean)
  const backend = raw.BackendState ?? ''

  let state: LocalTailscaleStatus['state'] = 'unavailable'
  let hint: string | undefined
  if (backend === 'Running') {
    if (raw.Self?.Online === false && health.length) {
      state = 'starting'
      hint = health[0]
    } else {
      state = 'running'
    }
  } else if (backend === 'Stopped') {
    state = 'stopped'
  } else if (backend === 'NeedsLogin' || backend === 'NoState' || backend === 'NeedsMachineAuth') {
    state = 'needsLogin'
    hint = backend === 'NeedsMachineAuth' ? '需要在 Tailscale 管理后台批准这台设备' : undefined
  } else if (backend === 'Starting') {
    state = 'starting'
    hint = health[0]
  } else {
    state = 'unavailable'
    hint = health[0]
  }

  return {
    status: {
      installed: true,
      state,
      ip: ipv4,
      tailnet: raw.CurrentTailnet?.Name || undefined,
      authUrl: raw.AuthURL || undefined,
      hint
    },
    peers
  }
}

async function fetchTailscaleSnapshot(force = false): Promise<TailscaleSnapshot> {
  if (!force && tsCache && Date.now() - tsCache.at < TS_CACHE_MS) return tsCache
  if (!force && tsInFlight) return tsInFlight
  const p = (async (): Promise<TailscaleSnapshot> => {
    const cli = await findTailscaleCli()
    const hasProxyConfig = readTailscaledProxyConfigured()
    if (!cli) {
      const snap: TailscaleSnapshot = {
        at: Date.now(),
        status: { installed: false, state: 'unavailable' },
        peers: new Map()
      }
      tsCache = snap
      return snap
    }
    const r = await run(cli, ['status', '--json'], 4000)
    const localProxyUrl = process.platform === 'linux' ? await detectLocalProxyUrl() : undefined
    if (r.code === 0 && r.stdout.trim().startsWith('{')) {
      try {
        const parsed = parseTailscaleJson(JSON.parse(r.stdout) as RawTailscaleJson)
        parsed.status.localProxyUrl = localProxyUrl
        parsed.status.hasProxyConfig = hasProxyConfig
        const snap: TailscaleSnapshot = { at: Date.now(), ...parsed }
        tsCache = snap
        return snap
      } catch {
        /* fallback below */
      }
    }
    const errText = `${r.stderr}\n${r.stdout}`.trim()
    const daemonDown = /failed to connect|tailscaled|not running|stopped/i.test(errText)
    const snap: TailscaleSnapshot = {
      at: Date.now(),
      status: {
        installed: true,
        state: daemonDown ? 'stopped' : 'unavailable',
        localProxyUrl,
        hasProxyConfig,
        hint: daemonDown ? 'Tailscale 后台服务没有运行' : errText.split(/\r?\n/)[0] || undefined
      },
      peers: new Map()
    }
    tsCache = snap
    return snap
  })()
  tsInFlight = p
  try {
    return await p
  } finally {
    if (tsInFlight === p) tsInFlight = null
  }
}

export async function getTailscaleStatus(force = false): Promise<LocalTailscaleStatus> {
  return (await fetchTailscaleSnapshot(force)).status
}

export async function getTailscaleOverviewFor(peerIp: string): Promise<{
  localState: LocalTailscaleStatus['state']
  localInstalled: boolean
  peer?: TailscalePeerInfo
}> {
  const snap = await fetchTailscaleSnapshot(false)
  return {
    localState: snap.status.state,
    localInstalled: snap.status.installed,
    peer: snap.peers.get(peerIp.trim().toLowerCase())
  }
}

export async function startTailscale(): Promise<{ status: LocalTailscaleStatus; message: string; authUrl?: string }> {
  const cli = await findTailscaleCli()
  if (!cli) throw new Error('这台电脑还没有安装 Tailscale，请先安装并登录账号')
  clearTailscaleCache()

  if (process.platform === 'darwin') {
    const check = await run(cli, ['status', '--json'], 3000)
    if (check.code !== 0 && existsSync('/Applications/Tailscale.app')) {
      await run('open', ['-g', '-a', 'Tailscale'], 5000)
      await new Promise((r) => setTimeout(r, 2000))
    }
    const r = await run(cli, ['up', '--timeout=12s'], 15000)
    const url = /https:\/\/login\.tailscale\.com\/\S+/.exec(`${r.stdout}\n${r.stderr}`)?.[0]
    const status = await getTailscaleStatus(true)
    if (url || status.authUrl) {
      return { status, authUrl: url ?? status.authUrl, message: '需要在浏览器里登录 Tailscale 账号' }
    }
    if (status.state === 'running') return { status, message: `Tailscale 已启动${status.ip ? `（${status.ip}）` : ''}` }
    if (r.code !== 0) throw new Error(`启动 Tailscale 失败：${(r.stderr || r.stdout).trim().slice(-240) || '请点击菜单栏 Tailscale 图标手动连接'}`)
    return { status, message: '已发送启动指令，请稍候几秒' }
  }

  if (process.platform === 'win32') {
    const r = await run(cli, ['up', '--timeout=12s'], 15000)
    const url = /https:\/\/login\.tailscale\.com\/\S+/.exec(`${r.stdout}\n${r.stderr}`)?.[0]
    const status = await getTailscaleStatus(true)
    if (url || status.authUrl) {
      return { status, authUrl: url ?? status.authUrl, message: '需要在浏览器里登录 Tailscale 账号' }
    }
    if (status.state === 'running') return { status, message: `Tailscale 已启动${status.ip ? `（${status.ip}）` : ''}` }
    if (r.code !== 0) throw new Error(`启动 Tailscale 失败：${(r.stderr || r.stdout).trim().slice(-240) || '请在系统托盘打开 Tailscale 手动连接'}`)
    return { status, message: 'Tailscale 已启动' }
  }

  // Linux：先直接试（配了 operator 的机器不用输密码），权限不够或服务没开时用 pkexec
  let r = await run(cli, ['up', '--timeout=12s'], 15000)
  const out = `${r.stdout}\n${r.stderr}`
  if (r.code !== 0 && /access denied|must be root|failed to connect|tailscaled/i.test(out)) {
    const script = `systemctl enable --now tailscaled && tailscale up --timeout=12s`
    r = await run('pkexec', ['sh', '-c', script], 30000)
  }
  const combined = `${r.stdout}\n${r.stderr}`
  const url = /https:\/\/login\.tailscale\.com\/\S+/.exec(combined)?.[0]
  const status = await getTailscaleStatus(true)
  if (url || status.authUrl) {
    return { status, authUrl: url ?? status.authUrl, message: '需要在浏览器里登录 Tailscale 账号' }
  }
  if (status.state === 'running') return { status, message: `Tailscale 已启动${status.ip ? `（${status.ip}）` : ''}` }
  if (r.code === 126 || r.code === 127) throw new Error('已取消系统授权，或未安装 pkexec。可以在终端里执行：sudo tailscale up')
  if (/timeout|deadline|timed out/i.test(combined) || status.state === 'starting') {
    const hint = status.localProxyUrl && !status.hasProxyConfig
      ? `连接 Tailscale 控制服务器超时（校园网可能无法直连）。检测到本机代理 ${status.localProxyUrl}，请点「为 Tailscale 配置代理」`
      : '连接 Tailscale 控制服务器超时，请检查外网连通性或代理设置'
    throw new Error(hint)
  }
  throw new Error(`启动 Tailscale 失败：${combined.trim().slice(-240) || '未知错误'}`)
}

/** Linux：为 tailscaled systemd 服务写入本地 HTTP 代理并重启（解决校园网直连 controlplane 超时） */
export async function configureTailscaleProxy(): Promise<{ status: LocalTailscaleStatus; message: string }> {
  if (process.platform !== 'linux') throw new Error('该功能仅适用于 Linux（systemd）')
  const proxy = await detectLocalProxyUrl()
  if (!proxy || !/^http:\/\/127\.0\.0\.1:\d{2,5}\/?$/.test(proxy)) {
    throw new Error('没有检测到正在运行的本地 HTTP 代理（如 Clash Verge 7897 端口），请先启动代理软件')
  }
  const script = `set -e
mkdir -p /etc/systemd/system/tailscaled.service.d
cat > /etc/systemd/system/tailscaled.service.d/proxy.conf <<'EOF'
[Service]
Environment="HTTPS_PROXY=${proxy}"
Environment="HTTP_PROXY=${proxy}"
EOF
systemctl daemon-reload
systemctl enable --now tailscaled
systemctl restart tailscaled
tailscale up --timeout=15s || true
`
  const r = await run('pkexec', ['sh', '-c', script], 45000)
  if (r.code === 126 || r.code === 127) throw new Error('已取消系统授权，或未安装 pkexec')
  if (r.code !== 0) throw new Error(`配置失败：${(r.stderr || r.stdout).trim().slice(-300)}`)
  clearTailscaleCache()
  const status = await getTailscaleStatus(true)
  return {
    status,
    message: status.state === 'running' ? `已为 Tailscale 配置代理（${proxy}）并上线` : `已写入代理配置（${proxy}），当前状态：${status.state}`
  }
}

// ---------- Clash Verge TUN 兼容检测与安全修改 ----------

export function findClashVergeDir(): string | null {
  const home = homedir()
  const candidates: string[] = []
  if (process.platform === 'darwin') {
    candidates.push(join(home, 'Library', 'Application Support', 'io.github.clash-verge-rev.clash-verge-rev'))
  } else if (process.platform === 'win32') {
    const appData = process.env['APPDATA'] ?? join(home, 'AppData', 'Roaming')
    candidates.push(join(appData, 'io.github.clash-verge-rev.clash-verge-rev'))
  } else {
    candidates.push(
      join(home, '.local', 'share', 'io.github.clash-verge-rev.clash-verge-rev'),
      join(home, '.config', 'io.github.clash-verge-rev.clash-verge-rev')
    )
  }
  return candidates.find((p) => existsSync(join(p, 'config.yaml')) || existsSync(join(p, 'clash-verge.yaml'))) ?? null
}

function findMihomoBin(): string | null {
  const candidates: string[] = []
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo')
  } else if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files'
    candidates.push(join(pf, 'Clash Verge', 'verge-mihomo.exe'))
  } else {
    candidates.push('/usr/bin/verge-mihomo', '/usr/local/bin/verge-mihomo')
  }
  return candidates.find((p) => existsSync(p)) ?? null
}

/** 判断本机是否有活跃的代理 TUN 虚拟网卡（Clash / mihomo / sing-box） */
export function hasActiveProxyTun(ifs = networkInterfaces()): boolean {
  for (const [name, addrs] of Object.entries(ifs)) {
    if (/^(meta|mihomo|clash|singbox)/i.test(name)) return true
    for (const a of addrs ?? []) {
      // Clash / mihomo TUN 的典型特征：198.18.0.0/15 fake-ip 网卡或 fdfe:dcba:9876:: 虚拟 IPv6
      if (a.family === 'IPv4' && /^198\.(18|19)\./.test(a.address)) return true
      if (a.family === 'IPv6' && /^fdfe:dcba:9876:/i.test(a.address)) return true
    }
  }
  return false
}

/** 从 YAML 文本的 top-level `tun:` 块里提取 `route-exclude-address` 列表（纯文本解析，无第三方依赖） */
export function extractTunExcludeCidrs(yamlText: string): string[] {
  const lines = yamlText.split(/\r?\n/)
  const tunIdx = lines.findIndex((l) => /^tun:\s*(#.*)?$/.test(l))
  if (tunIdx < 0) return []
  const out: string[] = []
  let inList = false
  let listKeyIndent = -1
  for (let i = tunIdx + 1; i < lines.length; i++) {
    const l = lines[i]
    if (!l.trim() || /^\s*#/.test(l)) continue
    const indent = l.length - l.trimStart().length
    if (indent === 0) break // 下一个顶层字段
    if (!inList) {
      const m = /^(\s*)route-exclude-address:\s*(.*)$/.exec(l)
      if (m) {
        const inline = m[2].replace(/#.*$/, '').trim()
        if (inline.startsWith('[') && inline.endsWith(']')) {
          for (const item of inline.slice(1, -1).split(',')) {
            const v = item.trim().replace(/^['"]|['"]$/g, '')
            if (v) out.push(v)
          }
          break
        }
        inList = true
        listKeyIndent = m[1].length
      }
    } else {
      const m = /^(\s*)-\s+(.+)$/.exec(l)
      if (m && m[1].length >= listKeyIndent) {
        const v = m[2].replace(/#.*$/, '').trim().replace(/^['"]|['"]$/g, '')
        if (v) out.push(v)
      } else {
        break
      }
    }
  }
  return out
}

export function hasStrictRouteEnabled(yamlText: string): boolean {
  const m = /^tun:\r?\n((?:[ \t]+.*\r?\n?)*)/m.exec(yamlText)
  return !!m && /^\s+strict-route:\s*true\b/m.test(m[1])
}

export function hasEndpointIndependentNat(yamlText: string): boolean {
  const m = /^tun:\r?\n((?:[ \t]+.*\r?\n?)*)/m.exec(yamlText)
  return !!m && /^\s+endpoint-independent-nat:\s*true\b/m.test(m[1])
}

/** 纯函数：安全给 Clash config.yaml / Merge.yaml 的 tun 段补齐 route-exclude-address 与 endpoint-independent-nat（保留用户自定义条目，清理会导致打洞失败的旧 STUN /32 排除） */
export function patchTunExcludeYaml(
  text: string,
  opts: { disableStrictRoute?: boolean; enableEin?: boolean; defaultTunBlock?: string } = {}
): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const enableEin = opts.enableEin !== false
  const lines = text.split(/\r?\n/)
  const tunIdx = lines.findIndex((l) => /^tun:\s*(#.*)?$/.test(l))

  if (tunIdx < 0) {
    const cidrs = REQUIRED_EXCLUDE_CIDRS.map((c) => `  - ${c}`).join(eol)
    const einLine = enableEin ? `  endpoint-independent-nat: true${eol}` : ''
    const block = opts.defaultTunBlock ?? `tun:${eol}${einLine}  route-exclude-address:${eol}${cidrs}`
    const trimmed = text.replace(/\s+$/, '')
    return (trimmed ? trimmed + eol + eol : '') + block + eol
  }

  // 计算 tun 块范围及缩进的辅助函数
  const findTunEnd = (): number => {
    for (let i = tunIdx + 1; i < lines.length; i++) {
      const l = lines[i]
      if (!l.trim() || /^\s*#/.test(l)) continue
      if (l.length - l.trimStart().length === 0) return i
    }
    return lines.length
  }

  let tunEnd = findTunEnd()
  let keyIndent = '  '
  for (let i = tunIdx + 1; i < tunEnd; i++) {
    const m = /^(\s+)[a-zA-Z0-9_-]+:/.exec(lines[i])
    if (m) {
      keyIndent = m[1]
      break
    }
  }

  // 可选：关闭 strict-route（与 Tailscale 冲突）
  if (opts.disableStrictRoute) {
    for (let i = tunIdx + 1; i < tunEnd; i++) {
      if (/^\s+strict-route:\s*true\b/.test(lines[i])) {
        lines[i] = lines[i].replace(/true\b/, 'false')
      }
    }
  }

  // 开启 endpoint-independent-nat: true（让 TUN 下 EasyTier STUN 与 UDP 打洞复用同一出口端口）
  if (enableEin) {
    let einFound = false
    for (let i = tunIdx + 1; i < tunEnd; i++) {
      if (/^\s+endpoint-independent-nat:\s*/.test(lines[i])) {
        einFound = true
        if (/^\s+endpoint-independent-nat:\s*false\b/.test(lines[i])) {
          lines[i] = lines[i].replace(/false\b/, 'true')
        }
        break
      }
    }
    if (!einFound) {
      lines.splice(tunIdx + 1, 0, `${keyIndent}endpoint-independent-nat: true`)
      tunEnd = findTunEnd()
    }
  }

  const deprecatedSet = new Set(DEPRECATED_STUN_EXCLUDE_CIDRS.map((x) => x.toLowerCase()))

  // 找到 tun 块内已有的 route-exclude-address，移除旧 STUN /32 并补齐必需网段
  let keyIdx = -1
  let itemIndent = keyIndent
  for (let i = tunIdx + 1; i < tunEnd; i++) {
    const m = /^(\s+)route-exclude-address:\s*(.*)$/.exec(lines[i])
    if (m) {
      keyIdx = i
      keyIndent = m[1]
      itemIndent = keyIndent
      const inline = m[2].replace(/#.*$/, '').trim()
      if (inline.startsWith('[') && inline.endsWith(']')) {
        const curItems = inline
          .slice(1, -1)
          .split(',')
          .map((x) => x.trim().replace(/^['"]|['"]$/g, ''))
          .filter((x) => x && !deprecatedSet.has(x.toLowerCase()))
        const merged = [...new Set([...curItems, ...REQUIRED_EXCLUDE_CIDRS])]
        lines.splice(i, 1, `${keyIndent}route-exclude-address:`, ...merged.map((c) => `${keyIndent}- ${c}`))
        return lines.join(eol)
      }
      // 多行列表：先移除旧 STUN /32 条目，再补齐缺失条目
      let listEnd = i + 1
      for (let j = i + 1; j < tunEnd; j++) {
        const lm = /^(\s+)-\s+(.+)$/.exec(lines[j])
        if (lm && lm[1].length >= keyIndent.length) {
          itemIndent = lm[1]
          listEnd = j + 1
        } else if (lines[j].trim() && !/^\s*#/.test(lines[j])) {
          break
        }
      }
      for (let j = listEnd - 1; j >= i + 1; j--) {
        const lm = /^(\s+)-\s+(.+)$/.exec(lines[j])
        if (lm && lm[1].length >= keyIndent.length) {
          const val = lm[2].replace(/#.*$/, '').trim().replace(/^['"]|['"]$/g, '').toLowerCase()
          if (deprecatedSet.has(val)) {
            lines.splice(j, 1)
            listEnd--
          }
        }
      }
      const existingNow = new Set(extractTunExcludeCidrs(lines.join(eol)).map((x) => x.toLowerCase()))
      const missing = REQUIRED_EXCLUDE_CIDRS.filter((c) => !existingNow.has(c.toLowerCase()))
      if (missing.length) {
        lines.splice(listEnd, 0, ...missing.map((c) => `${itemIndent}- ${c}`))
      }
      return lines.join(eol)
    }
  }

  // tun 块里还没有 route-exclude-address：插到 tun 块末尾（空行之前）
  if (keyIdx < 0) {
    let insertAt = tunEnd
    while (insertAt > tunIdx + 1 && !lines[insertAt - 1].trim()) insertAt--
    lines.splice(insertAt, 0, `${keyIndent}route-exclude-address:`, ...REQUIRED_EXCLUDE_CIDRS.map((c) => `${keyIndent}- ${c}`))
  }
  return lines.join(eol)
}

/**
 * 纯函数：安全给 Clash Verge 全局扩展脚本 Script.js 注入 Tailscale UDP 直连规则。
 *
 * 安全性保证：
 * - 通过包装原 main() 函数，先在订阅规则前插入 Tailscale UDP 规则，再调用用户原 main()；
 * - 这样用户原 Script.js 里置顶的高优先级规则（例如 CLAUDE-IP-GUARD）会插在最前面，
 *   优先级始终严格高于 LabRemote 注入的规则，且原脚本内容一字不改；
 * - 幂等：如果所需规则已存在，原样返回。
 */
export function patchClashScriptJs(text: string, os: HostOS): string {
  const rules = tailscaleUdpRules(os)
  const fips = [...REQUIRED_FAKE_IP_FILTERS]
  if (rules.every((r) => text.includes(r)) && fips.every((f) => text.includes(f))) return text

  const wrapper = `${SCRIPT_BEGIN}
function main(config, profileName) {
  if (config && typeof config === "object") {
    const tsRules = ${JSON.stringify(rules)};
    const cur = Array.isArray(config.rules) ? config.rules : [];
    config.rules = [...tsRules, ...cur.filter((r) => !tsRules.includes(r))];
    if (!config.dns || typeof config.dns !== "object") config.dns = {};
    const addFip = ${JSON.stringify(fips)};
    const curFip = Array.isArray(config.dns["fake-ip-filter"]) ? config.dns["fake-ip-filter"] : [];
    config.dns["fake-ip-filter"] = [...curFip, ...addFip.filter((x) => !curFip.includes(x))];
  }
  return __labremoteUserMain(config, profileName);
}
${SCRIPT_END}`

  // 之前已经注入过 LabRemote 区块：只替换该区块
  const blockRe = new RegExp(`${SCRIPT_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${SCRIPT_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
  let out: string
  if (blockRe.test(text) && /\bfunction\s+__labremoteUserMain\s*\(/.test(text)) {
    out = text.replace(blockRe, wrapper)
  } else {
    const mainMatches = [...text.matchAll(/\bfunction\s+main\s*\(/g)]
    if (mainMatches.length !== 1) {
      throw new Error('无法自动修改 Script.js（未找到唯一的 function main 入口），请手动参考配置片段添加 Tailscale UDP 直连规则')
    }
    const trimmed = text.replace(/\s+$/, '')
    out = trimmed.replace(/\bfunction\s+main\s*\(/, 'function __labremoteUserMain(') + '\n\n' + wrapper + '\n'
  }

  // 语法自检（只解析，不执行）
  try {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function(out)
  } catch (e) {
    throw new Error(`生成的 Script.js 语法校验失败：${e instanceof Error ? e.message : String(e)}`)
  }
  return out
}

/** 检测本机代理 TUN 状态与 Clash Verge 兼容性 */
export async function getProxyTunStatus(): Promise<LocalProxyTunStatus> {
  const os = currentOs()
  const tunActive = hasActiveProxyTun()
  const cvDir = findClashVergeDir()
  const snippet = clashTunSnippet(os)

  if (!tunActive && !cvDir) {
    return { detected: false, tunActive: false, compatible: true, issues: [], canAutoFix: false, snippet }
  }

  const issues: string[] = []

  if (cvDir) {
    const runtimeYaml = existsSync(join(cvDir, 'clash-verge.yaml')) ? readFileSync(join(cvDir, 'clash-verge.yaml'), 'utf8') : ''
    const baseYaml = existsSync(join(cvDir, 'config.yaml')) ? readFileSync(join(cvDir, 'config.yaml'), 'utf8') : ''
    const scriptText = existsSync(join(cvDir, 'profiles', 'Script.js')) ? readFileSync(join(cvDir, 'profiles', 'Script.js'), 'utf8') : ''
    const checkYaml = runtimeYaml || baseYaml

    const excluded = new Set(extractTunExcludeCidrs(checkYaml).map((x) => x.toLowerCase()))
    const missingCidrs = REQUIRED_EXCLUDE_CIDRS.filter((c) => !excluded.has(c.toLowerCase()))
    if (missingCidrs.length) {
      issues.push(`TUN 未排除 ${missingCidrs.slice(0, 3).join('、')}${missingCidrs.length > 3 ? ` 等 ${missingCidrs.length} 个网段` : ''}（会导致内网/Tailscale 被劫持或选路异常）`)
    }
    const deprecatedStun = DEPRECATED_STUN_EXCLUDE_CIDRS.filter((c) => excluded.has(c.toLowerCase()))
    if (deprecatedStun.length) {
      issues.push(`TUN 排除了旧版 STUN IP（${deprecatedStun.join('、')}），会导致 EasyTier STUN 与打洞包端口不一致而被迫走高延迟中转`)
    }
    if (!hasEndpointIndependentNat(checkYaml)) {
      issues.push('TUN 未开启 endpoint-independent-nat（Full-Cone NAT），EasyTier 跨网 P2P 打洞容易失败')
    }
    if (hasStrictRouteEnabled(checkYaml)) {
      issues.push('开启了严格路由（strict-route），容易与 Tailscale 虚拟网卡抢路由')
    }
    const rules = tailscaleUdpRules(os)
    const hasUdpDirect = rules.every((r) => runtimeYaml.includes(r) || scriptText.includes(r))
    if (!hasUdpDirect) {
      issues.push('未给 EasyTier / Tailscale / ToDesk 与国内软件源配置直连规则（可能经过代理 TUN 或故障节点导致卡顿/断连）')
    }
    const hasFakeIpFilter = REQUIRED_FAKE_IP_FILTERS.every((f) => runtimeYaml.includes(f) || scriptText.includes(f))
    if (!hasFakeIpFilter) {
      issues.push('未给远程软件与国内镜像源配置 fake-ip 过滤（重启 Clash 时容易卡在过期假 IP 上）')
    }
    return {
      detected: true,
      tunActive,
      app: 'clash-verge',
      compatible: issues.length === 0,
      issues,
      canAutoFix: true,
      snippet
    }
  }

  // 非 Clash Verge 的其他代理 TUN：用系统路由表简单检查 10.51.0.1 / 100.64.0.1 是否被劫持进 198.18.0.1
  if (process.platform === 'darwin') {
    const [rLan, rTs] = await Promise.all([run('route', ['-n', 'get', '10.51.0.1'], 3000), run('route', ['-n', 'get', '100.64.0.1'], 3000)])
    if (/198\.18\./.test(rLan.stdout)) issues.push('内网段（10.0.0.0/8）当前被代理 TUN 网卡劫持')
    if (/198\.18\./.test(rTs.stdout)) issues.push('Tailscale 网段（100.64.0.0/10）当前被代理 TUN 网卡劫持')
  } else if (process.platform === 'linux') {
    const [rLan, rTs] = await Promise.all([run('ip', ['route', 'get', '10.51.0.1'], 3000), run('ip', ['route', 'get', '100.64.0.1'], 3000)])
    if (/dev\s+(Meta|Mihomo|Clash|utun|singbox)/i.test(rLan.stdout)) issues.push('内网段（10.0.0.0/8）当前被代理 TUN 网卡劫持')
    if (/dev\s+(Meta|Mihomo|Clash|utun|singbox)/i.test(rTs.stdout)) issues.push('Tailscale 网段（100.64.0.0/10）当前被代理 TUN 网卡劫持')
  }
  if (!issues.length && tunActive) {
    // 没法直接读其他代理软件的配置时，不误报红灯
  }
  return {
    detected: true,
    tunActive,
    app: 'other',
    compatible: issues.length === 0,
    issues,
    canAutoFix: false,
    snippet
  }
}

/** 捕获 Linux 上正在运行的 clash-verge 的桌面环境变量，重启时能正常回到原桌面会话 */
async function captureLinuxClashEnv(): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...process.env }
  const r = await run('pgrep', ['-x', 'clash-verge'], 3000)
  const pid = r.stdout.trim().split(/\r?\n/)[0]
  if (!pid) return env
  try {
    const raw = await fs.readFile(`/proc/${pid}/environ`)
    for (const part of raw.toString('utf8').split('\0')) {
      const idx = part.indexOf('=')
      if (idx <= 0) continue
      const k = part.slice(0, idx)
      const v = part.slice(idx + 1)
      if (['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY', 'HOME', 'USER', 'PATH'].includes(k)) {
        env[k] = v
      }
    }
  } catch {
    /* ignore */
  }
  return env
}

/** 一键配置 Clash Verge Rev 与内网 / Tailscale 共存（自动备份、预校验、失败回滚） */
export async function fixClashVergeTun(): Promise<{ status: LocalProxyTunStatus; message: string }> {
  const os = currentOs()
  const cvDir = findClashVergeDir()
  if (!cvDir) throw new Error('没有找到 Clash Verge Rev 的配置目录')

  const cfgPath = join(cvDir, 'config.yaml')
  const mergePath = join(cvDir, 'profiles', 'Merge.yaml')
  const scriptPath = join(cvDir, 'profiles', 'Script.js')
  const runtimePath = join(cvDir, 'clash-verge.yaml')

  const origCfg = existsSync(cfgPath) ? await fs.readFile(cfgPath, 'utf8') : ''
  const origMerge = existsSync(mergePath) ? await fs.readFile(mergePath, 'utf8') : '# Profile Enhancement Merge Template for Clash Verge\n\nprofile:\n  store-selected: true\n'
  const origScript = existsSync(scriptPath)
    ? await fs.readFile(scriptPath, 'utf8')
    : '// Define main function (script entry)\n\nfunction main(config, profileName) {\n  return config;\n}\n'

  const nextCfg = origCfg ? patchTunExcludeYaml(origCfg, { disableStrictRoute: true }) : ''
  const nextMerge = patchTunExcludeYaml(origMerge, { disableStrictRoute: false })
  const nextScript = patchClashScriptJs(origScript, os)

  // 严格幂等检查：所有目标配置都已存在且无变化时，绝不杀掉或重启 Clash Verge，避免打断现有代理与远程连接
  const cfgChanged = !!nextCfg && nextCfg !== origCfg
  const mergeChanged = !existsSync(mergePath) || nextMerge !== origMerge
  const scriptChanged = !existsSync(scriptPath) || nextScript !== origScript
  if (!cfgChanged && !mergeChanged && !scriptChanged) {
    return { status: await getProxyTunStatus(), message: 'Clash Verge 共存与分流配置已是最新，无需重启' }
  }

  // 用 verge-mihomo -t 做干跑校验，确保语法、规则和 fake-ip-filter 100% 合法
  const mihomo = findMihomoBin()
  if (mihomo && existsSync(runtimePath)) {
    const runtimeText = await fs.readFile(runtimePath, 'utf8')
    let testYaml = patchTunExcludeYaml(runtimeText, { disableStrictRoute: true })
    const rules = tailscaleUdpRules(os)
    if (!rules.every((r) => testYaml.includes(r))) {
      testYaml = testYaml.replace(/^rules:\r?\n/m, (m) => m + rules.map((r) => `- ${r}\n`).join(''))
    }
    const fipBlock = REQUIRED_FAKE_IP_FILTERS.map((f) => `    - "${f}"`).join('\n')
    if (/^\s+fake-ip-filter:\s*\r?\n/m.test(testYaml)) {
      testYaml = testYaml.replace(/^(\s+)fake-ip-filter:\s*\r?\n/m, (m, ind: string) => {
        return m + REQUIRED_FAKE_IP_FILTERS.map((f) => `${ind}- "${f}"\n`).join('')
      })
    } else if (/^dns:\s*\r?\n/m.test(testYaml)) {
      testYaml = testYaml.replace(/^dns:\s*\r?\n/m, (m) => `${m}  fake-ip-filter:\n${fipBlock}\n`)
    }
    const tmpFile = join(tmpdir(), `labremote-clash-check-${Date.now()}.yaml`)
    await fs.writeFile(tmpFile, testYaml, 'utf8')
    try {
      const check = await run(mihomo, ['-t', '-d', cvDir, '-f', tmpFile], 10000)
      if (check.code !== 0) {
        throw new Error(`Clash 内核校验未通过，未改动任何文件：${(check.stderr || check.stdout).trim().slice(-240)}`)
      }
    } finally {
      await fs.rm(tmpFile, { force: true }).catch(() => {})
    }
  }

  // 备份原文件（只保留首次干净备份，不覆盖）
  for (const [p, content] of [
    [cfgPath, origCfg],
    [mergePath, existsSync(mergePath) ? origMerge : ''],
    [scriptPath, existsSync(scriptPath) ? origScript : '']
  ] as const) {
    if (content && !existsSync(`${p}.bak-labremote`)) {
      await fs.writeFile(`${p}.bak-labremote`, content, 'utf8')
    }
  }

  const linuxEnv = process.platform === 'linux' ? await captureLinuxClashEnv() : undefined

  // 1. 退出 Clash Verge（避免旧进程覆盖我们刚写的配置）
  const wasRunning = await (async () => {
    if (process.platform === 'darwin') return (await run('pgrep', ['-x', 'clash-verge'], 3000)).code === 0
    if (process.platform === 'linux') return (await run('pgrep', ['-x', 'clash-verge'], 3000)).code === 0
    const r = await run('tasklist', ['/FI', 'IMAGENAME eq clash-verge.exe'], 4000)
    return /clash-verge\.exe/i.test(r.stdout)
  })()

  if (wasRunning) {
    if (process.platform === 'darwin') {
      await run('osascript', ['-e', 'quit app "Clash Verge"'], 5000)
    } else if (process.platform === 'linux') {
      await run('pkill', ['-TERM', '-x', 'clash-verge'], 4000)
    } else {
      await run('taskkill', ['/IM', 'clash-verge.exe'], 5000)
    }
    for (let i = 0; i < 25; i++) {
      const alive =
        process.platform === 'win32'
          ? /clash-verge\.exe/i.test((await run('tasklist', ['/FI', 'IMAGENAME eq clash-verge.exe'], 3000)).stdout)
          : (await run('pgrep', ['-x', 'clash-verge'], 2000)).code === 0
      if (!alive) break
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  // 2. 写入配置（失败自动回滚）
  try {
    await fs.mkdir(join(cvDir, 'profiles'), { recursive: true })
    if (nextCfg) await fs.writeFile(cfgPath, nextCfg, 'utf8')
    await fs.writeFile(mergePath, nextMerge, 'utf8')
    await fs.writeFile(scriptPath, nextScript, 'utf8')
  } catch (e) {
    if (origCfg) await fs.writeFile(cfgPath, origCfg, 'utf8').catch(() => {})
    if (existsSync(mergePath)) await fs.writeFile(mergePath, origMerge, 'utf8').catch(() => {})
    if (existsSync(scriptPath)) await fs.writeFile(scriptPath, origScript, 'utf8').catch(() => {})
    throw e
  }

  // 3. 重新启动 Clash Verge 并等待代理端口就绪
  if (wasRunning) {
    if (process.platform === 'darwin') {
      await run('open', ['-g', '-a', 'Clash Verge'], 5000)
    } else if (process.platform === 'linux') {
      const bin = existsSync('/usr/bin/clash-verge') ? '/usr/bin/clash-verge' : 'clash-verge'
      const child = spawn(bin, [], { env: linuxEnv, detached: true, stdio: 'ignore' })
      child.unref()
    } else {
      const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files'
      const local = process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local')
      const exe = [join(pf, 'Clash Verge', 'clash-verge.exe'), join(local, 'Programs', 'Clash Verge', 'clash-verge.exe')].find((p) => existsSync(p))
      if (exe) {
        const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: true })
        child.unref()
      }
    }
    const portMatch = /^mixed-port:\s*(\d{2,5})\s*$/m.exec(nextCfg || origCfg)
    const port = portMatch ? Number(portMatch[1]) : 7897
    for (let i = 0; i < 35; i++) {
      if ((await tcpProbe('127.0.0.1', port, 300)) !== null) break
      await new Promise((r) => setTimeout(r, 250))
    }
    await new Promise((r) => setTimeout(r, 1000))
  }

  const status = await getProxyTunStatus()
  return {
    status,
    message: wasRunning
      ? '已为 Clash Verge 排除内网/Tailscale 网段并放行 Tailscale UDP 打洞，已自动重启生效（原配置已备份为 *.bak-labremote）'
      : '已写入 Clash Verge 共存配置（原配置已备份为 *.bak-labremote），启动 Clash Verge 后自动生效'
  }
}
