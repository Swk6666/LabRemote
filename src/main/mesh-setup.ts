// 一键配置跨网直连（EasyTier + Clash Verge TUN 共存）：
// 在仅有 Clash Verge 的新电脑上，点一下按钮自动完成：
//   1. 检测并安全配置 Clash Verge TUN 共存（自动备份，保留原有置顶规则如 CLAUDE-IP-GUARD）
//   2. 从 GitHub Releases 自动下载并安装当前平台的 EasyTier（走 Electron 网络栈，跟随系统代理）
//   3. 从设备组密钥（groupKey）自动派生唯一的加密网络名/密码，自动分配 10.126.126.x 虚拟 IP 并校验配置
//   4. 弹出一次原生管理员授权框，注册并启动开机自启后台服务（macOS LaunchDaemon / Linux systemd / Windows 计划任务）
//   5. 等待虚拟网卡上线后刷新本机地址并同步给其他设备
import { execFile } from 'node:child_process'
import { createHash, hkdfSync, scryptSync } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, promises as fs, readFileSync } from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { net } from 'electron'
import type { LocalEasyTierStatus, MeshSetupProgress } from '../shared/types'
import { extractGitHubReleaseTag, fetchWithFallback } from './github'
import { store, type AdminVaultConfig, type SharedGroupFull } from './store'
import { clearEasyTierCache, fixClashVergeTun, getEasyTierStatus, getProxyTunStatus } from './network-helper'
import {
  canAutoInstallSunshine,
  deviceId,
  ensureSunshineRunningIfInstalled,
  hasGraphicalDesktop,
  installSunshine,
  ownHost,
  refresh as refreshDevice,
  setupSunshineCreds,
  sunshineHasLocalCreds,
  sunshineInstalled
} from './device'
import { syncAll as peerSyncAll } from './peersync'
import { ensureMeshSyncServer } from './mesh-sync'

export const meshEvents = new EventEmitter()

let lastProgress: MeshSetupProgress | null = null

export function getSetupProgress(): MeshSetupProgress | null {
  return lastProgress
}

export function emitSetupProgress(p: MeshSetupProgress): void {
  lastProgress = p
  meshEvents.emit('progress', p)
}

const RELEASE_API = 'https://api.github.com/repos/EasyTier/EasyTier/releases/latest'
const RELEASE_PAGE = 'https://github.com/EasyTier/EasyTier/releases/latest'
const IDLE_TIMEOUT_MS = 60_000

/** 经实测 0 丢包、低延迟且允许中转的国内公共引导/中继节点（直连 IP，避开 Clash fake-ip 污染） */
export const DEFAULT_EASYTIER_PEERS = [
  'tcp://47.103.35.100:11010',
  'tcp://183.230.36.171:11010',
  'tcp://101.251.179.30:11010'
]

/** 国内 STUN 服务器（直连 IP，确保公司/校园分流网络下识别出真实国内出口 IP） */
export const DEFAULT_EASYTIER_STUNS = [
  '111.206.174.3:3478',
  '106.13.248.6:3478'
]

export interface ReleaseAsset {
  name: string
  size: number
  browser_download_url: string
}

export const PASSPHRASE_MIN_LEN = 10

/** 校验个人设备组口令强度（防止公共节点房间被弱口令碰撞） */
export function validatePassphrase(raw: string): string {
  const s = raw.trim()
  if (s.length < PASSPHRASE_MIN_LEN) {
    throw new Error(`设备组口令至少需要 ${PASSPHRASE_MIN_LEN} 个字符（建议 12 位以上字母 + 数字）`)
  }
  if (/^(.)\1+$/.test(s)) {
    throw new Error('口令不能全为重复字符，请换一个更强的口令')
  }
  const lower = s.toLowerCase()
  if (
    '01234567890123456789'.includes(lower) ||
    '98765432109876543210'.includes(lower) ||
    'abcdefghijklmnopqrstuvwxyz'.includes(lower) ||
    'qwertyuiopasdfghjklzxcvbnm'.includes(lower)
  ) {
    throw new Error('口令过于简单（连续字符容易被碰撞），请换一个包含字母和数字的强口令')
  }
  if (s.length < 12 && /^\d+$/.test(s)) {
    throw new Error('短于 12 位的纯数字口令不够安全，请加上字母或增加到 12 位以上')
  }
  return s
}

/** 用内存困难 KDF（scrypt）把个人口令确定性派生为 32 字节设备组密钥（base64） */
export function deriveGroupKeyFromPassphrase(passphrase: string): string {
  const clean = validatePassphrase(passphrase)
  return scryptSync(clean, 'labremote-group-passphrase-v1', 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('base64')
}

/** 从设备组密钥派生唯一的 EasyTier 网络名与加密密钥（所有加入同一「我的设备」的电脑结果完全一致） */
export function deriveEasyTierCredentials(groupKey: string): { networkName: string; networkSecret: string } {
  const networkName =
    'lr-' + createHash('sha256').update(`labremote:easytier:name:${groupKey}`).digest('hex').slice(0, 14)
  const networkSecret = createHash('sha256')
    .update(`labremote:easytier:secret:${groupKey}`)
    .digest('base64url')
    .slice(0, 28)
  return { networkName, networkSecret }
}

/** 从个人设备组密钥派生不可逆的管理员身份摘要（可安全放进只读名片用于自动识别管理员，无法反推口令或密钥） */
export function deriveAdminId(groupKey: string): string {
  const derived = Buffer.from(hkdfSync('sha256', Buffer.from(groupKey, 'base64'), Buffer.from('labremote-shared-admin-id'), Buffer.from('v1'), 32))
  return createHash('sha256').update(derived).digest('hex').slice(0, 32)
}

/**
 * 从管理员个人口令派生「零知识加密锚点」凭据（供公用服务器保存）：
 * - 不保存明文口令、不保存 groupKey、也不保存 AES-GCM 解密密钥（labremote-mailbox）；
 * - 仅保存单向派生的 adminId、EasyTier 个人私网连接凭据与独立的 HMAC 鉴权密钥（labremote-mesh-sync），
 *   因此即使公用服务器账号被他人共享，也绝对无法解密管理员的个人配置或 SSH 私钥。
 */
export function deriveAdminVaultCredentials(adminPassphrase: string): AdminVaultConfig {
  const adminGroupKey = deriveGroupKeyFromPassphrase(adminPassphrase)
  const { networkName, networkSecret } = deriveEasyTierCredentials(adminGroupKey)
  const authKey = Buffer.from(hkdfSync('sha256', Buffer.from(adminGroupKey, 'base64'), Buffer.from('labremote-mesh-sync'), Buffer.from('v1'), 32)).toString('base64')
  return {
    adminId: deriveAdminId(adminGroupKey),
    networkName,
    networkSecret,
    authKey
  }
}

export const PERSONAL_INSTANCE_NAME = 'personal'
export const sharedInstanceName = (groupId: string): string => `shared-${groupId}`

/** 用独立域分隔的 scrypt 把「实验室共享口令」派生为共享组元数据（绝不与个人口令碰撞） */
export function deriveSharedGroup(passphrase: string, name?: string): SharedGroupFull {
  const clean = validatePassphrase(passphrase)
  const keyBuf = scryptSync(clean, 'labremote-shared-group-v1', 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  const groupKey = keyBuf.toString('base64')
  const digest = createHash('sha256').update(`labremote:shared:meta:${groupKey}`).digest()
  const id = digest.subarray(0, 6).toString('hex')
  const subnet = 127 + (digest.readUInt32BE(6) % 120) // 10.126.127..246.0/24（与个人私网 10.126.126.0/24 物理隔离）
  const portOffset = 1 + (digest.readUInt32BE(10) % 20) // 监听 11011..11030（与个人 11010 错开）
  return {
    id,
    name: (name ?? '').trim() || '实验室公用机',
    groupKey,
    subnet,
    portOffset,
    joinedAt: Date.now()
  }
}

/** 从共享组密钥派生独立的 EasyTier 网络名与加密密钥（前缀 lr-sh-，与个人私网彻底隔离） */
export function deriveSharedEasyTierCredentials(groupKey: string): { networkName: string; networkSecret: string } {
  const networkName =
    'lr-sh-' + createHash('sha256').update(`labremote:easytier:shared:name:${groupKey}`).digest('hex').slice(0, 12)
  const networkSecret = createHash('sha256')
    .update(`labremote:easytier:shared:secret:${groupKey}`)
    .digest('base64url')
    .slice(0, 28)
  return { networkName, networkSecret }
}

/** 根据 deviceId 确定性分配 10.126.<subnet>.10 ~ 250，避开已有主机用过的地址 */
export function pickMeshIpv4(devId: string, usedIps: string[], existingIp?: string, subnet = 126): string {
  const prefix = `10.126.${subnet}.`
  const used = new Set(usedIps.map((x) => x.split('/')[0].trim()))
  const cleanExisting = existingIp?.split('/')[0].trim()
  if (cleanExisting && cleanExisting.startsWith(prefix) && /^\d+$/.test(cleanExisting.slice(prefix.length)) && !used.has(cleanExisting)) {
    return `${cleanExisting}/24`
  }
  const hash = createHash('sha256').update(`${subnet}:${devId}`).digest().readUInt32BE(0)
  const start = 10 + (hash % 241) // 10..250
  for (let offset = 0; offset < 241; offset++) {
    const octet = 10 + ((start - 10 + offset) % 241)
    const cand = `${prefix}${octet}`
    if (!used.has(cand)) return `${cand}/24`
  }
  return `${prefix}${start}/24`
}

/** 生成 EasyTier v2.x 规范 TOML 配置（支持多实例 instance_name 与独立监听端口） */
export function buildEasyTierToml(opts: {
  instanceName?: string
  hostname: string
  ipv4: string
  networkName: string
  networkSecret: string
  peers: string[]
  stuns?: string[]
  listenPort?: number
}): string {
  const safeHost = opts.hostname.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || 'labremote-node'
  const port = opts.listenPort ?? 11010
  const stuns = (opts.stuns?.length ? opts.stuns : DEFAULT_EASYTIER_STUNS).map((s) => `    ${JSON.stringify(s)},`).join('\n')
  const peerBlocks = (opts.peers.length ? opts.peers : DEFAULT_EASYTIER_PEERS)
    .map((u) => `[[peer]]\nuri = ${JSON.stringify(u)}`)
    .join('\n\n')
  const instLine = opts.instanceName ? `instance_name = ${JSON.stringify(opts.instanceName)}\n` : ''
  return `# Generated by LabRemote
${instLine}hostname = ${JSON.stringify(safeHost)}
ipv4 = ${JSON.stringify(opts.ipv4.includes('/') ? opts.ipv4 : `${opts.ipv4}/24`)}
listeners = [
    "tcp://0.0.0.0:${port}",
    "udp://0.0.0.0:${port}",
]
stun_servers = [
${stuns}
]

[network_identity]
network_name = ${JSON.stringify(opts.networkName)}
network_secret = ${JSON.stringify(opts.networkSecret)}

${peerBlocks}

[flags]
latency_first = true
bind_device = true
`
}

/** 从 EasyTier GitHub Release 资产中挑选匹配当前平台和架构的 zip 包 */
export function pickEasyTierAsset(assets: ReleaseAsset[], platform: NodeJS.Platform, arch: string): ReleaseAsset | null {
  const zips = assets.filter((a) => /\.zip$/i.test(a.name) && /^easytier-(macos|linux|windows)-/i.test(a.name))
  if (platform === 'darwin') {
    const want = arch === 'arm64' ? /macos-aarch64/i : /macos-x86_64/i
    return zips.find((a) => want.test(a.name)) ?? null
  }
  if (platform === 'win32') {
    const want = arch === 'arm64' ? /windows-arm64/i : /windows-x86_64/i
    return zips.find((a) => want.test(a.name)) ?? null
  }
  const want = arch === 'arm64' ? /linux-aarch64/i : /linux-x86_64/i
  return zips.find((a) => want.test(a.name)) ?? null
}

/** EasyTier 的安装目录（所有平台固定且无需管理员权限即可下载写入） */
export function easyTierDir(): string {
  if (process.platform === 'win32') {
    const local = process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local')
    return join(local, 'EasyTier')
  }
  return join(homedir(), '.local', 'easytier')
}

export function easyTierCorePath(): string {
  return join(easyTierDir(), process.platform === 'win32' ? 'easytier-core.exe' : 'easytier-core')
}

export function easyTierConfigPath(): string {
  return join(easyTierDir(), 'config.toml')
}

/** EasyTier 多网络配置目录（同时承载个人私网 personal.toml 与各共享组 shared-<id>.toml） */
export function easyTierNetworksDir(): string {
  return join(easyTierDir(), 'networks')
}

export function personalConfigPath(): string {
  return join(easyTierNetworksDir(), 'personal.toml')
}

/**
 * 判断本机 EasyTier 是否已经运行在当前「我的设备」派生网络上：
 * - 若传入运行中 easytier-core 返回的实时 networkName（来自 `easytier-cli node config`），直接与期望网络名比对（避免磁盘已改但服务未重启的误报）；
 * - 否则回退读取磁盘上的 networks/personal.toml 与旧 config.toml。
 */
export function isLocalEasyTierGroupMatched(liveNetworkName?: string): boolean {
  const gk = store.getFull().groupKey
  if (!gk) return false
  const { networkName } = deriveEasyTierCredentials(gk)
  if (liveNetworkName) return liveNetworkName === networkName
  for (const cfgPath of [personalConfigPath(), easyTierConfigPath()]) {
    if (!existsSync(cfgPath)) continue
    try {
      const text = readFileSync(cfgPath, 'utf8')
      if (new RegExp(`network_name\\s*=\\s*"${networkName}"`).test(text)) return true
    } catch {
      /* ignore */
    }
  }
  return false
}

function progress(p: MeshSetupProgress): void {
  emitSetupProgress(p)
}

function run(cmd: string, args: string[], timeoutMs = 120_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const raw: unknown = err ? (err as { code?: unknown }).code : 0
      resolve({ code: typeof raw === 'number' ? raw : err ? 1 : 0, out: `${stdout}\n${stderr}` })
    })
  })
}

async function latestAssets(): Promise<ReleaseAsset[]> {
  // 优先通过 HTML 重定向 + expanded_assets 获取，绕开共享代理 IP 下的 GitHub API 60 次/小时限流
  try {
    const page = await fetchWithFallback(RELEASE_PAGE, { headers: { 'User-Agent': 'LabRemote' } })
    const parsed = page.ok ? extractGitHubReleaseTag(page.url, await page.text(), 'EasyTier/EasyTier') : null
    const tag = parsed?.tag ?? ''
    if (tag) {
      const res = await fetchWithFallback(`https://github.com/EasyTier/EasyTier/releases/expanded_assets/${encodeURIComponent(tag)}`, {
        headers: { 'User-Agent': 'LabRemote' }
      })
      if (res.ok) {
        const html = await res.text()
        const seen = new Set<string>()
        const out: ReleaseAsset[] = []
        for (const m of html.matchAll(/href="(\/EasyTier\/EasyTier\/releases\/download\/[^"]+)"/g)) {
          if (seen.has(m[1])) continue
          seen.add(m[1])
          out.push({ name: decodeURIComponent(m[1].split('/').pop() ?? ''), size: 0, browser_download_url: `https://github.com${m[1]}` })
        }
        if (out.length) return out
      }
    }
  } catch {
    /* 失败时回退 GitHub API */
  }
  const res = await fetchWithFallback(RELEASE_API, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'LabRemote' } })
  if (!res.ok) throw new Error(`获取 EasyTier 最新版本失败（HTTP ${res.status}）`)
  const rel = (await res.json()) as { assets?: ReleaseAsset[] }
  if (rel.assets?.length) return rel.assets
  throw new Error('EasyTier Release 里没有可用安装包')
}

async function downloadFile(asset: ReleaseAsset, dest: string): Promise<void> {
  const ac = new AbortController()
  let idle = setTimeout(() => ac.abort(), IDLE_TIMEOUT_MS)
  const fh = await fs.open(dest, 'w')
  let received = 0
  let total = asset.size || 0
  try {
    const res = await net.fetch(asset.browser_download_url, { headers: { 'User-Agent': 'LabRemote' }, signal: ac.signal })
    if (!res.ok || !res.body) throw new Error(`下载 EasyTier 失败（HTTP ${res.status}）`)
    total = Number(res.headers.get('content-length')) || total
    let lastReport = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      clearTimeout(idle)
      idle = setTimeout(() => ac.abort(), IDLE_TIMEOUT_MS)
      await fh.write(value)
      received += value.length
      if (Date.now() - lastReport > 250) {
        lastReport = Date.now()
        progress({ phase: 'download', received, total, message: `正在下载 EasyTier（${asset.name}）…` })
      }
    }
  } catch (e) {
    if (ac.signal.aborted) throw new Error('下载 EasyTier 超时，请检查网络连接（或确认 Clash 代理正常）')
    throw e
  } finally {
    clearTimeout(idle)
    await fh.close()
  }
  if (total && received < total) throw new Error('下载不完整，网络可能断了')
  progress({ phase: 'download', received, total: total || received, message: 'EasyTier 下载完成，正在解压…' })
}

async function flattenExtractDir(srcDir: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true })
  const walk = async (d: string, depth: number): Promise<void> => {
    const entries = await fs.readdir(d, { withFileTypes: true })
    for (const e of entries) {
      const full = join(d, e.name)
      if (e.isFile()) {
        const target = join(destDir, e.name)
        await fs.copyFile(full, target)
        if (process.platform !== 'win32' && /easytier-/i.test(e.name)) {
          await fs.chmod(target, 0o755).catch(() => {})
        }
      } else if (e.isDirectory() && depth > 0) {
        await walk(full, depth - 1)
      }
    }
  }
  await walk(srcDir, 3)
}

export async function ensureEasyTierInstalled(): Promise<string> {
  const core = easyTierCorePath()
  const cli = join(easyTierDir(), process.platform === 'win32' ? 'easytier-cli.exe' : 'easytier-cli')
  if (existsSync(core) && existsSync(cli)) return core

  progress({ phase: 'download', message: '正在获取 EasyTier 最新版本…' })
  const assets = await latestAssets()
  const asset = pickEasyTierAsset(assets, process.platform, process.arch)
  if (!asset) throw new Error(`没有找到适用于当前系统（${process.platform}/${process.arch}）的 EasyTier 安装包`)

  const tmp = await fs.mkdtemp(join(tmpdir(), 'labremote-easytier-'))
  const zipPath = join(tmp, asset.name)
  const extractDir = join(tmp, 'extracted')
  try {
    await downloadFile(asset, zipPath)
    await fs.mkdir(extractDir, { recursive: true })
    if (process.platform === 'win32') {
      const q = (s: string): string => `'${s.replace(/'/g, "''")}'`
      const r = await run('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath ${q(zipPath)} -DestinationPath ${q(extractDir)} -Force`
      ])
      if (r.code !== 0) throw new Error(`解压 EasyTier 失败：${r.out.trim().slice(-240)}`)
    } else {
      let r = await run('unzip', ['-o', zipPath, '-d', extractDir])
      if (r.code !== 0 && process.platform === 'darwin') {
        r = await run('ditto', ['-xk', zipPath, extractDir])
      }
      if (r.code !== 0) throw new Error(`解压 EasyTier 失败：${r.out.trim().slice(-240)}`)
    }
    await flattenExtractDir(extractDir, easyTierDir())
    if (process.platform === 'darwin') {
      await run('xattr', ['-dr', 'com.apple.quarantine', easyTierDir()], 10_000)
    }
    if (!existsSync(core)) throw new Error('解压后没有找到 easytier-core')
    return core
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}

const shQuote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`
const psQuote = (s: string): string => `'${s.replace(/'/g, "''")}'`

export async function writeLinuxEasyTierUnit(corePath: string, cfgOrDir: string, useConfigDir = false): Promise<string> {
  const unitLocal = join(easyTierDir(), 'easytier.service')
  const flag = useConfigDir ? '--config-dir' : '-c'
  const unit = `[Unit]
Description=EasyTier Mesh VPN (managed by LabRemote)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${corePath} ${flag} ${cfgOrDir}
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
`
  await fs.writeFile(unitLocal, unit, 'utf8')
  return unitLocal
}

/**
 * Linux 专用：为 easytier.service 生成内核路由层绕过代理 TUN（如 Clash Meta table 2022）的配置脚本。
 * 原理：使用独立系统用户 easytier 运行 easytier-core（保留 CAP_NET_ADMIN/RAW/BIND_SERVICE），
 * 并通过 ip rule pref 3900 uidrange <uid>-<uid> lookup main 让其在 connect() 选路阶段即直走物理网卡，
 * 彻底避免 bind_device 误绑到 198.18.0.1（Meta）及 TUN 吞掉 DIRECT UDP 打洞包的问题；
 * 若系统未安装 setfacl 则自动跳过，确保不破坏原有安装流程。
 */
export function linuxEasyTierBypassScript(corePath: string, cfgOrDir: string): string {
  return `if command -v setfacl >/dev/null 2>&1 && command -v useradd >/dev/null 2>&1; then
  if ! id -u easytier >/dev/null 2>&1; then
    useradd --system --no-create-home --shell /usr/sbin/nologin easytier
  fi
  cat <<'LABREMOTE_ET_BYPASS_EOF' > /usr/local/sbin/easytier-bypass-tun.sh
#!/bin/sh
set -e
ET_UID=$(id -u easytier)
if ! ip -4 rule show | grep -q "uidrange \${ET_UID}-\${ET_UID} lookup main"; then
  ip -4 rule add pref 3900 uidrange "\${ET_UID}-\${ET_UID}" lookup main
fi
if ! ip -6 rule show | grep -q "uidrange \${ET_UID}-\${ET_UID} lookup main"; then
  ip -6 rule add pref 3900 uidrange "\${ET_UID}-\${ET_UID}" lookup main
fi
grant_traverse() {
  p="$1"
  while [ -n "$p" ] && [ "$p" != "/" ] && [ "$p" != "/home" ] && [ "$p" != "/usr" ] && [ "$p" != "/opt" ] && [ "$p" != "/var" ] && [ "$p" != "/etc" ]; do
    [ -d "$p" ] && setfacl -m u:easytier:x "$p" 2>/dev/null || true
    p="$(dirname "$p")"
  done
}
CORE_PATH=${shQuote(corePath)}
CFG_PATH=${shQuote(cfgOrDir)}
grant_traverse "$(dirname "$CORE_PATH")"
grant_traverse "$(dirname "$CFG_PATH")"
[ -f "$CORE_PATH" ] && setfacl -m u:easytier:rx "$CORE_PATH" 2>/dev/null || true
if [ -d "$CFG_PATH" ]; then
  setfacl -m u:easytier:rx "$CFG_PATH" 2>/dev/null || true
  for f in "$CFG_PATH"/*.toml; do
    [ -f "$f" ] && setfacl -m u:easytier:r "$f" 2>/dev/null || true
  done
elif [ -f "$CFG_PATH" ]; then
  setfacl -m u:easytier:r "$CFG_PATH" 2>/dev/null || true
fi
LABREMOTE_ET_BYPASS_EOF
  chmod 755 /usr/local/sbin/easytier-bypass-tun.sh
  mkdir -p /etc/systemd/system/easytier.service.d
  cat <<'LABREMOTE_ET_DROPIN_EOF' > /etc/systemd/system/easytier.service.d/10-bypass-tun.conf
[Service]
ExecStartPre=+/usr/local/sbin/easytier-bypass-tun.sh
User=easytier
AmbientCapabilities=CAP_NET_ADMIN CAP_NET_RAW CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_RAW CAP_NET_BIND_SERVICE
LABREMOTE_ET_DROPIN_EOF
  /usr/local/sbin/easytier-bypass-tun.sh
fi`
}

export function windowsEasyTierServiceSnippet(corePath: string, cfgOrDir: string, useConfigDir = false): string {
  const argFlag = useConfigDir ? '--config-dir' : '-c'
  return `  $taskName = 'LabRemote-EasyTier'
  $core = ${psQuote(corePath)}
  $cfg = ${psQuote(cfgOrDir)}
  try { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue } catch {}
  Get-Process -Name 'easytier-core' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  if (-not (Get-NetFirewallRule -Name 'LabRemote-EasyTier-In' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name 'LabRemote-EasyTier-In' -DisplayName 'LabRemote EasyTier' -Enabled True -Direction Inbound -Action Allow -Program $core | Out-Null
  }
  if (-not (Get-NetFirewallRule -Name 'LabRemote-MeshSync-In' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name 'LabRemote-MeshSync-In' -DisplayName 'LabRemote Mesh Sync' -Enabled True -Direction Inbound -Protocol TCP -LocalPort 47995 -RemoteAddress '10.126.126.0/24' -Action Allow | Out-Null
  }
  if (-not (Get-NetFirewallRule -Name 'LabRemote-SharedCard-In' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name 'LabRemote-SharedCard-In' -DisplayName 'LabRemote Shared Host Card' -Enabled True -Direction Inbound -Protocol TCP -LocalPort 47996 -RemoteAddress '10.126.0.0/16' -Action Allow | Out-Null
  }
  $action = New-ScheduledTaskAction -Execute $core -Argument ('${argFlag} "' + $cfg + '"') -WorkingDirectory ${psQuote(dirname(corePath))}
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $taskName
`
}

/** 校验某个 EasyTier .toml 文件并原子写入 */
async function validateAndWriteToml(core: string, targetPath: string, toml: string): Promise<void> {
  const tmpCfg = targetPath + '.tmp'
  await fs.writeFile(tmpCfg, toml, { mode: 0o600 })
  const check = await run(core, ['--check-config', '-c', tmpCfg], 10_000)
  if (check.code !== 0) {
    await fs.rm(tmpCfg, { force: true }).catch(() => {})
    throw new Error(`EasyTier 配置校验失败：${check.out.trim().slice(-240)}`)
  }
  await fs.rename(tmpCfg, targetPath)
}

/** 同步生成 networks/ 目录下的全部 EasyTier 配置（个人私网 personal.toml + 所有共享组 shared-<id>.toml） */
export async function syncEasyTierNetworks(opts: {
  peers?: string[]
  forceReconfigure?: boolean
  /** 默认 true；当机器仅作为公用共享服务器运行时可设为 false，只启动共享网络 */
  includePersonal?: boolean
} = {}): Promise<{
  core: string
  networksDir: string
  cfgPath: string
  useConfigDir: boolean
  ipv4?: string
  sharedIps: Record<string, string>
  needServiceStart: boolean
}> {
  const core = await ensureEasyTierInstalled()
  const dir = easyTierNetworksDir()
  await fs.mkdir(dir, { recursive: true })

  const peers = (opts.peers?.length ? opts.peers : store.getFull().meshPeers) ?? DEFAULT_EASYTIER_PEERS
  if (opts.peers) store.setMeshPeers(opts.peers)

  const curStatus = await getEasyTierStatus(true).catch(() => null)
  const devId = deviceId()
  const wantFiles = new Set<string>()
  let changed = false

  const srv = store.getSharedHostServer()
  // 1. 个人设备组网络（10.126.126.0/24，端口 11010）；若本机仅作公用服务器且绑定了管理员零知识锚点，则以只中转密文模式接入管理员私网
  let personalIp: string | undefined
  const personalKey = opts.includePersonal === false ? undefined : store.getFull().groupKey
  const vaultCreds = !personalKey && srv?.adminVault ? srv.adminVault : undefined
  const personalNet = personalKey
    ? deriveEasyTierCredentials(personalKey)
    : vaultCreds
      ? { networkName: vaultCreds.networkName, networkSecret: vaultCreds.networkSecret }
      : null
  if (personalNet) {
    const { networkName, networkSecret } = personalNet
    const usedIps: string[] = []
    for (const h of store.getFull().hosts) {
      if (h.deviceId === devId || h.sharedGroupId || h.isSharedHost) continue
      for (const r of h.routes ?? []) {
        if (r.kind === 'easytier' && r.address) usedIps.push(r.address)
      }
    }
    personalIp = pickMeshIpv4(devId, usedIps, curStatus?.ip, 126)
    const pFile = personalConfigPath()
    wantFiles.add('personal.toml')
    const curText = existsSync(pFile) ? readFileSync(pFile, 'utf8') : ''
    const hasMatch =
      new RegExp(`network_name\\s*=\\s*"${networkName}"`).test(curText) &&
      /instance_name\s*=\s*"personal"/.test(curText) &&
      /bind_device\s*=\s*true/.test(curText) &&
      peers.every((p) => curText.includes(p))
    if (opts.forceReconfigure !== false || !hasMatch) {
      const toml = buildEasyTierToml({
        instanceName: PERSONAL_INSTANCE_NAME,
        hostname: hostname(),
        ipv4: personalIp,
        networkName,
        networkSecret,
        peers,
        listenPort: 11010
      })
      await validateAndWriteToml(core, pFile, toml)
      // 同步保留一份旧路径镜像，便于外部脚本或诊断查看
      await fs.writeFile(easyTierConfigPath(), toml, { mode: 0o600 }).catch(() => {})
      changed = true
    }
  }

  // 2. 所有已加入的共享组 + 本机作为公用服务器的共享组（各自独立网段 10.126.<127..246>.0/24，独立监听端口 11011+）
  const sharedMap = new Map<string, { id: string; groupKey: string; subnet: number; portOffset: number }>()
  for (const g of store.getSharedGroups()) {
    sharedMap.set(g.id, { id: g.id, groupKey: g.groupKey, subnet: g.subnet, portOffset: g.portOffset })
  }
  if (srv) {
    sharedMap.set(srv.groupId, { id: srv.groupId, groupKey: srv.groupKey, subnet: srv.subnet, portOffset: srv.portOffset })
  }

  const usedPorts = new Set<number>([11010])
  const sharedIps: Record<string, string> = {}
  for (const sg of sharedMap.values()) {
    const fileName = `shared-${sg.id}.toml`
    wantFiles.add(fileName)
    const instName = sharedInstanceName(sg.id)
    const { networkName, networkSecret } = deriveSharedEasyTierCredentials(sg.groupKey)
    const existingMesh = curStatus?.sharedMeshes?.find((m) => m.groupId === sg.id)
    const usedIps: string[] = []
    for (const h of store.getFull().hosts) {
      if (h.sharedGroupId !== sg.id || h.deviceId === devId) continue
      for (const r of h.routes ?? []) {
        if (r.kind === 'easytier' && r.address) usedIps.push(r.address)
      }
    }
    const assigned = pickMeshIpv4(devId, usedIps, existingMesh?.ip, sg.subnet)
    sharedIps[sg.id] = assigned.split('/')[0]

    let port = 11010 + sg.portOffset
    while (usedPorts.has(port)) port++
    usedPorts.add(port)

    const targetPath = join(dir, fileName)
    const curText = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : ''
    const hasMatch =
      new RegExp(`network_name\\s*=\\s*"${networkName}"`).test(curText) &&
      new RegExp(`instance_name\\s*=\\s*"${instName}"`).test(curText) &&
      /bind_device\s*=\s*true/.test(curText) &&
      peers.every((p) => curText.includes(p))
    if (opts.forceReconfigure !== false || !hasMatch) {
      const toml = buildEasyTierToml({
        instanceName: instName,
        hostname: hostname(),
        ipv4: assigned,
        networkName,
        networkSecret,
        peers,
        listenPort: port
      })
      await validateAndWriteToml(core, targetPath, toml)
      changed = true
    }
  }

  // 清理已退出的共享组残余 .toml 文件
  const existingFiles = await fs.readdir(dir).catch(() => [])
  for (const f of existingFiles) {
    if (f.endsWith('.toml') && !wantFiles.has(f)) {
      await fs.unlink(join(dir, f)).catch(() => {})
      changed = true
    }
  }

  const allSharedRunning = [...sharedMap.values()].every((sg) => {
    const m = curStatus?.sharedMeshes?.find((x) => x.groupId === sg.id && x.running)
    if (!m) return false
    const expected = deriveSharedEasyTierCredentials(sg.groupKey).networkName
    return !m.networkName || m.networkName === expected
  })
  const personalOk =
    !personalNet ||
    (!!curStatus?.ip &&
      (personalKey ? isLocalEasyTierGroupMatched(curStatus.networkName) : !curStatus.networkName || curStatus.networkName === personalNet.networkName))
  const alreadyOk = !changed && !!curStatus?.running && personalOk && allSharedRunning && wantFiles.size > 0

  return {
    core,
    networksDir: dir,
    cfgPath: dir,
    useConfigDir: true,
    ipv4: personalIp,
    sharedIps,
    needServiceStart: !alreadyOk
  }
}

/** 准备 EasyTier 二进制与全部网络配置（个人私网 + 共享组网，不触发提权，供统一一键配置复用） */
export async function prepareEasyTier(opts: {
  peers?: string[]
  forceReconfigure?: boolean
} = {}): Promise<{ core: string; cfgPath: string; useConfigDir: boolean; ipv4: string; needServiceStart: boolean }> {
  progress({ phase: 'config', message: '正在生成设备组加密组网配置…' })
  store.ensureGroupKey()
  const synced = await syncEasyTierNetworks({ peers: opts.peers, forceReconfigure: opts.forceReconfigure, includePersonal: true })
  return {
    core: synced.core,
    cfgPath: synced.networksDir,
    useConfigDir: true,
    ipv4: synced.ipv4 ?? '10.126.126.10/24',
    needServiceStart: synced.needServiceStart
  }
}

export async function installAndStartService(corePath: string, cfgOrDir: string, useConfigDir = false): Promise<void> {
  const dir = easyTierDir()
  const flag = useConfigDir ? '--config-dir' : '-c'

  if (process.platform === 'darwin') {
    const plistLocal = join(dir, 'com.easytier.core.plist')
    const plistSys = '/Library/LaunchDaemons/com.easytier.core.plist'
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.easytier.core</string>
  <key>ProgramArguments</key>
  <array>
    <string>${corePath}</string>
    <string>${flag}</string>
    <string>${cfgOrDir}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/tmp/easytier.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/easytier.err</string>
</dict>
</plist>
`
    await fs.writeFile(plistLocal, plist, 'utf8')
    const shellCmd = `cp ${shQuote(plistLocal)} ${plistSys} && chown root:wheel ${plistSys} && chmod 644 ${plistSys} && (launchctl bootout system ${plistSys} 2>/dev/null || true) && launchctl bootstrap system ${plistSys}`
    const appleScript = `do shell script "${shellCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" with administrator privileges`
    const r = await run('osascript', ['-e', appleScript], 120_000)
    if (r.code !== 0) {
      if (/cancel|取消|-128/i.test(r.out)) throw new Error('已取消管理员授权（创建跨网虚拟网卡需要一次系统密码确认）')
      throw new Error(`启动 macOS EasyTier 服务失败：${r.out.trim().slice(-240)}`)
    }
    return
  }

  if (process.platform === 'linux') {
    const unitLocal = await writeLinuxEasyTierUnit(corePath, cfgOrDir, useConfigDir)
    const unitSys = '/etc/systemd/system/easytier.service'
    const script = `set -e
cp ${shQuote(unitLocal)} ${unitSys}
chmod 644 ${unitSys}
${linuxEasyTierBypassScript(corePath, cfgOrDir)}
systemctl daemon-reload
systemctl enable easytier
systemctl restart easytier
`
    const r = await run('pkexec', ['sh', '-c', script], 120_000)
    if (r.code === 126 || r.code === 127) throw new Error('已取消系统授权，或未安装 pkexec')
    if (r.code !== 0) throw new Error(`启动 Linux EasyTier 服务失败：${r.out.trim().slice(-240)}`)
    return
  }

  // Windows：通过 UAC 提权注册开机自启计划任务（以 SYSTEM 运行）并立即启动，同时加防火墙放行
  const tmpDir = await fs.mkdtemp(join(tmpdir(), 'labremote-et-win-'))
  const ps1 = join(tmpDir, 'setup.ps1')
  const resultFile = join(tmpDir, 'result.txt')
  const script = `$ErrorActionPreference = 'Stop'
try {
${windowsEasyTierServiceSnippet(corePath, cfgOrDir, useConfigDir)}
  Set-Content -LiteralPath ${psQuote(resultFile)} -Value 'ok' -Encoding UTF8
} catch {
  Set-Content -LiteralPath ${psQuote(resultFile)} -Value ('error: ' + $_.Exception.Message) -Encoding UTF8
}
`
  await fs.writeFile(ps1, '\ufeff' + script, 'utf8')
  try {
    const r = await run(
      'powershell.exe',
      ['-NoProfile', '-Command', `Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','"${ps1}"'`],
      180_000
    )
    const txt = existsSync(resultFile) ? (await fs.readFile(resultFile, 'utf8')).replace(/^\ufeff/, '').trim() : ''
    if (txt === 'ok') return
    if (txt.startsWith('error:')) throw new Error(txt.slice(6).trim())
    if (/cancel|取消/i.test(r.out)) throw new Error('已取消管理员授权（需要在 UAC 弹窗里点「是」）')
    throw new Error(r.out.trim() || '注册 Windows EasyTier 服务失败')
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

/** 重新同步并应用本机 EasyTier 多网络配置（用于加入/退出共享组或开关公用服务器后） */
export async function applyEasyTierNetworks(opts: { includePersonal?: boolean; forceReconfigure?: boolean } = {}): Promise<LocalEasyTierStatus> {
  const synced = await syncEasyTierNetworks({
    includePersonal: opts.includePersonal ?? !!store.getFull().groupKey,
    forceReconfigure: opts.forceReconfigure ?? false
  })
  if (synced.needServiceStart) {
    await installAndStartService(synced.core, synced.networksDir, true)
  }
  clearEasyTierCache()
  let status: LocalEasyTierStatus = { installed: true, running: false }
  for (let i = 0; i < 20; i++) {
    status = await getEasyTierStatus(true)
    if (status.running) {
      const wantGroups = new Set([
        ...store.getSharedGroups().map((g) => g.id),
        ...(store.getSharedHostServer() ? [store.getSharedHostServer()!.groupId] : [])
      ])
      const allUp = [...wantGroups].every((gid) => !!status.sharedMeshes?.find((m) => m.groupId === gid && m.running))
      if (allUp) break
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  status.groupMatched = isLocalEasyTierGroupMatched(status.networkName)
  return status
}

export interface MeshSetupOptions {
  /** 自定义引导节点列表（不传则使用配置里保存的或内置国内公共节点） */
  peers?: string[]
  /** 是否覆盖已有的非设备组 EasyTier 配置（默认 true：确保所有设备在同一组网里自动互通） */
  forceReconfigure?: boolean
  /** 检测到图形桌面且未安装 Sunshine 时是否顺手自动下载安装并初始化（默认 true） */
  installSunshine?: boolean
  /** 可选：顺手用 sunshine --creds 设置本机 Sunshine 网页账号 */
  sunshineUser?: string
  sunshinePassword?: string
}

let runningSetup: Promise<{ status: LocalEasyTierStatus; clashFixed: boolean; message: string }> | null = null

/** 一键傻瓜式配置跨网直连（Clash Verge TUN 共存 + EasyTier 下载/配置/自启服务 + 同步） */
export function setupOneClickMesh(opts: MeshSetupOptions = {}): Promise<{ status: LocalEasyTierStatus; clashFixed: boolean; message: string }> {
  if (!runningSetup) {
    runningSetup = doSetup(opts).finally(() => {
      runningSetup = null
    })
  }
  return runningSetup
}

async function doSetup(opts: MeshSetupOptions): Promise<{ status: LocalEasyTierStatus; clashFixed: boolean; message: string }> {
  try {
    let clashFixed = false
    // 第 1 步：如果检测到 Clash Verge 且尚未配置共存，先安全配置共存（备份 + 保留原有置顶规则 + 校验）
    const tun = await getProxyTunStatus().catch(() => null)
    if (tun?.detected && tun.canAutoFix && !tun.compatible) {
      progress({ phase: 'clash', message: '正在安全配置 Clash Verge TUN 共存（保留原有置顶规则）…' })
      await fixClashVergeTun()
      clashFixed = true
    }

    // 第 2 & 3 步：确保 EasyTier 已安装并生成多网络加密配置（个人私网 + 已加入共享组）
    const prep = await prepareEasyTier({ peers: opts.peers, forceReconfigure: opts.forceReconfigure })

    // 第 4 步：注册并启动系统后台服务（仅需一次系统密码确认）
    if (prep.needServiceStart) {
      progress({ phase: 'service', message: '正在注册并启动 EasyTier 开机自启服务（请在弹窗里确认管理员权限）…' })
      await installAndStartService(prep.core, prep.cfgPath, prep.useConfigDir)
    }

    // 等待虚拟网卡上线
    progress({ phase: 'sync', message: '等待跨网虚拟网卡上线并同步地址…' })
    clearEasyTierCache()
    let status: LocalEasyTierStatus = { installed: true, running: false }
    for (let i = 0; i < 20; i++) {
      status = await getEasyTierStatus(true)
      if (status.running && status.ip) break
      await new Promise((r) => setTimeout(r, 500))
    }
    status.groupMatched = isLocalEasyTierGroupMatched(status.networkName)

    // 第 5 步：Sunshine 自动安装（仅图形桌面且支持自动安装时）+ 账号初始化
    let sunshineInstalledNow = false
    let sunshineConfigured = false
    let sunshineNote = ''
    if (await sunshineInstalled()) {
      const own = ownHost()
      if (opts.sunshineUser?.trim() && opts.sunshinePassword) {
        progress({ phase: 'sunshine', message: '正在写入 Sunshine 网页账号并重启服务…' })
        await setupSunshineCreds({ username: opts.sunshineUser, password: opts.sunshinePassword })
        sunshineConfigured = true
      } else if (!(own?.sunshine.username && own.sunshine.password) && !store.getLocalSunshineCreds()) {
        const hasCreds = await sunshineHasLocalCreds().catch(() => true)
        if (!hasCreds) {
          progress({ phase: 'sunshine', message: '检测到全新 Sunshine，正在自动初始化账号并启动服务…' })
          await setupSunshineCreds().then(() => {
            sunshineConfigured = true
          }).catch(() => {})
        } else {
          await ensureSunshineRunningIfInstalled().catch(() => false)
        }
      } else {
        await ensureSunshineRunningIfInstalled().catch(() => false)
      }
    } else if (opts.installSunshine !== false && canAutoInstallSunshine() && hasGraphicalDesktop()) {
      try {
        const r = await installSunshine({
          username: opts.sunshineUser,
          password: opts.sunshinePassword,
          onProgress: (p) => progress({ phase: 'sunshine', received: p.received, total: p.total, message: p.message })
        })
        sunshineInstalledNow = r.installed
        sunshineConfigured = true
      } catch (e) {
        sunshineNote = `；Sunshine 自动安装未完成（${e instanceof Error ? e.message : String(e)}），稍后可在下方点「一键安装并初始化」重试`
      }
    }

    // 第 6 步：开启 EasyTier 内网直连同步监听、刷新本机地址并同步给设备组里的其他电脑
    await ensureMeshSyncServer().catch(() => null)
    await refreshDevice().catch(() => {})
    if (store.getFull().groupKey) {
      await peerSyncAll().catch(() => {})
    }

    const parts: string[] = []
    if (clashFixed) parts.push('已配置 Clash Verge TUN 共存')
    if (sunshineInstalledNow) parts.push('已自动安装并初始化 Sunshine 远程桌面')
    else if (sunshineConfigured) parts.push('已自动初始化 Sunshine 账号并启动')
    parts.push(status.running && status.ip ? `跨网直连已就绪（${status.ip}）` : '已安装并启动 EasyTier 服务')
    const message = parts.join('，') + sunshineNote + '；在另一台电脑上同样点一下「一键配置跨网直连」即可自动互通'
    progress({ phase: 'done', message })
    return { status, clashFixed, message }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    progress({ phase: 'error', message: msg })
    throw e
  }
}
