// tmux 持久终端：网络断开或关闭标签后，服务器上的会话（以及里面跑的训练）继续运行，重连后回到原处
import type { WebContents } from 'electron'
import { TMUX_EXIT_DETACHED, TMUX_EXIT_GONE, type TermOpenOptions, type TermOpenResult, type TmuxSession } from '../shared/types'
import { execScript, openTerminal, q } from './ssh'
import { store } from './store'
import { markValue } from './marker'
import { MARK_VAR } from './usage-parse'

/** LabRemote 自动创建的会话名前缀 */
export const PREFIX = 'lr-'
// 分隔符用制表符：tmux 会把 \x1f 之类的控制字符转义成文本。
// 所有 tmux 调用都加 -u：SSH 会话里经常没有设置 LANG，此时 tmux 会把中文和制表符都替换成 _
const SEP = '\t'
const TMUX = 'tmux -u'
const NO_TMUX = '__LABREMOTE_NO_TMUX__'

export const NO_TMUX_NOTICE = '服务器没有安装 tmux，已打开普通终端（断线后里面运行的程序会退出）。安装：sudo apt install tmux'

/** 新建/重命名时允许的会话名（tmux 不允许 . 和 :） */
const NAME_RE = /^[\p{L}\p{N}_-]{1,48}$/u

export function checkName(name: string): string {
  if (!NAME_RE.test(name)) throw new Error('会话名只能包含字母、数字、中文、- 和 _，最长 48 个字符')
  return name
}

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64')
/** 在命令行里还原一个任意字符串：base64 只含 [A-Za-z0-9+/=]，放进任何 shell 的引号里都安全 */
const decoded = (s: string): string => `"$(printf %s ${b64(s)} | base64 -d)"`

export async function listSessions(hostId: string): Promise<{ available: boolean; sessions: TmuxSession[] }> {
  if (store.getHost(hostId).os === 'windows') return { available: false, sessions: [] }
  const fmt = ['session_name', 'session_created', 'session_activity', 'session_attached', 'session_windows', 'pane_current_command', 'pane_current_path']
    .map((f) => `#{${f}}`)
    .join(SEP)
  const r = await execScript(
    hostId,
    `if ! command -v tmux >/dev/null 2>&1; then echo ${NO_TMUX}; exit 0; fi
${TMUX} list-sessions -F '${fmt}' 2>/dev/null
exit 0
`,
    { timeoutMs: 15000 }
  )
  if (r.stdout.includes(NO_TMUX)) return { available: false, sessions: [] }
  const sessions = r.stdout
    .split('\n')
    .filter((l) => l.includes(SEP))
    .map((l) => {
      const [name, created, activity, attached, windows, command, ...rest] = l.split(SEP)
      const path = rest.join(SEP)
      return {
        name,
        created: Number(created) * 1000,
        activity: Number(activity) * 1000,
        attached: Number(attached) || 0,
        windows: Number(windows) || 1,
        command: command ?? '',
        path: path ?? ''
      }
    })
    .sort((a, b) => a.created - b.created)
  return { available: true, sessions }
}

function nextFreeName(existing: string[]): string {
  const used = new Set(existing)
  for (let i = 1; ; i++) if (!used.has(`${PREFIX}${i}`)) return `${PREFIX}${i}`
}

/**
 * 生成 pty 里执行的命令。
 * - 新会话：new-session -A（同名已存在则直接连上）
 * - attachOnly（重连、或从会话列表连接）：只连接已有会话；会话已经不在就以 TMUX_EXIT_GONE 退出，
 *   不会悄悄新建一个同名的空会话
 * tmux 客户端退出后如果会话还在（被分离了），以 TMUX_EXIT_DETACHED 退出，界面据此区分「分离」和「结束」
 * 只对 LabRemote 连接的会话开启鼠标模式（滚轮翻历史），不改 tmux 的全局设置。
 * 万一服务器上没有 tmux，退回普通登录 shell。
 *
 * 身份标记（见 marker.ts）要按会话单独写（-e，tmux 3.2 起支持）：同一个账号的人共用一个 tmux 服务，
 * 先从环境里去掉它，免得第一个人的标记留在服务里，被算到后来所有人头上。
 */
export function attachCommand(name: string, opts: { cwd?: string; input?: string; attachOnly?: boolean; mark?: string } = {}): string {
  const fallback = `printf "\\033[33m${NO_TMUX_NOTICE}\\033[0m\\n"; exec "\${SHELL:-/bin/sh}" -l`
  const target = decoded('=' + name)
  const afterwards = `${TMUX} has-session -t ${target} 2>/dev/null && exit ${TMUX_EXIT_DETACHED}; exit 0`
  let body: string
  if (opts.attachOnly) {
    body = `${TMUX} has-session -t ${target} 2>/dev/null || exit ${TMUX_EXIT_GONE}; ${TMUX} attach-session -t ${target} \\; set-option -q mouse on; ${afterwards}`
  } else {
    const parts = [`${TMUX} new-session -A -s ${decoded(name)} $M`]
    if (opts.cwd) parts.push(`-c ${decoded(opts.cwd)}`)
    parts.push('\\; set-option -q mouse on')
    // 新会话里自动输入的命令（快捷命令）；只在第一次打开时传入
    if (opts.input) parts.push(`\\; send-keys -l -- ${decoded(opts.input.replace(/[\r\n]+$/, ''))} \\; send-keys Enter`)
    const mark = `case "$(tmux -V)" in "tmux "[0-2].*|"tmux 3."[01]|"tmux 3."[01][a-z]) M=;; *) M="-e ${MARK_VAR}=${opts.mark}";; esac`
    body = `${opts.mark ? mark : 'M='}; ${parts.join(' ')}; ${afterwards}`
  }
  body = `unset ${MARK_VAR}; ${body}`
  return `sh -c 'if command -v tmux >/dev/null 2>&1; then ${body}; else ${fallback}; fi'`
}

/**
 * 打开终端：persistent 时用 tmux 会话，否则普通 shell。
 * 带会话名（重连、从会话列表连接）时只连接已有会话，不再额外查询（共享连接此时可能也还没恢复）。
 */
export async function openSmartTerminal(sender: WebContents, opts: TermOpenOptions): Promise<TermOpenResult> {
  // Windows 没有 tmux：直接打开普通终端（PowerShell / cmd），也不能用 sh 语法切换目录
  if (store.getHost(opts.hostId).os === 'windows') return { id: await openTerminal(sender, { ...opts, persistent: false, cwd: undefined }) }
  if (!opts.persistent || opts.command) return { id: await openTerminal(sender, opts) }

  if (opts.session) {
    const command = attachCommand(opts.session, { attachOnly: true })
    const id = await openTerminal(sender, { ...opts, command, cwd: undefined, input: undefined }, { persistent: true })
    return { id, session: opts.session }
  }
  const { available, sessions } = await listSessions(opts.hostId)
  if (!available) return { id: await openTerminal(sender, { ...opts, persistent: false }), notice: NO_TMUX_NOTICE }
  const name = nextFreeName(sessions.map((s) => s.name))
  const command = attachCommand(name, { cwd: opts.cwd, input: opts.input, mark: markValue('t', opts.hostId) })
  const id = await openTerminal(sender, { ...opts, command, cwd: undefined, input: undefined }, { persistent: true })
  return { id, session: name }
}

export async function killSession(hostId: string, name: string): Promise<void> {
  const r = await execScript(hostId, `${TMUX} kill-session -t ${q('=' + name)}\n`)
  if (r.code !== 0) throw new Error(r.stderr.trim() || '结束会话失败')
}

export async function renameSession(hostId: string, from: string, to: string): Promise<void> {
  checkName(to)
  const r = await execScript(hostId, `${TMUX} rename-session -t ${q('=' + from)} ${q(to)}\n`)
  if (r.code !== 0) throw new Error(r.stderr.trim() || '重命名失败')
}

/** 不连上会话，直接看最后几十行输出（看看训练跑到哪了） */
export async function capture(hostId: string, name: string, lines = 80): Promise<string> {
  const n = Math.max(10, Math.min(2000, Math.floor(lines)))
  const r = await execScript(hostId, `${TMUX} capture-pane -p -J -t ${q('=' + name + ':')} -S -${n}\n`)
  if (r.code !== 0) throw new Error(r.stderr.trim() || '读取会话内容失败')
  return r.stdout.replace(/\s+$/, '')
}
