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

const NAME_MARK = '__LABREMOTE_SESSION__'

/**
 * 新建会话（先不连上），返回会话名 lr-N。
 * 占名字和建会话是 tmux 服务里的同一步，重名就换下一个：公用机上几个人同时开终端时，
 * 如果先查空名字再去建，会拿到同一个名字，后来的人就进了别人的会话。
 * 只认 new-session 自己打印出来的名字（-P），不能事后看「有没有这个会话」：有的话可能是别人的。
 *
 * 身份标记（见 marker.ts）要按会话单独写（-e，tmux 3.2 起支持）：同一个账号的人共用一个 tmux 服务，
 * 先从环境里去掉它，免得第一个人的标记留在服务里，被算到后来所有人头上。
 * 有人在 ~/.tmux.conf 里打开了 destroy-unattached 的话，会话等不到连上就没了，所以给它单独关掉。
 */
export function createScript(opts: { mark: string; cols: number; rows: number; cwd?: string }): string {
  const size = `-x ${Math.max(1, Math.floor(opts.cols) || 80)} -y ${Math.max(1, Math.floor(opts.rows) || 24)}`
  return `command -v tmux >/dev/null 2>&1 || { echo ${NO_TMUX}; exit 0; }
unset ${MARK_VAR}
case "$(tmux -V)" in "tmux "[0-2].*|"tmux 3."[01]|"tmux 3."[01][a-z]) M=;; *) M="-e ${MARK_VAR}=${opts.mark}";; esac
i=1
while [ $i -le 999 ]; do
  N=${PREFIX}$i
  E=$(${TMUX} new-session -d -P -F '${NAME_MARK}#{session_name}' -s "$N" ${size} $M${opts.cwd ? ` -c ${decoded(opts.cwd)}` : ''} \\; set-option -q -t "=$N:" destroy-unattached off 2>&1 </dev/null)
  case "$E" in
    *"${NAME_MARK}$N"*) echo "$E"; exit 0;;
    *"duplicate session"*) i=$((i+1)); continue;;
  esac
  echo "$E" >&2; exit 1
done
echo "会话太多了，先在「终端会话」里结束几个" >&2; exit 1
`
}

/** 新建一个只属于这次打开的会话；服务器没装 tmux 时返回 null */
async function createSession(opts: TermOpenOptions): Promise<string | null> {
  const script = createScript({ mark: markValue('t', opts.hostId), cols: opts.cols, rows: opts.rows, cwd: opts.cwd })
  const r = await execScript(opts.hostId, script, { timeoutMs: 15000 })
  if (r.stdout.includes(NO_TMUX)) return null
  const name = new RegExp(`${NAME_MARK}(${PREFIX}\\d+)`).exec(r.stdout)?.[1]
  if (!name) throw new Error(`新建终端会话失败：${r.stderr.trim() || r.stdout.trim() || '服务器没有返回会话名'}`)
  return name
}

/**
 * 生成 pty 里执行的命令：连接已有的会话；会话已经不在就以 TMUX_EXIT_GONE 退出，不会悄悄新建一个同名的空会话。
 * tmux 客户端退出后如果会话还在（被分离了），以 TMUX_EXIT_DETACHED 退出，界面据此区分「分离」和「结束」
 * 只对 LabRemote 连接的会话开启鼠标模式（滚轮翻历史），不改 tmux 的全局设置。
 * input：连上后自动输入的命令（快捷命令），只在第一次打开时传入。
 */
export function attachCommand(name: string, input?: string): string {
  const fallback = `printf "\\033[33m${NO_TMUX_NOTICE}\\033[0m\\n"; exec "\${SHELL:-/bin/sh}" -l`
  const target = decoded('=' + name)
  const keys = input
    ? ` \\; send-keys -t ${decoded(`=${name}:`)} -l -- ${decoded(input.replace(/[\r\n]+$/, ''))} \\; send-keys -t ${decoded(`=${name}:`)} Enter`
    : ''
  const has = `${TMUX} has-session -t ${target} 2>/dev/null`
  const body = `unset ${MARK_VAR}; ${has} || exit ${TMUX_EXIT_GONE}; ${TMUX} attach-session -t ${target} \\; set-option -q mouse on${keys}; ${has} && exit ${TMUX_EXIT_DETACHED}; exit 0`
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
    const command = attachCommand(opts.session)
    const id = await openTerminal(sender, { ...opts, command, cwd: undefined, input: undefined }, { persistent: true })
    return { id, session: opts.session }
  }
  const name = await createSession(opts)
  if (!name) return { id: await openTerminal(sender, { ...opts, persistent: false }), notice: NO_TMUX_NOTICE }
  const command = attachCommand(name, opts.input)
  let id: string
  try {
    id = await openTerminal(sender, { ...opts, command, cwd: undefined, input: undefined }, { persistent: true })
  } catch (e) {
    // 没连上：刚建的空会话不要留在服务器上
    void killSession(opts.hostId, name).catch(() => {})
    throw e
  }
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
