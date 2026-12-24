// SSH 连接管理：共享连接（执行命令/SFTP/端口转发） + 每个终端单独一条连接
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import type { ExecResult, HostConfig, RouteKind, TermOpenOptions } from '../shared/types'
import { store } from './store'
import { markEnv } from './marker'

export class SshError extends Error {
  /** 换一条线路可能就好了（网络不通、超时、指纹不符）；认证失败、私钥有问题这类换线路也没用 */
  retryable = false
}

function retryable(msg: string): SshError {
  const e = new SshError(msg)
  e.retryable = true
  return e
}

/**
 * 事件：
 * - hostKeyMismatch(hostId, address)：经主地址连接时发现主机指纹和记录不符（IP 可能已经分给了别的机器）
 * - connected(hostId, target)：经某条线路连上了
 * - connectFailed(hostId, target, mismatch, retryable)：某条线路没连上（mismatch：那个地址上是别的机器；
 *   retryable=false：认证失败这类和线路无关的错误）
 */
export const sshEvents = new EventEmitter()

/** 连接目标：主地址、备用线路，或经跳板机 */
export interface ConnectTarget {
  id: string
  kind: RouteKind
  address: string
  port: number
}

/** 线路规划：返回按顺序尝试的目标。由 routes.ts 注册，没有注册时只用主地址（或跳板机） */
type Planner = (hostId: string) => Promise<ConnectTarget[]>
let planner: Planner | null = null
export function setRoutePlanner(p: Planner): void {
  planner = p
}

export function defaultTargets(h: HostConfig): ConnectTarget[] {
  return [{ id: h.jumpHostId ? 'jump' : 'lan', kind: h.jumpHostId ? 'jump' : 'lan', address: h.host, port: h.port || 22 }]
}

/** IPv6 地址加方括号，方便放进「地址:端口」 */
export function hostPort(address: string, port: number): string {
  return `${address.includes(':') ? `[${address}]` : address}:${port}`
}

export function fingerprintOf(key: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
}

function keyTypeOf(key: Buffer): string {
  try {
    const len = key.readUInt32BE(0)
    return key.subarray(4, 4 + len).toString('ascii')
  } catch {
    return 'unknown'
  }
}

function translateError(e: Error & { level?: string; code?: string }, host: HostConfig, t: ConnectTarget): Error {
  const msg = e.message || String(e)
  const where = hostPort(t.address, t.port)
  if (e.level === 'client-authentication' || /authentication methods failed/i.test(msg))
    return new SshError(`认证失败：${host.username}@${t.address}。请检查用户名、密钥或密码`)
  if (e.code === 'ECONNREFUSED') return retryable(`连接被拒绝：${where} 上没有运行 SSH 服务`)
  if (e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH') return retryable(`网络不可达：${t.address}`)
  if (e.code === 'ENOTFOUND') return retryable(`无法解析主机名：${t.address}`)
  if (e.code === 'ETIMEDOUT' || /Timed out while waiting for handshake/i.test(msg))
    return retryable(`连接超时：${where}（服务器可能没开机，或不在同一网络）`)
  if (/Cannot parse privateKey|Encrypted private OpenSSH key detected/i.test(msg))
    return new SshError('私钥无法解析：如果私钥有密码，请在密钥管理中重新导入并填写密码')
  return retryable(msg)
}

interface ConnectOverrides {
  password?: string
  /** 只用密码登录（部署公钥时） */
  forcePassword?: boolean
  /** 终端连接用更短的保活间隔，断网后更快发现并重连 */
  keepaliveInterval?: number
  keepaliveCountMax?: number
}

async function connectWithTarget(hostId: string, overrides: ConnectOverrides = {}): Promise<{ client: Client; target: ConnectTarget }> {
  const host = store.getHost(hostId)
  if (!host.host) throw new SshError('主机地址为空')
  const targets = planner ? await planner(hostId) : defaultTargets(host)
  let lastErr: unknown = null
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]
    const last = i === targets.length - 1
    try {
      const c = await connectTo(hostId, t, overrides, last ? 15000 : 8000)
      sshEvents.emit('connected', hostId, t, c)
      return { client: c, target: t }
    } catch (e) {
      lastErr = e
      const mismatch = e instanceof SshError && /主机指纹不匹配/.test(e.message)
      const canRetry = e instanceof SshError && e.retryable
      sshEvents.emit('connectFailed', hostId, t, mismatch, canRetry)
      if (!canRetry || last) break
    }
  }
  throw lastErr
}

/**
 * 建立一条新的 SSH 连接。有多条线路时按规划的顺序尝试：
 * 网络不通、超时、指纹不符就换下一条；认证失败这类换线路也没用的错误直接报出来。
 */
export async function connect(hostId: string, overrides: ConnectOverrides = {}): Promise<Client> {
  return (await connectWithTarget(hostId, overrides)).client
}

async function connectTo(hostId: string, t: ConnectTarget, overrides: ConnectOverrides, readyTimeout: number): Promise<Client> {
  const host = store.getHost(hostId)
  const cfg: ConnectConfig = {
    host: t.address,
    port: t.port,
    username: host.username,
    readyTimeout,
    keepaliveInterval: overrides.keepaliveInterval ?? 15000,
    keepaliveCountMax: overrides.keepaliveCountMax ?? 4
  }
  const password = overrides.password ?? host.password
  if (overrides.forcePassword || host.auth === 'password') {
    if (!password) throw new SshError('该主机使用密码登录，但还没有保存密码')
    cfg.password = password
    cfg.tryKeyboard = true
  } else {
    const key = store.getKey(host.keyId)
    if (!key) throw new SshError('该主机没有选择 SSH 密钥，请在主机设置里选择或生成一个')
    cfg.privateKey = key.privateKey
    if (key.passphrase) cfg.passphrase = key.passphrase
  }

  let mismatch: { expected: string; actual: string } | null = null
  cfg.hostVerifier = (key: Buffer) => {
    const fp = fingerprintOf(key)
    const current = store.getHost(hostId)
    if (!current.hostKeyFingerprint) {
      // 第一次连接：信任并记录（TOFU），记录会随配置同步到其他电脑
      store.setHostKey(hostId, fp, `${keyTypeOf(key)} ${key.toString('base64')}`)
      return true
    }
    if (current.hostKeyFingerprint === fp) {
      if (!current.hostKey) store.setHostKey(hostId, fp, `${keyTypeOf(key)} ${key.toString('base64')}`)
      return true
    }
    mismatch = { expected: current.hostKeyFingerprint, actual: fp }
    return false
  }

  if (t.kind === 'jump') {
    if (!host.jumpHostId) throw new SshError('没有设置跳板机')
    if (host.jumpHostId === hostId) throw new SshError('跳板机不能是自己')
    const jump = await getShared(host.jumpHostId)
    cfg.host = undefined
    cfg.sock = await new Promise<ClientChannel>((resolve, reject) =>
      jump.forwardOut('127.0.0.1', 0, host.host, host.port || 22, (err, stream) =>
        err ? reject(retryable(`跳板机无法连到 ${hostPort(host.host, host.port || 22)}：${err.message}`)) : resolve(stream)
      )
    )
  }

  return new Promise<Client>((resolve, reject) => {
    const client = new Client()
    let ready = false
    client.on('keyboard-interactive', (_name, _instr, _lang, prompts, finish) => {
      finish(prompts.map(() => password ?? ''))
    })
    client.on('ready', () => {
      ready = true
      resolve(client)
    })
    client.on('error', (e) => {
      if (ready) return
      if (mismatch) {
        if (t.kind === 'lan') sshEvents.emit('hostKeyMismatch', hostId, t.address)
        reject(
          retryable(
            `主机指纹不匹配！${hostPort(t.address, t.port)} 上记录的是 ${mismatch.expected}，现在是 ${mismatch.actual}。` +
              '可能连到了别的机器（IP 被重新分配），或者服务器重装了系统。确认无误后可在主机设置里「重置指纹」。'
          )
        )
      } else reject(translateError(e, host, t))
    })
    client.connect(cfg)
  })
}

// ---------- 共享连接池 ----------
const pool = new Map<string, Promise<Client>>()
const sharedTargets = new Map<string, ConnectTarget>()

/** 返回主机当前已建立的活跃共享 SSH 连接目标（供路由探测和同步复用，避免反复对 22 端口发起未认证探测） */
export function activeSharedTarget(hostId: string): ConnectTarget | null {
  return sharedTargets.get(hostId) ?? null
}

export function getShared(hostId: string): Promise<Client> {
  let p = pool.get(hostId)
  if (p) return p
  p = connectWithTarget(hostId).then(({ client: c, target }) => {
    sharedTargets.set(hostId, target)
    const drop = (): void => {
      if (pool.get(hostId) === p) {
        pool.delete(hostId)
        sharedTargets.delete(hostId)
      }
    }
    c.on('close', drop)
    c.on('end', drop)
    c.on('error', drop)
    return c
  })
  p.catch(() => {
    if (pool.get(hostId) === p) {
      pool.delete(hostId)
      sharedTargets.delete(hostId)
    }
  })
  pool.set(hostId, p)
  return p
}

export function dropShared(hostId: string): void {
  const p = pool.get(hostId)
  pool.delete(hostId)
  sharedTargets.delete(hostId)
  p?.then((c) => c.end()).catch(() => {})
}

export function dropAll(): void {
  for (const id of [...pool.keys()]) dropShared(id)
  for (const t of terms.values()) t.client.end()
}

function isDeadConnection(err: Error): boolean {
  return /Not connected|No response from server|ECONNRESET|socket|Channel open failure/i.test(err.message)
}

async function withShared<T>(hostId: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = await getShared(hostId)
  try {
    return await fn(c)
  } catch (e) {
    if (e instanceof Error && isDeadConnection(e)) {
      dropShared(hostId)
      return fn(await getShared(hostId))
    }
    throw e
  }
}

export interface ExecOptions {
  stdin?: string
  timeoutMs?: number
  maxBytes?: number
  env?: Record<string, string>
}

export function execOn(c: Client, command: string, opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const ms = opts.timeoutMs ?? 30000
    let stream: ClientChannel | null = null
    let settled = false
    // 计时从发起请求开始：连接半死不活时，打开 channel 的请求可能永远没有回应
    const timer = setTimeout(() => {
      settled = true
      if (stream) {
        stream.close()
        reject(new SshError(`命令执行超时（${Math.round(ms / 1000)}s）：${command.slice(0, 80)}`))
      } else reject(new SshError('No response from server：服务器没有响应，连接可能已断开'))
    }, ms)
    c.exec(command, opts.env ? { env: opts.env } : {}, (err, ch) => {
      if (settled) {
        ch?.close()
        return
      }
      if (err) {
        clearTimeout(timer)
        return reject(err)
      }
      stream = ch
      const out: Buffer[] = []
      const errOut: Buffer[] = []
      let size = 0
      const max = opts.maxBytes ?? 20 * 1024 * 1024
      ch.on('data', (d: Buffer) => {
        size += d.length
        if (size <= max) out.push(d)
      })
      ch.stderr.on('data', (d: Buffer) => errOut.push(d))
      ch.on('close', (code: number | null) => {
        clearTimeout(timer)
        if (settled) return
        settled = true
        resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errOut).toString('utf8') })
      })
      if (opts.stdin !== undefined) ch.end(opts.stdin)
    })
  })
}

/** 在共享连接上执行一条命令 */
export function exec(hostId: string, command: string, opts: ExecOptions = {}): Promise<ExecResult> {
  return withShared(hostId, (c) => execOn(c, command, opts))
}

/** 通过 `sh -s` 执行脚本，不依赖远端登录 shell 的语法（兼容 fish/zsh） */
export function execScript(hostId: string, script: string, opts: Omit<ExecOptions, 'stdin'> = {}): Promise<ExecResult> {
  return exec(hostId, 'sh -s', { ...opts, stdin: script })
}

export async function forwardOut(hostId: string, remoteHost: string, remotePort: number): Promise<ClientChannel> {
  const r = await withShared(
    hostId,
    (c) =>
      new Promise<ClientChannel | Error>((resolve, reject) =>
        c.forwardOut('127.0.0.1', 0, remoteHost, remotePort, (err, s) => {
          if (!err) resolve(s)
          // 服务器明确答复「连不上那个端口」（带数字原因）：SSH 连接本身是好的，不能断开重连。
          // 网页程序退出后，浏览器里的页面会一直重试，每次都会走到这里
          else if (typeof (err as Error & { reason?: unknown }).reason === 'number') resolve(err)
          else reject(err)
        })
      )
  )
  if (r instanceof Error) throw r
  return r
}

/** POSIX shell 单引号转义 */
export function q(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

// ---------- 终端 ----------
interface Term {
  id: string
  hostId: string
  client: Client
  stream?: ClientChannel
  sender: WebContents
  persistent: boolean
  /** 发给界面、还没处理完的字节数 */
  unacked: number
  paused: boolean
  /** 界面重新加载过，不会再有人确认这个终端的输出 */
  orphaned: boolean
}

/**
 * 终端流量控制：界面处理不过来时先不读，SSH 窗口用完后服务器上的程序会自己等一等，不会丢输出。
 * 上限要小（Ctrl+C 之后还要把积压的显示完），也要大到不影响速度。
 */
const FLOW_HIGH = 2 * 1024 * 1024
const FLOW_LOW = 512 * 1024

const terms = new Map<string, Term>()
const watched = new WeakSet<WebContents>()

/** 界面重新加载后，之前的终端不会再有人确认输出：放开限制，别让里面的程序卡在写输出上 */
function watchReload(wc: WebContents): void {
  if (watched.has(wc)) return
  watched.add(wc)
  wc.on('did-navigate', () => {
    for (const t of terms.values()) {
      if (t.sender !== wc) continue
      t.orphaned = true
      resumeOutput(t)
    }
  })
}
let termSeq = 0

export interface OpenTerminalExtra {
  /** tmux 持久会话：断线时由界面自动重连 */
  persistent?: boolean
}

/**
 * 打开一个终端会话（每个终端一条独立的 SSH 连接）。
 * 结束时发送 term:exit(id, reason, lost, code)：lost=true 表示连接断开，false 表示远端程序退出（code 为退出码）。
 */
export async function openTerminal(sender: WebContents, opts: TermOpenOptions, extra: OpenTerminalExtra = {}): Promise<string> {
  const id = `t${++termSeq}`
  const persistent = !!extra.persistent
  const client = await connect(opts.hostId, persistent ? { keepaliveInterval: 8000, keepaliveCountMax: 3 } : {})
  const term: Term = { id, hostId: opts.hostId, client, sender, persistent, unacked: 0, paused: false, orphaned: false }
  terms.set(id, term)
  watchReload(sender)

  let gotExit = false
  let exitCode: number | null = null
  let finished = false
  const finish = (reason: string, lost: boolean): void => {
    if (finished) return
    finished = true
    // 用户主动关闭的终端已经从表里删掉了，不需要通知界面
    if (terms.delete(id)) safeSend(sender, 'term:exit', id, reason, lost, lost ? null : exitCode)
    client.end()
  }

  const pty = { term: 'xterm-256color', cols: opts.cols, rows: opts.rows }
  const onStream = (err: Error | undefined, stream: ClientChannel): void => {
    if (err) return finish(`打开会话失败：${err.message}`, false)
    term.stream = stream
    const onData = (d: Buffer): void => {
      safeSend(sender, 'term:data', id, d)
      term.unacked += d.length
      if (!term.paused && !term.orphaned && term.unacked > FLOW_HIGH) {
        term.paused = true
        stream.pause()
        stream.stderr.pause()
      }
    }
    stream.on('data', onData)
    stream.stderr.on('data', onData)
    // 远端程序退出时服务器会先发 exit-status；连接断开时没有这一步
    stream.on('exit', (code: number | null) => {
      gotExit = true
      exitCode = typeof code === 'number' ? code : null
    })
    stream.on('close', () => finish(gotExit ? '' : '连接已断开', !gotExit))
    if (!opts.command) {
      if (opts.cwd) stream.write(`cd -- ${q(opts.cwd)} && clear\r`)
      if (opts.input) stream.write(opts.input.endsWith('\n') || opts.input.endsWith('\r') ? opts.input : opts.input + '\r')
    }
  }
  client.on('error', (e) => finish(`连接错误：${e.message}`, true))
  client.on('close', () => finish('连接已断开', !gotExit))
  const env = markEnv(opts.hostId)
  if (opts.command) client.exec(opts.command, { pty, env }, onStream)
  else client.shell(pty, { env }, onStream)
  return id
}

/** 电脑从睡眠中恢复后，旧的 TCP 连接多半已经失效：主动断开持久终端，让界面立即重连 */
export function dropPersistentTerminals(): void {
  for (const t of terms.values()) if (t.persistent) t.client.end()
}

export function writeTerminal(id: string, data: string): void {
  terms.get(id)?.stream?.write(data)
}

/** 界面处理完了 bytes 字节的输出 */
export function ackTerminal(id: string, bytes: number): void {
  const t = terms.get(id)
  if (!t || !(bytes > 0)) return
  t.unacked = Math.max(0, t.unacked - bytes)
  if (t.unacked < FLOW_LOW) resumeOutput(t)
}

function resumeOutput(t: Term): void {
  if (!t.paused) return
  t.paused = false
  t.stream?.resume()
  t.stream?.stderr.resume()
}

export function resizeTerminal(id: string, cols: number, rows: number): void {
  terms.get(id)?.stream?.setWindow(rows, cols, 0, 0)
}

export function closeTerminal(id: string): void {
  const t = terms.get(id)
  if (!t) return
  terms.delete(id)
  t.stream?.close()
  t.client.end()
}

export function safeSend(wc: WebContents, channel: string, ...args: unknown[]): void {
  if (!wc.isDestroyed()) wc.send(channel, ...args)
}

/** 用密码登录一次，把公钥追加到 authorized_keys */
export async function deployPublicKey(hostId: string, publicKey: string, password: string): Promise<void> {
  const line = publicKey.trim()
  if (!/^(ssh-|ecdsa-|sk-)[\w@.-]+ [A-Za-z0-9+/=]+( .*)?$/.test(line)) throw new SshError('公钥格式不正确')
  const c = await connect(hostId, { password, forcePassword: true })
  try {
    const script = `set -e
umask 077
mkdir -p "$HOME/.ssh"
touch "$HOME/.ssh/authorized_keys"
chmod 700 "$HOME/.ssh"
chmod 600 "$HOME/.ssh/authorized_keys"
grep -qxF ${q(line)} "$HOME/.ssh/authorized_keys" || echo ${q(line)} >> "$HOME/.ssh/authorized_keys"
echo deployed
`
    const r = await execOn(c, 'sh -s', { stdin: script, timeoutMs: 15000 })
    if (!r.stdout.includes('deployed')) throw new SshError(`写入 authorized_keys 失败：${r.stderr || r.stdout}`)
  } finally {
    c.end()
  }
}
