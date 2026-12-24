// 终端里出现 http://localhost:端口 时：核对服务器上这个端口有没有程序在监听、是不是这个终端里启动的，
// 再经 SSH 映射到本机、用浏览器打开。
import { shell } from 'electron'
import type { WebPage } from '../shared/types'
import { parseLocalUrl } from '../shared/web-url'
import { startForward } from './forward'
import { markValue } from './marker'
import { execScript, forwardOut, q } from './ssh'
import { store } from './store'
import { MARK_VAR } from './usage-parse'

/**
 * 只读 /proc，不去连那个端口：有的服务（viser 等 WebSocket 服务）被连一下就断开，会在用户的终端里打出一大段报错。
 * 每个监听的 socket 输出一行「地址 编号 归属」。归属：
 *   self    这个终端里启动的（tmux 里的程序都带着 TMUX_PANE；普通终端看身份标记）
 *   other   别的终端或别人启动的
 *   unknown 看不出来（root 运行的、容器里的）
 */
function lookupScript(port: number, mark: string, session?: string): string {
  const hex = port.toString(16).toUpperCase().padStart(4, '0')
  const mine = session
    ? `$(tmux -u list-panes -s -t ${q('=' + session)} -F 'TMUX_PANE=#{pane_id}' 2>/dev/null)`
    : q(`${MARK_VAR}=${mark}`)
  return `
export LC_ALL=C
[ -r /proc/net/tcp ] || { echo '##NOPROC'; exit 0; }
L=$(cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v p=':${hex}' '$4 == "0A" && substr($2, length($2) - 4) == p { print $2, $8, $10 }')
[ -n "$L" ] || exit 0
ME=$(id -u)
MINE=${mine}
printf '%s\\n' "$L" | while read -r addr uid ino; do
  who=unknown
  [ "$uid" != "$ME" ] && [ "$uid" != 0 ] && who=other
  for pid in $(find /proc/[0-9]*/fd -maxdepth 1 -lname "socket:\\\\[$ino\\\\]" 2>/dev/null | cut -d/ -f3 | sort -u); do
    if [ -n "$MINE" ] && tr '\\0' '\\n' 2>/dev/null < "/proc/$pid/environ" | grep -qxF -e "$MINE"; then who=self; break; fi
    grep -qE '[0-9a-f]{64}' "/proc/$pid/cgroup" 2>/dev/null || who=other
  done
  echo "$addr $ino $who"
done
exit 0
`
}

/** /proc/net/tcp 里的监听地址 → 从服务器上连它该用的地址；只在别的网卡上监听的返回 null（localhost 连不到） */
export function loopbackFor(hex: string): string | null {
  const ip = hex.slice(0, hex.lastIndexOf(':'))
  if (/^0+$/.test(ip)) return '127.0.0.1'
  if (ip === '00000000000000000000000001000000') return '::1'
  // IPv4，或者写成 IPv6 的 IPv4（::ffff:127.0.0.1）；四个字节是倒着写的
  if (ip.length !== 8 && !/^0{16}FFFF0000/i.test(ip)) return null
  const v4 = ip
    .slice(-8)
    .match(/../g)!
    .reverse()
    .map((b) => parseInt(b, 16))
  return v4[0] === 127 ? v4.join('.') : v4.every((b) => b === 0) ? '127.0.0.1' : null
}

const RANK: Record<WebPage['owner'], number> = { self: 0, unknown: 1, other: 2 }

export function parseLookup(stdout: string): WebPage | null {
  const pages: WebPage[] = []
  for (const l of stdout.split('\n')) {
    const m = /^([0-9A-F]+:[0-9A-F]{4}) (\d+) (self|other|unknown)$/.exec(l.trim())
    const remoteHost = m && loopbackFor(m[1])
    if (m && remoteHost) pages.push({ remoteHost, key: m[2], owner: m[3] as WebPage['owner'] })
  }
  return pages.sort((a, b) => RANK[a.owner] - RANK[b.owner])[0] ?? null
}

/** macOS / Windows 没有 /proc，只能连一下试试 */
async function tryConnect(hostId: string, port: number): Promise<WebPage | null> {
  for (const remoteHost of ['127.0.0.1', '::1']) {
    try {
      const s = await forwardOut(hostId, remoteHost, port)
      s.on('error', () => {})
      s.close()
      return { remoteHost, owner: 'unknown' }
    } catch {
      /* 没有在监听 */
    }
  }
  return null
}

async function lookup(hostId: string, port: number, session?: string): Promise<WebPage | null> {
  const os = store.getHost(hostId).os
  if (os && os !== 'linux') return tryConnect(hostId, port)
  const r = await execScript(hostId, lookupScript(port, markValue('d', hostId), session), { timeoutMs: 15000 })
  return r.stdout.includes('##NOPROC') ? tryConnect(hostId, port) : parseLookup(r.stdout)
}

/** 有的程序先打印地址，过几秒才开始监听 */
const RETRY_MS = [1000, 3000, 6000, 10000]

/** 终端里出现了这个端口的地址：等到服务器上真有程序在监听；一直没有就返回 null（多半是以前留在屏幕上的） */
export async function findPage(hostId: string, port: number, session?: string): Promise<WebPage | null> {
  for (let i = 0; ; i++) {
    const page = await lookup(hostId, port, session)
    if (page || i >= RETRY_MS.length) return page
    await new Promise((r) => setTimeout(r, RETRY_MS[i]))
  }
}

const mapping = new Map<string, Promise<number>>()

/** 映射到本机，返回本机端口：有现成的转发规则就用它，否则建一个临时的（不写进配置）；本机端口尽量和服务器上的一样 */
function mapPort(hostId: string, remoteHost: string, port: number, https: boolean): Promise<number> {
  const key = `${hostId}:${remoteHost}:${port}`
  let p = mapping.get(key)
  if (!p) {
    p = (async () => {
      const rule = store.getHost(hostId).forwards.find((f) => f.remotePort === port && (f.remoteHost === remoteHost || f.remoteHost === 'localhost'))
      if (rule) {
        try {
          return (await startForward(hostId, rule)).localPort
        } catch {
          /* 规则里写的本机端口被占用了，改用临时的 */
        }
      }
      const temp = { id: `__web:${remoteHost}:${port}`, name: '网页', localPort: port, remoteHost, remotePort: port, scheme: https ? ('https' as const) : ('http' as const) }
      const a = await startForward(hostId, temp).catch(() => startForward(hostId, { ...temp, localPort: 0 }))
      return a.localPort
    })().finally(() => mapping.delete(key))
    mapping.set(key, p)
  }
  return p
}

/** 在本机浏览器里打开服务器上的网页，返回本机的地址 */
export async function openPage(hostId: string, url: string, session?: string): Promise<string> {
  const t = parseLocalUrl(url)
  if (!t) throw new Error('只能打开 localhost 的网页地址')
  const page = await lookup(hostId, t.port, session)
  if (!page) throw new Error(`服务器的 ${t.port} 端口上没有程序在运行，可能已经退出了`)
  const local = `${t.https ? 'https' : 'http'}://127.0.0.1:${await mapPort(hostId, page.remoteHost, t.port, t.https)}`
  await shell.openExternal(local + t.path)
  return local
}
