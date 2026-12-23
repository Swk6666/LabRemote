// 「谁在用」的解析和归属判断：不碰网络和配置，只处理 usage.ts 采集回来的文本。
//
// 怎么知道一个进程是谁启动的（从可靠到不可靠）：
// 1. 进程环境里有 LabRemote 的标记（marker.ts）：直接写着名字和电脑名；
// 2. 没有标记（旧版 LabRemote、系统终端、VS Code）：环境里的 SSH_CONNECTION 说明来自哪次登录，
//    再到 sshd 的登录日志里查那次登录用的是哪把密钥；
// 3. 日志里查不到或者是密码登录：来源地址只对应一个人时按地址推断；
// 4. 自己的环境读不到（sudo、容器里的 root）：跟着父进程走；
// 5. 在终端里手动敲 docker exec 进的容器：和那条 docker exec 命令按容器名、启动时间对上。
import type { HostUsage, UsagePerson, UsageRow, UsageVia } from '../shared/types'

export const MARK_VAR = 'LC_LABREMOTE'
/** 用远程桌面时留在服务器上的小进程（见 presence.ts），命令行以它结尾 */
export const DESKTOP_TAG = 'labremote-desktop'

/** d = 直接打开的终端或执行的命令，t = LabRemote 给 tmux 会话单独写的，c = 进容器时带进去的 */
export type MarkVia = 'd' | 't' | 'c'
export interface Mark {
  via: MarkVia
  name: string
  device: string
}

const clean = (s: string): string => s.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 60)

/** 只含 [A-Za-z0-9+/=:]，放进 shell 命令里不需要引号 */
export function encodeMark(via: MarkVia, name: string, device: string): string {
  return `${via}:${Buffer.from(`${clean(name)}\n${clean(device)}`, 'utf8').toString('base64')}`
}

export function decodeMark(v: string): Mark | null {
  const m = /^([dtc]):([A-Za-z0-9+/=]+)$/.exec(v.trim())
  if (!m) return null
  const [name, device] = Buffer.from(m[2], 'base64').toString('utf8').split('\n').map(clean)
  return name || device ? { via: m[1] as MarkVia, name: name ?? '', device: device ?? '' } : null
}

export interface Proc {
  pid: number
  ppid: number
  /** 开机后多久启动的（时钟滴答），和 pid 一起唯一确定一个进程 */
  start: number
  cpu: number
  mem: number
  comm: string
  uid: number
  user: string
  args: string
  mark?: string
  /** 「来源地址 来源端口」 */
  conn?: string
  /** TMUX 变量里的会话编号；'' 表示在 tmux 里但编号不明 */
  tmux?: string
  /** 容器 ID */
  ctr?: string
}

export interface RawUsage {
  selfPid: number
  selfUid: number
  hz: number
  uptime: number
  procs: Map<number, Proc>
  /** tmux 会话编号 → 名称 */
  tmux: Map<string, string>
  /** 容器 ID → 名称 */
  containers: Map<string, string>
  gpu: Map<number, { mem: number; gpus: number[] }>
}

export interface Login {
  method: string
  fingerprint?: string
}

/** 采集一次之后就不会变的信息，按主机缓存，不用每次都重新查 */
export interface Known {
  logins: Map<string, Login>
  /** 密钥指纹 → authorized_keys 里的备注 */
  keys: Map<string, string>
  /** 「pid:启动时间」→ 进容器里读到的标记；'' 表示看过了，没有 */
  ctrMarks: Map<string, string>
  /** 日志里找过但没有的登录 */
  missing: Set<string>
}

export const emptyKnown = (): Known => ({ logins: new Map(), keys: new Map(), ctrMarks: new Map(), missing: new Set() })

export function splitSections(text: string): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  let cur: string[] | null = null
  for (const line of text.split('\n')) {
    const m = /^##([A-Z0-9]+)$/.exec(line)
    if (m) cur = out[m[1]] ??= []
    else if (line) cur?.push(line)
  }
  return out
}

const pidOf = (path: string): number => Number(/^\/proc\/(\d+)\//.exec(path)?.[1] ?? 0)

export function parseRaw(text: string): RawUsage {
  const s = splitSections(text)
  if (!s.END) throw new Error('读取进程信息失败：输出不完整')
  const [selfPid, selfUid, hz, page] = (s.SELF?.[0] ?? '').split(' ').map(Number)
  const up1 = Number(s.UP1?.[0])
  const up2 = Number(s.UP2?.[0])
  const first = new Map<string, number>()
  for (const l of s.STAT1 ?? []) {
    const [pid, , ticks, start] = l.split(' ')
    first.set(`${pid}:${start}`, Number(ticks))
  }
  const procs = new Map<number, Proc>()
  for (const l of s.STAT2 ?? []) {
    const m = /^(\d+) (\d+) (\d+) (\d+) (\d+) (.*)$/.exec(l)
    if (!m) continue
    const before = first.get(`${m[1]}:${m[4]}`)
    // 两次采样之间才出现的多半是采集脚本自己或者一闪而过的命令
    if (before === undefined) continue
    const pid = Number(m[1])
    const cpu = up2 > up1 ? ((Number(m[3]) - before) / hz / (up2 - up1)) * 100 : 0
    procs.set(pid, { pid, ppid: Number(m[2]), start: Number(m[4]), cpu: Math.max(0, cpu), mem: Number(m[5]) * page, comm: m[6], uid: -1, user: '', args: '' })
  }
  for (const l of s.PS ?? []) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l)
    const p = m && procs.get(Number(m[1]))
    if (p) Object.assign(p, { uid: Number(m[2]), user: m[3], args: m[4] })
  }
  for (const l of s.ENV ?? []) {
    const m = /^(\/proc\/\d+\/)environ:([A-Z_]+)=(.*)$/.exec(l)
    const p = m && procs.get(pidOf(m[1]))
    if (!p) continue
    if (m[2] === MARK_VAR) p.mark = m[3]
    else if (m[2] === 'SSH_CONNECTION') p.conn = m[3].split(' ').slice(0, 2).join(' ')
    else if (m[2] === 'TMUX') p.tmux = m[3].split(',')[2] ?? ''
  }
  for (const l of s.CG ?? []) {
    const p = procs.get(pidOf(l))
    if (p) p.ctr = l.slice(l.lastIndexOf(':') + 1)
  }
  // PSS 把共用的内存平摊到每个进程，加起来才准；读不到的用上面的常驻内存
  for (const l of s.PSS ?? []) {
    const m = /:Pss:\s+(\d+) kB/.exec(l)
    const p = m && procs.get(pidOf(l))
    if (p) p.mem = Number(m[1]) * 1024
  }
  const tmux = new Map<string, string>()
  for (const l of s.TMUX ?? []) {
    const [id, name] = l.split('\t')
    if (id && name) tmux.set(id.replace('$', ''), name)
  }
  const containers = new Map<string, string>()
  for (const l of s.DOCKER ?? []) {
    const [id, name] = l.trim().split(/\s+/)
    if (id && name) containers.set(id, name)
  }
  const index = new Map((s.GPU ?? []).map((l) => l.split(',').map((x) => x.trim())).map(([i, uuid]) => [uuid, Number(i)]))
  const gpu = new Map<number, { mem: number; gpus: number[] }>()
  for (const l of s.GPUPROC ?? []) {
    const [pid, mem, uuid] = l.split(',').map((x) => x.trim())
    if (!Number(pid)) continue
    const g = gpu.get(Number(pid)) ?? { mem: 0, gpus: [] }
    g.mem += Number(mem) || 0
    const i = index.get(uuid)
    if (i !== undefined && !g.gpus.includes(i)) g.gpus.push(i)
    gpu.set(Number(pid), g)
  }
  return { selfPid, selfUid, hz, uptime: up2, procs, tmux, containers, gpu }
}

/** sshd 日志和 authorized_keys 的指纹列表 */
export function parseLogins(text: string, known: Known): void {
  const s = splitSections(text)
  for (const l of s.KEYS ?? []) {
    const m = /^\d+ (SHA256:\S+) (.*) \([^)]*\)$/.exec(l)
    if (m) known.keys.set(m[1], m[2])
  }
  // 端口会重复使用：日志按时间排列，后面的覆盖前面的
  for (const l of s.LOG ?? []) {
    const m = /Accepted (\S+) for .+? from (\S+) port (\d+) ssh2(?:: \S+ (SHA256:\S+))?/.exec(l)
    if (m) known.logins.set(`${m[2]} ${m[3]}`, { method: m[1], fingerprint: m[4] })
  }
}

/** 进容器读到的标记：容器里的 pid 要换算成外面的 pid */
export function parseCtrMarks(text: string, raw: RawUsage, asked: Proc[], known: Known): void {
  const s = splitSections(text)
  const inner = new Map<string, Proc>()
  for (const l of s.NSPID ?? []) {
    const p = raw.procs.get(pidOf(l))
    const last = l.trim().split(/\s+/).pop()
    if (p?.ctr && last) inner.set(`${p.ctr} ${last}`, p)
  }
  for (const p of asked) known.ctrMarks.set(`${p.pid}:${p.start}`, '')
  for (const l of s.CMARK ?? []) {
    const m = /^([0-9a-f]{64}) \/proc\/(\d+)\/environ (\S+)$/.exec(l)
    const p = m && inner.get(`${m[1]} ${m[2]}`)
    if (p && decodeMark(m[3])) known.ctrMarks.set(`${p.pid}:${p.start}`, m[3])
  }
}

// ---------- 归属 ----------

interface Who {
  /** 同一台电脑的标记和密钥备注写法一样，用它合并 */
  device: string
  name: string
  detail?: string
  via: UsageVia
}

/** 密钥备注 → 称呼：LabRemote 生成的密钥备注是 labremote-用户名@电脑名 */
const keyWho = (known: Known, fp: string): Who => {
  const name = clean((known.keys.get(fp) ?? '').replace(/^labremote-/, ''))
  return { device: name || fp, name: name || `密钥 ${fp.slice(7, 17)}…`, via: 'key' }
}

const markWho = (m: Mark): Who => ({ device: m.device || m.name, name: m.name || m.device, detail: m.name && m.device ? m.device : undefined, via: 'mark' })

const isLoopback = (ip: string): boolean => ip === '127.0.0.1' || ip === '::1'

/** 自己的环境读得到吗（同一个账号，或者现在就是 root） */
const readable = (p: Proc, raw: RawUsage): boolean => raw.selfUid === 0 || p.uid === raw.selfUid

/**
 * 自己带着的标记。从手动开的 tmux 里读到的 d 标记不可信：那可能是第一个启动 tmux 服务的人留下的，
 * 这时改看 SSH_CONNECTION（tmux 会给每个会话单独更新它）
 */
function ownMark(p: Proc, known: Known): Mark | null {
  const m = decodeMark(p.mark ?? known.ctrMarks.get(`${p.pid}:${p.start}`) ?? '')
  return m && !(m.via === 'd' && p.tmux !== undefined && !p.ctr) ? m : null
}

/** 在终端里手动敲的 docker exec：命令行里要有这个容器的名字或 ID */
function execsInto(args: string, ctr: string, name: string | undefined): boolean {
  if (!/(^|[\s/])(docker|podman)\s/.test(args) || !/\sexec\s/.test(args)) return false
  return args.split(/\s+/).some((t) => t === name || (/^[0-9a-f]{6,64}$/.test(t) && ctr.startsWith(t)))
}

/** 自己填了名字的人；电脑名可能重复（好几台都叫 ubuntu@ubuntu），填了名字就以名字为准 */
const ownName = (w: Who): string | undefined => (w.via === 'mark' && w.name !== w.device ? w.name : undefined)

/**
 * 一批身份归成几个人：填了名字的按名字；没填的按电脑名，这台电脑上只有一个人填过名字时就算是他
 * （他用旧版、系统终端登录时只认得出密钥备注，也就是电脑名）
 */
function personIds(list: Iterable<Who>): (w: Who) => string {
  const names = new Map<string, Set<string>>()
  for (const w of list) {
    const n = ownName(w)
    if (n) names.set(w.device, (names.get(w.device) ?? new Set<string>()).add(n))
  }
  return (w) => {
    const here = names.get(w.device)
    const n = ownName(w) ?? (here?.size === 1 ? [...here][0] : undefined)
    return n ? `n:${n}` : `d:${w.device}`
  }
}

/** 只对应一个人时返回他，有几个人就返回 null，不猜 */
function onlyOne(list: Who[]): Who | null {
  if (!list.length || new Set(list.map(personIds(list))).size > 1) return null
  return list.find((w) => ownName(w)) ?? list[0]
}

interface Resolved {
  who: Map<number, Who>
  /** 采集脚本自己 */
  mine: Set<number>
}

function resolve(raw: RawUsage, known: Known): Resolved {
  const { procs } = raw
  const mine = new Set<number>([raw.selfPid])
  for (let grew = true; grew; ) {
    grew = false
    for (const p of procs.values()) if (!mine.has(p.pid) && mine.has(p.ppid)) grew = !!mine.add(p.pid)
  }

  // 来源地址 → 从这个地址来的都是谁（经跳板机、内网穿透时大家地址相同，那就不能按地址推断）
  const byIp = new Map<string, Who[]>()
  const seen = (conn: string, w: Who): void => {
    const ip = conn.split(' ')[0]
    if (isLoopback(ip)) return
    const list = byIp.get(ip)
    if (list) list.push(w)
    else byIp.set(ip, [w])
  }
  for (const [conn, l] of known.logins) if (l.fingerprint) seen(conn, keyWho(known, l.fingerprint))
  const byConn = new Map<string, Who>()
  for (const p of procs.values()) {
    const m = ownMark(p, known)
    if (!m || !p.conn) continue
    byConn.set(p.conn, markWho(m))
    seen(p.conn, markWho(m))
  }

  const fromConn = (p: Proc): Who | null => {
    if (!p.conn) return null
    const exact = byConn.get(p.conn)
    if (exact) return exact
    const ip = p.conn.split(' ')[0]
    // 容器里自己的 sshd 不写进宿主机的日志，端口碰巧相同也不能算
    const login = p.ctr ? undefined : known.logins.get(p.conn)
    if (login?.fingerprint) return keyWho(known, login.fingerprint)
    const here = onlyOne(byIp.get(ip) ?? [])
    if (here) return { ...here, detail: undefined, via: 'addr' }
    return { device: `ip:${ip}`, name: `来自 ${ip}`, detail: login ? '用密码登录，认不出是谁' : undefined, via: 'none' }
  }

  const who = new Map<number, Who>()
  for (const p of procs.values()) {
    if (mine.has(p.pid)) continue
    const m = ownMark(p, known)
    const w = m ? markWho(m) : fromConn(p)
    if (w) who.set(p.pid, w)
  }

  const inherit = (): void => {
    for (const p of procs.values()) {
      if (mine.has(p.pid) || who.has(p.pid)) continue
      let cur: Proc | undefined = p
      for (let i = 0; i < 64 && cur; i++) {
        const up: Proc | undefined = procs.get(cur.ppid)
        if (!up || up.ctr !== p.ctr) break
        const w = who.get(up.pid)
        if (w) {
          who.set(p.pid, w)
          break
        }
        cur = up
      }
    }
  }
  inherit()

  // LabRemote 自己打开的容器终端会带标记进去，不用靠时间去对
  const clients = [...procs.values()].filter((p) => !p.ctr && who.has(p.pid) && /\sexec\s/.test(p.args) && !p.args.includes(`${MARK_VAR}=`))
  let matched = false
  for (const p of procs.values()) {
    if (!p.ctr || who.has(p.pid) || procs.get(p.ppid)?.ctr === p.ctr) continue
    const ctr = p.ctr
    const near = clients.filter((c) => p.start >= c.start && p.start - c.start <= 3 * raw.hz && execsInto(c.args, ctr, raw.containers.get(ctr)))
    const person = onlyOne(near.map((c) => who.get(c.pid)!))
    if (person) {
      who.set(p.pid, person)
      matched = true
    }
  }
  if (matched) inherit()
  return { who, mine }
}

/**
 * 还缺什么要再查一次：日志里没查过的登录，和要进容器里才读得到标记的进程（容器里是 root，外面读不了）。
 * 标记只会跟着新进容器的终端进来，所以上级进程已经看过的就不用再看
 */
export function missingInfo(raw: RawUsage, known: Known): { logins: string[]; procs: Proc[] } {
  const { who, mine } = resolve(raw, known)
  const logins = new Set<string>()
  const need: Proc[] = []
  for (const p of raw.procs.values()) {
    if (mine.has(p.pid)) continue
    if (p.conn && !p.ctr && !ownMark(p, known) && !known.logins.has(p.conn) && !known.missing.has(p.conn)) logins.add(p.conn)
    if (!p.ctr || who.has(p.pid) || readable(p, raw)) continue
    let cur: Proc | undefined = p
    while (cur && cur.ctr === p.ctr && !known.ctrMarks.has(`${cur.pid}:${cur.start}`)) cur = raw.procs.get(cur.ppid)
    if (!cur || cur.ctr !== p.ctr) need.push(p)
  }
  return { logins: [...logins], procs: need }
}

// ---------- 汇总 ----------

const INTERPRETER = /^(python[\d.]*|pypy\d*|node|deno|bun|bash|sh|zsh|dash|fish|ruby|perl|php|java|julia|Rscript|torchrun|accelerate|deepspeed|mpirun|uv)$/
const SCRIPT = /\.(py|ipynb|sh|m?js|cjs|ts|rb|pl|php|jar|jl|R|lua)$/

const base = (t: string): string => t.slice(t.lastIndexOf('/') + 1)

/** 程序名；解释器带上脚本名。其他参数里可能有密码、令牌，一律不要 */
export function programLabel(args: string, comm: string): string {
  const t = args.trim().split(/\s+/).filter(Boolean)
  // 内核线程和僵尸进程没有命令行，ps 显示成 [名字]
  if (!t.length || t[0].startsWith('[')) return comm
  const name = base(t[0].replace(/^-/, '')).replace(/:$/, '') || comm
  const rest = t.slice(1)
  if (name === 'sudo') {
    const i = rest.findIndex((x) => !x.startsWith('-'))
    return i >= 0 ? `sudo ${programLabel(rest.slice(i).join(' '), '')}`.slice(0, 60) : name
  }
  if (!INTERPRETER.test(name)) return name.slice(0, 60)
  // 只看脚本名之前的选项：脚本自己的参数里也可能有 -m、-c
  const at = rest.findIndex((x) => SCRIPT.test(x))
  const opts = at >= 0 ? rest.slice(0, at) : rest
  const m = opts.indexOf('-m')
  if (/^py/.test(name) && m >= 0 && opts[m + 1]) return `${name} -m ${opts[m + 1]}`.slice(0, 60)
  if (at >= 0) return `${name} ${base(rest[at])}`.slice(0, 60)
  if (rest.some((x) => /^-[a-z]*[ce]$/.test(x))) return `${name}（一段命令）`
  return rest[0] && !rest[0].startsWith('-') ? `${name} ${base(rest[0])}`.slice(0, 60) : name
}

const CERTAINTY: UsageVia[] = ['mark', 'key', 'addr', 'none']

const notable = (r: UsageRow): boolean => r.gpuMem > 0 || r.cpu >= 5 || r.mem >= 200 * 1024 * 1024
const heavier = (a: { gpuMem: number; cpu: number; mem: number }, b: typeof a): number => b.gpuMem - a.gpuMem || b.cpu - a.cpu || b.mem - a.mem

export function summarize(raw: RawUsage, known: Known): HostUsage {
  const { who, mine } = resolve(raw, known)
  const groups = new Map<string, { who: Who; ips: Set<string>; desktop: boolean; rows: Map<string, UsageRow> }>()
  const others = new Map<string, number>()

  const idOf = personIds(who.values())

  for (const p of raw.procs.values()) {
    if (mine.has(p.pid)) continue
    const age = raw.uptime - p.start / raw.hz
    let w = who.get(p.pid)
    if (!w) {
      if (p.ctr) {
        const name = raw.containers.get(p.ctr) ?? p.ctr.slice(0, 12)
        w = { device: `ctr:${p.ctr}`, name: `容器 ${name}`, detail: '认不出是谁启动的', via: 'none' }
      } else {
        if (p.uid >= 1000 && p.uid < 60000 && !readable(p, raw)) others.set(p.user, (others.get(p.user) ?? 0) + 1)
        continue
      }
    }
    // 界面定时读状态的命令（旧版没有标记）一两秒就结束，不算
    if (!p.mark && age < 3 && w.via !== 'mark') continue

    // 按地址推断出来的人可能只剩名字可用
    const id = w.via === 'addr' && w.name !== w.device ? `n:${w.name}` : idOf(w)
    let g = groups.get(id)
    if (!g) groups.set(id, (g = { who: w, ips: new Set(), desktop: false, rows: new Map() }))
    else if (CERTAINTY.indexOf(w.via) < CERTAINTY.indexOf(g.who.via)) g.who = w
    if (p.conn) g.ips.add(p.conn.split(' ')[0])
    if (p.args.endsWith(` ${DESKTOP_TAG}`)) {
      g.desktop = true
      continue
    }

    const session = p.tmux !== undefined && !p.ctr ? raw.tmux.get(p.tmux) : undefined
    const where = p.ctr
      ? `容器 ${raw.containers.get(p.ctr) ?? p.ctr.slice(0, 12)}`
      : p.tmux !== undefined
        ? `tmux ${session ?? ''}`.trim()
        : w.via === 'mark'
          ? '终端'
          : 'SSH 登录'
    const label = programLabel(p.args, p.comm)
    const key = `${where}\n${label}`
    let r = g.rows.get(key)
    if (!r) g.rows.set(key, (r = { label, where, pids: [], cpu: 0, mem: 0, gpuMem: 0, gpus: [], ageSec: 0 }))
    const gpu = raw.gpu.get(p.pid)
    r.pids.push(p.pid)
    r.cpu += p.cpu
    r.mem += p.mem
    r.gpuMem += gpu?.mem ?? 0
    for (const i of gpu?.gpus ?? []) if (!r.gpus.includes(i)) r.gpus.push(i)
    r.ageSec = Math.max(r.ageSec, age)
  }

  const all: UsagePerson[] = [...groups].map(([id, g]) => {
    const rows = [...g.rows.values()].sort(heavier)
    const sum = (k: 'cpu' | 'mem' | 'gpuMem'): number => rows.reduce((a, r) => a + r[k], 0)
    return {
      id,
      name: id.startsWith('n:') ? id.slice(2) : g.who.name,
      // 密钥备注可能是很久以前在别的电脑上起的，写上来源地址好核对
      detail: g.who.detail ?? (g.who.via === 'key' || g.who.via === 'addr' ? `来自 ${[...g.ips].slice(0, 3).join('、')}` : undefined),
      via: g.who.via,
      desktop: g.desktop,
      cpu: sum('cpu'),
      mem: sum('mem'),
      gpuMem: sum('gpuMem'),
      rows: rows.filter(notable),
      idle: rows.filter((r) => !notable(r))
    }
  })
  // 容器自己的启动脚本之类也认不出是谁，不占资源就不列
  const people = all.filter((p) => !p.id.startsWith('d:ctr:') || p.rows.length > 0)
  people.sort((a, b) => Number(a.via === 'none') - Number(b.via === 'none') || heavier(a, b) || a.name.localeCompare(b.name))
  return { people, otherAccounts: [...others].map(([user, count]) => ({ user, count })).sort((a, b) => b.count - a.count) }
}
