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
      hint:
        process.platform === 'linux'
          ? '未找到 Moonlight。可安装 AppImage / Flatpak (com.moonlight_stream.Moonlight)，或在设置里指定路径'
          : '未找到 Moonlight，请先安装，或在设置里指定 Moonlight 程序路径'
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
  if (!cmd) throw new Error('未找到 Moonlight 客户端，请先安装或在设置中指定路径')
  return cmd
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
export async function listApps(hostId: string): Promise<{ paired: boolean; apps: string[]; output: string }> {
  const [cmd, ...prefix] = await requireMoonlight()
  const r = await run(cmd, [...prefix, 'list', await moonlightHost(hostId)], 30000)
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
    void exited.then((code) => moonlightEvents.emit('paired', { hostId, ok: code === 0 }))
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
  if (code === 0) return { ok: true, message: '配对成功' }
  const log = lines.slice(-8).join('\n')
  if (/already paired/i.test(log)) return { ok: true, message: '已经配对过了' }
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
