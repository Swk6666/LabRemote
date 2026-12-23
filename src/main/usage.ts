// 「谁在用」：管理员看这台服务器上谁启动了哪些进程、占用多少。
// 只用现有的 SSH 连接读信息，不在服务器上装东西、不改设置。归属怎么判断见 usage-parse.ts。
import type { HostUsage } from '../shared/types'
import { execScript, q } from './ssh'
import { store } from './store'
import { emptyKnown, MARK_VAR, missingInfo, parseCtrMarks, parseLogins, parseRaw, summarize, type Known, type Proc } from './usage-parse'

const known = new Map<string, Known>()
const running = new Map<string, Promise<HostUsage>>()

/** /proc/<pid>/stat → 「pid 父进程 CPU滴答 启动时间 常驻页数 程序名」；程序名里可能有空格和括号，按最后一个右括号切开 */
const STAT_AWK = `{ s = $0; p = 0; while ((i = index(substr(s, p + 1), ")")) > 0) p += i; if (!p) next; o = index(s, "("); n = split(substr(s, p + 2), f, " "); if (n < 22) next; print $1, f[2], f[12] + f[13], f[20], f[22], substr(s, o + 1, p - o - 1) }`

function collectScript(docker: string): string {
  return `
export LC_ALL=C
stat() { cat /proc/[0-9]*/stat 2>/dev/null | awk '${STAT_AWK}'; }
echo '##SELF'; echo "$$ $(id -u) $(getconf CLK_TCK) $(getconf PAGESIZE)"
echo '##UP1'; cut -d' ' -f1 /proc/uptime
echo '##STAT1'; stat
echo '##PS'; ps -ww -eo pid=,uid=,user:32=,args= 2>/dev/null | cut -c1-600
echo '##ENV'; env=$(grep -zHaEs '^(SSH_CONNECTION|${MARK_VAR}|TMUX)=' /proc/[0-9]*/environ | tr '\\0' '\\n'); printf '%s\\n' "$env"
echo '##CG'; cg=$(grep -sHoE '[0-9a-f]{64}' /proc/[0-9]*/cgroup | sort -u); printf '%s\\n' "$cg"
echo '##PSS'; for d in $(printf '%s\\n%s\\n' "$env" "$cg" | sed -n 's|^\\(/proc/[0-9]*\\)/.*|\\1|p' | sort -u); do echo "$d/smaps_rollup"; done | timeout 4 xargs -r grep -sH '^Pss:' 2>/dev/null
echo '##TMUX'; command -v tmux >/dev/null 2>&1 && tmux -u list-sessions -F '#{session_id}\t#{session_name}' 2>/dev/null
if command -v nvidia-smi >/dev/null 2>&1; then
  echo '##GPU'; nvidia-smi --query-gpu=index,uuid --format=csv,noheader 2>/dev/null
  echo '##GPUPROC'; nvidia-smi --query-compute-apps=pid,used_memory,gpu_uuid --format=csv,noheader,nounits 2>/dev/null
fi
echo '##DOCKER'; [ -n "$cg" ] && timeout 5 ${docker} ps --no-trunc --format '{{.ID}} {{.Names}}' 2>/dev/null
sleep 0.5
echo '##UP2'; cut -d' ' -f1 /proc/uptime
echo '##STAT2'; stat
echo '##END'
`
}

const LOGIN_SCRIPT = `
export LC_ALL=C
echo '##KEYS'; ssh-keygen -lf "$HOME/.ssh/authorized_keys" 2>/dev/null
echo '##LOG'
log=$(timeout 8 journalctl -t sshd -t sshd-session --no-pager -o cat 2>/dev/null | grep '^Accepted ' | tail -n 5000)
[ -n "$log" ] || log=$(cat /var/log/auth.log.1 /var/log/auth.log /var/log/secure 2>/dev/null | grep -E 'sshd[^ ]*: Accepted ' | tail -n 5000)
printf '%s\\n' "$log"
`

/** 容器里的程序常以 root 运行，从外面读不到环境，只能进容器里看一眼；只取标记这一项 */
const IN_CONTAINER = `for f in /proc/[0-9]*/environ; do { v=$(tr "\\0" "\\n" < "$f" | sed -n "s/^${MARK_VAR}=//p" | head -n 1); } 2>/dev/null; [ -n "$v" ] && echo "$f $v"; done; exit 0`

function containerScript(docker: string, procs: Proc[]): string {
  const ids = [...new Set(procs.map((p) => p.ctr!))]
  return `
echo '##NSPID'; grep -sH '^NSpid:' ${procs.map((p) => `/proc/${p.pid}/status`).join(' ')}
echo '##CMARK'
${ids.map((id) => `timeout 6 ${docker} exec -u 0 ${id} sh -c ${q(IN_CONTAINER)} 2>/dev/null </dev/null | sed 's/^/${id} /'`).join('\n')}
`
}

async function collect(hostId: string): Promise<HostUsage> {
  const host = store.getHost(hostId)
  if (!host.isAdmin) throw new Error('这台主机没有标记为由你管理')
  if (host.os && host.os !== 'linux') throw new Error('「谁在用」只支持 Linux 主机')
  const docker = (host.dockerCmd || 'docker').trim()
  const k = known.get(hostId) ?? emptyKnown()
  known.set(hostId, k)

  const r = await execScript(hostId, collectScript(docker), { timeoutMs: 30000 })
  const raw = parseRaw(r.stdout)

  const need = missingInfo(raw, k)
  const [logins, marks] = await Promise.all([
    need.logins.length ? execScript(hostId, LOGIN_SCRIPT, { timeoutMs: 20000 }).catch(() => null) : null,
    need.procs.length ? execScript(hostId, containerScript(docker, need.procs), { timeoutMs: 30000 }).catch(() => null) : null
  ])
  if (logins) {
    parseLogins(logins.stdout, k)
    for (const c of need.logins) if (!k.logins.has(c)) k.missing.add(c)
  }
  if (marks) parseCtrMarks(marks.stdout, raw, need.procs, k)
  // 已经退出的进程不用再记
  for (const key of k.ctrMarks.keys()) if (!raw.procs.has(Number(key.split(':')[0]))) k.ctrMarks.delete(key)
  return summarize(raw, k)
}

export function getUsage(hostId: string): Promise<HostUsage> {
  let p = running.get(hostId)
  if (!p) running.set(hostId, (p = collect(hostId).finally(() => running.delete(hostId))))
  return p
}
