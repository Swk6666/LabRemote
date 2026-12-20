// 配置同步：加密后的配置包可以放在任意同步盘目录（坚果云/OneDrive/iCloud/Syncthing…），
// 也可以导出成文件或一段「配置码」文本，在新电脑上导入即可直接使用。
import { promises as fs, existsSync } from 'node:fs'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { store, normalizeConfig, type FullConfig } from './store'
import { bundleToText, decryptBundle, encryptBundle, textToBundle, type SyncBundle } from './crypto'
import type { DeviceInvite, SyncSource } from '../shared/types'

export const SYNC_FILE = 'LabRemote.sync'
export const syncEvents = new EventEmitter()

let pushTimer: NodeJS.Timeout | null = null
let pollTimer: NodeJS.Timeout | null = null
let busy = false

function setStatus(message: string): void {
  store.updateSettings({ lastSyncAt: Date.now(), lastSyncMessage: message })
  syncEvents.emit('status', message)
}

async function makeBundle(password: string): Promise<SyncBundle> {
  const cfg = store.getFull()
  return encryptBundle(JSON.stringify(cfg), password, cfg.updatedAt)
}

async function openBundle(bundle: SyncBundle, password: string): Promise<FullConfig> {
  const json = await decryptBundle(bundle, password)
  const cfg = normalizeConfig(JSON.parse(json))
  cfg.updatedAt = bundle.updatedAt || cfg.updatedAt
  return cfg
}

export async function exportToFile(path: string, password: string): Promise<void> {
  await fs.writeFile(path, JSON.stringify(await makeBundle(password), null, 2), { mode: 0o600 })
}

export async function exportToText(password: string): Promise<string> {
  return bundleToText(await makeBundle(password))
}

async function readBundle(source: SyncSource): Promise<SyncBundle> {
  if (source.kind === 'text') return textToBundle(source.text)
  const path = source.kind === 'dir' ? join(source.dir, SYNC_FILE) : source.path
  if (!existsSync(path)) throw new Error(`找不到配置文件：${path}`)
  const text = await fs.readFile(path, 'utf8')
  return text.trim().startsWith('LABREMOTE1:') ? textToBundle(text) : JSON.parse(text)
}

/** 导入配置并替换本地配置；如果来源是同步目录，会同时开启自动同步 */
export async function importFrom(source: SyncSource, password: string, remember: boolean): Promise<{ hosts: number }> {
  const bundle = await readBundle(source)
  const cfg = await openBundle(bundle, password)
  await store.replaceConfig(cfg, source.kind === 'dir' ? 'sync-pull' : 'import')
  if (source.kind === 'dir') {
    store.updateSettings({ syncDir: source.dir, syncedUpdatedAt: cfg.updatedAt, autoSync: true })
    if (remember) store.setSyncPassword(password)
    startAutoSync()
    setStatus(`已从同步目录导入（来自 ${bundle.device}）`)
  } else if (remember) {
    store.setSyncPassword(password)
  }
  return { hosts: cfg.hosts.length }
}

// ---------- 添加电脑：邀请码 + 配对码 ----------
/** 配对码的字符：去掉了容易看错的 0/O、1/I/L */
const PIN_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

/** 8 位配对码（约 40 位随机数：邀请码就算被别人拿到，也猜不出配对码） */
export function newPin(): string {
  let s = ''
  while (s.length < 8) {
    for (const b of randomBytes(16)) {
      // 256 不是 31 的倍数：丢掉 248 以上的值，每个字符的概率才一样
      if (b < 248 && s.length < 8) s += PIN_ALPHABET[b % PIN_ALPHABET.length]
    }
  }
  return s
}

/** 配对码不区分大小写，可以带空格、横线 */
export function normalizePin(s: string): string {
  return s.toUpperCase().replace(/[\s-]/g, '')
}

/** 「添加电脑」：把整份配置（含设备组密钥）用随机配对码加密成邀请码 */
export async function createInvite(): Promise<DeviceInvite> {
  store.ensureGroupKey()
  const pin = newPin()
  return { code: await exportToText(pin), pin }
}

export interface JoinResult {
  hosts: number
  /** 本机原有、合并后保留下来的主机数 */
  kept: number
  /** 本机已经是这一组设备里最新的配置，什么都没变 */
  upToDate: boolean
}

/**
 * 加入另一组设备时怎么合并：同一组（设备组密钥相同）就和同步一样，较新的为准；
 * 不同组时以邀请里的配置为主，本机原有的主机、密钥、命令片段都保留，不会丢
 */
export function mergeForJoin(local: FullConfig, incoming: FullConfig): { cfg: FullConfig; kept: number; upToDate: boolean } {
  if (local.groupKey && local.groupKey === incoming.groupKey) {
    return incoming.updatedAt > local.updatedAt ? { cfg: incoming, kept: 0, upToDate: false } : { cfg: local, kept: 0, upToDate: true }
  }
  const removed = new Set([...(incoming.removedDevices ?? []), ...(local.removedDevices ?? [])])
  const sig = (h: { username: string; host: string; port: number }): string => `${h.username}@${h.host.trim().toLowerCase()}:${h.port || 22}`
  const ids = new Set(incoming.hosts.map((h) => h.id))
  const devices = new Set(incoming.hosts.map((h) => h.deviceId).filter(Boolean))
  const sigs = new Set(incoming.hosts.map(sig))
  // 同一台电脑（同一个设备 ID、或者同样的地址和用户名）只留邀请里的那份
  const extraHosts = local.hosts.filter((h) => !ids.has(h.id) && !sigs.has(sig(h)) && !(h.deviceId && (devices.has(h.deviceId) || removed.has(h.deviceId))))
  const keyIds = new Set(incoming.keys.map((k) => k.id))
  const extraKeys = local.keys.filter((k) => !keyIds.has(k.id))
  const snippetIds = new Set(incoming.globalSnippets.map((s) => s.id))
  const extraSnippets = local.globalSnippets.filter((s) => !snippetIds.has(s.id))
  const added = extraHosts.length + extraKeys.length + extraSnippets.length > 0
  return {
    cfg: {
      ...incoming,
      hosts: [...incoming.hosts, ...extraHosts],
      keys: [...incoming.keys, ...extraKeys],
      globalSnippets: [...incoming.globalSnippets, ...extraSnippets],
      removedDevices: removed.size ? [...removed].slice(0, 50) : undefined,
      groupKey: incoming.groupKey ?? local.groupKey,
      // 合并进了本机的东西：作为最新版本发给其他电脑。原样接收时保留原来的版本时间，邀请发出后那台电脑又改过的话以它为准
      updatedAt: added ? Math.max(Date.now(), incoming.updatedAt + 1, local.updatedAt + 1) : incoming.updatedAt
    },
    kept: extraHosts.length,
    upToDate: false
  }
}

/** 新电脑粘贴邀请码加入我的设备（以前导出的配置码也行：第二个参数填当时的导出密码） */
export async function joinWithCode(text: string, secret: string): Promise<JoinResult> {
  const bundle = textToBundle(text)
  const tries = [...new Set([secret, normalizePin(secret)].filter(Boolean))]
  let incoming: FullConfig | null = null
  for (const t of tries) {
    try {
      incoming = await openBundle(bundle, t)
      break
    } catch {
      // 换下一种写法再试
    }
  }
  if (!incoming) throw new Error('配对码不对（以前的配置码要填导出时设的密码），或者邀请码没有复制完整')
  const r = mergeForJoin(store.getFull(), incoming)
  if (!r.upToDate) await store.replaceConfig(r.cfg, 'sync-pull')
  return { hosts: store.getFull().hosts.length, kept: r.kept, upToDate: r.upToDate }
}

/** 与同步目录对比，较新的一方覆盖较旧的一方 */
export async function syncNow(): Promise<string> {
  const settings = store.getSettings()
  const dir = settings.syncDir
  const password = store.getSyncPassword()
  if (!dir) throw new Error('还没有设置同步目录')
  if (!password) throw new Error('还没有设置同步密码')
  if (!existsSync(dir)) throw new Error(`同步目录不存在：${dir}`)
  if (busy) return '同步进行中'
  busy = true
  try {
    const file = join(dir, SYNC_FILE)
    const local = store.getFull()
    let remote: SyncBundle | null = null
    if (existsSync(file)) {
      try {
        remote = JSON.parse(await fs.readFile(file, 'utf8'))
      } catch {
        remote = null
      }
    }
    if (remote && remote.updatedAt > local.updatedAt) {
      const cfg = await openBundle(remote, password)
      await store.replaceConfig(cfg, 'sync-pull')
      store.updateSettings({ syncedUpdatedAt: cfg.updatedAt })
      const msg = `已从同步目录拉取更新（来自 ${remote.device}）`
      setStatus(msg)
      return msg
    }
    if (!remote || local.updatedAt > remote.updatedAt) {
      if (remote && store.syncedUpdatedAt && remote.updatedAt !== store.syncedUpdatedAt && remote.updatedAt > store.syncedUpdatedAt) {
        // 两边都改过：以本机较新的为准，但把远端旧版本留个备份
        await fs.copyFile(file, join(dir, `LabRemote.conflict-${remote.device}-${remote.updatedAt}.sync`)).catch(() => {})
      }
      const bundle = await makeBundle(password)
      const tmp = file + '.tmp'
      await fs.writeFile(tmp, JSON.stringify(bundle, null, 2))
      await fs.rename(tmp, file)
      store.updateSettings({ syncedUpdatedAt: local.updatedAt })
      const msg = '已推送本机配置到同步目录'
      setStatus(msg)
      return msg
    }
    store.updateSettings({ syncedUpdatedAt: local.updatedAt })
    return '已是最新'
  } catch (e) {
    setStatus(`同步失败：${(e as Error).message}`)
    throw e
  } finally {
    busy = false
  }
}

export async function inspectDir(dir: string): Promise<{ exists: boolean; device?: string; updatedAt?: number }> {
  const file = join(dir, SYNC_FILE)
  if (!existsSync(file)) return { exists: false }
  try {
    const b = JSON.parse(await fs.readFile(file, 'utf8')) as SyncBundle
    return { exists: true, device: b.device, updatedAt: b.updatedAt }
  } catch {
    return { exists: true }
  }
}

/** 设置同步目录和密码，然后立即同步（目录里已有配置时会先校验密码） */
export async function setupSync(dir: string, password: string): Promise<string> {
  if (!password || password.length < 6) throw new Error('同步密码至少 6 位')
  if (!existsSync(dir)) throw new Error(`目录不存在：${dir}`)
  const file = join(dir, SYNC_FILE)
  if (existsSync(file)) {
    const b = JSON.parse(await fs.readFile(file, 'utf8')) as SyncBundle
    await decryptBundle(b, password) // 密码不对会抛错，设置不会生效
  }
  store.updateSettings({ syncDir: dir, autoSync: true, syncedUpdatedAt: 0 })
  store.setSyncPassword(password)
  const msg = await syncNow()
  startAutoSync()
  return msg
}

export function disableSync(): void {
  store.updateSettings({ syncDir: undefined, syncedUpdatedAt: 0, lastSyncMessage: '已关闭同步' })
  store.setSyncPassword(null)
  startAutoSync()
}

function canAutoSync(): boolean {
  const s = store.getSettings()
  return !!(s.autoSync && s.syncDir && s.hasSyncPassword)
}

export function startAutoSync(): void {
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = null
  if (!canAutoSync()) return
  void syncNow().catch(() => {})
  pollTimer = setInterval(() => void syncNow().catch(() => {}), 60_000)
}

export function initSync(): void {
  store.on('config-changed', (reason: string) => {
    if (reason === 'sync-pull' || !canAutoSync()) return
    if (pushTimer) clearTimeout(pushTimer)
    pushTimer = setTimeout(() => void syncNow().catch(() => {}), 1500)
  })
  startAutoSync()
}
