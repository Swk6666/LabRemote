// 「本机」：让我的其他设备控制这台电脑。
// 每台电脑在自己的 LabRemote 里打开一次：检测 SSH 服务和 Sunshine，把同步配置里的密钥授权给本机，
// 然后把本机（地址、主机指纹、系统、Sunshine 账号）作为一台主机写进同步配置，其他电脑同步后直接能连。
// 之后本机定时把自己当前的地址写回配置：IP 变了，其他电脑同步后也跟着变。
import { execFile } from 'node:child_process'
import { promises as fs, existsSync } from 'node:fs'
import { homedir, hostname, networkInterfaces, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import https from 'node:https'
import { Client } from 'ssh2'
import { powerMonitor, shell } from 'electron'
import { DEFAULT_MOONLIGHT, DEFAULT_SUNSHINE, newId, type HostConfig, type HostOS, type LocalDevice, type RouteKind } from '../shared/types'
import { store, type SshKeyFull } from './store'
import { generateKey } from './keys'
import { exec, fingerprintOf, sshEvents } from './ssh'
import { tcpProbe } from './tcp'
import { LEARN_SCRIPT, VIRTUAL_IFACE, inCgnat, nextRoutes, parseLearn, type IfAddr, type LearnInfo } from './routes'
import { findMoonlight } from './moonlight'
import { ipToInt, isIPv4 } from './discovery'
import { getEasyTierStatus, getProxyTunStatus, getTailscaleStatus } from './network-helper'
import { isLocalEasyTierGroupMatched } from './mesh-setup'
import { syncNow } from './sync'
import { syncLocal } from './peersync'

const SUNSHINE_WEB_PORT = 47990
const SUNSHINE_STREAM_PORT = 47989
/** 检查地址有没有变的间隔 */
const REFRESH_MS = 60_000

export function localOs(): HostOS {
  return process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'
}

export function deviceId(): string {
  let id = store.getSettings().deviceId
  if (!id) {
    id = randomUUID()
    store.updateSettings({ deviceId: id })
  }
  return id
}

/** 本机在「我的设备」里对应的主机 */
export function ownHost(): HostConfig | undefined {
  const id = store.getSettings().deviceId
  return id ? store.getFull().hosts.find((h) => h.deviceId === id) : undefined
}

/** 本机 SSH 服务的端口（测试时可以用环境变量改） */
function sshPort(): number {
  return Number(process.env.LABREMOTE_DEVICE_SSH_PORT) || 22
}

function run(cmd: string, args: string[], timeoutMs = 10000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const raw: unknown = err ? (err as { code?: unknown }).code : 0
      // 找不到程序（ENOENT）按 shell 的习惯算 127
      resolve({ code: typeof raw === 'number' ? raw : raw === 'ENOENT' ? 127 : err ? 1 : 0, out: `${stdout}\n${stderr}` })
    })
  })
}

// ---------- 本机地址 ----------
const n4 = (ip: string): number => ipToInt(ip) ?? -1
/** 代理软件（Clash 等）的 fake-ip 网段 198.18.0.0/15 */
const isFakeIp = (ip: string): boolean => n4(ip) >>> 17 === n4('198.18.0.0') >>> 17
const isLinkLocal4 = (ip: string): boolean => n4(ip) >>> 16 === n4('169.254.0.0') >>> 16

/** 各系统的网卡名不一样：把 Tailscale / ZeroTier 的网卡统一成 Linux 上的名字，后面的判断就能共用 */
function normIface(name: string, address: string): string {
  if (/zerotier|^feth/i.test(name)) return `zt_${name}`
  if (/tailscale/i.test(name)) return `tailscale_${name}`
  if (/^utun/i.test(name) && isIPv4(address) && inCgnat(address)) return `tailscale_${name}`
  return name
}

/** macOS：`ifconfig -a` 的输出（能看出哪些 IPv6 是临时地址） */
export function parseIfconfig(out: string): LearnInfo {
  const info: LearnInfo = { v4: [], v6: [] }
  let iface = ''
  for (const line of out.split('\n')) {
    const head = /^([^\s:]+):\s+flags=/.exec(line)
    if (head) {
      iface = head[1]
      continue
    }
    const v4 = /^\s+inet\s+(\d+\.\d+\.\d+\.\d+)/.exec(line)
    if (v4 && iface) info.v4.push({ iface: normIface(iface, v4[1]), address: v4[1], flags: '' })
    const v6 = /^\s+inet6\s+([0-9a-fA-F:]+)(%\S+)?\s+prefixlen\s+\d+\s*(.*)$/.exec(line)
    if (v6 && iface && !/^fe80/i.test(v6[1])) info.v6.push({ iface: normIface(iface, v6[1]), address: v6[1].toLowerCase(), flags: v6[3] })
  }
  return info
}

/** Windows（以及其他情况的兜底）：Node 自带的网卡列表，看不出 IPv6 是不是临时地址 */
export function fromNodeInterfaces(ifs: ReturnType<typeof networkInterfaces>): LearnInfo {
  const info: LearnInfo = { v4: [], v6: [] }
  for (const [name, list] of Object.entries(ifs)) {
    for (const a of list ?? []) {
      if (a.internal) continue
      const item: IfAddr = { iface: normIface(name, a.address), address: a.address.toLowerCase(), flags: '' }
      if (a.family === 'IPv4') info.v4.push(item)
      else if (!/^fe80/i.test(a.address)) info.v6.push(item)
    }
  }
  return info
}

/** 读本机的网卡地址，格式和读服务器地址（routes.learn）一样 */
export async function localLearnInfo(): Promise<LearnInfo> {
  const override = process.env.LABREMOTE_DEVICE_ADDRS
  if (override) {
    return { v4: override.split(',').filter(Boolean).map((address) => ({ iface: 'eth0', address: address.trim(), flags: '' })), v6: [] }
  }
  let info: LearnInfo | null = null
  const os = localOs()
  if (os === 'linux') {
    const r = await run('sh', ['-c', LEARN_SCRIPT], 8000)
    if (r.out.includes('__LR_END__')) info = parseLearn(r.out)
  } else if (os === 'macos') {
    const r = await run('/sbin/ifconfig', ['-a'], 8000)
    if (r.code === 0) info = parseIfconfig(r.out)
  }
  info ??= fromNodeInterfaces(networkInterfaces())
  info.tailscale ??= info.v4.find((a) => /^tailscale/i.test(a.iface) && inCgnat(a.address))?.address
  const et = await getEasyTierStatus().catch(() => undefined)
  if (et?.running && et.ip) info.easytier = et.ip
  return info
}

/** 本机在校园网里的地址：物理网卡上的 IPv4，有线优先 */
export function pickPrimary(info: LearnInfo): string | undefined {
  const list = info.v4.filter(
    (a) => !VIRTUAL_IFACE.test(a.iface) && !inCgnat(a.address) && !isFakeIp(a.address) && !isLinkLocal4(a.address)
  )
  const wireless = (a: IfAddr): boolean => /^(wl|wlan|wi-?fi|无线|airport)/i.test(a.iface)
  return (list.find((a) => !wireless(a)) ?? list[0])?.address
}

// ---------- SSH 服务 ----------
function keyType(key: Buffer): string {
  const len = key.readUInt32BE(0)
  return key.subarray(4, 4 + len).toString('latin1')
}

/** 读本机 SSH 服务的主机公钥（只握手，不登录） */
function localHostKey(port: number): Promise<{ fingerprint: string; hostKey: string } | null> {
  return new Promise((resolve) => {
    const c = new Client()
    let got: { fingerprint: string; hostKey: string } | null = null
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        c.end()
      } catch {
        /* ignore */
      }
      resolve(got)
    }
    const timer = setTimeout(finish, 6000)
    c.on('error', finish)
    c.on('close', finish)
    c.on('ready', finish)
    c.connect({
      host: '127.0.0.1',
      port,
      username: 'labremote-keyscan',
      readyTimeout: 6000,
      tryKeyboard: false,
      authHandler: () => false,
      hostVerifier: (key: Buffer) => {
        got = { fingerprint: fingerprintOf(key), hostKey: `${keyType(key)} ${key.toString('base64')}` }
        return false
      }
    })
  })
}

/** 用同步配置里的密钥登录一次本机：能登录就说明 SSH 服务、密钥授权都没问题 */
function loginTest(port: number, key: SshKeyFull): Promise<boolean> {
  return new Promise((resolve) => {
    const c = new Client()
    let done = false
    const finish = (v: boolean): void => {
      if (done) return
      done = true
      try {
        c.end()
      } catch {
        /* ignore */
      }
      resolve(v)
    }
    c.on('ready', () => finish(true))
    c.on('error', () => finish(false))
    c.on('close', () => finish(false))
    c.connect({
      host: '127.0.0.1',
      port,
      username: userInfo().username,
      privateKey: key.privateKey,
      passphrase: key.passphrase,
      readyTimeout: 8000,
      tryKeyboard: false,
      hostVerifier: () => true
    })
  })
}

/** 用来登录「我的设备」的密钥：已经在用的那把（多台主机共用最多的），没有就生成一把 */
function deviceKey(create: boolean): SshKeyFull | undefined {
  const cfg = store.getFull()
  const own = ownHost()
  if (own?.keyId) {
    const k = store.getKey(own.keyId)
    if (k) return k
  }
  const count = new Map<string, number>()
  for (const h of cfg.hosts) if (h.auth === 'key' && h.keyId) count.set(h.keyId, (count.get(h.keyId) ?? 0) + 1)
  const best = [...count.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => store.getKey(id)).find(Boolean)
  if (best) return best
  if (cfg.keys[0]) return cfg.keys[0]
  if (!create) return undefined
  const info = generateKey('我的设备')
  return store.getKey(info.id)
}

let adminCache: boolean | null = null
/** Windows：当前用户是不是管理员组成员（管理员的公钥要写到 ProgramData 里） */
async function isWindowsAdmin(): Promise<boolean> {
  if (localOs() !== 'windows') return false
  if (adminCache === null) {
    const r = await run('whoami', ['/groups'], 8000)
    adminCache = /S-1-5-32-544/.test(r.out)
  }
  return adminCache
}

async function authorizedKeysPath(): Promise<{ path: string; needsAdmin: boolean }> {
  if (await isWindowsAdmin()) {
    return { path: join(process.env.ProgramData ?? 'C:\\ProgramData', 'ssh', 'administrators_authorized_keys'), needsAdmin: true }
  }
  return { path: join(homedir(), '.ssh', 'authorized_keys'), needsAdmin: false }
}

function keyBody(publicKey: string): string {
  return publicKey.trim().split(/\s+/)[1] ?? publicKey.trim()
}

async function fileHasKey(path: string, publicKey: string): Promise<boolean> {
  try {
    return (await fs.readFile(path, 'utf8')).includes(keyBody(publicKey))
  } catch {
    return false
  }
}

/** Windows：用管理员身份跑一段 PowerShell（会弹出 UAC 确认）。脚本自己把结果写进文件 */
async function runElevatedPowerShell(script: string): Promise<void> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'labremote-'))
  const ps1 = join(dir, 'setup.ps1')
  const result = join(dir, 'result.txt')
  const wrapped = `$ErrorActionPreference = 'Stop'
try {
${script}
  Set-Content -LiteralPath '${result.replace(/'/g, "''")}' -Value 'ok' -Encoding UTF8
} catch {
  Set-Content -LiteralPath '${result.replace(/'/g, "''")}' -Value ("error: " + $_.Exception.Message) -Encoding UTF8
}
`
  // 带 BOM 的 UTF-8：Windows PowerShell 5 才能正确读出中文
  await fs.writeFile(ps1, '\ufeff' + wrapped, 'utf8')
  try {
    const r = await run(
      'powershell.exe',
      ['-NoProfile', '-Command', `Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','"${ps1}"'`],
      10 * 60_000
    )
    const text = existsSync(result) ? (await fs.readFile(result, 'utf8')).replace(/^\ufeff/, '').trim() : ''
    if (text === 'ok') return
    if (text.startsWith('error:')) throw new Error(text.slice(6).trim())
    if (/cancel|取消/i.test(r.out)) throw new Error('已取消（需要在弹出的窗口里允许管理员权限）')
    throw new Error(r.out.trim() || '没有完成')
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

const psq = (s: string): string => `'${s.replace(/'/g, "''")}'`

/** Windows：给管理员账户授权公钥（文件权限必须只有 Administrators 和 SYSTEM，否则 sshd 不认） */
function windowsAdminKeyScript(publicKey: string): string {
  return `  $f = Join-Path $env:ProgramData 'ssh\\administrators_authorized_keys'
  New-Item -ItemType Directory -Force -Path (Split-Path $f) | Out-Null
  if (-not (Test-Path -LiteralPath $f) -or -not (Select-String -LiteralPath $f -SimpleMatch -Quiet -Pattern ${psq(keyBody(publicKey))})) {
    Add-Content -LiteralPath $f -Value ${psq(publicKey.trim())} -Encoding ascii
  }
  icacls.exe $f /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null
`
}

/** 把同步配置里的密钥写进本机的 authorized_keys */
export async function authorizeKey(): Promise<LocalDevice> {
  const key = deviceKey(true)
  if (!key) throw new Error('没有可用的密钥')
  const { path, needsAdmin } = await authorizedKeysPath()
  if (needsAdmin) {
    await runElevatedPowerShell(windowsAdminKeyScript(key.publicKey))
    store.updateSettings({ deviceKeyAuthorized: key.id })
  } else if (!(await fileHasKey(path, key.publicKey))) {
    const dir = join(path, '..')
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    let text = ''
    try {
      text = await fs.readFile(path, 'utf8')
    } catch {
      /* 新文件 */
    }
    const line = key.publicKey.trim()
    await fs.writeFile(path, text + (text && !text.endsWith('\n') ? '\n' : '') + line + '\n', { mode: 0o600 })
    if (localOs() !== 'windows') {
      await fs.chmod(dir, 0o700).catch(() => {})
      await fs.chmod(path, 0o600).catch(() => {})
    }
  }
  return info()
}

/** 开启本机的 SSH 服务：Linux 用 pkexec 弹出系统授权；macOS 打开「共享」设置；Windows 弹出 UAC */
export async function enableSsh(): Promise<string> {
  const os = localOs()
  if (os === 'macos') {
    const r = await run('open', ['x-apple.systempreferences:com.apple.Sharing-Settings.extension'])
    if (r.code !== 0) await run('open', ['/System/Library/PreferencePanes/SharingPref.prefPane'])
    return '已打开「系统设置 → 通用 → 共享」：打开「远程登录」，然后回到这里点「重新检测」'
  }
  if (os === 'windows') {
    const key = deviceKey(true)
    const admin = await isWindowsAdmin()
    await runElevatedPowerShell(`  $cap = Get-WindowsCapability -Online | Where-Object { $_.Name -like 'OpenSSH.Server*' } | Select-Object -First 1
  if ($cap -and $cap.State -ne 'Installed') { Add-WindowsCapability -Online -Name $cap.Name | Out-Null }
  Set-Service -Name sshd -StartupType Automatic
  Start-Service sshd
  if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null
  }
  # 终端默认用 PowerShell（cmd 不好用）
  New-Item -Path 'HKLM:\\SOFTWARE\\OpenSSH' -Force | Out-Null
  New-ItemProperty -Path 'HKLM:\\SOFTWARE\\OpenSSH' -Name DefaultShell -Value "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -PropertyType String -Force | Out-Null
${admin && key ? windowsAdminKeyScript(key.publicKey) : ''}`)
    if (admin && key) store.updateSettings({ deviceKeyAuthorized: key.id })
    return '已安装并启动 Windows 的 OpenSSH 服务'
  }
  const script = `set -e
if ! command -v sshd >/dev/null 2>&1 && [ ! -x /usr/sbin/sshd ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq || true
  apt-get install -y -qq openssh-server
fi
systemctl enable --now ssh 2>/dev/null || systemctl enable --now sshd
`
  const r = await run('pkexec', ['sh', '-c', script], 10 * 60_000)
  if (r.code === 126 || r.code === 127) throw new Error('已取消，或者这台电脑没有 pkexec。可以在终端里运行：sudo apt install openssh-server')
  if (r.code !== 0) throw new Error(`开启 SSH 服务失败：${r.out.trim().slice(-400)}`)
  return '已开启 SSH 服务'
}

// ---------- Sunshine ----------
function sunshineInstalled(): Promise<boolean> {
  const os = localOs()
  if (os === 'windows') {
    const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files'
    return Promise.resolve(existsSync(join(pf, 'Sunshine', 'sunshine.exe')))
  }
  if (os === 'macos') {
    if (['/Applications/Sunshine.app', '/opt/homebrew/bin/sunshine', '/usr/local/bin/sunshine'].some((p) => existsSync(p))) return Promise.resolve(true)
  }
  return run('sh', ['-c', 'command -v sunshine || flatpak info dev.lizardbyte.app.Sunshine'], 5000).then((r) => r.code === 0)
}

/** 用本机 Sunshine 的网页接口核对账号密码（只连 127.0.0.1） */
export function verifySunshine(username: string, password: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: SUNSHINE_WEB_PORT,
        path: '/api/apps',
        method: 'GET',
        rejectUnauthorized: false,
        headers: { Authorization: 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64') }
      },
      (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      }
    )
    req.setTimeout(6000, () => req.destroy(new Error('Sunshine 没有响应')))
    req.on('error', (e) => reject(new Error(/ECONNREFUSED/.test(e.message) ? 'Sunshine 没有运行' : e.message)))
    req.end()
  })
}

export function openSunshineWeb(): Promise<void> {
  return shell.openExternal(`https://localhost:${SUNSHINE_WEB_PORT}`)
}

export function sunshineDownloadUrl(): string {
  return 'https://github.com/LizardByte/Sunshine/releases/latest'
}

function restartCmdFor(os: HostOS): string {
  if (os === 'windows') return 'Restart-Service -Name SunshineService'
  if (os === 'macos') return ''
  return DEFAULT_SUNSHINE.restartCmd
}

// ---------- 状态 ----------
export async function info(): Promise<LocalDevice> {
  const id = deviceId()
  const os = localOs()
  const port = sshPort()
  const own = ownHost()
  const [sshUp, sunUp, sunInst, ml, learn, akp, tailscale, easytier, proxyTun] = await Promise.all([
    tcpProbe('127.0.0.1', port, 1500),
    tcpProbe('127.0.0.1', SUNSHINE_STREAM_PORT, 1500),
    sunshineInstalled(),
    findMoonlight().catch(() => null),
    localLearnInfo(),
    authorizedKeysPath(),
    getTailscaleStatus(true).catch(() => undefined),
    getEasyTierStatus(true).catch(() => undefined),
    getProxyTunStatus().catch(() => undefined)
  ])
  const key = deviceKey(false)
  const hk = sshUp !== null ? await localHostKey(port) : null
  let keyAuthorized = false
  if (key) {
    if (sshUp !== null) keyAuthorized = await loginTest(port, key)
    else keyAuthorized = akp.needsAdmin ? store.getSettings().deviceKeyAuthorized === key.id : await fileHasKey(akp.path, key.publicKey)
  }
  const primary = pickPrimary(learn)
  const routes = nextRoutes({ host: primary ?? '', routes: [] } as unknown as HostConfig, learn) ?? []
  const addresses: LocalDevice['addresses'] = []
  if (primary) addresses.push({ kind: 'lan', address: primary, iface: learn.v4.find((a) => a.address === primary)?.iface ?? '' })
  for (const r of routes) addresses.push({ kind: r.kind as RouteKind, address: r.address, iface: '' })
  return {
    deviceId: id,
    os,
    hostname: hostname(),
    username: userInfo().username,
    hostId: own?.id,
    shared: !!store.getSettings().shareDevice && !!own,
    ssh: { running: sshUp !== null, port, fingerprint: hk?.fingerprint, keyAuthorized, authorizedKeysPath: akp.path, needsAdmin: akp.needsAdmin },
    sunshine: {
      running: sunUp !== null,
      installed: sunInst || sunUp !== null,
      webPort: SUNSHINE_WEB_PORT,
      hasAccount: !!(own?.sunshine.username && own.sunshine.password)
    },
    moonlight: !!ml,
    tailscale,
    easytier: easytier ? { ...easytier, groupMatched: isLocalEasyTierGroupMatched() } : undefined,
    proxyTun,
    primary,
    addresses,
    keyName: key?.name
  }
}

export interface ShareOptions {
  name?: string
  sunshineUser?: string
  sunshinePassword?: string
}

/** 上次看到的本机记录：被同步覆盖掉后重新加回去时，沿用名字、Sunshine 账号、端口转发等设置 */
let lastOwn: HostConfig | undefined

/** 加入（或更新）我的设备 */
export async function share(opts: ShareOptions): Promise<LocalDevice> {
  // 电脑之间直接同步要用设备组密钥加密本机的同步信箱
  store.ensureGroupKey()
  const id = deviceId()
  const os = localOs()
  const port = sshPort()
  if ((await tcpProbe('127.0.0.1', port, 1500)) === null) throw new Error('SSH 服务没有运行：先开启 SSH 服务，其他电脑才能连进来')
  const hk = await localHostKey(port)
  if (!hk) throw new Error('读不到本机 SSH 服务的主机公钥')
  const key = deviceKey(true)!
  if (!(await loginTest(port, key))) throw new Error('用同步配置里的密钥登录不了本机：先点「授权密钥」')
  const sunUser = opts.sunshineUser?.trim()
  if (sunUser && opts.sunshinePassword) {
    if (!(await verifySunshine(sunUser, opts.sunshinePassword))) throw new Error('Sunshine 账号或密码不对（就是 Sunshine 网页的登录账号）')
  }
  const learn = await localLearnInfo()
  const primary = pickPrimary(learn) ?? learn.tailscale ?? learn.v6[0]?.address
  if (!primary) throw new Error('这台电脑现在没有联网')
  const old = ownHost() ?? (lastOwn?.deviceId === id ? lastOwn : undefined)
  const sunUp = (await tcpProbe('127.0.0.1', SUNSHINE_STREAM_PORT, 1500)) !== null
  const host: HostConfig = {
    id: old?.id ?? newId(),
    name: opts.name?.trim() || old?.name || hostname(),
    host: primary,
    port,
    username: userInfo().username,
    auth: 'key',
    keyId: key.id,
    hostKeyFingerprint: hk.fingerprint,
    hostKey: hk.hostKey,
    alias: old?.alias,
    dockerCmd: old?.dockerCmd ?? 'docker',
    tmux: old?.tmux ?? os !== 'windows',
    autoDiscover: old?.autoDiscover ?? true,
    discoverRanges: old?.discoverRanges,
    knownIps: old && old.host !== primary && isIPv4(old.host) ? [old.host, ...(old.knownIps ?? [])].filter((x) => x !== primary).slice(0, 5) : (old?.knownIps ?? []),
    routes: [],
    autoRoutes: true,
    defaultDir: old?.defaultDir,
    mac: old?.mac,
    wolBroadcast: old?.wolBroadcast,
    wolRelayHostId: old?.wolRelayHostId,
    moonlight: { ...DEFAULT_MOONLIGHT, ...(old?.moonlight ?? {}), enabled: sunUp || !!old?.moonlight.enabled },
    sunshine: {
      ...DEFAULT_SUNSHINE,
      ...(old?.sunshine ?? {}),
      ...(sunUser && opts.sunshinePassword ? { username: sunUser, password: opts.sunshinePassword } : {}),
      restartCmd: old?.sunshine.restartCmd && old.sunshine.restartCmd !== DEFAULT_SUNSHINE.restartCmd ? old.sunshine.restartCmd : restartCmdFor(os)
    },
    forwards: old?.forwards ?? [],
    snippets: old?.snippets ?? [],
    notes: old?.notes,
    os,
    deviceId: id
  }
  host.routes = nextRoutes({ ...host, routes: (old?.routes ?? []).filter((r) => r.auto) }, learn) ?? (old?.routes ?? []).filter((r) => r.auto)
  // 手动添加的线路保留
  host.routes = [...host.routes.filter((r) => r.auto), ...(old?.routes ?? []).filter((r) => !r.auto)]
  store.putHost(host)
  lastOwn = JSON.parse(JSON.stringify(host))
  store.updateSettings({ shareDevice: true })
  return info()
}

/**
 * 一键「让其他电脑控制这台」：没开 SSH 服务就开（会弹出系统授权）→ 授权密钥 → 加入我的设备。
 * macOS 要用户自己在系统设置里打开「远程登录」，打开设置后先返回
 */
export async function enableControl(opts: ShareOptions): Promise<{ device: LocalDevice; message: string }> {
  store.ensureGroupKey()
  const port = sshPort()
  const sshUp = async (): Promise<boolean> => (await tcpProbe('127.0.0.1', port, 1500)) !== null
  if (!(await sshUp())) {
    const msg = await enableSsh()
    if (localOs() === 'macos') return { device: await info(), message: msg }
    for (let i = 0; i < 15 && !(await sshUp()); i++) await new Promise((r) => setTimeout(r, 1000))
    if (!(await sshUp())) throw new Error('SSH 服务还没有启动起来，稍等几秒再点一次')
  }
  const key = deviceKey(true)
  if (!key) throw new Error('没有可用的密钥')
  if (!(await loginTest(port, key))) {
    await authorizeKey()
    if (!(await loginTest(port, key)))
      throw new Error('已经授权了密钥，但还是登录不了本机：检查 SSH 服务是否允许密钥登录（PubkeyAuthentication）')
  }
  const device = await share(opts)
  return { device, message: '好了：其他电脑同步后就能控制这台电脑' }
}

/** 不再让其他设备控制：从我的设备里移除（已经写进 authorized_keys 的密钥、SSH 服务不动） */
export async function unshare(): Promise<LocalDevice> {
  const own = ownHost()
  store.updateSettings({ shareDevice: false })
  if (own) store.deleteHost(own.id)
  return info()
}

// ---------- 定时更新本机的地址 ----------
let refreshing = false

/** 地址、主机指纹有变化时写回配置（会同步到其他电脑）；没变化什么都不做 */
export async function refresh(): Promise<boolean> {
  if (refreshing || !store.getSettings().shareDevice) return false
  refreshing = true
  try {
    const before = ownHost()
    if (before) lastOwn = JSON.parse(JSON.stringify(before))
    // 先拉取同步目录里较新的配置：睡眠唤醒后直接写回，会用本机的旧配置盖掉别的电脑这段时间的修改
    const st = store.getSettings()
    if (st.syncDir && st.hasSyncPassword) await syncNow().catch(() => {})
    // 其他电脑经 SSH 写进本机信箱的更新也先读进来
    await syncLocal().catch(() => {})
    const own = ownHost()
    if (!own) {
      if ((store.getFull().removedDevices ?? []).includes(deviceId())) {
        // 在别的电脑上把这台从「我的设备」里删掉了：尊重那边的操作
        store.updateSettings({ shareDevice: false })
        return false
      }
      // 不是被删掉的：多台电脑同时改配置时，本机的记录被别的电脑的旧配置覆盖了，重新加回去
      refreshing = false
      await share({})
      return true
    }
    const learn = await localLearnInfo()
    const primary = pickPrimary(learn) ?? learn.tailscale
    const patch: Partial<HostConfig> = {}
    if (primary && primary !== own.host) {
      patch.host = primary
      if (isIPv4(own.host)) patch.knownIps = [own.host, ...(own.knownIps ?? [])].filter((x) => x !== primary).slice(0, 5)
    }
    const routes = nextRoutes({ ...own, host: primary ?? own.host }, learn)
    if (routes) patch.routes = routes
    const port = sshPort()
    if (own.port !== port) patch.port = port
    if ((await tcpProbe('127.0.0.1', port, 1500)) !== null) {
      const hk = await localHostKey(port)
      if (hk && hk.fingerprint !== own.hostKeyFingerprint) {
        patch.hostKeyFingerprint = hk.fingerprint
        patch.hostKey = hk.hostKey
      }
    }
    if (own.os !== localOs()) patch.os = localOs()
    if (!Object.keys(patch).length) return false
    store.patchHost(own.id, patch)
    return true
  } finally {
    refreshing = false
  }
}

// ---------- 其他主机：第一次连上时识别操作系统 ----------
const detecting = new Set<string>()

export function detectOs(hostId: string, client: Client | undefined): void {
  let h: HostConfig
  try {
    h = store.getHost(hostId)
  } catch {
    return
  }
  if (h.os || detecting.has(hostId)) return
  // Windows 自带的 OpenSSH 握手时会报出版本 OpenSSH_for_Windows_x.y
  const ver = String((client as unknown as { _remoteVer?: string } | undefined)?._remoteVer ?? '')
  if (/windows/i.test(ver)) {
    store.patchHost(hostId, { os: 'windows' })
    return
  }
  detecting.add(hostId)
  exec(hostId, 'uname -s', { timeoutMs: 10000 })
    .then((r) => {
      const out = r.stdout.trim()
      const os: HostOS | undefined = /^Darwin/i.test(out) ? 'macos' : /^Linux/i.test(out) ? 'linux' : /MINGW|MSYS|CYGWIN|Windows/i.test(out) ? 'windows' : undefined
      if (os && !store.getHost(hostId).os) store.patchHost(hostId, { os })
    })
    .catch(() => {})
    .finally(() => detecting.delete(hostId))
}

export function initDevice(): void {
  deviceId()
  lastOwn = ownHost()
  sshEvents.on('connected', (hostId: string, _t: unknown, client?: Client) => detectOs(hostId, client))
  const tick = (): void => void refresh().catch((e) => console.error('更新本机地址失败', e))
  setTimeout(tick, 5000)
  setInterval(tick, REFRESH_MS)
  powerMonitor.on('resume', () => setTimeout(tick, 15000))
  // 从同步目录拉到别的电脑的配置后，确认本机的记录还是最新的（多台电脑同时改配置时可能被覆盖）
  let pullTimer: ReturnType<typeof setTimeout> | null = null
  store.on('config-changed', (reason: string) => {
    if (reason !== 'sync-pull' && reason !== 'import') return
    if (pullTimer) clearTimeout(pullTimer)
    pullTimer = setTimeout(tick, 3000)
  })
}
