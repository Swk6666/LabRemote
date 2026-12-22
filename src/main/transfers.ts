// 文件传输队列：排队、暂停 / 继续 / 取消、断网自动重试、断点续传。
//
// 断点续传：文件先写到「目标路径.labremote-part」，记下已经确认写好的位置（offset，随队列一起保存到磁盘）。
// 暂停、断网、甚至关掉应用后再继续时，从 offset 接着传，传完再改名为正式文件名。
// 源文件在中断期间被修改过（大小或修改时间变了）就从头传；从断点接着传的文件，传完用 sha256 核对两边一致。
//
// 传输用单独的 SSH 连接（和概览刷新、终端分开），读写请求并行发出（类似 ssh2 的 fastGet / fastPut），
// 高延迟线路（Tailscale 中转等）也能跑出带宽。
import { promises as fs, createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { posix } from 'node:path'
import { EventEmitter } from 'node:events'
import type { Client, SFTPWrapper, Stats } from 'ssh2'
import type { ConflictPolicy, TransferJob } from '../shared/types'
import { store } from './store'
import { connect, exec, q, SshError } from './ssh'

/** 事件：update(job)、removed(id) */
export const transferEvents = new EventEmitter()

export const PART_SUFFIX = '.labremote-part'
const CHUNK = 64 * 1024
const PARALLEL = 32
const MAX_RUNNING = 3
const MAX_RUNNING_PER_HOST = 2
/** 网络断开后自动重试的等待时间（秒）；超过次数后标记为出错 */
const RETRY_DELAYS = [3, 5, 10, 20, 30, 60]
const MAX_RETRIES = 20
/** 这么久没有任何进展就认为连接卡死了 */
const STALL_MS = 45_000
const KEEP_FINISHED = 30

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000

interface FileItem {
  /** 目标目录下的相对路径（/ 分隔） */
  rel: string
  /** 源文件完整路径 */
  src: string
  size: number
  /** 源文件修改时间（秒），续传前核对源文件没被改过 */
  mtime: number
  done?: boolean
  /** 临时文件里已经确认写好的字节数 */
  offset?: number
  /** 校验失败重传过一次 */
  verifyRetried?: boolean
  /** 目标位置已有同名文件，按用户的选择没有传 */
  skipped?: boolean
}

interface Job extends TransferJob {
  /** 要传的东西（顶层路径） */
  sources: string[]
  items: FileItem[]
  /** 需要创建的目录（相对路径，包括空目录） */
  dirs: string[]
  scanned: boolean
  /** 目标位置已有同名文件时怎么办；旧版本留下的任务没有这一项，按覆盖处理 */
  onConflict?: ConflictPolicy
}

interface Control {
  stop: 'pause' | 'cancel' | 'stall' | null
}

const jobs = new Map<string, Job>()
const running = new Map<string, Control>()
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
const speedSamples = new Map<string, { t: number; v: number }[]>()
const lastEmit = new Map<string, number>()
const lastProgressAt = new Map<string, number>()
const waiters = new Map<string, ((j: Job) => void)[]>()
let seq = 0

// ---------- 对外 ----------
function publicJob(j: Job): TransferJob {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { sources, items, dirs, scanned, onConflict, ...pub } = j
  return { ...pub }
}

export function list(): TransferJob[] {
  return [...jobs.values()].map(publicJob)
}

function emit(j: Job, force = true): void {
  const now = Date.now()
  if (!force && now - (lastEmit.get(j.id) ?? 0) < 250) return
  lastEmit.set(j.id, now)
  transferEvents.emit('update', publicJob(j))
}

function newJob(hostId: string, direction: 'up' | 'down', sources: string[], dest: string, onConflict: ConflictPolicy): Job {
  const h = store.getHost(hostId)
  const first = direction === 'up' ? basename(sources[0]) : posix.basename(sources[0])
  const j: Job = {
    id: `t${Date.now().toString(36)}${(++seq).toString(36)}`,
    hostId,
    hostName: h.name,
    direction,
    name: sources.length > 1 ? `${first} 等 ${sources.length} 项` : first,
    dest,
    status: 'queued',
    total: 0,
    transferred: 0,
    files: 0,
    filesDone: 0,
    speed: 0,
    retries: 0,
    createdAt: Date.now(),
    sources,
    items: [],
    dirs: [],
    scanned: false,
    onConflict
  }
  jobs.set(j.id, j)
  prune()
  emit(j)
  save()
  schedule()
  return j
}

/** 加入上传队列 */
export function enqueueUpload(hostId: string, localPaths: string[], remoteDir: string, onConflict: ConflictPolicy = 'rename'): TransferJob {
  if (!localPaths.length) throw new Error('没有选择文件')
  return publicJob(newJob(hostId, 'up', localPaths, remoteDir, onConflict))
}

/** 加入下载队列 */
export function enqueueDownload(hostId: string, remotePaths: string[], localDir: string, onConflict: ConflictPolicy = 'rename'): TransferJob {
  if (!remotePaths.length) throw new Error('没有选择文件')
  return publicJob(newJob(hostId, 'down', remotePaths, localDir, onConflict))
}

/** 任务在目标目录里占用的顶层名字 */
function topNames(j: Job): string[] {
  if (!j.scanned) return j.sources.map((s) => (j.direction === 'up' ? basename(s) : posix.basename(s)))
  return [...new Set([...j.dirs, ...j.items.map((it) => it.rel)].map((r) => r.split('/')[0]))]
}

/** 两个任务往同一个目录里写（下载都写到本机，和从哪台主机下载无关） */
function sameDest(j: Job, hostId: string, direction: 'up' | 'down', dest: string): boolean {
  return j.direction === direction && j.dest === dest && (direction === 'down' || j.hostId === hostId)
}

/** 还没传完的任务将要写到这个目录里的名字 */
export function pendingNames(hostId: string, direction: 'up' | 'down', dest: string): string[] {
  return [...jobs.values()].filter((j) => sameDest(j, hostId, direction, dest) && !['done', 'failed', 'cancelled'].includes(j.status)).flatMap(topNames)
}

/** 等任务结束（测试和旧接口用）；出错时抛出 */
export function wait(id: string): Promise<TransferJob> {
  const j = jobs.get(id)
  if (!j) return Promise.reject(new Error('任务不存在'))
  if (['done', 'failed', 'cancelled'].includes(j.status)) return settle(j)
  return new Promise((resolve, reject) => {
    const arr = waiters.get(id) ?? []
    arr.push((x) => settle(x).then(resolve, reject))
    waiters.set(id, arr)
  })
}

function settle(j: Job): Promise<TransferJob> {
  if (j.status === 'done') return Promise.resolve(publicJob(j))
  return Promise.reject(new Error(j.status === 'cancelled' ? '已取消' : j.error || '传输失败'))
}

function finished(j: Job): void {
  const arr = waiters.get(j.id)
  waiters.delete(j.id)
  arr?.forEach((f) => f(j))
}

export function pause(id: string): void {
  const j = must(id)
  clearRetry(id)
  const ctl = running.get(id)
  if (ctl) ctl.stop = 'pause'
  else if (j.status === 'queued' || j.status === 'waiting') setStatus(j, 'paused')
}

export function resume(id: string): void {
  const j = must(id)
  if (!['paused', 'failed', 'waiting'].includes(j.status)) return
  clearRetry(id)
  j.error = undefined
  j.interrupted = false
  j.retries = 0
  j.nextRetryAt = undefined
  setStatus(j, 'queued')
  schedule()
}

export async function cancel(id: string): Promise<void> {
  const j = must(id)
  clearRetry(id)
  const ctl = running.get(id)
  if (ctl) {
    ctl.stop = 'cancel'
    return
  }
  if (['done', 'cancelled'].includes(j.status)) return
  await cleanupParts(j)
  setStatus(j, 'cancelled')
  finished(j)
}

export async function remove(id: string): Promise<void> {
  const j = jobs.get(id)
  if (!j) return
  if (running.has(id) || ['queued', 'waiting'].includes(j.status)) throw new Error('任务还在进行，先取消或暂停')
  // 暂停 / 出错的任务移除时，顺便删掉没传完的临时文件
  if (j.status === 'paused' || j.status === 'failed') await cleanupParts(j).catch(() => {})
  jobs.delete(id)
  transferEvents.emit('removed', id)
  save()
}

export function clearFinished(): void {
  for (const j of [...jobs.values()]) {
    if (j.status === 'done' || j.status === 'cancelled') {
      jobs.delete(j.id)
      transferEvents.emit('removed', j.id)
    }
  }
  save()
}

/** 下载完成后在文件管理器里显示的路径（只有一个顶层项目时指向它，否则指向目标目录） */
export function revealPath(id: string): string {
  const j = must(id)
  if (j.direction !== 'down') throw new Error('只有下载的文件在本机')
  // 保留两份时名字可能变了，以实际写入的为准
  const names = topNames(j)
  return j.sources.length === 1 ? join(j.dest, names[0] ?? posix.basename(j.sources[0])) : j.dest
}

function must(id: string): Job {
  const j = jobs.get(id)
  if (!j) throw new Error('任务不存在')
  return j
}

function setStatus(j: Job, s: Job['status']): void {
  j.status = s
  if (s !== 'running') {
    j.speed = 0
    j.eta = undefined
  }
  if (['done', 'failed', 'cancelled'].includes(s)) j.finishedAt = Date.now()
  emit(j)
  save()
}

function clearRetry(id: string): void {
  const t = retryTimers.get(id)
  if (t) clearTimeout(t)
  retryTimers.delete(id)
}

function prune(): void {
  const ended = [...jobs.values()].filter((j) => j.status === 'done' || j.status === 'cancelled').sort((a, b) => b.createdAt - a.createdAt)
  for (const j of ended.slice(KEEP_FINISHED)) {
    jobs.delete(j.id)
    transferEvents.emit('removed', j.id)
  }
}

// ---------- 保存 / 恢复队列 ----------
let saveTimer: ReturnType<typeof setTimeout> | null = null
function file(): string {
  return join(store.dataDir, 'transfers.json')
}

function save(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    void saveNow()
  }, 1000)
}

async function saveNow(): Promise<void> {
  const data = JSON.stringify({ version: 1, jobs: [...jobs.values()] })
  const tmp = file() + '.tmp'
  try {
    await fs.writeFile(tmp, data, { mode: 0o600 })
    await fs.rename(tmp, file())
  } catch (e) {
    console.error('保存传输队列失败', e)
  }
}

/** 启动时读回上次的队列：没传完的任务变成「暂停」，等用户点继续 */
export async function initTransfers(): Promise<void> {
  try {
    const data = JSON.parse(await fs.readFile(file(), 'utf8')) as { jobs?: Job[] }
    for (const j of data.jobs ?? []) {
      if (!j?.id || !Array.isArray(j.items)) continue
      if (['running', 'queued', 'waiting'].includes(j.status)) {
        j.status = 'paused'
        j.interrupted = true
      }
      j.speed = 0
      j.eta = undefined
      j.nextRetryAt = undefined
      j.scanning = false
      jobs.set(j.id, j)
    }
  } catch {
    /* 第一次运行，没有队列文件 */
  }
}

/** 退出前把进度写下来 */
export async function flush(): Promise<void> {
  for (const ctl of running.values()) ctl.stop = 'pause'
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
  await saveNow()
}

// ---------- 调度 ----------
function schedule(): void {
  const perHost = new Map<string, number>()
  for (const id of running.keys()) {
    const j = jobs.get(id)
    if (j) perHost.set(j.hostId, (perHost.get(j.hostId) ?? 0) + 1)
  }
  for (const j of [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt)) {
    if (running.size >= MAX_RUNNING) break
    if (j.status !== 'queued' || running.has(j.id)) continue
    if ((perHost.get(j.hostId) ?? 0) >= MAX_RUNNING_PER_HOST) continue
    // 正在传的任务也在写同一个文件：等它传完，否则两边会同时写同一个临时文件
    const names = topNames(j)
    const busy = [...running.keys()].some((id) => {
      const r = jobs.get(id)
      return r && sameDest(r, j.hostId, j.direction, j.dest) && topNames(r).some((n) => names.includes(n))
    })
    if (busy) continue
    perHost.set(j.hostId, (perHost.get(j.hostId) ?? 0) + 1)
    void run(j)
  }
}

/** 网络类错误：等一会儿自动重试（换线路、重连） */
export function isNetworkError(e: unknown): boolean {
  if (e instanceof SshError) return e.retryable && !/主机指纹不匹配/.test(e.message)
  const err = e as { message?: string; code?: unknown }
  if (typeof err?.code === 'number') return false // SFTP 状态码：权限、文件不存在、磁盘满等
  return /Not connected|No response from server|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|socket|Channel open failure|keepalive|timed out|连接卡住/i.test(
    err?.message ?? ''
  )
}

async function run(j: Job): Promise<void> {
  const ctl: Control = { stop: null }
  running.set(j.id, ctl)
  j.error = undefined
  j.nextRetryAt = undefined
  j.startedAt = j.startedAt ?? Date.now()
  lastProgressAt.set(j.id, Date.now())
  speedSamples.set(j.id, [])
  setStatus(j, 'running')
  try {
    store.getHost(j.hostId)
  } catch {
    running.delete(j.id)
    j.error = '主机已被删除'
    setStatus(j, 'failed')
    finished(j)
    schedule()
    return
  }
  let conn: Conn | null = null
  try {
    conn = await acquire(j.hostId)
    if (!j.scanned) await scan(j, conn, ctl)
    await makeDirs(j, conn)
    for (const it of j.items) {
      if (it.done) continue
      if (ctl.stop) break
      j.current = it.rel
      emit(j)
      await transferItem(j, it, conn, ctl)
      if (ctl.stop) break
    }
    j.current = undefined
    running.delete(j.id)
    if (ctl.stop === 'cancel') {
      await cleanupParts(j).catch(() => {})
      setStatus(j, 'cancelled')
      finished(j)
    } else if (ctl.stop === 'pause') {
      setStatus(j, 'paused')
    } else if (ctl.stop === 'stall') {
      throw new Error('连接卡住了（45 秒没有进展）')
    } else {
      j.retries = 0
      setStatus(j, 'done')
      finished(j)
    }
  } catch (e) {
    running.delete(j.id)
    j.current = undefined
    if (conn && (isNetworkError(e) || ctl.stop === 'stall')) dropConn(j.hostId, conn)
    const msg = (e as Error)?.message || String(e)
    if (ctl.stop === 'cancel') {
      await cleanupParts(j).catch(() => {})
      setStatus(j, 'cancelled')
      finished(j)
    } else if (ctl.stop === 'pause') {
      setStatus(j, 'paused')
    } else if ((isNetworkError(e) || ctl.stop === 'stall') && j.retries < MAX_RETRIES) {
      const delay = RETRY_DELAYS[Math.min(j.retries, RETRY_DELAYS.length - 1)] * 1000
      j.retries++
      j.error = msg
      j.nextRetryAt = Date.now() + delay
      setStatus(j, 'waiting')
      retryTimers.set(
        j.id,
        setTimeout(() => {
          retryTimers.delete(j.id)
          if (j.status !== 'waiting') return
          j.nextRetryAt = undefined
          setStatus(j, 'queued')
          schedule()
        }, delay)
      )
    } else {
      j.error = msg
      setStatus(j, 'failed')
      finished(j)
    }
  } finally {
    if (conn) release(j.hostId, conn)
    speedSamples.delete(j.id)
    schedule()
  }
}

/** 长时间没进展（连接半死不活）时中止，让它走重连 */
setInterval(() => {
  const now = Date.now()
  for (const [id, ctl] of running) {
    if (!ctl.stop && now - (lastProgressAt.get(id) ?? now) > STALL_MS) {
      ctl.stop = 'stall'
      const j = jobs.get(id)
      if (j) {
        const c = conns.get(j.hostId)
        if (c) dropConn(j.hostId, c)
      }
    }
  }
}, 5000).unref()

// ---------- 传输专用连接 ----------
interface Conn {
  client: Client
  sftp: SFTPWrapper
  users: number
  idle?: ReturnType<typeof setTimeout>
  /** 连接已断开：之后的请求直接报错 */
  dead: boolean
  /** 还没收到回应的请求，连接断开时让它们立刻报错 */
  waiters: Set<(e: Error) => void>
}
const conns = new Map<string, Conn>()
const connecting = new Map<string, Promise<Conn>>()

async function acquire(hostId: string): Promise<Conn> {
  let c = conns.get(hostId)
  if (!c) {
    let p = connecting.get(hostId)
    if (!p) {
      p = (async () => {
        // 保活间隔短一些：断网后尽快发现，转入重试
        const client = await connect(hostId, { keepaliveInterval: 10000, keepaliveCountMax: 3 })
        const sftp = await new Promise<SFTPWrapper>((resolve, reject) => client.sftp((err, s) => (err ? reject(err) : resolve(s))))
        const conn: Conn = { client, sftp, users: 0, dead: false, waiters: new Set() }
        const gone = (): void => {
          if (conns.get(hostId) === conn) conns.delete(hostId)
          markDead(conn)
        }
        client.on('close', gone)
        client.on('error', gone)
        sftp.on('close', gone)
        conns.set(hostId, conn)
        return conn
      })()
      connecting.set(hostId, p)
      p.finally(() => connecting.delete(hostId)).catch(() => {})
    }
    c = await p
  }
  if (c.idle) clearTimeout(c.idle)
  c.idle = undefined
  c.users++
  return c
}

/** 用完一条连接（传入当初拿到的那条：中途可能已经换了新连接） */
function release(hostId: string, c: Conn): void {
  c.users = Math.max(0, c.users - 1)
  if (c.users === 0 && conns.get(hostId) === c) {
    c.idle = setTimeout(() => {
      if (c.users === 0) dropConn(hostId, c, false)
    }, 30_000)
  }
}

/** 断开所有传输连接（电脑睡眠唤醒后），路上的任务会转入重试 */
export function dropAllConns(): void {
  for (const [hostId, c] of [...conns]) dropConn(hostId, c)
}

/** hard：直接断开（连接卡住时 end() 可能一直等不到回应），路上的请求会立刻报错 */
function dropConn(hostId: string, c: Conn, hard = true): void {
  if (conns.get(hostId) === c) conns.delete(hostId)
  markDead(c)
  try {
    if (hard) c.client.destroy()
    else c.client.end()
  } catch {
    /* ignore */
  }
}

// ---------- SFTP 小工具 ----------
/**
 * 经传输连接发一个 SFTP 请求。连接断开时，还没回应的请求立刻报错：
 * ssh2 在通道关闭后发出的请求既不会发送也不会回调，不处理的话任务会永远卡在「传输中」。
 */
function rc<T>(c: Conn, fn: (done: (err: Error | null | undefined, v?: T) => void) => void): Promise<T> {
  if (c.dead) return Promise.reject(new Error('Not connected（传输连接已断开）'))
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const fail = (e: Error): void => {
      if (settled) return
      settled = true
      c.waiters.delete(fail)
      reject(e)
    }
    c.waiters.add(fail)
    try {
      fn((err, v) => {
        if (settled) return
        settled = true
        c.waiters.delete(fail)
        if (err) reject(err)
        else resolve(v as T)
      })
    } catch (e) {
      fail(e as Error)
    }
  })
}

function markDead(c: Conn): void {
  if (c.dead) return
  c.dead = true
  const err = new Error('No response from server（传输连接已断开）')
  for (const f of [...c.waiters]) f(err)
}

const rstat = (c: Conn, p: string): Promise<Stats | null> =>
  rc<Stats>(c, (d) => c.sftp.stat(p, d)).catch((e: { code?: number }) => {
    if (e?.code === 2) return null // 不存在
    throw e
  })

const rlstat = (c: Conn, p: string): Promise<Stats | null> =>
  rc<Stats>(c, (d) => c.sftp.lstat(p, d)).catch((e: { code?: number }) => {
    if (e?.code === 2) return null
    throw e
  })

async function rmkdirp(c: Conn, dir: string, made: Set<string>): Promise<void> {
  if (made.has(dir) || dir === '/' || dir === '.' || !dir) return
  await rmkdirp(c, posix.dirname(dir), made)
  const st = await rstat(c, dir)
  if (!st) {
    // 两个任务同时建同一个目录时，后一个会报 Failure：再看一眼，已经是目录就算成功
    await rc<void>(c, (d) => c.sftp.mkdir(dir, d)).catch(async (e) => {
      const again = await rstat(c, dir)
      if (!again || ((again.mode ?? 0) & S_IFMT) !== S_IFDIR) throw e
    })
  } else if (((st.mode ?? 0) & S_IFMT) !== S_IFDIR) throw new Error(`${dir} 已存在，但不是文件夹`)
  made.add(dir)
}

/** 改名并覆盖已有文件（OpenSSH 的 posix-rename；不支持时先删再改） */
async function rrename(c: Conn, from: string, to: string): Promise<void> {
  try {
    await rc<void>(c, (d) => c.sftp.ext_openssh_rename(from, to, d))
  } catch (e) {
    if (c.dead) throw e
    await rc<void>(c, (d) => c.sftp.unlink(to, d)).catch(() => {})
    await rc<void>(c, (d) => c.sftp.rename(from, to, d))
  }
}

// ---------- 列出文件 ----------
async function scan(j: Job, c: Conn, ctl: Control): Promise<void> {
  const s = c.sftp
  j.scanning = true
  emit(j)
  const items: FileItem[] = []
  const dirs: string[] = []
  let skipped = 0
  // 每个顶层项目写到目标目录里的名字；null 表示跳过
  const placeTop = async (name: string, isDir: boolean): Promise<string | null> => {
    if (j.onConflict === 'rename') return freeName(j, c, name, isDir, [...dirs, ...items.map((it) => it.rel)])
    if (j.onConflict === 'skip' && isDir) {
      // 文件夹和已有的文件夹合并，里面的文件逐个判断；同名的是文件就没法合并，整个跳过
      const have = await kindAt(j, c, name)
      if (have === 'other') return null
    }
    return name
  }
  if (j.direction === 'up') {
    const walk = async (abs: string, rel: string, top = false): Promise<void> => {
      if (ctl.stop) return
      const st = top ? await fs.stat(abs) : await fs.lstat(abs)
      if (st.isDirectory()) {
        dirs.push(rel)
        for (const e of await fs.readdir(abs)) await walk(join(abs, e), `${rel}/${e}`)
      } else if (st.isFile()) items.push({ rel, src: abs, size: st.size, mtime: Math.floor(st.mtimeMs / 1000) })
    }
    for (const src of j.sources) {
      const top = await placeTop(basename(src), (await fs.stat(src)).isDirectory())
      if (top === null) skipped++
      else await walk(src, top, true)
    }
  } else {
    const walk = async (p: string, rel: string, st?: Stats): Promise<void> => {
      if (ctl.stop) return
      const s0 = st ?? (await rc<Stats>(c, (d) => s.stat(p, d)))
      const kind = (s0.mode ?? 0) & S_IFMT
      if (kind === S_IFDIR) {
        dirs.push(rel)
        const list = await rc<{ filename: string; attrs: Stats }[]>(c, (d) => s.readdir(p, d as never))
        for (const it of list) {
          const k = (it.attrs.mode ?? 0) & S_IFMT
          // 指向文件的符号链接下载它指向的内容；指向目录的跳过（避免绕圈），坏链接跳过
          let attrs: Stats | null = it.attrs
          if (k !== S_IFDIR && k !== S_IFREG) {
            attrs = await rc<Stats>(c, (d) => s.stat(posix.join(p, it.filename), d)).catch(() => null)
            if (attrs && ((attrs.mode ?? 0) & S_IFMT) !== S_IFREG) attrs = null
          }
          if (attrs) await walk(posix.join(p, it.filename), `${rel}/${it.filename}`, attrs)
        }
      } else if (kind === S_IFREG) items.push({ rel, src: p, size: s0.size ?? 0, mtime: s0.mtime ?? 0 })
    }
    for (const src of j.sources) {
      const st = await rc<Stats>(c, (d) => s.stat(src, d))
      const top = await placeTop(posix.basename(src), ((st.mode ?? 0) & S_IFMT) === S_IFDIR)
      if (top === null) skipped++
      else await walk(src, top, st)
    }
  }
  if (ctl.stop) {
    j.scanning = false
    return
  }
  j.items = items
  j.dirs = dirs
  j.files = items.length
  j.total = items.reduce((a, f) => a + f.size, 0)
  j.scanned = true
  j.scanning = false
  if (skipped) j.skipped = skipped
  // 只传一项、又改了名字：列表里显示新名字
  if (j.onConflict === 'rename' && j.sources.length === 1) j.name = topNames(j)[0] ?? j.name
  emit(j)
  save()
}

/** 目标目录里这个名字现在是什么（符号链接本身也算「有」） */
async function kindAt(j: Job, c: Conn, name: string): Promise<'dir' | 'other' | null> {
  // 逐个检查很多文件时也算有进展，不要被当成连接卡住
  lastProgressAt.set(j.id, Date.now())
  if (j.direction === 'down') {
    const p = join(j.dest, name)
    let st = await fs.lstat(p).catch(() => null)
    if (st?.isSymbolicLink()) st = await fs.stat(p).catch(() => st)
    return st ? (st.isDirectory() ? 'dir' : 'other') : null
  }
  const p = posix.join(j.dest, name)
  const ls = await rlstat(c, p)
  if (!ls) return null
  const st = ((ls.mode ?? 0) & S_IFMT) === S_IFLNK ? await rstat(c, p) : ls
  return ((st?.mode ?? 0) & S_IFMT) === S_IFDIR ? 'dir' : 'other'
}

/** 目标目录里没被占用的名字：a.txt -> a (1).txt */
async function freeName(j: Job, c: Conn, name: string, isDir: boolean, usedRels: string[]): Promise<string> {
  // 不区分大小写的系统（Windows / macOS）上 A.txt 和 a.txt 是同一个文件，统一按小写比较
  const used = new Set(usedRels.map((r) => r.split('/')[0].toLowerCase()))
  // 排在前面的任务，以及已经定好名字的任务，占用的名字也要避开
  let before = true
  for (const o of jobs.values()) {
    if (o === j) before = false
    else if ((before || o.scanned) && sameDest(o, j.hostId, j.direction, j.dest) && !['done', 'failed', 'cancelled'].includes(o.status))
      for (const n of topNames(o)) used.add(n.toLowerCase())
  }
  const ext = isDir ? '' : (/^.+?((?:\.tar)?\.[^.]+)$/.exec(name)?.[1] ?? '')
  const stem = name.slice(0, name.length - ext.length)
  for (let i = 0; i < 10000; i++) {
    const n = i ? `${stem} (${i})${ext}` : name
    if (!used.has(n.toLowerCase()) && (await kindAt(j, c, n)) === null) return n
  }
  throw new Error(`${name} 的同名文件太多了`)
}

async function makeDirs(j: Job, c: Conn): Promise<void> {
  if (j.direction === 'up') {
    const made = new Set<string>()
    await rmkdirp(c, j.dest, made)
    for (const d of j.dirs) await rmkdirp(c, posix.join(j.dest, d), made)
  } else {
    for (const d of j.dirs) await fs.mkdir(join(j.dest, ...d.split('/')), { recursive: true })
  }
}

function targetOf(j: Job, it: FileItem): string {
  return j.direction === 'up' ? posix.join(j.dest, it.rel) : join(j.dest, ...it.rel.split('/'))
}

/** 删除没传完的临时文件（取消时） */
async function cleanupParts(j: Job): Promise<void> {
  const partial = j.items.filter((it) => !it.done)
  if (!partial.length) return
  if (j.direction === 'down') {
    for (const it of partial) await fs.unlink(targetOf(j, it) + PART_SUFFIX).catch(() => {})
    return
  }
  let conn: Conn | null = null
  try {
    conn = await acquire(j.hostId)
    for (const it of partial) await rc<void>(conn, (d) => conn!.sftp.unlink(targetOf(j, it) + PART_SUFFIX, d)).catch(() => {})
  } catch {
    /* 连不上就留着，下次上传同名文件会覆盖 */
  } finally {
    if (conn) release(j.hostId, conn)
  }
  for (const it of partial) it.offset = 0
}

// ---------- 单个文件 ----------
function progress(j: Job, delta: number): void {
  j.transferred += delta
  const now = Date.now()
  lastProgressAt.set(j.id, now)
  const samples = speedSamples.get(j.id) ?? []
  samples.push({ t: now, v: j.transferred })
  while (samples.length > 2 && now - samples[0].t > 5000) samples.shift()
  speedSamples.set(j.id, samples)
  const first = samples[0]
  const dt = (now - first.t) / 1000
  if (dt >= 0.5) {
    j.speed = Math.max(0, (j.transferred - first.v) / dt)
    j.eta = j.speed > 0 ? Math.round((j.total - j.transferred) / j.speed) : undefined
  }
  emit(j, false)
}

/** 已传字节数按文件重新算一遍（续传时位置可能回退） */
function recount(j: Job): void {
  // 跳过的文件不算在内
  const items = j.items.filter((it) => !it.skipped)
  j.transferred = items.reduce((a, it) => a + (it.done ? it.size : Math.min(it.offset ?? 0, it.size)), 0)
  j.files = items.length
  j.filesDone = items.filter((it) => it.done).length
  j.total = items.reduce((a, it) => a + it.size, 0)
}

async function transferItem(j: Job, it: FileItem, conn: Conn, ctl: Control): Promise<void> {
  const s = conn.sftp
  const target = targetOf(j, it)
  const part = target + PART_SUFFIX
  const up = j.direction === 'up'

  // 选了「跳过」：已经有同名文件就不传（自己传到一半的、校验不过要重传的除外）
  if (j.onConflict === 'skip' && !it.offset && !it.verifyRetried && (await kindAt(j, conn, it.rel)) !== null) {
    it.done = true
    it.skipped = true
    j.skipped = (j.skipped ?? 0) + 1
    recount(j)
    lastProgressAt.set(j.id, Date.now())
    emit(j, false)
    save()
    return
  }

  // 源文件现在的样子：和记录的不一样（中断期间被改过）就从头传
  let size: number
  let mtime: number
  if (up) {
    const st = await fs.stat(it.src)
    size = st.size
    mtime = Math.floor(st.mtimeMs / 1000)
  } else {
    const st = await rc<Stats>(conn, (d) => s.stat(it.src, d))
    size = st.size ?? 0
    mtime = st.mtime ?? 0
  }
  if (size !== it.size || mtime !== it.mtime) {
    it.size = size
    it.mtime = mtime
    it.offset = 0
  }
  // 临时文件比记录的位置短（被删了或者被截断）：从它实际的长度开始，没有就从头
  let start = it.offset ?? 0
  if (start > 0) {
    const ps = up ? await rstat(conn, part) : await fs.stat(part).catch(() => null)
    const have = ps ? Number(ps.size ?? 0) : 0
    if (have < start) start = 0
  }
  const resumedFrom = start
  it.offset = start
  recount(j)
  if (resumedFrom > 0) j.resumed = true
  emit(j)

  let watermark = start
  if (up) {
    const fd = await fs.open(it.src, 'r')
    let h: Buffer | null = null
    try {
      h = await rc<Buffer>(conn, (d) => s.open(part, start > 0 ? 'r+' : 'w', d))
      const handle = h
      watermark = await pump({
        start,
        size,
        ctl,
        onFail: (m) => (watermark = m),
        read: async (pos, len) => {
          const buf = Buffer.allocUnsafe(len)
          const { bytesRead } = await fd.read(buf, 0, len, pos)
          return buf.subarray(0, bytesRead)
        },
        write: (buf, pos) => rc<void>(conn, (d) => s.write(handle, buf, 0, buf.length, pos, d as never)),
        onData: (n) => progress(j, n),
        onMark: (m) => {
          it.offset = m
          save()
        }
      })
    } finally {
      it.offset = Math.max(it.offset ?? 0, watermark)
      await fd.close().catch(() => {})
      if (h) await rc<void>(conn, (d) => s.close(h!, d)).catch(() => {})
    }
  } else {
    await fs.mkdir(dirname(target), { recursive: true })
    const fd = await fs.open(part, start > 0 ? 'r+' : 'w')
    let h: Buffer | null = null
    try {
      await fd.truncate(start)
      h = await rc<Buffer>(conn, (d) => s.open(it.src, 'r', d))
      const handle = h
      watermark = await pump({
        start,
        size,
        ctl,
        // 出错时也要拿到确认写好的位置：下面截断临时文件用它，不能截回本次开始的位置
        onFail: (m) => (watermark = m),
        read: (pos, len) => {
          const buf = Buffer.allocUnsafe(len)
          return rc<number>(conn, (d) => s.read(handle, buf, 0, len, pos, (err, n) => d(err, n))).then((n) => buf.subarray(0, n))
        },
        write: async (buf, pos) => {
          await fd.write(buf, 0, buf.length, pos)
        },
        onData: (n) => progress(j, n),
        onMark: (m) => {
          it.offset = m
          save()
        }
      })
    } finally {
      it.offset = Math.max(it.offset ?? 0, watermark)
      // 中断时截掉写了一半的尾巴，只留下确认写好的部分
      if (watermark < size) await fd.truncate(watermark).catch(() => {})
      await fd.close().catch(() => {})
      if (h) await rc<void>(conn, (d) => s.close(h!, d)).catch(() => {})
    }
  }
  it.offset = watermark
  save()
  if (watermark < size) return // 暂停 / 取消 / 卡住：调用方处理

  // 传完了：改成正式文件名，保留修改时间
  if (up) {
    await rrename(conn, part, target)
    await rc<void>(conn, (d) => s.utimes(target, mtime, mtime, d)).catch(() => {})
  } else {
    await fs.rename(part, target)
    await fs.utimes(target, mtime, mtime).catch(() => {})
  }

  // 从断点接着传的文件：核对两边的 sha256，不一致就从头重传一次
  if (resumedFrom > 0) {
    j.verifying = true
    emit(j)
    const ok = await verify(j, it, target).finally(() => (j.verifying = false))
    if (ok === false) {
      if (it.verifyRetried) throw new Error(`${it.rel} 校验不一致（续传后两边内容不同）`)
      it.verifyRetried = true
      it.offset = 0
      recount(j)
      return transferItem(j, it, conn, ctl)
    }
  }
  it.done = true
  it.offset = size
  recount(j)
  emit(j)
  save()
}

async function sha256Local(p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(p)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject)
  })
}

/** 返回 true 一致、false 不一致、null 没法核对（服务器上没有 sha256sum） */
async function verify(j: Job, it: FileItem, target: string): Promise<boolean | null> {
  const remotePath = j.direction === 'up' ? target : it.src
  const localPath = j.direction === 'up' ? it.src : target
  const os = store.getHost(j.hostId).os
  if (os === 'windows') return null
  const cmd = os === 'macos' ? `shasum -a 256 -- ${q(remotePath)}` : `sha256sum -- ${q(remotePath)}`
  const [r, local] = await Promise.all([
    exec(j.hostId, cmd, { timeoutMs: 30 * 60_000 }),
    sha256Local(localPath)
  ])
  const remote = /^([0-9a-f]{64})\b/.exec(r.stdout.trim())?.[1]
  if (r.code !== 0 || !remote) return null
  return remote === local
}

interface PumpOptions {
  start: number
  size: number
  ctl: Control
  read(pos: number, len: number): Promise<Buffer>
  write(buf: Buffer, pos: number): Promise<void>
  onData(n: number): void
  /** 确认写好的位置前进了（节流后调用，用来保存断点） */
  onMark(watermark: number): void
  /** 出错时（抛出之前）告诉调用方确认写好的位置 */
  onFail?(watermark: number): void
}

/**
 * 并行读写：同时有 PARALLEL 个块在路上，写入位置和读取位置一致（顺序可以乱）。
 * 返回「确认写好的位置」：它之前的所有字节都已经写入。被要求停下时等在路上的块落地后返回；出错时抛出。
 */
export function pump(o: PumpOptions): Promise<number> {
  return new Promise((resolve, reject) => {
    let next = o.start
    let inflight = 0
    let failed: unknown = null
    let lastMark = 0
    /** 还没写好的块的起点（包括读到一半、剩下部分要补读的） */
    const pending = new Set<number>()
    const extra: [number, number][] = []
    const watermark = (): number => {
      let m = next
      for (const p of pending) if (p < m) m = p
      return m
    }
    const settle = (): void => {
      if (inflight > 0) return
      const done = next >= o.size && extra.length === 0 && pending.size === 0
      if (failed) {
        o.onFail?.(watermark())
        reject(failed)
      } else if (done || o.ctl.stop) resolve(watermark())
    }
    const launch = (): void => {
      while (!failed && !o.ctl.stop && inflight < PARALLEL) {
        let pos: number
        let len: number
        if (extra.length) [pos, len] = extra.shift()!
        else if (next < o.size) {
          pos = next
          len = Math.min(CHUNK, o.size - next)
          next += len
        } else break
        pending.add(pos)
        inflight++
        const p = pos
        const l = len
        o.read(p, l)
          .then(async (buf) => {
            if (buf.length === 0) throw new Error('源文件在传输过程中变短了')
            await o.write(buf, p)
            pending.delete(p)
            if (buf.length < l) {
              // 读到的比要的少：剩下的部分再读一次
              pending.add(p + buf.length)
              extra.push([p + buf.length, l - buf.length])
            }
            o.onData(buf.length)
            const now = Date.now()
            if (now - lastMark > 1000) {
              lastMark = now
              o.onMark(watermark())
            }
          })
          .catch((e) => {
            failed = failed ?? e
          })
          .finally(() => {
            inflight--
            launch()
            settle()
          })
      }
    }
    if (o.size <= o.start) return resolve(o.size)
    launch()
    settle()
  })
}
