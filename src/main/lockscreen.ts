// 断开远程桌面后，通过 SSH 锁定那台电脑的屏幕
import { exec, execScript } from './ssh'
import { store } from './store'

/**
 * Linux：用 loginctl 锁定自己登录的图形会话（x11 / wayland）。
 * 锁自己的会话不需要管理员密码：systemd 对会话的主人直接放行，不经过 polkit。
 * GNOME、KDE、Xfce 等桌面都会响应这个锁屏请求
 */
const LINUX_SCRIPT = `u=$(id -un)
if ! command -v loginctl >/dev/null 2>&1; then echo "LR_NO_LOGINCTL"; exit 0; fi
n=0
for s in $(loginctl show-user "$u" -p Sessions 2>/dev/null | sed 's/^Sessions=//'); do
  t=$(loginctl show-session "$s" -p Type 2>/dev/null | sed 's/^Type=//')
  case "$t" in
    x11|wayland|mir)
      if err=$(loginctl --no-ask-password lock-session "$s" 2>&1); then n=$((n+1)); else echo "LR_FAIL $err"; fi ;;
  esac
done
echo "LR_LOCKED $n"
`

/**
 * Windows：SSH 登录的进程不在桌面会话里，直接调用 LockWorkStation 锁不了。
 * 临时建一个「只在用户登录时运行」的计划任务，让它在桌面会话里锁屏，用完就删。
 * 只用 ASCII，经 -EncodedCommand 传过去，不受远端默认 shell（cmd / PowerShell）影响
 */
const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$name = 'LabRemoteLockScreen'",
  'try {',
  '  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name',
  "  $action = New-ScheduledTaskAction -Execute 'rundll32.exe' -Argument 'user32.dll,LockWorkStation'",
  '  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited',
  '  Register-ScheduledTask -TaskName $name -Action $action -Principal $principal -Force | Out-Null',
  '  Start-ScheduledTask -TaskName $name',
  '  Start-Sleep -Seconds 2',
  '  $code = (Get-ScheduledTaskInfo -TaskName $name).LastTaskResult',
  '  Unregister-ScheduledTask -TaskName $name -Confirm:$false',
  '  Write-Output "LR_RESULT $code"',
  '} catch {',
  '  $msg = $_.Exception.Message',
  '  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue',
  '  Write-Output "LR_ERROR $msg"',
  '}'
].join('\n')

/** 计划任务没跑起来：那台电脑上没有这个账户登录的桌面 */
const NOT_LOGGED_ON = new Set([
  267011, // 0x41303 任务还没运行过
  2147946720 // 0x800710E0 用户没登录，拒绝运行
])

function lockFailed(detail: string): Error {
  return new Error(detail.startsWith('锁屏失败') ? detail : `锁屏失败：${detail}`)
}

async function lockWindows(hostId: string, name: string): Promise<string> {
  const encoded = Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64')
  const r = await exec(hostId, `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`, { timeoutMs: 45000 })
  const err = /LR_ERROR (.*)/.exec(r.stdout)?.[1]?.trim()
  if (err) throw lockFailed(err)
  const code = Number(/LR_RESULT (-?\d+)/.exec(r.stdout)?.[1] ?? NaN)
  if (Number.isNaN(code)) throw lockFailed((r.stderr || r.stdout).trim().slice(-300) || '没有返回结果')
  const unsigned = code < 0 ? code + 2 ** 32 : code
  // 0 已运行完；0x41301 还在运行（锁屏已经发出去了）
  if (unsigned === 0 || unsigned === 267009) return `已锁定${name}的屏幕`
  if (NOT_LOGGED_ON.has(unsigned)) return `${name}上没有这个账户登录的桌面，不需要锁屏`
  throw lockFailed(`计划任务返回 0x${unsigned.toString(16)}`)
}

/** 锁定那台电脑的屏幕，返回给用户看的结果；失败时抛出说明 */
export async function lockScreen(hostId: string): Promise<string> {
  const h = store.getHost(hostId)
  const name = `「${h.name}」`
  try {
    if (h.os === 'windows') return await lockWindows(hostId, name)
    if (h.os === 'macos') {
      // macOS 没有给 SSH 用的锁屏命令：让显示器睡眠，设置了「立即要求密码」的话就等于锁屏
      const r = await exec(hostId, 'pmset displaysleepnow', { timeoutMs: 15000 })
      if (r.code !== 0) throw lockFailed((r.stderr || r.stdout).trim() || `pmset 返回 ${r.code}`)
      return `已让${name}的显示器睡眠（那台 Mac 设置了睡眠后立即要求密码的话，就已经锁上了）`
    }
    const r = await execScript(hostId, LINUX_SCRIPT, { timeoutMs: 20000 })
    if (r.stdout.includes('LR_NO_LOGINCTL')) throw lockFailed('那台电脑上没有 loginctl，没法远程锁屏')
    const n = Number(/LR_LOCKED (\d+)/.exec(r.stdout)?.[1] ?? NaN)
    if (n > 0) return `已锁定${name}的屏幕`
    const fail = /LR_FAIL (.*)/.exec(r.stdout)?.[1]?.trim()
    if (fail) throw lockFailed(fail)
    if (Number.isNaN(n)) throw lockFailed((r.stderr || r.stdout).trim().slice(-300) || '没有返回结果')
    return `${name}上没有登录的桌面，不需要锁屏`
  } catch (e) {
    throw lockFailed((e as Error).message)
  }
}
