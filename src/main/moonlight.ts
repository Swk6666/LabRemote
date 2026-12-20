// 调用本机安装的 Moonlight 客户端：串流、自动配对、列出应用
import { spawn, execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { EventEmitter } from 'node:events'
import type { MoonlightStatus } from '../shared/types'
import { store } from './store'
import { submitPin } from './sunshine'
import { exec, execScript } from './ssh'
import { ensureFresh, streamAddress } from './routes'

export const moonlightEvents = new EventEmitter()

function run(cmd: string, args: string[], timeoutMs = 15000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      const raw: unknown = err ? (err as { code?: unknown }).code : 0
      resolve({ code: typeof raw === 'number' ? raw : 1, out: `${stdout}\n${stderr}` })
    })
  })
}

async function which(name: string): Promise<string | null> {
  const r = await run(process.platform === 'win32' ? 'where' : 'which', [name], 5000)
  if (r.code !== 0) return null
  const first = r.out.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
  return first ?? null
}

/** 返回启动 Moonlight 的 argv 前缀，找不到返回 null */
export async function findMoonlight(): Promise<string[] | null> {
  const custom = store.getSettings().moonlightPath?.trim()
  if (custom) {
    if (custom === 'flatpak') return ['flatpak', 'run', 'com.moonlight_stream.Moonlight']
    if (existsSync(custom)) {
      // macOS 用户可能直接选择了 .app
      if (custom.endsWith('.app')) return [join(custom, 'Contents/MacOS/Moonlight')]
      return [custom]
    }
  }
  const home = homedir()
  const candidates: string[] = []
  if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const local = process.env['LOCALAPPDATA'] ?? join(home, 'AppData', 'Local')
    candidates.push(
      join(pf, 'Moonlight Game Streaming', 'Moonlight.exe'),
      join(pf86, 'Moonlight Game Streaming', 'Moonlight.exe'),
      join(local, 'Programs', 'Moonlight Game Streaming', 'Moonlight.exe')
    )
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Moonlight.app/Contents/MacOS/Moonlight', join(home, 'Applications/Moonlight.app/Contents/MacOS/Moonlight'))
  } else {
    candidates.push(join(home, '.local/bin/moonlight'), '/usr/bin/moonlight', '/usr/local/bin/moonlight', '/snap/bin/moonlight')
  }
  for (const c of candidates) if (existsSync(c)) return [c]
  for (const name of ['moonlight', 'moonlight-qt', 'Moonlight']) {
    const p = await which(name)
    if (p) return [p]
  }
  if (process.platform === 'linux') {
    const r = await run('flatpak', ['info', 'com.moonlight_stream.Moonlight'], 5000)
    if (r.code === 0) return ['flatpak', 'run', 'com.moonlight_stream.Moonlight']
  }
  return null
}

export async function status(): Promise<MoonlightStatus> {
  const cmd = await findMoonlight()
  if (!cmd) {
    return {
      found: false,
      hint: '这台电脑还没有装 Moonlight（远程桌面的客户端）：点「一键安装」自动下载安装，不需要管理员权限'
    }
  }
  return { found: true, command: cmd.join(' ') }
}

/** Moonlight 连接地址：跟着当前线路走（主地址连不上时用 IPv6 / Tailscale 地址）；IPv6 要加方括号 */
async function moonlightHost(hostId: string): Promise<string> {
  await ensureFresh(hostId)
  const target = streamAddress(hostId).trim()
  return target.includes(':') && !target.startsWith('[') ? `[${target}]` : target
}

async function requireMoonlight(): Promise<string[]> {
  const cmd = await findMoonlight()
  if (!cmd) throw new Error('这台电脑还没有装 Moonlight：在主机「概览」的远程桌面卡片里点「一键安装」')
  return cmd
}

/** 这次运行中确认过已配对的主机：之后直接串流，不用每次先检查 */
const pairedHosts = new Set<string>()

/**
 * 串流前确认已经配对：没配对、又知道 Sunshine 网页账号时自动配对，点一下「远程桌面」就能用。
 * 检查本身出错（例如那台电脑没开）时不拦着，让 Moonlight 自己报错
 */
async function ensurePaired(hostId: string): Promise<void> {
  if (pairedHosts.has(hostId)) return
  // 连不上时不要让用户等太久：超时就直接串流，让 Moonlight 自己报错
  const r = await listApps(hostId, 12000).catch(() => null)
  if (!r) return
  if (r.paired) {
    pairedHosts.add(hostId)
    return
  }
  if (!/not been paired|not paired|unpaired/i.test(r.output)) return
  const h = store.getHost(hostId)
  if (!(h.sunshine.username && h.sunshine.password)) {
    throw new Error('还没有和这台电脑配对：在主机「概览」的远程桌面卡片里点「配对这台电脑」（在那台电脑的「本机」里填上 Sunshine 网页账号，以后就能自动配对）')
  }
  const p = await pair(hostId)
  if (!p.ok) throw new Error(`自动配对失败：${p.message}`)
  pairedHosts.add(hostId)
}

function tail(lines: string[], text: string): void {
  for (const l of text.split(/\r?\n/)) {
    if (!l.trim()) continue
    lines.push(l)
    if (lines.length > 60) lines.shift()
  }
}

/** 开始串流（不阻塞，Moonlight 自己开窗口） */
export async function stream(hostId: string, appOverride?: string): Promise<void> {
  const [cmd, ...prefix] = await requireMoonlight()
  await ensurePaired(hostId)
  const h = store.getHost(hostId)
  const o = h.moonlight
  const args = [...prefix, 'stream', await moonlightHost(hostId), appOverride || o.app || 'Desktop']
  if (o.resolution) args.push('--resolution', o.resolution)
  if (o.fps) args.push('--fps', String(o.fps))
  if (o.bitrate) args.push('--bitrate', String(o.bitrate))
  if (o.displayMode) args.push('--display-mode', o.displayMode)
  if (o.absoluteMouse !== undefined) args.push(o.absoluteMouse ? '--absolute-mouse' : '--no-absolute-mouse')
  if (o.extraArgs?.trim()) args.push(...o.extraArgs.trim().split(/\s+/))

  const lines: string[] = []
  const started = Date.now()
  const child = spawn(cmd, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false })
  child.stdout?.on('data', (d: Buffer) => tail(lines, d.toString()))
  child.stderr?.on('data', (d: Buffer) => tail(lines, d.toString()))
  await new Promise<void>((resolve, reject) => {
    child.once('error', (e) => reject(new Error(`启动 Moonlight 失败：${e.message}`)))
    child.once('spawn', () => resolve())
  })
  moonlightEvents.emit('state', { hostId, running: true })
  child.on('exit', (code) => {
    const quick = Date.now() - started < 8000
    if (code !== 0 && quick) pairedHosts.delete(hostId)
    moonlightEvents.emit('state', {
      hostId,
      running: false,
      code,
      // 很快就退出且返回码非 0，通常是没配对或连不上
      error: code !== 0 && quick ? lines.slice(-15).join('\n') : undefined
    })
  })
  child.unref()
}

/** 列出 Moonlight 能看到的应用（需要已配对） */
export async function listApps(hostId: string, timeoutMs = 30000): Promise<{ paired: boolean; apps: string[]; output: string }> {
  const [cmd, ...prefix] = await requireMoonlight()
  const r = await run(cmd, [...prefix, 'list', await moonlightHost(hostId)], timeoutMs)
  const apps = r.out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^\d\d:\d\d:\d\d - /.test(l) && !/^(Usage|Error|Qt|SDL)/i.test(l))
  return { paired: r.code === 0, apps: r.code === 0 ? apps : [], output: r.out.slice(-2000) }
}

/**
 * 自动配对：本机 Moonlight 用随机 PIN 发起配对，同时通过 SSH 隧道把 PIN 提交给服务器上的 Sunshine。
 * 没有 Sunshine 账号密码时返回 manualPin，界面提示用户手动在 Sunshine 网页输入。
 */
export async function pair(hostId: string): Promise<{ ok: boolean; manualPin?: string; message: string }> {
  const [cmd, ...prefix] = await requireMoonlight()
  const h = store.getHost(hostId)
  const pin = String(Math.floor(1000 + Math.random() * 9000))
  const lines: string[] = []
  const child = spawn(cmd, [...prefix, 'pair', await moonlightHost(hostId), '--pin', pin], { stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout?.on('data', (d: Buffer) => tail(lines, d.toString()))
  child.stderr?.on('data', (d: Buffer) => tail(lines, d.toString()))
  const exited = new Promise<number | null>((resolve) => {
    child.on('exit', (code) => resolve(code))
    child.on('error', () => resolve(-1))
  })

  const auto = !!(h.sunshine.username && h.sunshine.password)
  if (!auto) {
    // 让 Moonlight 继续等待，由用户手动输入 PIN
    void exited.then((code) => {
      if (code === 0) pairedHosts.add(hostId)
      moonlightEvents.emit('paired', { hostId, ok: code === 0 })
    })
    return { ok: false, manualPin: pin, message: `请在 Sunshine 网页的 PIN 页面输入 ${pin}` }
  }

  let accepted = false
  let lastErr = ''
  const deadline = Date.now() + 25000
  while (Date.now() < deadline && child.exitCode === null) {
    await new Promise((r) => setTimeout(r, 1500))
    try {
      if (await submitPin(hostId, pin)) {
        accepted = true
        break
      }
    } catch (e) {
      lastErr = (e as Error).message
      if (/账号或密码错误|无法连接/.test(lastErr)) break
    }
  }
  const timer = setTimeout(() => child.kill(), 20000)
  const code = await exited
  clearTimeout(timer)
  if (code === 0) {
    pairedHosts.add(hostId)
    return { ok: true, message: '配对成功' }
  }
  const log = lines.slice(-8).join('\n')
  if (/already paired/i.test(log)) {
    pairedHosts.add(hostId)
    return { ok: true, message: '已经配对过了' }
  }
  return {
    ok: false,
    message: lastErr || (accepted ? `Sunshine 已接受 PIN，但 Moonlight 返回失败：\n${log}` : `配对失败：\n${log || '超时'}`)
  }
}

export async function restartSunshine(hostId: string): Promise<string> {
  const h = store.getHost(hostId)
  if (h.os === 'windows') {
    const cmd = h.sunshine.restartCmd?.trim() || 'Restart-Service -Name SunshineService'
    const r = await exec(hostId, `powershell -NoProfile -Command "${cmd.replace(/"/g, '\\"')}"`, { timeoutMs: 30000 })
    if (r.code !== 0) throw new Error(`重启失败：${(r.stderr || r.stdout).trim() || '需要管理员账户'}`)
    return '已重启 Sunshine'
  }
  if (h.os === 'macos' && !h.sunshine.restartCmd?.trim()) throw new Error('macOS 上请在那台电脑上重启 Sunshine')
  const cmd = h.sunshine.restartCmd?.trim() || 'systemctl --user restart sunshine'
  const r = await execScript(hostId, `${cmd}\necho "exit=$?"\n`, { timeoutMs: 20000 })
  if (!/exit=0/.test(r.stdout)) throw new Error(`重启失败：${(r.stderr || r.stdout).trim()}`)
  return '已重启 Sunshine'
}

export function downloadUrl(): string {
  return 'https://github.com/moonlight-stream/moonlight-qt/releases'
}
