// 调用本机安装的 Moonlight 客户端：串流、自动配对、列出应用
import { systemPreferences } from 'electron'
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { homedir, hostname } from 'node:os'
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'
import type { Readable } from 'node:stream'
import type { MoonlightOptions, MoonlightStatus, ScreenSwitchResult, StreamPatch } from '../shared/types'
import { store } from './store'
import { clearPendingPairings, closeSunshineApp, submitPin } from './sunshine'
import { canSharedAutoPair, clearSharedHostPendingPairings, submitSharedHostPin } from './shared-mesh'
import { canMeshAutoPair, clearMeshHostPendingPairings, submitMeshHostPin } from './mesh-sync'
import { exec, execScript } from './ssh'
import { activeRoute, ensureFresh, invalidateSunshineBusyCache, streamAddress } from './routes'
import { sunshineInspect } from './tcp'
import * as quality from './quality'

export const moonlightEvents = new EventEmitter()

const utf8Fatal = new TextDecoder('utf-8', { fatal: true })
const gbDecoder = (() => {
  try {
    return new TextDecoder('gb18030')
  } catch {
    return null
  }
})()

/**
 * 逐行解码 Moonlight CLI 输出：
 * 中文 Windows 上 Moonlight.exe 的 Qt 日志可能是 UTF-8，而 CLI 提示行（如「电脑 xxx 未配对」）是系统代码页 GBK/GB18030，
 * 混在一起用纯 UTF-8 解码会变成乱码导致自动配对识别失败；这里逐行优先严格 UTF-8，失败则用 GB18030 解码。
 */
export function decodeCliOutput(buf: Buffer | string): string {
  if (typeof buf === 'string') return buf
  if (!buf.length) return ''
  const parts: string[] = []
  let start = 0
  for (let i = 0; i <= buf.length; i++) {
    if (i < buf.length && buf[i] !== 0x0a) continue
    const slice = buf.subarray(start, i < buf.length ? i + 1 : i)
    start = i + 1
    if (!slice.length) continue
    try {
      parts.push(utf8Fatal.decode(slice))
    } catch {
      parts.push(gbDecoder ? gbDecoder.decode(slice) : slice.toString('utf8'))
    }
  }
  return parts.join('')
}

/** 判断 Moonlight list 输出是否表示尚未与远端配对（覆盖中英文、繁中、日韩及常见欧洲语言） */
export const UNPAIRED_RE =
  /not (?:been )?paired|unpaired|must pair|pair with .* first|未配对|尚未配对|没有配对|未配對|尚未配對|未與|尚未与.+配对|使用\s*Moonlight\s*配对|使用\s*Moonlight\s*配對|ペアリング|페어링|nicht gekoppelt|non appairé|no está emparejad|не сопряжен/i

/** 判断 Moonlight list 错误输出是否明确属于连不上/超时/客户端启动失败（非未配对） */
const CONNECT_OR_LAUNCH_ERR_RE =
  /failed to connect|unable to connect|cannot connect|connection refused|timed out|timeout|host unreachable|network is unreachable|无法连接|無法連線|连接超时|連線逾時|连接被拒绝|拒绝连接|qt\.qpa|could not load the qt|error while loading shared libraries|no such file/i

function run(cmd: string, args: string[], timeoutMs = 15000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const raw: unknown = err ? (err as { code?: unknown }).code : 0
      const outStr = decodeCliOutput(stdout as unknown as Buffer)
      const errStr = decodeCliOutput(stderr as unknown as Buffer)
      resolve({ code: typeof raw === 'number' ? raw : 1, out: `${outStr}\n${errStr}` })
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
    const xdgData = process.env['XDG_DATA_HOME'] || join(home, '.local', 'share')
    candidates.push(
      join(xdgData, 'moonlight-labremote', 'AppRun'),
      join(home, '.local/bin/moonlight'),
      '/usr/bin/moonlight',
      '/usr/local/bin/moonlight',
      '/snap/bin/moonlight'
    )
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
  let unpaired = UNPAIRED_RE.test(r.output)
  if (!unpaired && !CONNECT_OR_LAUNCH_ERR_RE.test(r.output)) {
    // 语言无关兜底：若 Moonlight list 失败且不是连不上/启动异常，同时确认远端 Sunshine 47989 确实在线，则视为尚未配对
    const cleanHost = (await moonlightHost(hostId).catch(() => '')).replace(/^\[(.*)\]$/, '$1')
    if (cleanHost && (await sunshineInspect(cleanHost, 47989, 2000).catch(() => null)) !== null) {
      unpaired = true
    }
  }
  if (!unpaired) return
  const h = store.getHost(hostId)
  const hasDirect = !!(h.sunshine.username && h.sunshine.password)
  const hasShared = !hasDirect && canSharedAutoPair(h)
  const hasMesh = !hasDirect && !hasShared && canMeshAutoPair(h)
  if (!hasDirect && !hasShared && !hasMesh) {
    throw new Error('还没有和这台电脑配对：在主机「概览」的远程桌面卡片里点「配对这台电脑」（在那台电脑的「本机」里填上 Sunshine 网页账号，以后就能自动配对）')
  }
  const p = await pair(hostId, { allowManualFallback: false })
  if (!p.ok) throw new Error(`自动配对失败：${p.message}`)
  pairedHosts.add(hostId)
}

/** 配对时留下 Moonlight 输出的最后 60 行（出错时显示） */
function tail(lines: string[], text: string): void {
  for (const l of text.split(/\r?\n/)) {
    if (!l.trim()) continue
    lines.push(l)
    if (lines.length > 60) lines.shift()
  }
}

/**
 * Moonlight 的输出：留最后 60 行（很快出错退出时显示原因），每一行也交给连接质量统计（画面格式、网络跟不上）。
 * Mac 上的正式版 Moonlight 把日志写进文件，输出里只有一句「Redirecting log output to 文件」：接着读那个文件
 */
class MoonlightOutput {
  readonly lines: string[] = []
  private file: { path: string; fh?: FileHandle; offset: number; decoder: StringDecoder; rest: string } | null = null
  private timer: NodeJS.Timeout | null = null
  private reading: Promise<void> = Promise.resolve()
  private closed = false
  private closing: Promise<void> | null = null
  /** 每一路输出：读完时的 Promise，和把最后半行交出去的函数 */
  private ends: Promise<void>[] = []
  private flushers: (() => void)[] = []

  constructor(private readonly hostId: string) {}

  private line(l: string): void {
    if (!l.trim()) return
    this.lines.push(l)
    if (this.lines.length > 60) this.lines.shift()
    quality.logLine(this.hostId, l)
    const m = /Redirecting log output to (.+?)\s*$/.exec(l)
    if (m && !this.file && !this.closed) {
      this.file = { path: m[1], offset: 0, decoder: new StringDecoder('utf8'), rest: '' }
      this.timer = setInterval(() => void this.readFile(), 1000)
    }
  }

  /** 按行读一路输出（stdout、stderr 各一路；逐行兼容 UTF-8 / Windows GB18030） */
  attach(stream: Readable | null): void {
    if (!stream) return
    let rest: Buffer = Buffer.alloc(0)
    let done = false
    const flush = (): void => {
      if (done) return
      done = true
      if (rest.length) this.line(decodeCliOutput(rest))
      rest = Buffer.alloc(0)
    }
    stream.on('data', (d: Buffer) => {
      if (done) return
      const buf = rest.length ? Buffer.concat([rest, d]) : d
      let start = 0
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] === 0x0a) {
          const end = i > start && buf[i - 1] === 0x0d ? i - 1 : i
          this.line(decodeCliOutput(buf.subarray(start, end)))
          start = i + 1
        }
      }
      rest = start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0)
      if (rest.length > 8192) {
        this.line(decodeCliOutput(rest))
        rest = Buffer.alloc(0)
      }
    })
    stream.on('end', flush)
    this.flushers.push(flush)
    this.ends.push(
      new Promise<void>((resolve) => {
        stream.once('end', () => resolve())
        stream.once('close', () => resolve())
        stream.once('error', () => resolve())
      })
    )
  }

  private readFile(): Promise<void> {
    this.reading = this.reading.then(async () => {
      const f = this.file
      if (!f) return
      try {
        f.fh ??= await open(f.path, 'r')
        const buf = Buffer.alloc(64 * 1024)
        for (;;) {
          const { bytesRead } = await f.fh.read(buf, 0, buf.length, f.offset)
          if (!bytesRead) break
          f.offset += bytesRead
          const parts = (f.rest + f.decoder.write(buf.subarray(0, bytesRead))).split(/\r?\n/)
          f.rest = parts.pop() ?? ''
          for (const p of parts) this.line(p)
          if (bytesRead < buf.length) break
        }
      } catch {
        // 文件还没建好或者读不了：下次再试
      }
    })
    return this.reading
  }

  /** 进程退出了：把输出和日志文件里剩下的读完再关掉 */
  close(): Promise<void> {
    this.closing ??= this.finish()
    return this.closing
  }

  private async finish(): Promise<void> {
    // 进程退出的消息可能比最后几行输出先到：等输出读完（最多半秒，Flatpak 沙盒里的进程可能还拿着输出不放）
    await Promise.race([Promise.all(this.ends), new Promise((r) => setTimeout(r, 500))])
    for (const f of this.flushers) f()
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    await this.readFile()
    const f = this.file
    if (!f) return
    this.line(f.rest + f.decoder.end())
    f.rest = ''
    await f.fh?.close().catch(() => {})
  }
}

/** 串流走的哪条线路（悬浮球的连接质量里显示） */
function routeName(hostId: string): string | undefined {
  const h = store.getHost(hostId)
  const explicit = h.moonlight.host?.trim()
  if (explicit && explicit !== h.host) return '单独设置的地址'
  return activeRoute(hostId)?.label
}

/**
 * macOS 上的「全屏」用 Moonlight 自己推荐的原生全屏（borderless，也是 Moonlight 在 Mac 上的默认）：
 * fullscreen 在 macOS 上会把窗口放到最高一层，盖住所有窗口，悬浮球也会被挡住
 */
export function displayModeFor(mode: MoonlightOptions['displayMode']): MoonlightOptions['displayMode'] {
  return process.platform === 'darwin' && mode === 'fullscreen' ? 'borderless' : mode
}

/** 用户是否在 extraArgs 中显式指定了 --quit-after 或 --no-quit-after */
export function hasExplicitQuitOption(extraArgs?: string): boolean {
  return /(?:^|\s)--(?:no-)?quit-after(?:\s|$)/.test(extraArgs ?? '')
}

/** 用户是否显式禁用了退出后结束远程应用（--no-quit-after） */
export function hasNoQuitAfter(extraArgs?: string): boolean {
  return /(?:^|\s)--no-quit-after(?:\s|$)/.test(extraArgs ?? '')
}

/** 主机设置里的串流参数（不含地址和应用名） */
export function optionArgs(o: MoonlightOptions): string[] {
  const args: string[] = []
  if (o.resolution) args.push('--resolution', o.resolution)
  if (o.fps) args.push('--fps', String(o.fps))
  if (o.bitrate) args.push('--bitrate', String(o.bitrate))
  const mode = displayModeFor(o.displayMode)
  if (mode) args.push('--display-mode', mode)
  if (o.absoluteMouse !== undefined) args.push(o.absoluteMouse ? '--absolute-mouse' : '--no-absolute-mouse')
  // 默认开启 --quit-after：关闭 Moonlight 窗口时同步通知 Sunshine 结束 Desktop 挂起会话（不会关闭远端桌面里的任何软件），
  // 避免 Sunshine 一直停留在 SUNSHINE_SERVER_BUSY 误报「桌面正被占用」
  if (!hasExplicitQuitOption(o.extraArgs)) args.push('--quit-after')
  if (o.extraArgs?.trim()) args.push(...o.extraArgs.trim().split(/\s+/))
  return args
}

/** 一次远程桌面。换分辨率 / 全屏时会换一个 Moonlight 进程重新连接，会话本身不变 */
interface StreamSession {
  hostId: string
  app: string
  target: string
  child: ChildProcess
  /** 当前这个 Moonlight 进程启动的时间 */
  startedAt: number
  /** restart：换了设置，正在重新连接；disconnect：在悬浮球里点了断开 */
  stopping?: 'restart' | 'disconnect'
  /** 这个进程是换设置后重新连接开的（之前已经在用远程桌面了） */
  restarted?: boolean
  /** Flatpak 版：Moonlight 在沙盒里，child 是外面的 flatpak / bwrap 进程 */
  flatpak: boolean
  out: MoonlightOutput
}

/** 远程桌面结束（换设置重新连接不算） */
export interface StreamEnded {
  hostId: string
  /**
   * 一开始就没连上（很快就退出且返回码非 0，多半是没配对或连不上）：那台电脑没被用上，不用问锁屏。
   * 换设置后重新连接失败的不算，那之前已经在用了
   */
  neverConnected: boolean
}

const sessions = new Map<string, StreamSession>()
/** 正在启动（检查配对等）的主机：连点两下「远程桌面」不会开出两个 Moonlight */
const starting = new Set<string>()

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 正在远程桌面的主机 */
export function activeStreams(): string[] {
  return [...sessions.keys()]
}

export function sessionPhase(hostId: string): 'running' | 'restarting' | undefined {
  const s = sessions.get(hostId)
  if (!s) return undefined
  return s.stopping === 'restart' ? 'restarting' : 'running'
}

/** 当前正在串流的 Moonlight 进程 PID（Flatpak 版会解析出沙盒内的 moonlight 进程） */
export function activeStreamPid(hostId: string): number | undefined {
  const s = sessions.get(hostId)
  if (!s || s.stopping || s.child.exitCode !== null || s.child.signalCode !== null) return undefined
  if (s.flatpak && s.child.pid) return sandboxedMoonlight(s.child.pid)[0] ?? s.child.pid
  return s.child.pid
}

/** macOS 虚拟键码（kVK_F1 ~ kVK_F13） */
const MAC_F_KEYCODES: Record<number, number> = {
  1: 122,
  2: 120,
  3: 99,
  4: 118,
  5: 96,
  6: 97,
  7: 98,
  8: 100,
  9: 101,
  10: 109,
  11: 103,
  12: 111,
  13: 105
}

/** Windows 硬件扫描码（F1 ~ F13，配合 VK_F1~F13 确保 SDL2 正确映射到 SDL_SCANCODE_F*） */
const WIN_F_SCANCODES: Record<number, number> = {
  1: 0x3b,
  2: 0x3c,
  3: 0x3d,
  4: 0x3e,
  5: 0x3f,
  6: 0x40,
  7: 0x41,
  8: 0x42,
  9: 0x43,
  10: 0x44,
  11: 0x57,
  12: 0x58,
  13: 0x64
}

/**
 * 直接向运行中的 Moonlight 发送 Sunshine 切屏组合键（Ctrl+Alt+Shift+F1~F13）：
 * - Sunshine 要求先依次收到 Ctrl/Alt/Shift 按下事件（更新 shortcutFlags），再收到 F1~F13 按下，才会触发 switch_display。
 * - macOS：走 CoreGraphics CGEventPostToPid 直接投递到 Moonlight 进程，彻底绕过 fn 键与系统 ⌃F1~F8 快捷键冲突，
 *   并在结束时按当前物理按键状态恢复修饰键，防止卡键。
 * - Windows：聚焦 Moonlight 窗口后通过 user32 keybd_event 同时传入 VK 与硬件扫描码发送。
 * - Linux：X11 下通过 xdotool 发送；纯 Wayland 提示直接按快捷键。
 */
export async function sendScreenSwitch(hostId: string, fKey: number, opts: { focus?: boolean } = {}): Promise<ScreenSwitchResult> {
  if (!Number.isInteger(fKey) || fKey < 1 || fKey > 13) return { ok: false, error: '无效的屏幕编号' }
  const pid = activeStreamPid(hostId)
  if (!pid) return { ok: false, error: '当前没有运行中的远程桌面' }

  if (process.platform === 'darwin') {
    if (!systemPreferences.isTrustedAccessibilityClient(false)) {
      return {
        ok: false,
        needsAccessibility: true,
        error: '需要授予 LabRemote「辅助功能」权限，才能直接点击切换或按 ⌃⌥⇧+1/2 切换屏幕'
      }
    }
    const fCode = MAC_F_KEYCODES[fKey]
    const activateBlock = opts.focus
      ? `
      ObjC.import('AppKit');
      const targetApp = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
      if (targetApp && !targetApp.isNil()) {
        targetApp.activateWithOptions(3);
        delay(0.08);
      }`
      : ''
    const jxa = `
      ObjC.import('CoreGraphics');
      const pid = ${pid};${activateBlock}
      const CTRL = 0x00040000 | 0x00000001;
      const ALT = 0x00080000 | 0x00000020;
      const SHIFT = 0x00020000 | 0x00000002;
      const MODS = CTRL | ALT | SHIFT;
      const FN = 0x00800000;
      function postFlags(code, flags) {
        const e = $.CGEventCreateKeyboardEvent(null, code, flags !== 0);
        $.CGEventSetType(e, 12);
        $.CGEventSetFlags(e, flags);
        $.CGEventPostToPid(pid, e);
      }
      function postKey(code, down, flags) {
        const e = $.CGEventCreateKeyboardEvent(null, code, down);
        $.CGEventSetFlags(e, flags);
        $.CGEventPostToPid(pid, e);
      }
      postFlags(59, CTRL);
      delay(0.015);
      postFlags(58, CTRL | ALT);
      delay(0.015);
      postFlags(56, MODS);
      delay(0.02);
      postKey(${fCode}, true, MODS | FN);
      delay(0.035);
      postKey(${fCode}, false, MODS | FN);
      delay(0.02);
      const phys = Number($.CGEventSourceFlagsState(1));
      let cur = MODS;
      if (!(phys & 0x00020000)) { cur &= ~SHIFT; postFlags(56, cur); delay(0.012); }
      if (!(phys & 0x00080000)) { cur &= ~ALT; postFlags(58, cur); delay(0.012); }
      if (!(phys & 0x00040000)) { cur &= ~CTRL; postFlags(59, cur); }
      'OK';
    `
    const r = await run('osascript', ['-l', 'JavaScript', '-e', jxa], 8000)
    if (r.code !== 0) return { ok: false, error: `发送切屏指令失败：${r.out.trim().slice(-160) || '请确认已授予辅助功能权限'}` }
    return { ok: true }
  }

  if (process.platform === 'win32') {
    const vk = 0x70 + (fKey - 1)
    const scan = WIN_F_SCANCODES[fKey]
    const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class LRKey {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
}
"@
$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) {
  [LRKey]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
  Start-Sleep -Milliseconds 60
}
[LRKey]::keybd_event(0xA2, 0x1D, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 15
[LRKey]::keybd_event(0xA4, 0x38, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 15
[LRKey]::keybd_event(0xA0, 0x2A, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 20
[LRKey]::keybd_event(${vk}, ${scan}, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 35
[LRKey]::keybd_event(${vk}, ${scan}, 2, [UIntPtr]::Zero); Start-Sleep -Milliseconds 20
if (([LRKey]::GetAsyncKeyState(0xA0) -band 0x8000) -eq 0) { [LRKey]::keybd_event(0xA0, 0x2A, 2, [UIntPtr]::Zero); Start-Sleep -Milliseconds 12 }
if (([LRKey]::GetAsyncKeyState(0xA4) -band 0x8000) -eq 0) { [LRKey]::keybd_event(0xA4, 0x38, 2, [UIntPtr]::Zero); Start-Sleep -Milliseconds 12 }
if (([LRKey]::GetAsyncKeyState(0xA2) -band 0x8000) -eq 0) { [LRKey]::keybd_event(0xA2, 0x1D, 2, [UIntPtr]::Zero) }
`
    const encoded = Buffer.from(ps, 'utf16le').toString('base64')
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], 8000)
    if (r.code !== 0) return { ok: false, error: `发送切屏指令失败：${r.out.trim().slice(-160) || `返回 ${r.code}`}` }
    return { ok: true }
  }

  // Linux：X11 下尝试通过 xdotool 发送；纯 Wayland 不允许跨应用模拟按键
  if (!process.env['DISPLAY']) {
    return { ok: false, error: `Wayland 下不支持点击模拟切屏，请直接按 Ctrl+Alt+Shift+F${fKey} 切换` }
  }
  const xdotool = await which('xdotool')
  if (!xdotool) {
    return { ok: false, error: `点击切屏需要安装 xdotool，也可以直接按 Ctrl+Alt+Shift+F${fKey} 切换` }
  }
  const winRes = await run(xdotool, ['search', '--pid', String(pid)], 3000)
  const wid = winRes.out.split(/\r?\n/).map((l) => l.trim()).find((l) => /^\d+$/.test(l))
  if (wid && opts.focus) {
    await run(xdotool, ['windowactivate', '--sync', wid], 3000)
    await sleep(60)
  }
  const keyArgs = ['keydown', 'Control_L', 'keydown', 'Alt_L', 'keydown', 'Shift_L', 'sleep', '0.03', 'key', `F${fKey}`, 'sleep', '0.03', 'keyup', 'Shift_L', 'keyup', 'Alt_L', 'keyup', 'Control_L']
  const r = await run(xdotool, keyArgs, 5000)
  if (r.code !== 0) return { ok: false, error: `发送切屏指令失败，请直接按 Ctrl+Alt+Shift+F${fKey} 切换` }
  return { ok: true }
}

/**
 * Flatpak 沙盒里真正的 moonlight 进程（在 rootPid 的子孙里按进程名找）。
 * 发给外面 flatpak / bwrap 进程的 SIGTERM 不会转给沙盒里的程序，沙盒会被直接杀掉，
 * Sunshine 要等超时才知道断开了，换设置后马上重新连接会被「连接数已满」挡住
 */
function sandboxedMoonlight(rootPid: number): number[] {
  const kids = new Map<number, number[]>()
  const names = new Map<number, string>()
  try {
    for (const e of readdirSync('/proc')) {
      if (!/^\d+$/.test(e)) continue
      try {
        // 格式：pid (进程名) 状态 父进程 …；进程名里可能有空格和括号，从最后一个 ')' 往后数
        const stat = readFileSync(`/proc/${e}/stat`, 'utf8')
        const close = stat.lastIndexOf(')')
        const ppid = Number(stat.slice(close + 2).split(' ')[1])
        names.set(Number(e), stat.slice(stat.indexOf('(') + 1, close))
        kids.set(ppid, [...(kids.get(ppid) ?? []), Number(e)])
      } catch {
        // 进程刚好退出了
      }
    }
  } catch {
    return []
  }
  const found: number[] = []
  const queue = [...(kids.get(rootPid) ?? [])]
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    if (names.get(pid) === 'moonlight') found.push(pid)
    else queue.push(...(kids.get(pid) ?? []))
  }
  return found
}

/**
 * 让 Moonlight 正常断开：Sunshine 马上知道连接结束了，紧接着重新连接不会被「连接数已满」挡住。
 * Moonlight 收到 SIGTERM 会断开后退出；Windows 上 taskkill 不加 /F 是给窗口发关闭消息，效果一样。
 * 8 秒还没退出再强制结束
 */
function stopProcess(child: ChildProcess, flatpak = false): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  const win = process.platform === 'win32'
  const inner = flatpak && child.pid ? sandboxedMoonlight(child.pid) : []
  if (win) execFile('taskkill', ['/PID', String(child.pid)], { windowsHide: true }, () => {})
  else if (inner.length) {
    for (const pid of inner) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // 已经退出了
      }
    }
  } else child.kill('SIGTERM')
  const timer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return
    if (win) execFile('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true }, () => {})
    else child.kill('SIGKILL')
  }, 8000)
  child.once('exit', () => clearTimeout(timer))
}

/** 按主机现在的设置启动一个 Moonlight 进程 */
async function launch(hostId: string, app: string, restarted = false): Promise<StreamSession> {
  const [cmd, ...prefix] = await requireMoonlight()
  const h = store.getHost(hostId)
  const target = await moonlightHost(hostId)
  const args = [...prefix, 'stream', target, app, ...optionArgs(h.moonlight)]
  // 连接质量：测 Moonlight 连的同一个地址；换设置重新连接时接着测，Moonlight 报告的情况从头算
  quality.startWatch(hostId, target.replace(/^\[(.*)\]$/, '$1'), routeName(hostId))
  quality.newProcess(hostId)
  const out = new MoonlightOutput(hostId)
  const child = spawn(cmd, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false })
  out.attach(child.stdout)
  out.attach(child.stderr)
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', (e) => reject(new Error(`启动 Moonlight 失败：${e.message}`)))
      child.once('spawn', () => resolve())
    })
  } catch (e) {
    if (!restarted) quality.stopWatch(hostId)
    void out.close()
    throw e
  }
  // 之后的错误（例如结束进程失败）不影响什么，但不能没人接
  child.on('error', () => {})
  const s: StreamSession = { hostId, app, target, child, startedAt: Date.now(), restarted, flatpak: basename(cmd) === 'flatpak', out }
  sessions.set(hostId, s)
  child.on('exit', (code) => void onExit(s, code))
  child.unref()
  return s
}

async function onExit(s: StreamSession, code: number | null): Promise<void> {
  // Mac 上 Moonlight 的日志在文件里：出错的原因要读完才知道
  await s.out.close()
  if (sessions.get(s.hostId) !== s) return
  if (s.stopping === 'restart') {
    // 等 Sunshine 把上一个连接收完尾，再用新设置连接
    await sleep(1500)
    if (sessions.get(s.hostId) !== s) return
  }
  // 等的时候又点了断开，就当正常断开
  if (s.stopping === 'restart') {
    try {
      const next = await launch(s.hostId, s.app, true)
      // 启动新进程的这一会儿里点了断开：新进程也断开（结束时照常问锁屏）
      if ((s.stopping as StreamSession['stopping']) === 'disconnect') {
        next.stopping = 'disconnect'
        stopProcess(next.child, next.flatpak)
      } else moonlightEvents.emit('session', { hostId: s.hostId, phase: 'running' })
    } catch (e) {
      if (sessions.get(s.hostId) === s) sessions.delete(s.hostId)
      quality.stopWatch(s.hostId)
      const error = `重新连接失败：${(e as Error).message}`
      moonlightEvents.emit('state', { hostId: s.hostId, running: false, error })
      moonlightEvents.emit('ended', { hostId: s.hostId, neverConnected: false } satisfies StreamEnded)
    }
    return
  }
  sessions.delete(s.hostId)
  quality.stopWatch(s.hostId)
  // 很快就退出且返回码非 0，通常是没配对或连不上（自己断开的不算）
  const failed = !s.stopping && code !== 0 && Date.now() - s.startedAt < 8000
  if (failed) pairedHosts.delete(s.hostId)
  invalidateSunshineBusyCache(s.hostId)
  moonlightEvents.emit('state', { hostId: s.hostId, running: false, code, error: failed ? s.out.lines.slice(-15).join('\n') : undefined })
  moonlightEvents.emit('ended', { hostId: s.hostId, neverConnected: failed && !s.restarted } satisfies StreamEnded)
  if (!failed) {
    void cleanupSuspendedSession(s.hostId, s.target)
  }
}

/**
 * 兜底清理 Sunshine 挂起会话：
 * 当通过悬浮球「断开」（SIGTERM）或 Moonlight 未完成 --quit-after /cancel 退出时，
 * Sunshine 仍可能把 Desktop 留在挂起态（SUNSHINE_SERVER_BUSY），这里主动补发一次 quit。
 */
async function cleanupSuspendedSession(hostId: string, target: string): Promise<void> {
  let h: ReturnType<typeof store.getHost>
  try {
    h = store.getHost(hostId)
  } catch {
    return
  }
  if (hasNoQuitAfter(h.moonlight.extraArgs)) return
  await sleep(350)
  // 如果用户很快又重新发起了串流，不要去关闭新会话
  if (sessions.has(hostId) || starting.has(hostId)) return
  const cleanHost = target.replace(/^\[(.*)\]$/, '$1')
  const before = await sunshineInspect(cleanHost, 47989, 2000).catch(() => null)
  if (!before?.busy) {
    invalidateSunshineBusyCache(hostId)
    return
  }
  try {
    const [cmd, ...prefix] = await requireMoonlight()
    await run(cmd, [...prefix, 'quit', target], 8000)
  } catch {
    /* 下面尝试 Sunshine Web API 兜底 */
  }
  if (sessions.has(hostId) || starting.has(hostId)) return
  const after = await sunshineInspect(cleanHost, 47989, 2000).catch(() => null)
  if (after?.busy && h.sunshine.username && h.sunshine.password) {
    await closeSunshineApp(hostId).catch(() => false)
  }
  invalidateSunshineBusyCache(hostId)
}

/** 开始远程桌面（不阻塞，Moonlight 自己开窗口）；返回给界面显示的提示 */
export async function stream(hostId: string, appOverride?: string): Promise<string> {
  const cur = sessions.get(hostId)
  if (cur) {
    if (cur.stopping === 'restart') return '远程桌面正在用新设置重新连接…'
    if (cur.stopping === 'disconnect') throw new Error('上一次远程桌面还在断开，过几秒再点')
    return '这台电脑的远程桌面已经打开了'
  }
  if (starting.has(hostId)) return '正在启动 Moonlight…'
  starting.add(hostId)
  try {
    await requireMoonlight()
    await ensurePaired(hostId)
    await launch(hostId, appOverride || store.getHost(hostId).moonlight.app || 'Desktop')
  } finally {
    starting.delete(hostId)
  }
  moonlightEvents.emit('state', { hostId, running: true })
  moonlightEvents.emit('session', { hostId, phase: 'running' })
  return '正在启动 Moonlight…'
}

/** 悬浮球里改了分辨率 / 帧率 / 全屏：记进主机设置（下次也用），正在远程桌面的话用新设置重新连接 */
export function applyStreamOptions(hostId: string, patch: StreamPatch): void {
  const h = store.getHost(hostId)
  const keys = Object.keys(patch) as (keyof StreamPatch)[]
  if (keys.every((k) => (h.moonlight[k] ?? '') === (patch[k] ?? ''))) return
  store.patchHost(hostId, { moonlight: { ...h.moonlight, ...patch } })
  const s = sessions.get(hostId)
  // 已经在重新连接：等会儿启动时读到的就是新设置
  if (!s || s.stopping) return
  s.stopping = 'restart'
  moonlightEvents.emit('session', { hostId, phase: 'restarting' })
  stopProcess(s.child, s.flatpak)
}

/** 断开远程桌面（和在 Moonlight 里按 Ctrl+Alt+Shift+Q 一样，那台电脑上的桌面和程序都不受影响） */
export function disconnect(hostId: string): void {
  const s = sessions.get(hostId)
  if (!s) return
  s.stopping = 'disconnect'
  stopProcess(s.child, s.flatpak)
}

/** 列出 Moonlight 能看到的应用（需要已配对） */
export async function listApps(hostId: string, timeoutMs = 30000): Promise<{ paired: boolean; apps: string[]; output: string }> {
  const [cmd, ...prefix] = await requireMoonlight()
  const r = await run(cmd, [...prefix, 'list', await moonlightHost(hostId)], timeoutMs)
  let output = r.out
  if (r.code !== 0) {
    const m = /Redirecting log output to (.+?)\s*$/m.exec(output)
    if (m) {
      try {
        const extra = readFileSync(m[1].trim(), 'utf8')
        if (extra.trim()) output = `${output}\n${extra.slice(-1500)}`
      } catch {
        /* 日志文件读不到时忽略 */
      }
    }
  }
  const apps = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !/^\d\d:\d\d:\d\d - /.test(l) &&
        !/^(Usage|Error|Qt|SDL|Redirecting log output to )/i.test(l) &&
        !/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+Moonlight\[/.test(l)
    )
  return { paired: r.code === 0, apps: r.code === 0 ? apps : [], output: output.slice(-2000) }
}

/**
 * 自动配对（全平台通用：Windows / macOS / Linux 原生、AppImage、Flatpak）：
 * 1. 若配置了 Sunshine 网页账号密码，经 SSH 隧道直接提交 PIN（SSH 不可用时若同处个人网自动回退到 47995）；
 * 2. 若属于已加入的实验室共享组，经公用机 47996 HMAC 接口由服务器本机代提交 PIN（绝不向成员泄露 Sunshine 密码）；
 * 3. 若属于个人设备组，经远端 47995 HMAC 接口由远端本机代提交 PIN（无需 SSH 隧道）；
 * 4. 若均不可用（或远端尚未保存本地 Sunshine 账号），按需回退到手动 4 位 PIN 模式。
 */
export async function pair(hostId: string, opts: { allowManualFallback?: boolean } = {}): Promise<{ ok: boolean; manualPin?: string; message: string }> {
  const allowManualFallback = opts.allowManualFallback !== false
  const [cmd, ...prefix] = await requireMoonlight()
  const flatpak = basename(cmd) === 'flatpak'
  const h = store.getHost(hostId)
  let mode: 'direct' | 'shared' | 'mesh' | 'manual' =
    h.sunshine.username && h.sunshine.password
      ? 'direct'
      : canSharedAutoPair(h)
        ? 'shared'
        : canMeshAutoPair(h)
          ? 'mesh'
          : 'manual'

  const clearForMode = async (m: typeof mode): Promise<void> => {
    if (m === 'direct') await clearPendingPairings(hostId).catch(() => {})
    else if (m === 'shared') await clearSharedHostPendingPairings(h).catch(() => false)
    else if (m === 'mesh') await clearMeshHostPendingPairings(h).catch(() => false)
  }

  // 发起新配对前先清掉新版 Sunshine 里可能残留的 409 挂起配对会话
  await clearForMode(mode)

  const pin = String(Math.floor(1000 + Math.random() * 9000))
  const lines: string[] = []
  let redirectedLogPath = ''
  const onChunk = (d: Buffer): void => {
    const text = decodeCliOutput(d)
    tail(lines, text)
    if (!redirectedLogPath) {
      const m = /Redirecting log output to (.+?)\s*$/m.exec(text)
      if (m) redirectedLogPath = m[1].trim()
    }
  }
  const child = spawn(cmd, [...prefix, 'pair', await moonlightHost(hostId), '--pin', pin], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  child.stdout?.on('data', onChunk)
  child.stderr?.on('data', onChunk)
  const exited = new Promise<number | null>((resolve) => {
    child.on('exit', (code) => resolve(code))
    child.on('error', () => resolve(-1))
  })

  const enterManual = (msg: string): { ok: false; manualPin: string; message: string } => {
    void exited.then((code) => {
      if (code === 0) pairedHosts.add(hostId)
      moonlightEvents.emit('paired', { hostId, ok: code === 0 })
    })
    return { ok: false, manualPin: pin, message: msg }
  }

  if (mode === 'manual') {
    return enterManual(`请在 Sunshine 网页的 PIN 页面输入 ${pin}`)
  }

  const memberName = store.getSettings().memberName?.trim()
  const clientName = memberName ? `${memberName}-${hostname()}` : `LabRemote-${hostname()}`

  let accepted = false
  let lastErr = ''
  let fallbackToManual = false
  let manualPrompt = ''
  const deadline = Date.now() + 25000
  let waitMs = 800
  while (Date.now() < deadline && child.exitCode === null) {
    await Promise.race([sleep(waitMs), exited])
    waitMs = 1200
    if (child.exitCode !== null) break
    try {
      if (mode === 'direct') {
        if (await submitPin(hostId, pin, clientName)) {
          accepted = true
          break
        }
      } else if (mode === 'shared') {
        const res = await submitSharedHostPin(h, pin, clientName)
        if (res.ok) {
          accepted = true
          break
        }
        if (res.unsupported || res.noCreds) {
          lastErr = res.noCreds
            ? '公用服务器尚未在本机保存 Sunshine 账号以开启免密自动配对；请让管理员在公用机初始化 Sunshine 账号，或点「配对这台电脑」手动提交 4 位 PIN'
            : '公用服务器版本较旧（低于 v0.3.11），暂不支持共享免密自动配对；请升级公用机或手动提交 4 位 PIN'
          if (allowManualFallback) {
            fallbackToManual = true
            manualPrompt = `公用服务器暂未开启免密自动配对，请把 4 位 PIN 发给管理员在 Sunshine 网页输入：${pin}`
          }
          break
        }
        if (res.error) {
          lastErr = res.error
          if (/鉴权失败|密码已失效|无法连接/.test(lastErr)) break
        }
      } else if (mode === 'mesh') {
        const res = await submitMeshHostPin(h, pin, clientName)
        if (res.ok) {
          accepted = true
          break
        }
        if (res.unsupported || res.noCreds) {
          lastErr = res.noCreds
            ? '远端电脑尚未在本机保存 Sunshine 账号；请在远端「本机 → Sunshine」一键初始化账号，或手动提交 4 位 PIN'
            : '远端电脑版本较旧（低于 v0.3.11），暂不支持个人网免 SSH 自动配对；请在远端填写 Sunshine 账号或升级版本'
          if (allowManualFallback) {
            fallbackToManual = true
            manualPrompt = `远端电脑暂未开启自动配对，请在 Sunshine 网页的 PIN 页面输入：${pin}`
          }
          break
        }
        if (res.error) {
          lastErr = res.error
          if (/鉴权失败|密码已失效|无法连接/.test(lastErr)) break
        }
      }
    } catch (e) {
      lastErr = (e as Error).message
      // SSH 隧道连不上时，若同属个人设备组则自动降级走 47995 HMAC 接口
      if (mode === 'direct' && canMeshAutoPair(h) && !/账号或密码错误/.test(lastErr)) {
        mode = 'mesh'
        continue
      }
      if (/账号或密码错误|无法连接/.test(lastErr)) break
    }
  }

  if (fallbackToManual && child.exitCode === null) {
    return enterManual(manualPrompt || `请在 Sunshine 网页的 PIN 页面输入：${pin}`)
  }
  let killed = false
  const timer = setTimeout(() => {
    killed = true
    stopProcess(child, flatpak)
  }, accepted ? 20000 : 3000)
  const code = await exited
  clearTimeout(timer)
  // macOS 正式版 Moonlight 会把详细日志写进 /tmp/Moonlight-*.log，读出最后几行以便判断与排错
  if (redirectedLogPath) {
    try {
      const fileText = readFileSync(redirectedLogPath, 'utf8')
      const fileTail = fileText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !/gamecontrollerdb|FFmpeg:|Selected Metal|Compiled with SDL|Running with SDL|V-sync disabled|vt_renderer|Gamepad mappings|update manifest|Latest version|Update available|Latest supported GFE/i.test(l))
        .slice(-12)
      if (fileTail.length) lines.push(...fileTail)
    } catch {
      // 日志文件读不到时忽略
    }
  }
  const log = lines.slice(-10).join('\n')
  if (/already paired|已经配对|已配对|已經配對|已配對/i.test(log)) {
    pairedHosts.add(hostId)
    return { ok: true, message: '已经配对过了' }
  }
  if (accepted && code === 0 && !killed) {
    pairedHosts.add(hostId)
    return { ok: true, message: '配对成功' }
  }
  // 兜底核实：若 Moonlight 实际已完成配对（listApps 返回 paired=true），也算成功
  if ((accepted || (code === 0 && !killed)) && (await listApps(hostId, 8000).catch(() => null))?.paired) {
    pairedHosts.add(hostId)
    return { ok: true, message: accepted ? '配对成功' : '已经配对过了' }
  }
  // 失败时清理残留挂起配对会话，避免下次再次触发 409
  await clearForMode(mode)
  return {
    ok: false,
    message: lastErr || (accepted ? `Sunshine 已接受 PIN，但 Moonlight 未完成握手：\n${log}` : `配对失败：Sunshine 未收到有效配对请求或 PIN 未被接受\n${log}`)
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
  const rawCmd = h.sunshine.restartCmd?.trim()
  const linuxDefault =
    'XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user restart app-dev.lizardbyte.app.Sunshine.service 2>/dev/null || XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user restart sunshine'
  const cmd =
    !rawCmd ||
    rawCmd === 'systemctl --user restart sunshine' ||
    rawCmd === 'systemctl --user restart app-dev.lizardbyte.app.Sunshine.service || systemctl --user restart sunshine'
      ? linuxDefault
      : rawCmd
  const r = await execScript(hostId, `${cmd}\necho "exit=$?"\n`, { timeoutMs: 25000 })
  if (!/exit=0/.test(r.stdout)) throw new Error(`重启失败：${(r.stderr || r.stdout).trim()}`)
  return '已重启 Sunshine'
}

export function downloadUrl(): string {
  return 'https://github.com/moonlight-stream/moonlight-qt/releases'
}
