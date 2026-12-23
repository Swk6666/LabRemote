// 与本机其他工具的集成：~/.ssh/config、系统终端、VS Code Remote-SSH
import { app, shell } from 'electron'
import { promises as fs, existsSync, accessSync, constants as fsConst } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { execFile, spawn } from 'node:child_process'
import type { HostConfig } from '../shared/types'
import { isPublicMachine } from '../shared/real-name'
import { markEnv } from './marker'
import { store } from './store'
import { activeRoute, candidates, ensureFresh } from './routes'

const BEGIN = '# >>> LabRemote (自动生成，请勿手动修改本区块) >>>'
const END = '# <<< LabRemote <<<'

function sshDir(): string {
  return join(homedir(), '.ssh')
}

function pathForConfig(p: string): string {
  const s = process.platform === 'win32' ? p.replace(/\\/g, '/') : p
  return /\s/.test(s) ? `"${s}"` : s
}

export function aliasOf(h: HostConfig): string {
  if (h.alias?.trim()) return h.alias.trim()
  const slug = h.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const prefix = store.getSettings().sshAliasPrefix || ''
  return prefix + (slug || `lab-${h.id.slice(0, 4)}`)
}

function keysDir(): string {
  return join(store.dataDir, 'keys')
}

/** 把私钥写到应用数据目录（权限 600），供系统 ssh / VS Code 使用 */
async function writeKeyFiles(): Promise<Map<string, string>> {
  const dir = keysDir()
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const map = new Map<string, string>()
  for (const k of store.getFull().keys) {
    const p = join(dir, `id_${k.id}`)
    const content = k.privateKey.endsWith('\n') ? k.privateKey : k.privateKey + '\n'
    await writeIfChanged(p, content)
    await fs.chmod(p, 0o600).catch(() => {})
    map.set(k.id, p)
  }
  return map
}

const knownName = (address: string, port: number): string => (port === 22 ? address : `[${address}]:${port}`)

/** known_hosts：直接写入首次连接时记录的主机公钥，系统 ssh 不再询问 yes/no（每条线路的地址都写上） */
async function writeKnownHosts(): Promise<string> {
  const p = join(store.dataDir, 'known_hosts')
  const lines = store
    .getFull()
    .hosts.filter((h) => h.hostKey && h.host)
    .flatMap((h) => {
      const names = new Set(candidates(h).filter((c) => c.kind !== 'jump').map((c) => knownName(c.address, c.port)))
      return [...names].map((n) => `${n} ${h.hostKey}`)
    })
  await writeIfChanged(p, lines.join('\n') + '\n')
  return p
}

let setEnvOk: Promise<boolean> | null = null
/** SetEnv 从 OpenSSH 7.8 起才有，旧版见到不认识的选项会直接报错、谁都连不上，所以先看版本 */
function sshHasSetEnv(): Promise<boolean> {
  setEnvOk ??= new Promise((resolve) =>
    execFile('ssh', ['-V'], { timeout: 5000, windowsHide: true }, (_e, stdout, stderr) => {
      const m = /OpenSSH_(?:for_Windows_)?(\d+)\.(\d+)/.exec(`${stderr}${stdout}`)
      resolve(!!m && (Number(m[1]) > 7 || (Number(m[1]) === 7 && Number(m[2]) >= 8)))
    })
  )
  return setEnvOk
}

/** 系统终端、VS Code 走系统 ssh：连公用机时也带上身份标记（见 marker.ts） */
export async function sshMark(h: HostConfig): Promise<string | undefined> {
  if (!isPublicMachine(h) || h.os === 'windows' || !(await sshHasSetEnv())) return undefined
  return Object.entries(markEnv(h.id)).map(([k, v]) => `${k}=${v}`)[0]
}

function buildBlock(keyFiles: Map<string, string>, knownHosts: string, marks: Map<string, string | undefined>): string {
  const hosts = store.getFull().hosts
  const out: string[] = [BEGIN]
  for (const h of hosts) {
    if (!h.host) continue
    // 跟着当前线路走：主地址连不上时写 IPv6 / Tailscale 地址；还没检测过就按设置（主地址，有跳板机就经跳板机）
    const r = activeRoute(h.id)
    const direct = r && r.kind !== 'jump' ? r : null
    out.push(`Host ${aliasOf(h)}`)
    out.push(`  HostName ${direct ? direct.address : h.host}`)
    out.push(`  Port ${direct ? direct.port : h.port || 22}`)
    if (h.username) out.push(`  User ${h.username}`)
    if (h.auth === 'key' && h.keyId && keyFiles.get(h.keyId)) {
      out.push(`  IdentityFile ${pathForConfig(keyFiles.get(h.keyId)!)}`)
      out.push('  IdentitiesOnly yes')
    }
    if (h.jumpHostId && !direct) {
      const j = hosts.find((x) => x.id === h.jumpHostId)
      if (j) out.push(`  ProxyJump ${aliasOf(j)}`)
    }
    out.push(`  UserKnownHostsFile ${pathForConfig(knownHosts)} ~/.ssh/known_hosts`)
    out.push('  ServerAliveInterval 30')
    if (marks.get(h.id)) out.push(`  SetEnv ${marks.get(h.id)}`)
    out.push('')
  }
  out.push(END)
  return out.join('\n')
}

/** 内容没变就不写，避免每次配置变化都改动文件 */
async function writeIfChanged(p: string, content: string): Promise<void> {
  const old = existsSync(p) ? await fs.readFile(p, 'utf8').catch(() => null) : null
  if (old !== content) await fs.writeFile(p, content, { mode: 0o600 })
}

/** 只有用户之前写入过（文件里已有本程序的区块）才更新，不会主动创建 */
export async function refreshSshConfigIfManaged(): Promise<boolean> {
  const file = join(sshDir(), 'config')
  if (!existsSync(file)) return false
  const text = await fs.readFile(file, 'utf8')
  if (!text.includes(BEGIN) || !text.includes(END)) return false
  await writeSshConfig()
  return true
}

/** 更新 ~/.ssh/config 中由本程序管理的区块，不会改动其他内容 */
export async function writeSshConfig(): Promise<string> {
  const dir = sshDir()
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'config')
  const keyFiles = await writeKeyFiles()
  const known = await writeKnownHosts()
  const marks = new Map(await Promise.all(store.getFull().hosts.map(async (h) => [h.id, await sshMark(h)] as const)))
  const block = buildBlock(keyFiles, known, marks)
  let text = existsSync(file) ? await fs.readFile(file, 'utf8') : ''
  const start = text.indexOf(BEGIN)
  const end = text.indexOf(END)
  if (start >= 0 && end > start) {
    text = text.slice(0, start) + block + text.slice(end + END.length)
  } else {
    // 放在文件开头，保证优先于用户已有的通配规则（如 Host *）
    if (text && !existsSync(file + '.labremote-backup')) await fs.writeFile(file + '.labremote-backup', text, { mode: 0o600 })
    text = block + '\n\n' + text
  }
  await writeIfChanged(file, text)
  return file
}

/** 打开外部程序前确认当前线路（包括跳板机的），再写 ~/.ssh/config */
async function prepare(hostId: string): Promise<void> {
  const h = store.getHost(hostId)
  await Promise.all([ensureFresh(hostId), h.jumpHostId ? ensureFresh(h.jumpHostId) : Promise.resolve()])
  await writeSshConfig()
}

export async function sshCommand(hostId: string): Promise<string> {
  await prepare(hostId)
  return `ssh ${aliasOf(store.getHost(hostId))}`
}

function which(cmd: string): boolean {
  const paths = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  return paths.some((p) => exts.some((e) => existsSync(join(p, cmd + e))))
}

/** 在系统自带终端里打开 ssh */
export async function openSystemTerminal(hostId: string): Promise<void> {
  const cmd = await sshCommand(hostId)
  if (process.platform === 'darwin') {
    spawn('osascript', ['-e', `tell application "Terminal" to do script "${cmd}"`, '-e', 'tell application "Terminal" to activate'], {
      detached: true,
      stdio: 'ignore'
    }).unref()
    return
  }
  if (process.platform === 'win32') {
    if (which('wt')) spawn('wt', ['new-tab', 'ssh', aliasOf(store.getHost(hostId))], { detached: true, stdio: 'ignore', shell: true }).unref()
    else spawn('cmd.exe', ['/c', 'start', 'cmd.exe', '/k', cmd], { detached: true, stdio: 'ignore' }).unref()
    return
  }
  const alias = aliasOf(store.getHost(hostId))
  const terms: [string, string[]][] = [
    ['x-terminal-emulator', ['-e', `ssh ${alias}`]],
    ['gnome-terminal', ['--', 'ssh', alias]],
    ['konsole', ['-e', 'ssh', alias]],
    ['xfce4-terminal', ['-e', `ssh ${alias}`]],
    ['kitty', ['ssh', alias]],
    ['alacritty', ['-e', 'ssh', alias]],
    ['xterm', ['-e', 'ssh', alias]]
  ]
  for (const [t, args] of terms) {
    if (which(t)) {
      spawn(t, args, { detached: true, stdio: 'ignore' }).unref()
      return
    }
  }
  throw new Error('没有找到可用的终端程序')
}

/** 用 VS Code Remote-SSH 打开服务器上的目录 */
export async function openVSCode(hostId: string, path?: string): Promise<void> {
  await prepare(hostId)
  const h = store.getHost(hostId)
  const dir = path || h.defaultDir || `/home/${h.username}`
  await shell.openExternal(`vscode://vscode-remote/ssh-remote+${encodeURIComponent(aliasOf(h))}${dir.startsWith('/') ? dir : '/' + dir}?windowId=_blank`)
}

export function appInfo(): { version: string; platform: string; dataDir: string } {
  return { version: app.getVersion(), platform: process.platform, dataDir: store.dataDir }
}

// ---------- 命令行工具 `labremote` 安装 ----------

function isWritableDir(dir: string): boolean {
  try {
    accessSync(dir, fsConst.W_OK)
    return true
  } catch {
    return false
  }
}

function cliJsPath(): string {
  if (app.isPackaged) {
    const unpacked = join(process.resourcesPath, 'app.asar.unpacked', 'out', 'main', 'cli.js')
    if (existsSync(unpacked)) return unpacked
  }
  return join(__dirname, 'cli.js')
}

function cliInstallCandidates(): string[] {
  const home = homedir()
  if (process.platform === 'win32') {
    const local = process.env['LOCALAPPDATA'] ?? join(home, 'AppData', 'Local')
    return [join(local, 'LabRemote', 'bin', 'labremote.cmd')]
  }
  const dirs = process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin')] : [join(home, '.local', 'bin'), '/usr/local/bin']
  return dirs.map((d) => join(d, 'labremote'))
}

function inSystemPath(filePath: string): boolean {
  const dir = join(filePath, '..').replace(/\/+$/, '')
  const sep = process.platform === 'win32' ? ';' : ':'
  return (process.env['PATH'] ?? '')
    .split(sep)
    .map((x) => x.replace(/\/+$/, ''))
    .includes(dir)
}

export function cliStatus(): { installed: boolean; path?: string; inPath: boolean; command: string } {
  for (const p of cliInstallCandidates()) {
    if (existsSync(p)) return { installed: true, path: p, inPath: inSystemPath(p), command: 'labremote' }
  }
  return { installed: false, inPath: false, command: 'labremote' }
}

/** 安装或更新命令行启动脚本 `labremote`（经 ELECTRON_RUN_AS_NODE=1 执行内置 cli.js，不依赖系统 Node） */
export async function installCli(): Promise<{ path: string; inPath: boolean; message: string }> {
  const js = cliJsPath()
  if (!existsSync(js)) throw new Error(`找不到命令行脚本：${js}`)
  const execPath = process.execPath

  if (process.platform === 'win32') {
    const target = cliInstallCandidates()[0]
    await fs.mkdir(join(target, '..'), { recursive: true })
    const content = `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${execPath}" "${js}" %*\r\n`
    await fs.writeFile(target, content, 'utf8')
    const inPath = inSystemPath(target)
    return {
      path: target,
      inPath,
      message: inPath ? `已安装 ${target}` : `已安装到 ${target}（将该目录加入环境变量 PATH 后可在任意终端运行 labremote）`
    }
  }

  const cands = cliInstallCandidates()
  // 优先选已存在且可写的，或第一个可写的系统 bin 目录，否则回退到 ~/.local/bin
  let target = cands.find((p) => existsSync(p) && isWritableDir(join(p, '..')))
  target ??= cands.find((p) => existsSync(join(p, '..')) && isWritableDir(join(p, '..')))
  target ??= join(homedir(), '.local', 'bin', 'labremote')
  await fs.mkdir(join(target, '..'), { recursive: true })
  const shQuote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`
  const script = `#!/bin/sh\n# Installed by LabRemote\nexec env ELECTRON_RUN_AS_NODE=1 ${shQuote(execPath)} ${shQuote(js)} "$@"\n`
  await fs.writeFile(target, script, { mode: 0o755 })
  await fs.chmod(target, 0o755).catch(() => {})
  const inPath = inSystemPath(target)
  return {
    path: target,
    inPath,
    message: inPath
      ? `已安装命令行工具：${target}（现在可以直接在终端运行 labremote status）`
      : `已安装到 ${target}（把 ${join(target, '..')} 加入 PATH 后即可直接运行 labremote）`
  }
}
