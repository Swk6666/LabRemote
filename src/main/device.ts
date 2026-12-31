// 「本机」：让我的其他设备控制这台电脑。
// 每台电脑在自己的 LabRemote 里打开一次：检测 SSH 服务和 Sunshine，把同步配置里的密钥授权给本机，
// 然后把本机（地址、主机指纹、系统、Sunshine 账号）作为一台主机写进同步配置，其他电脑同步后直接能连。
// 之后本机定时把自己当前的地址写回配置：IP 变了，其他电脑同步后也跟着变。
import { execFile, spawn } from 'node:child_process'
import { promises as fs, existsSync, readFileSync, readdirSync, statSync, accessSync, constants as fsc } from 'node:fs'
import { homedir, hostname, networkInterfaces, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { Client } from 'ssh2'
import { net, powerMonitor, shell } from 'electron'
import { DEFAULT_MOONLIGHT, DEFAULT_SUNSHINE, newId, type HostConfig, type HostOS, type LocalDevice, type RouteKind, type SunshineInstallProgress } from '../shared/types'
import { extractGitHubReleaseTag, fetchWithFallback } from './github'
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
const SUNSHINE_RELEASE_PAGE = 'https://github.com/SunshineStream/Sunshine/releases/latest'
const SUNSHINE_RELEASE_API = 'https://api.github.com/repos/SunshineStream/Sunshine/releases/latest'
const SUNSHINE_IDLE_TIMEOUT_MS = 45_000
/** 检查地址有没有变的间隔 */
const REFRESH_MS = 60_000

export const sunshineInstallEvents = new EventEmitter()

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

/** 本机在「我的设备」里对应的个人主机（排除共享组里的公用主机条目） */
export function ownHost(): HostConfig | undefined {
  const id = store.getSettings().deviceId
  return id ? store.getFull().hosts.find((h) => h.deviceId === id && !h.isSharedHost && !h.sharedGroupId) : undefined
}

/** 本机 SSH 服务的端口（测试时可以用环境变量改） */
export function sshPort(): number {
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
  if (et?.running) {
    info.easytier = et.ip
    info.easytiers = et.ip ? [et.ip] : undefined
  }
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
export function localHostKey(port: number): Promise<{ fingerprint: string; hostKey: string } | null> {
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
export async function runElevatedPowerShell(script: string): Promise<void> {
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

/** Windows：生成开启 OpenSSH Server + 管理员公钥授权的 PowerShell 片段（供单次 UAC 合并执行） */
export async function windowsSshAndKeySnippet(): Promise<{ snippet: string; adminKeyId?: string }> {
  const key = deviceKey(true)
  const admin = await isWindowsAdmin()
  const snippet = `  $cap = Get-WindowsCapability -Online | Where-Object { $_.Name -like 'OpenSSH.Server*' } | Select-Object -First 1
  if ($cap -and $cap.State -ne 'Installed') { Add-WindowsCapability -Online -Name $cap.Name | Out-Null }
  Set-Service -Name sshd -StartupType Automatic
  Start-Service sshd
  if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null
  }
  New-Item -Path 'HKLM:\\SOFTWARE\\OpenSSH' -Force | Out-Null
  New-ItemProperty -Path 'HKLM:\\SOFTWARE\\OpenSSH' -Name DefaultShell -Value "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -PropertyType String -Force | Out-Null
${admin && key ? windowsAdminKeyScript(key.publicKey) : ''}`
  return { snippet, adminKeyId: admin && key ? key.id : undefined }
}

/** Windows：生成写入 Sunshine 账号并重启服务的 PowerShell 片段（供单次 UAC 合并执行） */
export function windowsSunshineCredsSnippet(username: string, password: string): string {
  return `  $sunExe = @((Join-Path $env:ProgramFiles 'Sunshine\\sunshine.exe'), (Join-Path ${psq(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)')} 'Sunshine\\sunshine.exe')) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if ($sunExe) {
    try { Stop-Service -Name SunshineService -Force -ErrorAction SilentlyContinue } catch {}
    Get-Process -Name sunshine -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
    & $sunExe --creds ${psq(username)} ${psq(password)}
    if ($LASTEXITCODE -ne 0) { throw "sunshine --creds exited with $LASTEXITCODE" }
    $svc = Get-Service -Name SunshineService -ErrorAction SilentlyContinue
    if ($svc) { Start-Service -Name SunshineService } else { Start-Process -FilePath $sunExe -WindowStyle Hidden }
  }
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
async function findSunshineCmd(): Promise<{ bin: string; prefix: string[]; configDir: string; flatpak?: boolean } | null> {
  const os = localOs()
  if (os === 'windows') {
    for (const pf of [process.env['ProgramFiles'] ?? 'C:\\Program Files', process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)']) {
      const exe = join(pf, 'Sunshine', 'sunshine.exe')
      if (existsSync(exe)) return { bin: exe, prefix: [], configDir: join(pf, 'Sunshine', 'config') }
    }
    return null
  }
  if (os === 'macos') {
    const cfg = join(homedir(), '.config', 'sunshine')
    for (const p of ['/Applications/Sunshine.app/Contents/MacOS/sunshine', '/opt/homebrew/bin/sunshine', '/usr/local/bin/sunshine']) {
      if (existsSync(p)) return { bin: p, prefix: [], configDir: cfg }
    }
    const w = await run('sh', ['-c', 'command -v sunshine'], 4000)
    const found = w.code === 0 ? w.out.trim().split(/\r?\n/)[0] : ''
    return found ? { bin: found, prefix: [], configDir: cfg } : null
  }
  // Linux：优先原生命令，其次 Flatpak
  const w = await run('sh', ['-c', 'command -v sunshine'], 4000)
  const native = w.code === 0 ? w.out.trim().split(/\r?\n/)[0] : ['/usr/bin/sunshine', '/usr/local/bin/sunshine'].find((p) => existsSync(p))
  if (native) return { bin: native, prefix: [], configDir: join(homedir(), '.config', 'sunshine') }
  const fp = await run('flatpak', ['info', 'dev.lizardbyte.app.Sunshine'], 4000)
  if (fp.code === 0) {
    return {
      bin: 'flatpak',
      prefix: ['run', 'dev.lizardbyte.app.Sunshine'],
      configDir: join(homedir(), '.var', 'app', 'dev.lizardbyte.app.Sunshine', 'config', 'sunshine'),
      flatpak: true
    }
  }
  return null
}

export function sunshineInstalled(): Promise<boolean> {
  return findSunshineCmd().then((c) => !!c)
}

export function findSunshineConfigDir(): Promise<string | null> {
  return findSunshineCmd().then((c) => c?.configDir ?? null)
}

/** 检查本机 Sunshine 是否已经初始化过网页账号（读取 sunshine_state.json 的 username/password 字段） */
export async function sunshineHasLocalCreds(): Promise<boolean> {
  const cmd = await findSunshineCmd()
  const dirs = new Set<string>()
  if (cmd) dirs.add(cmd.configDir)
  if (localOs() === 'windows') {
    const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files'
    const local = process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local')
    dirs.add(join(pf, 'Sunshine', 'config'))
    dirs.add(join(local, 'sunshine'))
  } else {
    dirs.add(join(homedir(), '.config', 'sunshine'))
  }
  for (const dir of dirs) {
    const f = join(dir, 'sunshine_state.json')
    if (!existsSync(f)) continue
    try {
      const data = JSON.parse(readFileSync(f, 'utf8')) as { username?: string; password?: string }
      if (data.username && data.password) return true
    } catch {
      /* 权限不足或文件损坏 */
    }
  }
  return false
}

/** 生成干净的纯字母数字密码（避开 Sunshine 网页和命令行转义坑） */
export function generateSunshinePassword(len = 16): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  const buf = randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i++) out += chars[buf[i] % chars.length]
  return out
}

export function dirNeedsOwnershipFix(dir: string, depth = 0): boolean {
  if (!existsSync(dir)) return false
  try {
    accessSync(dir, fsc.W_OK | fsc.R_OK)
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1
    const st = statSync(dir)
    if (uid >= 0 && st.uid !== uid) return true
    if (st.isDirectory() && depth < 2) {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name)
        accessSync(p, fsc.W_OK | fsc.R_OK)
        const cst = statSync(p)
        if (uid >= 0 && cst.uid !== uid) return true
        if (cst.isDirectory() && dirNeedsOwnershipFix(p, depth + 1)) return true
      }
    }
    return false
  } catch {
    return true
  }
}

/**
 * 一键配置/重设本机 Sunshine 网页账号并重启服务（绕开浏览器欢迎页卡住/证书缓存问题）：
 * - 停止正在运行的 Sunshine
 * - Linux 下如果 ~/.config/sunshine 被 root 占用则自动 chown 修复权限
 * - 执行 `sunshine --creds <username> <password>`（直接参数数组调用，无注入风险）
 * - 重新启动 Sunshine 并校验 /api/apps 登录通过
 * - 如果本机已加入「我的设备」，自动把账号同步保存进配置
 */
export async function setupSunshineCreds(opts: { username?: string; password?: string } = {}): Promise<{
  username: string
  password: string
  generated: boolean
  message: string
}> {
  const cmd = await findSunshineCmd()
  if (!cmd) throw new Error('这台电脑还没有安装 Sunshine：请先安装 Sunshine 后再试')

  const generated = !(opts.username?.trim() && opts.password)
  const username = opts.username?.trim() || 'labremote'
  const password = opts.password || generateSunshinePassword(16)

  // 如果 Sunshine 正在运行且该账号已经能直接登录，就不折腾重启
  if (!generated && (await verifySunshine(username, password).catch(() => false))) {
    store.setLocalSunshineCreds({ username, password })
    const own = ownHost()
    if (own) {
      store.patchHost(own.id, {
        moonlight: { ...own.moonlight, enabled: true },
        sunshine: { ...own.sunshine, username, password }
      })
    }
    return { username, password, generated: false, message: 'Sunshine 账号校验通过，已保存' }
  }

  const os = localOs()
  if (os === 'linux') {
    const stopCmd = cmd.flatpak
      ? 'flatpak kill dev.lizardbyte.app.Sunshine 2>/dev/null || true; pkill -x sunshine 2>/dev/null || true'
      : 'systemctl --user stop app-dev.lizardbyte.app.Sunshine.service sunshine 2>/dev/null || true; pkill -x sunshine 2>/dev/null || true'
    await run('sh', ['-c', stopCmd], 10_000)
    for (let i = 0; i < 15; i++) {
      if ((await run('pgrep', ['-x', 'sunshine'], 2000)).code !== 0) break
      await new Promise((r) => setTimeout(r, 200))
    }
    if (dirNeedsOwnershipFix(cmd.configDir)) {
      const u = userInfo().username
      const q = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`
      const fix = await run('pkexec', ['chown', '-R', `${u}:${u}`, cmd.configDir], 60_000)
      if (fix.code !== 0) throw new Error(`修复 ${cmd.configDir} 权限失败（可手动执行 sudo chown -R ${q(u + ':' + u)} ${q(cmd.configDir)}）`)
    }
    const setRes = await run(cmd.bin, [...cmd.prefix, '--creds', username, password], 15_000)
    if (setRes.code !== 0) throw new Error(`写入 Sunshine 账号失败：${setRes.out.trim().slice(-240)}`)

    // 优先通过 systemd --user 启用并启动（首次安装 .deb 后 enable 会顺带建好 sunshine.service 别名和开机自启）；无 user unit 时后台拉起
    const startCmd = cmd.flatpak
      ? 'false'
      : 'systemctl --user daemon-reload 2>/dev/null || true; systemctl --user enable app-dev.lizardbyte.app.Sunshine.service 2>/dev/null || true; systemctl --user start app-dev.lizardbyte.app.Sunshine.service 2>/dev/null || systemctl --user start sunshine 2>/dev/null'
    const started = await run('sh', ['-c', startCmd], 15_000)
    if (started.code !== 0) {
      const child = spawn(cmd.bin, cmd.prefix, { detached: true, stdio: 'ignore' })
      child.unref()
    }
  } else if (os === 'windows') {
    await runElevatedPowerShell(`  try { Stop-Service -Name SunshineService -Force -ErrorAction SilentlyContinue } catch {}
  Get-Process -Name sunshine -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 500
  & ${psq(cmd.bin)} --creds ${psq(username)} ${psq(password)}
  if ($LASTEXITCODE -ne 0) { throw "sunshine --creds exited with $LASTEXITCODE" }
  $svc = Get-Service -Name SunshineService -ErrorAction SilentlyContinue
  if ($svc) { Start-Service -Name SunshineService } else { Start-Process -FilePath ${psq(cmd.bin)} -WindowStyle Hidden }`)
  } else {
    // macOS
    await run('sh', ['-c', 'pkill -x sunshine 2>/dev/null || true'], 6000)
    for (let i = 0; i < 10; i++) {
      if ((await run('pgrep', ['-x', 'sunshine'], 2000)).code !== 0) break
      await new Promise((r) => setTimeout(r, 200))
    }
    const setRes = await run(cmd.bin, [...cmd.prefix, '--creds', username, password], 15_000)
    if (setRes.code !== 0) throw new Error(`写入 Sunshine 账号失败：${setRes.out.trim().slice(-240)}`)
    if (existsSync('/Applications/Sunshine.app')) {
      await run('open', ['-g', '-a', 'Sunshine'], 5000)
    } else {
      const child = spawn(cmd.bin, cmd.prefix, { detached: true, stdio: 'ignore' })
      child.unref()
    }
  }

  // 等待 Sunshine 网页接口就绪并验证登录（systemd unit 内置 ExecStartPre=/bin/sleep 5，预留 18 秒）
  let ok = false
  for (let i = 0; i < 36; i++) {
    if (await verifySunshine(username, password).catch(() => false)) {
      ok = true
      break
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  if (!ok) {
    throw new Error('已写入 Sunshine 账号并尝试重启，但等待 Sunshine 接口就绪超时，请确认 Sunshine 已启动后点「重新检测」')
  }

  store.setLocalSunshineCreds({ username, password })
  const own = ownHost()
  if (own) {
    store.patchHost(own.id, {
      moonlight: { ...own.moonlight, enabled: true },
      sunshine: { ...own.sunshine, username, password }
    })
  }
  return {
    username,
    password,
    generated,
    message: generated
      ? `已自动初始化 Sunshine 账号（${username}）并重启生效，其他电脑现在可直接一键配对远程桌面`
      : `已写入 Sunshine 账号（${username}）并重启生效`
  }
}

/** 启动已安装但未运行的本机 Sunshine（不修改已有账号） */
export async function ensureSunshineRunningIfInstalled(): Promise<boolean> {
  if ((await tcpProbe('127.0.0.1', SUNSHINE_STREAM_PORT, 800)) !== null) return true
  const cmd = await findSunshineCmd()
  if (!cmd) return false
  const os = localOs()
  if (os === 'linux') {
    const startCmd = cmd.flatpak
      ? 'false'
      : 'systemctl --user daemon-reload 2>/dev/null || true; systemctl --user enable app-dev.lizardbyte.app.Sunshine.service 2>/dev/null || true; systemctl --user start app-dev.lizardbyte.app.Sunshine.service 2>/dev/null || systemctl --user start sunshine 2>/dev/null'
    const r = await run('sh', ['-c', startCmd], 15_000)
    if (r.code !== 0) {
      const child = spawn(cmd.bin, cmd.prefix, { detached: true, stdio: 'ignore' })
      child.unref()
    }
  } else if (os === 'macos') {
    if (existsSync('/Applications/Sunshine.app')) await run('open', ['-g', '-a', 'Sunshine'], 5000)
    else {
      const child = spawn(cmd.bin, cmd.prefix, { detached: true, stdio: 'ignore' })
      child.unref()
    }
  }
  for (let i = 0; i < 24; i++) {
    if ((await tcpProbe('127.0.0.1', SUNSHINE_STREAM_PORT, 500)) !== null) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

// ---------- Sunshine 自动安装（Ubuntu/Debian & Windows） ----------
export interface SunshineReleaseAsset {
  name: string
  size: number
  browser_download_url: string
}

export interface OsReleaseInfo {
  id?: string
  idLike?: string
  versionId?: string
  codename?: string
  ubuntuCodename?: string
}

const UBUNTU_CODENAME_VER: Record<string, string> = {
  focal: '20.04',
  jammy: '22.04',
  noble: '24.04',
  oracular: '24.10',
  plucky: '25.04',
  questing: '25.10',
  resolute: '26.04'
}

export function parseOsRelease(text: string): OsReleaseInfo {
  const map: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
    if (!m) continue
    map[m[1]] = m[2].replace(/^['"]|['"]$/g, '').trim()
  }
  return {
    id: map.ID?.toLowerCase(),
    idLike: map.ID_LIKE?.toLowerCase(),
    versionId: map.VERSION_ID,
    codename: map.VERSION_CODENAME?.toLowerCase(),
    ubuntuCodename: map.UBUNTU_CODENAME?.toLowerCase()
  }
}

function readLocalOsRelease(): OsReleaseInfo {
  try {
    if (existsSync('/etc/os-release')) return parseOsRelease(readFileSync('/etc/os-release', 'utf8'))
  } catch {
    /* ignore */
  }
  return {}
}

/** 当前电脑是否带有图形桌面环境（无桌面纯服务器不自动装 Sunshine） */
export function hasGraphicalDesktop(): boolean {
  const os = localOs()
  if (os === 'windows' || os === 'macos') return true
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY || process.env.XDG_CURRENT_DESKTOP || process.env.DESKTOP_SESSION) return true
  const desktopBins = [
    '/usr/sbin/gdm3',
    '/usr/sbin/lightdm',
    '/usr/sbin/sddm',
    '/usr/bin/gnome-shell',
    '/usr/bin/plasmashell',
    '/usr/bin/xfce4-session',
    '/usr/bin/mate-session',
    '/usr/bin/cinnamon-session',
    '/usr/bin/sway',
    '/usr/bin/Hyprland'
  ]
  return desktopBins.some((p) => existsSync(p))
}

/** 当前系统是否支持自动下载并安装 Sunshine */
export function canAutoInstallSunshine(): boolean {
  const os = localOs()
  if (os === 'windows') return process.arch === 'x64' || process.arch === 'arm64'
  if (os === 'linux') return (process.arch === 'x64' || process.arch === 'arm64') && existsSync('/usr/bin/apt-get')
  return false
}

/** 根据系统/发行版/架构从 Sunshine Release 资产里挑出最匹配的安装包 */
export function pickSunshineAsset(
  assets: SunshineReleaseAsset[],
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  osRel?: OsReleaseInfo
): SunshineReleaseAsset | undefined {
  const clean = assets.filter((a) => !/debug/i.test(a.name))
  if (platform === 'win32') {
    if (arch === 'arm64') {
      return (
        clean.find((a) => /windows.*arm64.*installer\.(msi|exe)$/i.test(a.name)) ??
        clean.find((a) => /arm64.*\.(msi|exe)$/i.test(a.name))
      )
    }
    if (arch === 'x64') {
      return (
        clean.find((a) => /windows.*(amd64|x86_64).*installer\.(msi|exe)$/i.test(a.name)) ??
        clean.find((a) => /windows.*installer\.(msi|exe)$/i.test(a.name) && !/arm64/i.test(a.name))
      )
    }
    return undefined
  }

  if (platform === 'linux') {
    const debArch = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'amd64' : ''
    if (!debArch) return undefined
    const debs = clean.filter((a) => new RegExp(`[_-]${debArch}\\.deb$`, 'i').test(a.name))
    if (!debs.length) return undefined

    const rel = osRel ?? readLocalOsRelease()
    const isUbuntuFamily = rel.id === 'ubuntu' || !!rel.ubuntuCodename || /\bubuntu\b/.test(rel.idLike ?? '')
    const targetUbuntuVer =
      (rel.id === 'ubuntu' && rel.versionId) ||
      (rel.ubuntuCodename ? UBUNTU_CODENAME_VER[rel.ubuntuCodename] : undefined) ||
      (isUbuntuFamily && rel.codename ? UBUNTU_CODENAME_VER[rel.codename] : undefined)

    // 1. 精确匹配 Ubuntu 版本（如 ubuntu24.04 / ubuntu-24.04）
    if (targetUbuntuVer) {
      const escaped = targetUbuntuVer.replace('.', '\\.')
      const exact = debs.find((a) => new RegExp(`ubuntu[-+]?${escaped}(?=[_.-])`, 'i').test(a.name))
      if (exact) return exact
    }

    // 2. Debian 按代号精确匹配（如 debiantrixie / debian-bookworm）
    if (rel.id === 'debian' && rel.codename) {
      const exactDeb = debs.find((a) => new RegExp(`debian[-+]?${rel.codename}`, 'i').test(a.name))
      if (exactDeb) return exactDeb
    }

    // 3. Ubuntu 系版本回退：挑 <= 当前版本的最大 LTS（避免在旧系统装上要求更高 glibc 的新版包）
    const ubuntuDebs = debs
      .map((a) => {
        const m = /ubuntu[-+]?(\d+\.\d+)/i.exec(a.name)
        return m ? { asset: a, ver: parseFloat(m[1]) } : null
      })
      .filter((x): x is { asset: SunshineReleaseAsset; ver: number } => !!x)
      .sort((a, b) => a.ver - b.ver)

    if (targetUbuntuVer && ubuntuDebs.length) {
      const targetNum = parseFloat(targetUbuntuVer)
      const le = ubuntuDebs.filter((x) => x.ver <= targetNum)
      if (le.length) return le[le.length - 1].asset
      return ubuntuDebs[0].asset
    }

    // 4. Debian 回退到任意 debian 包，最后回退到最兼容的 Ubuntu LTS 包
    if (rel.id === 'debian') {
      const anyDeb = debs.find((a) => /debian/i.test(a.name))
      if (anyDeb) return anyDeb
    }
    return ubuntuDebs[0]?.asset ?? debs[0]
  }
  return undefined
}

async function fetchSunshineAssets(): Promise<SunshineReleaseAsset[]> {
  // 优先走 GitHub Release HTML 重定向 + expanded_assets，绕开共享代理 IP 下的 GitHub API 60 次/小时限流
  try {
    const page = await fetchWithFallback(SUNSHINE_RELEASE_PAGE, { headers: { 'User-Agent': 'LabRemote' } })
    const parsed = page.ok ? extractGitHubReleaseTag(page.url, await page.text()) : null
    if (parsed) {
      const { repo, tag } = parsed
      const exp = await fetchWithFallback(`https://github.com/${repo}/releases/expanded_assets/${encodeURIComponent(tag)}`, {
        headers: { 'User-Agent': 'LabRemote' }
      })
      if (exp.ok) {
        const html = await exp.text()
        const seen = new Set<string>()
        const out: SunshineReleaseAsset[] = []
        for (const m of html.matchAll(/href="(\/[^/]+\/[^/]+\/releases\/download\/[^"]+)"/g)) {
          if (seen.has(m[1])) continue
          seen.add(m[1])
          out.push({
            name: decodeURIComponent(m[1].split('/').pop() ?? ''),
            size: 0,
            browser_download_url: `https://github.com${m[1]}`
          })
        }
        if (out.length) return out
      }
    }
  } catch {
    /* 失败时回退 GitHub API */
  }
  const res = await fetchWithFallback(SUNSHINE_RELEASE_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'LabRemote' }
  })
  if (!res.ok) throw new Error(`获取 Sunshine 最新版本失败（HTTP ${res.status}）`)
  const rel = (await res.json()) as { assets?: SunshineReleaseAsset[] }
  if (!rel.assets?.length) throw new Error('Sunshine Release 里没有可用安装包')
  return rel.assets
}

async function downloadSunshineAsset(
  asset: SunshineReleaseAsset,
  dest: string,
  emit: (p: SunshineInstallProgress) => void
): Promise<void> {
  const ac = new AbortController()
  let idle = setTimeout(() => ac.abort(), SUNSHINE_IDLE_TIMEOUT_MS)
  const fh = await fs.open(dest, 'w')
  let received = 0
  let total = asset.size || 0
  try {
    const res = await net.fetch(asset.browser_download_url, { headers: { 'User-Agent': 'LabRemote' }, signal: ac.signal })
    if (!res.ok || !res.body) throw new Error(`下载 Sunshine 失败（HTTP ${res.status}）`)
    total = Number(res.headers.get('content-length')) || total
    let lastReport = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      clearTimeout(idle)
      idle = setTimeout(() => ac.abort(), SUNSHINE_IDLE_TIMEOUT_MS)
      await fh.write(value)
      received += value.length
      if (Date.now() - lastReport > 250) {
        lastReport = Date.now()
        emit({ phase: 'download', received, total, message: `正在下载 Sunshine（${asset.name}）…` })
      }
    }
  } catch (e) {
    if (ac.signal.aborted) throw new Error('下载 Sunshine 超时，请检查网络或 Clash 代理')
    throw e
  } finally {
    clearTimeout(idle)
    await fh.close()
  }
  if (total && received < total) throw new Error('Sunshine 安装包下载不完整，网络可能中断')
  emit({ phase: 'download', received, total: total || received, message: 'Sunshine 下载完成，正在安装…' })
}

/** 仅下载匹配本机的 Sunshine 安装包到临时目录（不触发提权，供一键配置提前下载并合并到单次授权里） */
export async function downloadSunshinePackage(
  emit: (p: SunshineInstallProgress) => void
): Promise<{ pkgPath: string; ext: '.deb' | '.msi' | '.exe'; assetName: string }> {
  if (!canAutoInstallSunshine()) {
    throw new Error('当前系统暂不支持自动安装 Sunshine，请点「下载 Sunshine」手动安装后再点「一键初始化账号」')
  }
  emit({ phase: 'download', message: '正在获取 Sunshine 最新版本…' })
  const assets = await fetchSunshineAssets()
  const asset = pickSunshineAsset(assets)
  if (!asset) throw new Error('没有找到匹配当前系统的 Sunshine 安装包，请手动下载安装')

  const ext: '.deb' | '.msi' | '.exe' = asset.name.toLowerCase().endsWith('.deb')
    ? '.deb'
    : asset.name.toLowerCase().endsWith('.msi')
      ? '.msi'
      : '.exe'
  const pkgPath = join(tmpdir(), `labremote-sunshine-${Date.now()}${ext}`)
  try {
    await downloadSunshineAsset(asset, pkgPath, emit)
    if (localOs() === 'linux') await fs.chmod(pkgPath, 0o644).catch(() => {})
    return { pkgPath, ext, assetName: asset.name }
  } catch (e) {
    await fs.unlink(pkgPath).catch(() => {})
    throw e
  }
}

let runningSunshineInstall: Promise<{ username: string; password: string; installed: boolean; message: string }> | null = null

/**
 * 一键自动下载安装本机 Sunshine（Ubuntu/Debian .deb 或 Windows .msi/.exe），并立刻初始化网页账号、启用自启服务。
 * 已安装时直接进入账号初始化流程。
 */
export function installSunshine(opts: {
  username?: string
  password?: string
  onProgress?: (p: SunshineInstallProgress) => void
} = {}): Promise<{ username: string; password: string; installed: boolean; message: string }> {
  if (runningSunshineInstall) return runningSunshineInstall
  const emit = (p: SunshineInstallProgress): void => {
    sunshineInstallEvents.emit('progress', p)
    opts.onProgress?.(p)
  }
  const p = (async () => {
    try {
      let installedNow = false
      if (!(await sunshineInstalled())) {
        if (!canAutoInstallSunshine()) {
          throw new Error('当前系统暂不支持自动安装 Sunshine，请点「下载 Sunshine」手动安装后再点「一键初始化账号」')
        }
        emit({ phase: 'download', message: '正在获取 Sunshine 最新版本…' })
        const assets = await fetchSunshineAssets()
        const asset = pickSunshineAsset(assets)
        if (!asset) throw new Error('没有找到匹配当前系统的 Sunshine 安装包，请手动下载安装')

        const os = localOs()
        const ext = asset.name.toLowerCase().endsWith('.deb')
          ? '.deb'
          : asset.name.toLowerCase().endsWith('.msi')
            ? '.msi'
            : '.exe'
        const pkgPath = join(tmpdir(), `labremote-sunshine-${Date.now()}${ext}`)
        try {
          await downloadSunshineAsset(asset, pkgPath, emit)
          if (os === 'linux') {
            await fs.chmod(pkgPath, 0o644).catch(() => {})
            emit({ phase: 'install', message: '正在安装 Sunshine（会弹出一次系统管理员授权，自动补齐依赖）…' })
            const script =
              'DEBIAN_FRONTEND=noninteractive apt-get update -qq || true; DEBIAN_FRONTEND=noninteractive apt-get install -y "$1" || (dpkg -i "$1" && DEBIAN_FRONTEND=noninteractive apt-get install -f -y)'
            const r = await run('pkexec', ['sh', '-c', script, '_', pkgPath], 300_000)
            if (r.code === 126 || r.code === 127) throw new Error('已取消管理员授权，未安装 Sunshine')
            if (r.code !== 0) throw new Error(`安装 Sunshine 失败：${r.out.trim().slice(-260)}`)
          } else if (os === 'windows') {
            emit({ phase: 'install', message: '正在安装 Sunshine（会弹出管理员确认）…' })
            if (ext === '.msi') {
              await runElevatedPowerShell(
                `  $p = Start-Process msiexec.exe -ArgumentList '/i', ${psq(pkgPath)}, '/qn', '/norestart' -Wait -PassThru\n  if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { throw "msiexec exited with $($p.ExitCode)" }`
              )
            } else {
              await runElevatedPowerShell(
                `  $p = Start-Process -FilePath ${psq(pkgPath)} -ArgumentList '/S' -Wait -PassThru\n  if ($p.ExitCode -ne 0) { throw "installer exited with $($p.ExitCode)" }`
              )
            }
          }
        } finally {
          await fs.unlink(pkgPath).catch(() => {})
        }

        for (let i = 0; i < 10; i++) {
          if (await sunshineInstalled()) break
          await new Promise((r) => setTimeout(r, 500))
        }
        if (!(await sunshineInstalled())) throw new Error('Sunshine 安装完成但未检测到程序，请重启后再试')
        installedNow = true
      }

      emit({ phase: 'setup', message: '正在初始化 Sunshine 网页账号并启动自启服务…' })
      const setup = await setupSunshineCreds({ username: opts.username, password: opts.password })
      const message = installedNow
        ? `已自动安装 Sunshine、初始化账号（${setup.username}）并启动自启服务`
        : setup.message
      emit({ phase: 'done', message })
      return { username: setup.username, password: setup.password, installed: installedNow, message }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      emit({ phase: 'error', message: msg })
      throw e
    }
  })()
  runningSunshineInstall = p
  p.finally(() => {
    if (runningSunshineInstall === p) runningSunshineInstall = null
  }).catch(() => {})
  return p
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
  return SUNSHINE_RELEASE_PAGE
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
  const [sshUp, sunUp, sunInst, sunInit, ml, learn, akp, tailscale, easytier, proxyTun] = await Promise.all([
    tcpProbe('127.0.0.1', port, 1500),
    tcpProbe('127.0.0.1', SUNSHINE_STREAM_PORT, 1500),
    sunshineInstalled(),
    sunshineHasLocalCreds().catch(() => false),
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
  const srvCfg = store.getSettings().sharedHostServer
  const srvMesh = srvCfg ? easytier?.sharedMeshes?.find((m) => m.groupId === srvCfg.groupId) : undefined
  const hasSunAcct = !!(own?.sunshine.username && own.sunshine.password) || (!own && !!store.getLocalSunshineCreds())
  const sharedServer = srvCfg
    ? { ...srvCfg, autoPairReady: srvCfg.shareDesktop && hasSunAcct && sunUp !== null, running: !!srvMesh?.running, sharedIp: srvMesh?.ip }
    : undefined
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
      hasAccount: !!(own?.sunshine.username && own.sunshine.password) || (!own && !!store.getLocalSunshineCreds()),
      initialized: sunInit,
      canAutoInstall: canAutoInstallSunshine(),
      hasDesktop: hasGraphicalDesktop()
    },
    moonlight: !!ml,
    tailscale,
    easytier: easytier ? { ...easytier, groupMatched: isLocalEasyTierGroupMatched(easytier.networkName) } : undefined,
    proxyTun,
    primary,
    addresses,
    keyName: key?.name,
    sharedServer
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
  let sunUser = opts.sunshineUser?.trim()
  let sunPass = opts.sunshinePassword
  const old = ownHost() ?? (lastOwn?.deviceId === id ? lastOwn : undefined)
  const sunInstalled = await sunshineInstalled()
  if (sunUser && sunPass) {
    // 填了账号密码：先直接校验；不通过（例如刚装好卡在欢迎页、或想重置密码）时自动用 sunshine --creds 写入并重启
    const verified = await verifySunshine(sunUser, sunPass).catch(() => false)
    if (!verified) {
      if (sunInstalled) {
        await setupSunshineCreds({ username: sunUser, password: sunPass })
      } else {
        throw new Error('Sunshine 账号或密码不对（且未在本机找到 sunshine 命令）')
      }
    } else {
      store.setLocalSunshineCreds({ username: sunUser, password: sunPass })
    }
  } else if (sunInstalled && !(old?.sunshine.username && old.sunshine.password)) {
    const cached = store.getLocalSunshineCreds()
    if (cached) {
      await ensureSunshineRunningIfInstalled().catch(() => false)
      if (await verifySunshine(cached.username, cached.password).catch(() => false)) {
        // 之前通过「一键配置跨网直连」或「一键初始化账号」已配好，直接沿用
        sunUser = cached.username
        sunPass = cached.password
      }
    }
    if (!sunUser && !(await sunshineHasLocalCreds())) {
      // 装了全新未初始化的 Sunshine：自动生成随机账号密码并用 sunshine --creds 初始化，免去浏览器配置
      const res = await setupSunshineCreds()
      sunUser = res.username
      sunPass = res.password
    }
  }
  const learn = await localLearnInfo()
  const primary = pickPrimary(learn) ?? learn.tailscale ?? learn.v6[0]?.address
  if (!primary) throw new Error('这台电脑现在没有联网')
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
    moonlight: { ...DEFAULT_MOONLIGHT, ...(old?.moonlight ?? {}), enabled: sunUp || sunInstalled || !!old?.moonlight.enabled },
    sunshine: {
      ...DEFAULT_SUNSHINE,
      ...(old?.sunshine ?? {}),
      ...(sunUser && sunPass ? { username: sunUser, password: sunPass } : {}),
      restartCmd:
        old?.sunshine.restartCmd &&
        old.sunshine.restartCmd !== DEFAULT_SUNSHINE.restartCmd &&
        old.sunshine.restartCmd !== 'systemctl --user restart sunshine'
          ? old.sunshine.restartCmd
          : restartCmdFor(os)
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
