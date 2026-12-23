// 电脑之间直接同步配置：不需要网盘，也不需要同步密码。
// 每台「让其他电脑控制」的电脑上有一个同步信箱 ~/.labremote/sync.lrs，里面是用设备组密钥加密的整份配置。
// 其他电脑通过 SSH（SFTP）读写这个文件：信箱里的更新就拉下来，本机的更新就写进去。
// 被控电脑自己的 LabRemote 定时读本机的信箱，别的电脑写进来的修改它很快就能看到；
// 它没开着时，信箱照样能被其他电脑读写，起到中转的作用。和同步目录一样，两边的修改逐项合并（见 merge.ts）。
import { promises as fs } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { powerMonitor } from 'electron'
import type { Client, SFTPWrapper } from 'ssh2'
import type { HostConfig } from '../shared/types'
import { store, normalizeConfig, type FullConfig } from './store'
import { activeSharedTarget, getShared, sshEvents } from './ssh'
import { sshProbe } from './tcp'
import { activeRoute, candidates } from './routes'
import { ensureMeshSyncServer, setMeshSyncHandlers, syncMeshPeers } from './mesh-sync'
import { conflictMessage } from './sync'

export const MAILBOX_DIR = '.labremote'
export const MAILBOX_FILE = 'sync.lrs'
/** SFTP 的相对路径从登录用户的主目录算起（Linux / macOS / Windows 都是） */
const REMOTE_PATH = `${MAILBOX_DIR}/${MAILBOX_FILE}`
/** 定时和其他电脑核对的间隔 */
const PEER_INTERVAL_MS = 60_000
/** 本机信箱的检查间隔：别的电脑写进来后，最多这么久本机就能看到 */
const LOCAL_INTERVAL_MS = 10_000
/** 同一台电脑两次同步至少间隔多久（连接事件可能很频繁） */
const PEER_MIN_GAP_MS = 20_000

export const peerEvents = new EventEmitter()

interface Mailbox {
  app: 'lab-remote'
  format: 2
  kind: 'mailbox'
  /** 明文保存，不解密就能比较新旧；同时作为附加认证数据，改了就解不开 */
  updatedAt: number
  device: string
  deviceId?: string
  iv: string
  tag: string
  data: string
}

/** foreign：那台电脑的信箱属于别的设备组（它重新加入过别的组），不和它同步 */
type Result = 'pulled' | 'pushed' | 'same' | 'skip' | 'foreign'

function homeDir(): string {
  return process.env.LABREMOTE_HOME || homedir()
}

export function localMailboxPath(): string {
  return join(homeDir(), MAILBOX_DIR, MAILBOX_FILE)
}

function boxKey(groupKey: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(groupKey, 'base64'), Buffer.from('labremote-mailbox'), Buffer.from('v1'), 32))
}

export function sealMailbox(cfg: FullConfig): string {
  if (!cfg.groupKey) throw new Error('还没有设备组密钥')
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', boxKey(cfg.groupKey), iv)
  c.setAAD(Buffer.from(String(cfg.updatedAt)))
  const data = Buffer.concat([c.update(JSON.stringify(cfg), 'utf8'), c.final()])
  const box: Mailbox = {
    app: 'lab-remote',
    format: 2,
    kind: 'mailbox',
    updatedAt: cfg.updatedAt,
    device: hostname(),
    deviceId: store.getSettings().deviceId,
    iv: iv.toString('base64'),
    tag: c.getAuthTag().toString('base64'),
    data: data.toString('base64')
  }
  return JSON.stringify(box)
}

export function parseMailbox(text: string | null): Mailbox | null {
  if (!text) return null
  try {
    const b = JSON.parse(text) as Mailbox
    return b?.app === 'lab-remote' && b.kind === 'mailbox' && typeof b.updatedAt === 'number' ? b : null
  } catch {
    return null
  }
}

/** 解开信箱；不是同一组设备的（密钥不同）或者文件损坏时抛错 */
export function openMailbox(box: Mailbox, groupKey: string): FullConfig {
  const d = createDecipheriv('aes-256-gcm', boxKey(groupKey), Buffer.from(box.iv, 'base64'))
  d.setAAD(Buffer.from(String(box.updatedAt)))
  d.setAuthTag(Buffer.from(box.tag, 'base64'))
  let json: string
  try {
    json = Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8')
  } catch {
    throw new Error('解不开：不是同一组设备的同步信箱，或者文件损坏')
  }
  return normalizeConfig({ ...(JSON.parse(json) as FullConfig), updatedAt: box.updatedAt }, { id: box.deviceId ?? box.device, name: box.device })
}

/**
 * 记下同步结果给界面看。notify：拉到了其他电脑的更新，提示一下。
 * 结果没变时最多 5 分钟写一次设置文件（每分钟都会同步一次）
 */
function report(message: string, notify = true): void {
  const st = store.getSettings()
  if (notify || st.peerSyncMessage !== message || Date.now() - (st.peerSyncAt ?? 0) > 5 * 60_000) {
    store.updateSettings({ peerSyncAt: Date.now(), peerSyncMessage: message })
  }
  if (notify) peerEvents.emit('status', message)
}

// ---------- 本机的信箱 ----------
let localBusy = false
/** 上次核对时本机信箱的修改时间和本机配置的版本：都没变就不用再读文件 */
let localSeen = { mtimeMs: -1, updatedAt: -1 }

async function writeLocal(text: string): Promise<void> {
  const path = localMailboxPath()
  await fs.mkdir(join(path, '..'), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp-${process.pid}`
  await fs.writeFile(tmp, text, { mode: 0o600 })
  await fs.rename(tmp, path)
}

/**
 * 本机开启了被控制时：读本机信箱，别的电脑写进来的较新配置就用它；本机的配置较新就写进信箱，
 * 让其他电脑来取。没开启被控制的电脑（例如只用来控制别人的 Mac）别人连不进来，不需要信箱。
 */
export async function syncLocal(): Promise<Result> {
  const cfg = store.getFull()
  if (!cfg.groupKey || !store.getSettings().shareDevice || localBusy) return 'skip'
  localBusy = true
  try {
    const path = localMailboxPath()
    const st = await fs.stat(path).catch(() => null)
    if (st && st.mtimeMs === localSeen.mtimeMs && cfg.updatedAt === localSeen.updatedAt) return 'same'
    const box = parseMailbox(st ? await fs.readFile(path, 'utf8').catch(() => null) : null)
    // 没有信箱、解不开（不是这一组的旧信箱，或者写坏了）：用本机的配置写一份
    let merged = { changed: false, push: true, conflicts: 0 }
    if (box) {
      try {
        const theirs = openMailbox(box, cfg.groupKey)
        // 版本时间一样也要比内容：几台电脑的时钟不准时，不同的内容可能碰巧是同一个时间
        merged = store.applyRemote(theirs)
      } catch (e) {
        console.warn('本机同步信箱：', (e as Error).message)
      }
    }
    const now = store.getFull()
    if (merged.push) {
      await writeLocal(sealMailbox(now))
      const after = await fs.stat(path).catch(() => null)
      localSeen = { mtimeMs: after?.mtimeMs ?? -1, updatedAt: now.updatedAt }
    } else localSeen = { mtimeMs: st?.mtimeMs ?? -1, updatedAt: now.updatedAt }
    if (merged.changed || merged.conflicts) {
      report(merged.conflicts ? conflictMessage(box!.device, merged.conflicts) : `已收到「${box!.device}」的配置更新`)
      return 'pulled'
    }
    return merged.push ? 'pushed' : 'same'
  } finally {
    localBusy = false
  }
}

// ---------- 其他电脑的信箱 ----------
/** 我的设备里的其他个人电脑（它们开启了被控制，有信箱）；严格排除公用共享主机，绝不向公用机同步个人配置与私钥 */
export function peers(): HostConfig[] {
  const cfg = store.getFull()
  const me = store.getSettings().deviceId
  const removed = new Set(cfg.removedDevices ?? [])
  return cfg.hosts.filter(
    (h) =>
      h.deviceId &&
      h.deviceId !== me &&
      !h.isSharedHost &&
      !h.sharedGroupId &&
      !removed.has(h.deviceId) &&
      h.auth === 'key' &&
      !!h.keyId
  )
}

/** 优先复用已有活跃连接或最近检测结论，避免每分钟对 22 端口制造未认证 TCP 断开触发 sshd 限流 */
async function reachable(h: HostConfig): Promise<boolean> {
  if (activeSharedTarget(h.id) || activeRoute(h.id)) return true
  const list = candidates(h).filter((s) => s.kind !== 'jump')
  const r = await Promise.all(list.map((s) => sshProbe(s.address, s.port, 2000)))
  return r.some((x) => x !== null)
}

function sftpOf(c: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => c.sftp((e, s) => (e ? reject(e) : resolve(s))))
}

function readRemote(s: SFTPWrapper): Promise<string | null> {
  return new Promise((resolve) => s.readFile(REMOTE_PATH, (e: Error | null | undefined, buf: Buffer) => resolve(e ? null : buf.toString('utf8'))))
}

async function writeRemote(s: SFTPWrapper, text: string): Promise<void> {
  // 目录已存在时 mkdir 会报错，不用管
  await new Promise<void>((resolve) => s.mkdir(MAILBOX_DIR, { mode: 0o700 }, () => resolve()))
  const tmp = `${REMOTE_PATH}.tmp-${randomBytes(4).toString('hex')}`
  await new Promise<void>((resolve, reject) => s.writeFile(tmp, text, { mode: 0o600 }, (e) => (e ? reject(e) : resolve())))
  try {
    // OpenSSH 的扩展：直接覆盖目标文件
    await new Promise<void>((resolve, reject) => s.ext_openssh_rename(tmp, REMOTE_PATH, (e) => (e ? reject(e) : resolve())))
  } catch {
    // 不支持这个扩展：先删旧文件再改名
    await new Promise<void>((resolve) => s.unlink(REMOTE_PATH, () => resolve()))
    await new Promise<void>((resolve, reject) =>
      s.rename(tmp, REMOTE_PATH, (e) => {
        if (!e) return resolve()
        s.unlink(tmp, () => reject(e))
      })
    )
  }
}

const lastPeerSync = new Map<string, number>()
const peerBusy = new Set<string>()

/** 和一台电脑的信箱核对：把两边的修改合并，它缺的就写过去 */
export async function syncPeer(h: HostConfig, client?: Client): Promise<Result> {
  const groupKey = store.getFull().groupKey
  if (!groupKey || peerBusy.has(h.id)) return 'skip'
  peerBusy.add(h.id)
  lastPeerSync.set(h.id, Date.now())
  let s: SFTPWrapper | null = null
  try {
    s = await sftpOf(client ?? (await getShared(h.id)))
    const box = parseMailbox(await readRemote(s))
    let merged = { changed: false, push: true, conflicts: 0 }
    if (box) {
      let theirs: FullConfig
      try {
        theirs = openMailbox(box, groupKey)
      } catch (e) {
        // 那台电脑的信箱不是这一组的：不去覆盖它，它自己的 LabRemote 会处理
        console.warn(`「${h.name}」的同步信箱：`, (e as Error).message)
        return 'foreign'
      }
      merged = store.applyRemote(theirs)
    }
    if (merged.push) await writeRemote(s, sealMailbox(store.getFull()))
    if (merged.changed || merged.conflicts) {
      report(merged.conflicts ? conflictMessage(h.name, merged.conflicts) : `已从「${h.name}」同步了配置更新`)
      return 'pulled'
    }
    return merged.push ? 'pushed' : 'same'
  } finally {
    s?.end()
    peerBusy.delete(h.id)
  }
}

let running: Promise<string> | null = null

/** 和本机信箱、所有能连上的其他电脑核对一遍，返回给界面看的一句话。正在同步时等这一次的结果 */
export function syncAll(): Promise<string> {
  if (!running) {
    running = doSyncAll().finally(() => {
      running = null
    })
  }
  return running
}

async function doSyncAll(): Promise<string> {
  if (!store.getFull().groupKey) return '还没有加入我的设备'
  await syncLocal().catch((e) => console.warn('本机同步信箱：', (e as Error).message))
  let reached = 0
  let pulled = 0
  let pushed = 0
  let foreign = 0
  let lastErr = ''

  // 先尝试 EasyTier 内网直连加密同步（即使 Mac 等控制端未开 SSH，也能直接和新电脑互通配置）
  const meshRes = await syncMeshPeers().catch(() => ({ reached: 0, pulled: 0, pushed: 0, foreign: 0, foreignPeers: [] as string[] }))
  reached += meshRes.reached
  pulled += meshRes.pulled
  pushed += meshRes.pushed
  foreign += meshRes.foreign

  const list = peers()
  // 一台一台来：前面拉到的更新，后面的电脑就能直接收到
  for (const h of list) {
    if (!(await reachable(h))) continue
    try {
      const r = await syncPeer(h)
      reached++
      if (r === 'pulled') pulled++
      if (r === 'pushed') pushed++
      if (r === 'foreign') foreign++
    } catch (e) {
      lastErr = `「${h.name}」：${(e as Error).message}`
      console.warn('电脑之间同步失败', lastErr)
    }
  }
  const message =
    !list.length && !reached && !foreign
      ? '我的设备里还没有其他可同步的电脑'
      : foreign && !pulled && !pushed && !reached
        ? meshRes.foreignPeers.length
          ? `发现跨网节点（${meshRes.foreignPeers.join('、')}）但设备组口令或密钥不一致（403），请在对端重新输入同一口令并应用配置`
          : `有 ${foreign} 台电脑的同步信箱属于别的设备组（它可能重新加入过），没有和它同步`
        : !reached
          ? lastErr
            ? `同步失败 ${lastErr}`
            : '现在连不上我的其他电脑，连上后会自动同步'
          : pulled
            ? '已同步其他电脑的更新'
            : pushed
              ? `已把配置更新发到 ${pushed} 台电脑`
              : foreign
                ? `有 ${foreign} 台电脑的设备组密钥不一致，没有和它同步`
                : `已是最新（${reached} 台电脑）`
  report(message, false)
  return message
}

let timer: ReturnType<typeof setTimeout> | null = null

function schedule(ms: number): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    void syncAll().catch((e) => console.warn('电脑之间同步：', (e as Error).message))
  }, ms)
}

let onPulledAutoShare: (() => Promise<void>) | null = null

export function setOnPulledAutoShare(fn: () => Promise<void>): void {
  onPulledAutoShare = fn
}

export function initPeerSync(): void {
  setMeshSyncHandlers({
    onPulled: (dev, conflicts) => report(conflicts ? conflictMessage(dev, conflicts) : `已通过 EasyTier 收到「${dev}」的配置更新`)
  })
  void ensureMeshSyncServer().catch(() => {})
  // 本机改了配置：尽快写进本机信箱、发给其他电脑；拉到别人的更新后，也转给还没拿到的电脑
  store.on('config-changed', (reason: string) => {
    void ensureMeshSyncServer().catch(() => {})
    if (reason === 'sync-pull' && store.getSettings().pendingAutoShare && store.getFull().keys.length > 0 && onPulledAutoShare) {
      store.updateSettings({ pendingAutoShare: false })
      void onPulledAutoShare().catch((e) => console.warn('拉取配置后自动开启被控失败：', e))
    }
    if (reason !== 'join-passphrase') {
      schedule(reason === 'sync-pull' ? 3000 : 1500)
    }
  })
  // 别的功能（终端、文件、检测）刚连上我的某台电脑：顺便核对一下它的信箱
  sshEvents.on('connected', (hostId: string, _t: unknown, client?: Client) => {
    if (!client) return
    const h = store.getFull().hosts.find((x) => x.id === hostId)
    if (!h?.deviceId || !peers().some((p) => p.id === hostId)) return
    if (Date.now() - (lastPeerSync.get(hostId) ?? 0) < PEER_MIN_GAP_MS) return
    void syncPeer(h, client).catch(() => {})
  })
  setTimeout(() => schedule(0), 4000)
  setInterval(() => schedule(0), PEER_INTERVAL_MS)
  setInterval(() => void syncLocal().catch(() => {}), LOCAL_INTERVAL_MS)
  powerMonitor.on('resume', () => {
    void ensureMeshSyncServer().catch(() => {})
    schedule(8000)
  })
}
