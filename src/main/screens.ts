// 远程桌面里切换那台电脑的屏幕：打开悬浮球的快捷键页时，经 SSH 读那台电脑上 Sunshine 的日志
// （Linux 上再用 xrandr 看屏幕的摆放），算出每块屏幕按哪个 F 键（怎么算见 screens-parse.ts）
import type { HostOS, RemoteScreens } from '../shared/types'
import { exec, execScript } from './ssh'
import { store } from './store'
import { sunshineRequest } from './sunshine'
import { buildScreens } from './screens-parse'

/**
 * Linux：Sunshine 日志里有用的几种行（屏幕列表、截屏方式、正在传哪块），和 xrandr 列出的接口。
 * xrandr 用 Sunshine 进程自己的 DISPLAY / XAUTHORITY（不一定是 :0），找不到再用 systemd 用户环境里的。
 * 只读，不改那台电脑上的任何东西
 */
const LINUX_SCRIPT = `log=""
for f in "\${XDG_CONFIG_HOME:-$HOME/.config}/sunshine/sunshine.log" "$HOME/.var/app/dev.lizardbyte.app.Sunshine/config/sunshine/sunshine.log"; do
  if [ -r "$f" ]; then log=$f; break; fi
done
if [ -n "$log" ]; then
  echo LR_LOG_BEGIN
  grep -aE 'Screencasting with|Detecting displays|Detected display:|Streaming display:|entire virtual desktop|monitor list|Monitor [0-9]+ is |Selected monitor' "$log" | tail -n 400
  echo LR_LOG_END
fi
d=""
a=""
for p in $(pgrep -u "$(id -u)" -x sunshine 2>/dev/null) $(pgrep -u "$(id -u)" sunshine 2>/dev/null); do
  e=$(tr '\\0' '\\n' < "/proc/$p/environ" 2>/dev/null) || continue
  d=$(printf '%s\\n' "$e" | sed -n 's/^DISPLAY=//p' | head -n 1)
  a=$(printf '%s\\n' "$e" | sed -n 's/^XAUTHORITY=//p' | head -n 1)
  if [ -n "$d" ]; then break; fi
done
if [ -z "$d" ] && command -v systemctl >/dev/null 2>&1; then
  e=$(systemctl --user show-environment 2>/dev/null)
  d=$(printf '%s\\n' "$e" | sed -n 's/^DISPLAY=//p' | head -n 1)
  a=$(printf '%s\\n' "$e" | sed -n 's/^XAUTHORITY=//p' | head -n 1)
fi
if [ -n "$d" ] && command -v xrandr >/dev/null 2>&1; then
  if [ -n "$a" ]; then export XAUTHORITY="$a"; fi
  echo LR_XRANDR_BEGIN
  DISPLAY="$d" timeout 5 xrandr --query 2>/dev/null | grep -aE '^[^ ]+ (connected|disconnected)'
  echo LR_XRANDR_END
fi
`

/**
 * Windows：没填 Sunshine 网页账号时直接读日志文件（默认在 Sunshine 安装目录的 config 里）。
 * Sunshine 一直开着这个文件，所以要允许别人同时写着读；屏幕清单在启动时就打出来了，读开头 2 MB 就够。
 * 以 base64 输出，不受那台电脑控制台编码的影响；只用 ASCII，经 -EncodedCommand 传过去
 */
const WINDOWS_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
try {
  $c = @(Join-Path $env:ProgramFiles 'Sunshine\config\sunshine.log')
  $s = Get-CimInstance Win32_Service -Filter "Name='SunshineService'" -ErrorAction SilentlyContinue
  if ($s -and $s.PathName -match '^"?(.+?\\)tools\\[^\\]+\.exe') { $c = @($Matches[1] + 'config\sunshine.log') + $c }
  $done = $false
  foreach ($f in $c) {
    if ($done -or -not (Test-Path -LiteralPath $f)) { continue }
    $fs = [IO.File]::Open($f, 'Open', 'Read', 'ReadWrite')
    try {
      $n = [int][Math]::Min($fs.Length, 2097152)
      $b = New-Object byte[] $n
      $got = 0
      while ($got -lt $n) { $k = $fs.Read($b, $got, $n - $got); if ($k -le 0) { break }; $got += $k }
      Write-Output ('LR_LOG64 ' + [Convert]::ToBase64String($b, 0, $got))
    } finally { $fs.Close() }
    $done = $true
  }
  if (-not $done) { Write-Output 'LR_NOLOG' }
} catch {
  Write-Output ('LR_ERROR ' + $_.Exception.Message)
}`

/** 每台电脑最近一次查到的；断开远程桌面就清掉（下次连上时屏幕可能变了） */
const results = new Map<string, { value: RemoteScreens; at: number }>()
const inflight = new Map<string, Promise<RemoteScreens>>()
/** 断开时加一：断开前发出的查询回来了也不再记下 */
const generation = new Map<string, number>()
/** 打开快捷键页就重新查一次（在 Moonlight 里切了屏幕，「正在看」要跟着变），两秒内不重复查 */
const FRESH_MS = 2000

function osOf(hostId: string): HostOS {
  try {
    return store.getHost(hostId).os ?? 'linux'
  } catch {
    return 'linux'
  }
}

export function cachedScreens(hostId: string): RemoteScreens | undefined {
  return results.get(hostId)?.value
}

export function forgetScreens(hostId: string): void {
  results.delete(hostId)
  inflight.delete(hostId)
  generation.set(hostId, (generation.get(hostId) ?? 0) + 1)
}

/** 刚刚通过悬浮球/热键切到的 F 键：在 Windows 或 Linux 尚未重读日志前立即标出「正在看」 */
export function markCurrentScreen(hostId: string, fKey: number): void {
  const cur = results.get(hostId)
  if (!cur) return
  const hasMatch = cur.value.screens.some((s) => s.keys.length === 1 && s.keys[0] === fKey)
  if (!hasMatch) return
  results.set(hostId, {
    at: cur.at,
    value: {
      ...cur.value,
      screens: cur.value.screens.map((s) => ({
        ...s,
        current: s.keys.length === 1 && s.keys[0] === fKey ? true : undefined
      }))
    }
  })
}

/** 查那台电脑的屏幕（同时只查一次）；结果记下来，cachedScreens 能拿到。force=true 跳过节流缓存 */
export function loadScreens(hostId: string, force = false): Promise<RemoteScreens> {
  const os = osOf(hostId)
  const cur = results.get(hostId)
  // Windows 的屏幕清单只在 Sunshine 启动时记一次，也看不出正在传哪块：一次连接查一次就够了
  if (cur && (os !== 'linux' || (!force && Date.now() - cur.at < FRESH_MS))) return Promise.resolve(cur.value)
  const running = inflight.get(hostId)
  if (running) return running
  const gen = generation.get(hostId) ?? 0
  const p: Promise<RemoteScreens> = fetchScreens(hostId, os)
    .catch(() => buildScreens(os, ''))
    .then((value) => {
      if ((generation.get(hostId) ?? 0) === gen) results.set(hostId, { value, at: Date.now() })
      return value
    })
    .finally(() => {
      if (inflight.get(hostId) === p) inflight.delete(hostId)
    })
  inflight.set(hostId, p)
  return p
}

async function fetchScreens(hostId: string, os: HostOS): Promise<RemoteScreens> {
  if (os === 'macos') return buildScreens(os, '')
  if (os === 'windows') return buildScreens(os, (await apiLog(hostId)) ?? (await windowsLog(hostId)) ?? '')
  const r = await execScript(hostId, LINUX_SCRIPT, { timeoutMs: 15000 })
  // 日志不在常见的位置（例如 Sunshine 用别的账户运行）：填了 Sunshine 网页账号的话从网页接口读
  const log = between(r.stdout, 'LOG') ?? (await apiLog(hostId)) ?? ''
  return buildScreens(os, log, between(r.stdout, 'XRANDR') ?? '')
}

/** 脚本输出里 LR_<name>_BEGIN 和 LR_<name>_END 之间的部分；没有这一段返回 null */
function between(out: string, name: string): string | null {
  const begin = `LR_${name}_BEGIN\n`
  const a = out.indexOf(begin)
  const b = a < 0 ? -1 : out.indexOf(`LR_${name}_END`, a)
  return b < 0 ? null : out.slice(a + begin.length, b)
}

/** 用 Sunshine 网页账号读日志（主机设置里填了的话）；读不到返回 null */
async function apiLog(hostId: string): Promise<string | null> {
  const sun = store.getHost(hostId).sunshine
  if (!sun.username || !sun.password) return null
  try {
    const r = await sunshineRequest(hostId, 'GET', '/api/logs')
    return r.status === 200 ? r.body : null
  } catch {
    return null
  }
}

async function windowsLog(hostId: string): Promise<string | null> {
  const encoded = Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64')
  const r = await exec(hostId, `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`, { timeoutMs: 20000 })
  const m = /LR_LOG64 ([A-Za-z0-9+/=\r\n]+)/.exec(r.stdout)
  return m ? Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8') : null
}
