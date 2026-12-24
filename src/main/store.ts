// 配置存储：config.json（会同步）+ settings.json（仅本机）
import { app, safeStorage } from 'electron'
import { promises as fs, mkdirSync, readFileSync, existsSync, copyFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { hostname } from 'node:os'
import type {
  ConfigNotice,
  HostConfig,
  LocalSettings,
  PublicConfig,
  SharedGroupInfo,
  SharedHostServerInfo,
  Snippet,
  SshKeyInfo
} from '../shared/types'
import { DEFAULT_MOONLIGHT, DEFAULT_SUNSHINE } from '../shared/types'
import {
  adoptStamps,
  deviceTag,
  mergeConfigs,
  pruneConflicts,
  publicConflicts,
  settleConflict,
  stampChanges,
  stampDefaults,
  type ConflictRecord,
  type Editor,
  type SyncMeta
} from './merge'

export interface SshKeyFull extends Omit<SshKeyInfo, 'hasPassphrase'> {
  privateKey: string
  passphrase?: string
}

export interface SharedGroupFull extends SharedGroupInfo {
  /** 由共享口令经 scrypt 派生的 32 字节 base64 密钥（只用于共享 EasyTier 网络和只读名片校验） */
  groupKey: string
}

export interface AdminVaultConfig {
  /** 管理员不可逆身份摘要（写入只读名片供管理员自动识别，无法反推口令） */
  adminId: string
  /** 管理员个人私网 EasyTier 标识（仅用于中转零知识密文，无法解密个人数据） */
  networkName: string
  networkSecret: string
  /** 经 HKDF 域分隔的 HMAC-SHA256 鉴权密钥（与 AES-GCM 加密密钥相互独立） */
  authKey: string
}

export interface SharedHostServerFull extends Omit<SharedHostServerInfo, 'running' | 'sharedIp' | 'hasAdminVault'> {
  groupKey: string
  /** 可选：绑定的管理员零知识同步锚点（绝不含明文口令与解密密钥） */
  adminVault?: AdminVaultConfig
}

export interface FullConfig {
  version: 1
  updatedAt: number
  hosts: HostConfig[]
  keys: SshKeyFull[]
  globalSnippets: Snippet[]
  /**
   * 被用户从「我的设备」里删掉的设备 ID。那台电脑看到这里有自己，才知道是真的被移除了；
   * 没有的话说明只是同步时被别的电脑的旧配置覆盖了，它会把自己重新加回来
   */
  removedDevices?: string[]
  /**
   * 设备组密钥（随机 32 字节，base64）。电脑之间直接同步时，放在各台电脑上的同步信箱文件用它加密；
   * 只有加入了「我的设备」（拿到了这份配置）的电脑才有
   */
  groupKey?: string
  /** 当前设备组密钥是否由个人口令派生（不存口令明文，只用于界面提示） */
  passphraseEnabled?: boolean
  /** 自定义 EasyTier 引导/中继节点列表（随配置同步；留空使用内置国内公共节点） */
  meshPeers?: string[]
  /** 已加入的共享网络分组（如「实验室公用机」；随个人配置同步给自己的其他设备） */
  sharedGroups?: SharedGroupFull[]
  /** 每一项是谁、什么时候改的（见 merge.ts）；经过 normalizeConfig 之后一定有 */
  syncMeta?: SyncMeta
  /** 同步时发现两边都改过的地方，等用户挑（随配置同步，在哪台电脑上处理都行） */
  syncConflicts?: ConflictRecord[]
}

interface StoredSettings extends Omit<LocalSettings, 'hasSyncPassword' | 'sharedHostServer'> {
  syncPasswordEnc?: string
  syncPasswordPlain?: string
  /** 本机通过一键配置写入的 Sunshine 账号（未加入「我的设备」前先暂存在本机，开启共享时自动带入） */
  localSunshineCredsEnc?: string
  localSunshineCredsPlain?: string
  /** 本机作为公用共享服务器的加密配置（含共享组密钥，绝不写入个人同步配置） */
  sharedHostServerEnc?: string
  sharedHostServerPlain?: string
  /** 上次同步时双方一致的 updatedAt */
  syncedUpdatedAt?: number
}

const DEFAULT_SETTINGS: StoredSettings = {
  autoSync: true,
  terminalFontSize: 14,
  sshAliasPrefix: ''
}

const SNAPSHOT_EVERY_MS = 2 * 60_000

function emptyConfig(): FullConfig {
  return { version: 1, updatedAt: 0, hosts: [], keys: [], globalSnippets: [] }
}

class Store extends EventEmitter {
  private dir = ''
  private config: FullConfig = emptyConfig()
  private settings: StoredSettings = { ...DEFAULT_SETTINGS }
  private writeChain: Promise<void> = Promise.resolve()
  private notice: ConfigNotice | null = null
  private lastSnapshot = 0
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null

  get dataDir(): string {
    return this.dir
  }

  init(): void {
    this.dir = app.getPath('userData')
    mkdirSync(this.dir, { recursive: true })
    mkdirSync(join(this.dir, 'backups'), { recursive: true })
    this.settings = { ...DEFAULT_SETTINGS, ...this.readSettings() }
    if (existsSync(join(this.dir, 'config.json'))) {
      try {
        this.config = this.loadConfig('config.json')
        this.snapshot()
      } catch (e) {
        console.error('读取 config.json 失败', e)
        this.recover(e)
      }
    }
  }

  private readSettings(): Partial<StoredSettings> {
    const p = join(this.dir, 'settings.json')
    if (!existsSync(p)) return {}
    try {
      const v: unknown = JSON.parse(readFileSync(p, 'utf8'))
      if (!v || typeof v !== 'object') throw new Error('内容不完整')
      return v
    } catch (e) {
      console.error('读取 settings.json 失败', e)
      this.notice = { ...this.notice, settings: { brokenCopy: this.keepBroken('settings.json') } }
      return {}
    }
  }

  /** 读取并解密一份配置文件；损坏、解不开时抛出 */
  private loadConfig(name: string): FullConfig {
    const raw: unknown = JSON.parse(readFileSync(join(this.dir, name), 'utf8'))
    if (!raw || typeof raw !== 'object') throw new Error('内容不完整')
    const cfg = this.unwrap(raw as { format?: string; data?: string; config?: FullConfig })
    if (!cfg || typeof cfg !== 'object') throw new Error('内容不完整')
    return normalizeConfig(cfg)
  }

  /** 读不出来的文件另存一份（之后的保存会覆盖原文件），返回副本的文件名 */
  private keepBroken(name: string): string | undefined {
    const p = join(this.dir, name)
    try {
      // 用原文件的修改时间命名：同一个坏文件每次启动只留一份
      const copy = `${name.replace(/\.json$/, '')}.broken-${stamp(statSync(p).mtime)}.json`
      if (!existsSync(join(this.dir, copy))) copyFileSync(p, join(this.dir, copy))
      return copy
    } catch (e) {
      console.error(`备份损坏的 ${name} 失败`, e)
      return undefined
    }
  }

  /** config.json 读不出来：先留底，再用最近一份能读的备份，并让界面告诉用户 */
  private recover(err: unknown): void {
    const brokenCopy = this.keepBroken('config.json')
    this.config = emptyConfig()
    let restoredFrom: number | undefined
    try {
      const backups = readdirSync(join(this.dir, 'backups'))
        .filter((f) => /^(config|auto)-.*\.json$/.test(f))
        .map((f) => ({ name: `backups/${f}`, at: statSync(join(this.dir, 'backups', f)).mtimeMs }))
        .sort((a, b) => b.at - a.at)
      for (const b of backups) {
        try {
          this.config = this.loadConfig(b.name)
          restoredFrom = b.at
          break
        } catch {
          /* 这份也读不出来，看更早的 */
        }
      }
    } catch (e) {
      console.error('读取配置备份失败', e)
    }
    // 恢复出来的内容马上写回去，下次启动就是好的；没能留底时不动原文件
    if (restoredFrom && brokenCopy) void this.writeFile('config.json', this.wrap(this.config))
    this.notice = {
      ...this.notice,
      config: { error: err instanceof Error ? err.message : String(err), brokenCopy, restoredFrom, hosts: this.config.hosts.length }
    }
  }

  /** 启动时配置文件有问题的说明（用户看过之后清掉） */
  getNotice(): ConfigNotice | null {
    return this.notice
  }

  dismissNotice(): void {
    this.notice = null
  }

  /** 每天留一份自动备份（当天内随修改更新，最多两分钟写一次），config.json 损坏时从这里恢复 */
  private snapshot(): void {
    if (this.snapshotTimer) return
    const wait = this.lastSnapshot + SNAPSHOT_EVERY_MS - Date.now()
    if (wait > 0) {
      this.snapshotTimer = setTimeout(() => {
        this.snapshotTimer = null
        this.snapshot()
      }, wait)
      this.snapshotTimer.unref()
      return
    }
    // 空配置不备份：不能把当天好的那份盖掉
    if (!this.config.hosts.length && !this.config.keys.length) return
    this.lastSnapshot = Date.now()
    void this.writeFile(`backups/auto-${stamp(new Date()).slice(0, 10)}.json`, this.wrap(this.config)).then(() => this.pruneBackups('auto-', 7))
  }

  private unwrap(raw: { format?: string; data?: string; config?: FullConfig }): FullConfig {
    if (raw.format === 'safeStorage' && raw.data) {
      return JSON.parse(safeStorage.decryptString(Buffer.from(raw.data, 'base64')))
    }
    if (raw.config) return raw.config
    throw new Error('未知的配置格式')
  }

  private wrap(cfg: FullConfig): string {
    const json = JSON.stringify(cfg)
    if (safeStorage.isEncryptionAvailable()) {
      return JSON.stringify({ format: 'safeStorage', data: safeStorage.encryptString(json).toString('base64') })
    }
    return JSON.stringify({ format: 'plain', config: cfg }, null, 2)
  }

  private writeFile(name: string, content: string): Promise<void> {
    const target = join(this.dir, name)
    const tmp = target + '.tmp'
    this.writeChain = this.writeChain
      .then(async () => {
        const fh = await fs.open(tmp, 'w', 0o600)
        try {
          await fh.writeFile(content)
          // 先落盘再改名：否则突然断电时，改名生效了而内容还没写进去，会得到一个空文件
          await fh.sync()
        } finally {
          await fh.close()
        }
        await fs.rename(tmp, target)
      })
      .catch((e) => console.error('写入失败', name, e))
    return this.writeChain
  }

  /** 等写入都落盘（退出前） */
  flush(): Promise<void> {
    return this.writeChain
  }

  /** 这台电脑在配置印记里的编号和名字 */
  editor(): Editor {
    let id = this.settings.deviceId
    if (!id) {
      id = randomUUID()
      this.updateSettings({ deviceId: id })
    }
    return { id: deviceTag(id), name: hostname() }
  }

  /** 修改配置之后调用：给改过的地方盖印记、保存、通知。bump=false 表示不是在这台电脑上刚改的（来自同步），不更新版本 */
  private commit(opts: { bump?: boolean; reason?: string } = {}): void {
    const bump = opts.bump !== false
    if (bump) pruneConflicts(this.config)
    const changed = stampChanges(this.config, this.editor(), Date.now(), bump)
    // 内容没有变化就不算新版本，免得其他电脑白白同步一次
    if (bump && changed) this.config.updatedAt = Math.max(Date.now(), this.config.updatedAt + 1)
    void this.writeFile('config.json', this.wrap(this.config))
    this.snapshot()
    this.emit('config-changed', opts.reason ?? 'local')
  }

  // ---------- 读取 ----------
  getFull(): FullConfig {
    return this.config
  }

  getPublic(): PublicConfig {
    return {
      updatedAt: this.config.updatedAt,
      hosts: this.config.hosts.map(maskHost),
      keys: this.config.keys.map(({ privateKey: _p, passphrase, ...k }) => ({ ...k, hasPassphrase: !!passphrase })),
      globalSnippets: this.config.globalSnippets,
      inDeviceGroup: !!this.config.groupKey,
      passphraseEnabled: !!this.config.passphraseEnabled,
      meshPeers: this.config.meshPeers,
      sharedGroups: (this.config.sharedGroups ?? []).map(({ groupKey: _gk, ...g }) => g),
      syncConflicts: publicConflicts(this.config, this.editor().id)
    }
  }

  getHost(id: string): HostConfig {
    const h = this.config.hosts.find((x) => x.id === id)
    if (!h) throw new Error('主机不存在或已被删除')
    return h
  }

  getKey(id: string | undefined): SshKeyFull | undefined {
    return this.config.keys.find((k) => k.id === id)
  }

  // ---------- 主机 ----------
  saveHost(input: HostConfig): HostConfig {
    const old = this.config.hosts.find((h) => h.id === input.id)
    const host: HostConfig = JSON.parse(JSON.stringify(input))
    delete host.hasPassword
    delete host.sunshine.hasPassword
    // 密码字段：undefined 或 ''=不改，null=清除，非空字符串=新密码
    if (host.password === undefined || host.password === '') host.password = old?.password
    if (host.password == null) delete host.password
    if (host.sunshine.password === undefined || host.sunshine.password === '') host.sunshine.password = old?.sunshine.password
    if (host.sunshine.password == null) delete host.sunshine.password
    // 主机指纹只由连接过程和「重置指纹」修改，界面保存时沿用已记录的值。
    // IP 变了也保留指纹：这样换了 IP 仍能确认连到的是同一台机器。
    delete host.hostKeyFingerprint
    delete host.hostKey
    if (old?.hostKeyFingerprint) host.hostKeyFingerprint = old.hostKeyFingerprint
    if (old?.hostKey) host.hostKey = old.hostKey
    // 自动记录的线路由连接过程维护（编辑框打开期间可能刚更新过），界面只管手动添加的；关掉自动记录就一起清掉
    const manual = (host.routes ?? []).filter((r) => !r.auto && r.address?.trim())
    const auto = host.autoRoutes === false ? [] : (old?.routes ?? []).filter((r) => r.auto)
    host.routes = [...auto, ...manual]
    const idx = this.config.hosts.findIndex((h) => h.id === host.id)
    // 整体替换，这样界面上清空的可选字段（如跳板机）也会真正被删除
    if (idx >= 0) this.config.hosts[idx] = host
    else this.config.hosts.push(host)
    this.commit()
    return maskHost(host)
  }

  /** 原样写入一台主机（「本机」加入我的设备时用：指纹、线路都由本机提供，不走界面保存的规则） */
  putHost(host: HostConfig): void {
    if (host.deviceId && this.config.removedDevices?.includes(host.deviceId))
      this.config.removedDevices = this.config.removedDevices.filter((d) => d !== host.deviceId)
    const idx = this.config.hosts.findIndex((h) => h.id === host.id)
    if (idx >= 0) this.config.hosts[idx] = host
    else this.config.hosts.push(host)
    this.commit()
  }

  deleteHost(id: string): void {
    const gone = this.config.hosts.find((h) => h.id === id)
    if (gone?.deviceId) this.config.removedDevices = [...new Set([gone.deviceId, ...(this.config.removedDevices ?? [])])].slice(0, 50)
    this.config.hosts = this.config.hosts.filter((h) => h.id !== id)
    for (const h of this.config.hosts) {
      if (h.jumpHostId === id) delete h.jumpHostId
      if (h.wolRelayHostId === id) delete h.wolRelayHostId
    }
    this.commit()
  }

  reorderHosts(ids: string[]): void {
    const map = new Map(this.config.hosts.map((h) => [h.id, h]))
    const next = ids.map((id) => map.get(id)).filter(Boolean) as HostConfig[]
    for (const h of this.config.hosts) if (!ids.includes(h.id)) next.push(h)
    this.config.hosts = next
    this.commit()
  }

  setHostKey(id: string, fingerprint: string | undefined, hostKey: string | undefined): void {
    const h = this.config.hosts.find((x) => x.id === id)
    if (!h) return
    h.hostKeyFingerprint = fingerprint
    h.hostKey = hostKey
    if (!fingerprint) {
      delete h.hostKeyFingerprint
      delete h.hostKey
    }
    this.commit()
  }

  patchHost(id: string, patch: Partial<HostConfig>): void {
    const h = this.config.hosts.find((x) => x.id === id)
    if (!h) return
    Object.assign(h, patch)
    this.commit()
  }

  // ---------- 密钥 ----------
  addKey(key: SshKeyFull): void {
    this.config.keys.push(key)
    this.commit()
  }

  deleteKey(id: string): void {
    const used = this.config.hosts.find((h) => h.keyId === id && h.auth === 'key')
    if (used) throw new Error(`密钥正在被主机「${used.name}」使用`)
    this.config.keys = this.config.keys.filter((k) => k.id !== id)
    this.commit()
  }

  /** 设备组密钥：还没有就生成一个（会随配置同步） */
  ensureGroupKey(): string {
    if (!this.config.groupKey) {
      this.config.groupKey = randomBytes(32).toString('base64')
      this.commit()
    }
    return this.config.groupKey
  }

  /** 设置设备组密钥（用于设置个人口令或新电脑凭口令加入；bump=false 时不刷新 updatedAt，避免新电脑覆盖老配置） */
  setGroupKey(groupKey: string, opts: { bump?: boolean; passphraseEnabled?: boolean } = {}): void {
    this.config.groupKey = groupKey
    if (opts.passphraseEnabled !== undefined) this.config.passphraseEnabled = opts.passphraseEnabled
    this.commit({ bump: opts.bump !== false, reason: opts.bump === false ? 'join-passphrase' : 'local' })
  }

  /** 切换口令或凭口令加入在系统提权前失败时，恢复修改前的设备组密钥与时间戳，避免配置与运行中的 EasyTier 进程失配 */
  restoreGroupKey(prev: { groupKey?: string; passphraseEnabled?: boolean; updatedAt: number }): void {
    if (prev.groupKey) this.config.groupKey = prev.groupKey
    else delete this.config.groupKey
    if (prev.passphraseEnabled !== undefined) this.config.passphraseEnabled = prev.passphraseEnabled
    else delete this.config.passphraseEnabled
    this.config.updatedAt = prev.updatedAt
    this.commit({ bump: false, reason: 'join-passphrase' })
  }

  setGlobalSnippets(snippets: Snippet[]): void {
    this.config.globalSnippets = snippets
    this.commit()
  }

  setMeshPeers(peers: string[]): void {
    const clean = peers.map((s) => s.trim()).filter(Boolean)
    this.config.meshPeers = clean.length ? clean : undefined
    this.commit()
  }

  // ---------- 共享分组（个人端加入的实验室公用机分组） ----------
  getSharedGroups(): SharedGroupFull[] {
    return this.config.sharedGroups ?? []
  }

  getSharedGroup(id: string): SharedGroupFull | undefined {
    return (this.config.sharedGroups ?? []).find((g) => g.id === id)
  }

  upsertSharedGroup(group: SharedGroupFull): void {
    const list = [...(this.config.sharedGroups ?? [])]
    const idx = list.findIndex((g) => g.id === group.id)
    if (idx >= 0) list[idx] = { ...list[idx], ...group }
    else list.push(group)
    this.config.sharedGroups = list
    this.commit()
  }

  removeSharedGroup(id: string, removeHosts = false): void {
    this.config.sharedGroups = (this.config.sharedGroups ?? []).filter((g) => g.id !== id)
    if (!this.config.sharedGroups.length) delete this.config.sharedGroups
    if (removeHosts) {
      this.config.hosts = this.config.hosts.filter((h) => h.sharedGroupId !== id)
    } else {
      for (const h of this.config.hosts) {
        if (h.sharedGroupId === id) delete h.sharedGroupId
      }
    }
    this.commit()
  }

  /** 替换本地配置之前先留一份 */
  private backup(): void {
    if (!this.config.hosts.length && !this.config.keys.length) return
    void this.writeFile(`backups/config-${stamp(new Date())}.json`, this.wrap(this.config)).then(() => this.pruneBackups('config-', 10))
  }

  /** 用导入的配置、加入别的设备组之后的配置整体替换本地配置（先备份） */
  replaceConfig(next: FullConfig, reason: 'sync-pull' | 'import'): void {
    this.backup()
    const prev = this.config
    this.config = normalizeConfig(next)
    if (reason === 'import' && (prev.hosts.length || prev.keys.length)) {
      // 用户要用导入的这份：和原来不一样的地方都算现在改的，同步后其他电脑也跟着变
      this.config.syncMeta = prev.syncMeta
      this.config.updatedAt = Math.max(prev.updatedAt, this.config.updatedAt)
      this.commit({ reason })
    } else {
      // 空的电脑上导入：里面的内容不是现在才改的，保持原来的时间，免得盖掉导出之后别的电脑上的修改
      this.commit({ bump: false, reason })
    }
  }

  /**
   * 和另一台电脑（或同步目录里）的配置合并，见 merge.ts。
   * changed：本机的内容变了；push：对方缺了一些东西，要把合并后的配置发给它；conflicts：新发现几处两边都改过的
   */
  applyRemote(remote: FullConfig): { changed: boolean; push: boolean; conflicts: number } {
    const before = this.config
    const r = mergeConfigs(before, remote, this.editor(), Date.now())
    const push = !r.sameAsRemote || r.cfg.updatedAt !== remote.updatedAt
    if (r.sameAsLocal && r.cfg.updatedAt === before.updatedAt) return { changed: false, push, conflicts: 0 }
    if (r.changed) this.backup()
    this.config = r.cfg
    if (r.changed || r.conflicts) this.commit({ bump: false, reason: 'sync-pull' })
    // 只是印记变了：存下来就行，不用惊动别的功能
    else void this.writeFile('config.json', this.wrap(this.config))
    return { changed: r.changed, push, conflicts: r.conflicts }
  }

  /** 用户处理了一处同步冲突；返回受影响的主机 */
  resolveConflict(id: string, useOther: boolean): string | undefined {
    const r = settleConflict(this.config, id, useOther)
    this.config = r.cfg
    if (r.deleteHost) this.deleteHost(r.deleteHost)
    else this.commit()
    return r.hostId
  }

  private async pruneBackups(prefix: string, keep: number): Promise<void> {
    const dir = join(this.dir, 'backups')
    const files = (await fs.readdir(dir).catch(() => [])).filter((f) => f.startsWith(prefix) && f.endsWith('.json')).sort()
    for (const f of files.slice(0, Math.max(0, files.length - keep))) await fs.unlink(join(dir, f)).catch(() => {})
  }

  /** 列出本机 backups/ 目录中可读的自动备份摘要（不含任何密码或私钥） */
  listBackups(): { file: string; mtimeMs: number; hosts: { id: string; name: string; host: string; os?: string }[]; keys: { id: string; name: string }[] }[] {
    const dir = join(this.dir, 'backups')
    if (!existsSync(dir)) return []
    const files = readdirSync(dir)
      .filter((f) => /^(config|auto)-[a-zA-Z0-9._-]+\.json$/.test(f))
      .map((f) => ({ f, mtimeMs: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    const out: { file: string; mtimeMs: number; hosts: { id: string; name: string; host: string; os?: string }[]; keys: { id: string; name: string }[] }[] = []
    for (const { f, mtimeMs } of files) {
      try {
        const cfg = this.loadConfig(`backups/${f}`)
        out.push({
          file: f,
          mtimeMs,
          hosts: cfg.hosts.map((h) => ({ id: h.id, name: h.name, host: h.host, os: h.os })),
          keys: cfg.keys.map((k) => ({ id: k.id, name: k.name }))
        })
      } catch {
        /* 跳过损坏或无法解密的备份 */
      }
    }
    return out
  }

  /** 从指定本地备份中找回当前列表里缺失的主机及其引用的 SSH 密钥（不覆盖现有主机） */
  mergeFromBackup(file: string, hostNames?: string[]): { addedHosts: string[]; addedKeys: string[] } {
    if (!/^(config|auto)-[a-zA-Z0-9._-]+\.json$/.test(file)) throw new Error('无效的备份文件名')
    const bak = this.loadConfig(`backups/${file}`)
    const wantSet = hostNames?.length ? new Set(hostNames.map((s) => s.trim().toLowerCase()).filter(Boolean)) : null
    const existingIds = new Set(this.config.hosts.map((h) => h.id))
    const existingDevs = new Set(this.config.hosts.map((h) => h.deviceId).filter(Boolean))
    const existingNames = new Set(this.config.hosts.map((h) => h.name.toLowerCase()))
    const existingKeyIds = new Set(this.config.keys.map((k) => k.id))

    const addedHosts: string[] = []
    const addedKeys: string[] = []
    for (const h of bak.hosts) {
      if (wantSet && !wantSet.has(h.name.toLowerCase()) && !wantSet.has(h.id.toLowerCase())) continue
      if (existingIds.has(h.id) || (h.deviceId && existingDevs.has(h.deviceId)) || existingNames.has(h.name.toLowerCase())) continue
      this.config.hosts.push(structuredClone(h))
      if (h.deviceId && this.config.removedDevices?.includes(h.deviceId)) {
        this.config.removedDevices = this.config.removedDevices.filter((d) => d !== h.deviceId)
      }
      existingIds.add(h.id)
      if (h.deviceId) existingDevs.add(h.deviceId)
      existingNames.add(h.name.toLowerCase())
      addedHosts.push(h.name)
      if (h.keyId && !existingKeyIds.has(h.keyId)) {
        const k = bak.keys.find((x) => x.id === h.keyId)
        if (k) {
          this.config.keys.push(structuredClone(k))
          existingKeyIds.add(k.id)
          addedKeys.push(k.name)
        }
      }
    }
    if (addedHosts.length || addedKeys.length) this.commit()
    return { addedHosts, addedKeys }
  }

  // ---------- 本机设置 ----------
  getSettings(): LocalSettings {
    const {
      syncPasswordEnc,
      syncPasswordPlain,
      localSunshineCredsEnc: _lse,
      localSunshineCredsPlain: _lsp,
      sharedHostServerEnc: _shse,
      sharedHostServerPlain: _shsp,
      syncedUpdatedAt: _s,
      ...rest
    } = this.settings
    const srv = this.getSharedHostServer()
    const sharedHostServer: SharedHostServerInfo | undefined = srv
      ? (({ groupKey: _gk, adminVault, ...info }) => ({ ...info, hasAdminVault: !!adminVault }))(srv)
      : undefined
    return { ...rest, hasSyncPassword: !!(syncPasswordEnc || syncPasswordPlain), sharedHostServer }
  }

  get syncedUpdatedAt(): number {
    return this.settings.syncedUpdatedAt ?? 0
  }

  updateSettings(patch: Partial<StoredSettings>): LocalSettings {
    this.settings = { ...this.settings, ...patch }
    void this.writeFile('settings.json', JSON.stringify(this.settings, null, 2))
    this.emit('settings-changed')
    return this.getSettings()
  }

  getSyncPassword(): string | undefined {
    const s = this.settings
    if (s.syncPasswordEnc) {
      try {
        return safeStorage.decryptString(Buffer.from(s.syncPasswordEnc, 'base64'))
      } catch {
        return undefined
      }
    }
    return s.syncPasswordPlain
  }

  setSyncPassword(pw: string | null): void {
    if (!pw) {
      this.updateSettings({ syncPasswordEnc: undefined, syncPasswordPlain: undefined })
    } else if (safeStorage.isEncryptionAvailable()) {
      this.updateSettings({ syncPasswordEnc: safeStorage.encryptString(pw).toString('base64'), syncPasswordPlain: undefined })
    } else {
      this.updateSettings({ syncPasswordPlain: pw, syncPasswordEnc: undefined })
    }
  }

  getLocalSunshineCreds(): { username: string; password: string } | undefined {
    const s = this.settings
    let raw: string | undefined
    if (s.localSunshineCredsEnc) {
      try {
        raw = safeStorage.decryptString(Buffer.from(s.localSunshineCredsEnc, 'base64'))
      } catch {
        return undefined
      }
    } else {
      raw = s.localSunshineCredsPlain
    }
    if (!raw) return undefined
    try {
      const parsed = JSON.parse(raw) as { username?: string; password?: string }
      if (parsed.username && parsed.password) return { username: parsed.username, password: parsed.password }
    } catch {
      /* ignore */
    }
    return undefined
  }

  setLocalSunshineCreds(creds: { username: string; password: string } | null): void {
    if (!creds) {
      this.updateSettings({ localSunshineCredsEnc: undefined, localSunshineCredsPlain: undefined })
      return
    }
    const raw = JSON.stringify(creds)
    if (safeStorage.isEncryptionAvailable()) {
      this.updateSettings({
        localSunshineCredsEnc: safeStorage.encryptString(raw).toString('base64'),
        localSunshineCredsPlain: undefined
      })
    } else {
      this.updateSettings({ localSunshineCredsPlain: raw, localSunshineCredsEnc: undefined })
    }
  }

  getSharedHostServer(): SharedHostServerFull | undefined {
    const s = this.settings
    let raw: string | undefined
    if (s.sharedHostServerEnc) {
      try {
        raw = safeStorage.decryptString(Buffer.from(s.sharedHostServerEnc, 'base64'))
      } catch {
        return undefined
      }
    } else {
      raw = s.sharedHostServerPlain
    }
    if (!raw) return undefined
    try {
      const parsed = JSON.parse(raw) as Partial<SharedHostServerFull>
      if (parsed.groupId && parsed.groupKey && parsed.subnet && parsed.portOffset) {
        const av = parsed.adminVault
        const validVault =
          av &&
          typeof av.adminId === 'string' &&
          typeof av.networkName === 'string' &&
          typeof av.networkSecret === 'string' &&
          typeof av.authKey === 'string' &&
          av.adminId &&
          av.networkName &&
          av.networkSecret &&
          av.authKey
            ? av
            : undefined
        return {
          groupId: parsed.groupId,
          groupName: parsed.groupName || '实验室公用机',
          groupKey: parsed.groupKey,
          subnet: parsed.subnet,
          portOffset: parsed.portOffset,
          displayName: parsed.displayName || 'Shared Host',
          defaultUsername: parsed.defaultUsername,
          sshPort: parsed.sshPort || 22,
          shareDesktop: parsed.shareDesktop !== false,
          adminVault: validVault
        }
      }
    } catch {
      /* ignore */
    }
    return undefined
  }

  setSharedHostServer(srv: SharedHostServerFull | null): void {
    if (!srv) {
      this.updateSettings({ sharedHostServerEnc: undefined, sharedHostServerPlain: undefined })
      return
    }
    const raw = JSON.stringify(srv)
    if (safeStorage.isEncryptionAvailable()) {
      this.updateSettings({
        sharedHostServerEnc: safeStorage.encryptString(raw).toString('base64'),
        sharedHostServerPlain: undefined
      })
    } else {
      this.updateSettings({ sharedHostServerPlain: raw, sharedHostServerEnc: undefined })
    }
  }
}

/** 文件名里用的时间 */
function stamp(d: Date): string {
  return d.toISOString().replace(/[:.]/g, '-')
}

function maskHost(h: HostConfig): HostConfig {
  const { password, ...rest } = h
  const { password: sp, ...sun } = h.sunshine
  return {
    ...rest,
    hasPassword: !!password,
    sunshine: { ...sun, hasPassword: !!sp }
  }
}

/** 补齐旧版本或外部导入配置中缺失的字段、每一项的修改印记。from：这份配置来自哪台电脑（同步时才有） */
export function normalizeConfig(c: Partial<FullConfig>, from?: Editor): FullConfig {
  const cfg: FullConfig = { ...emptyConfig(), ...c, version: 1 }
  cfg.hosts = cfg.hosts ?? []
  cfg.keys = cfg.keys ?? []
  cfg.globalSnippets = cfg.globalSnippets ?? []
  // 在补默认值之前看哪些地方被旧版本改过：补上的默认值不是谁改的
  adoptStamps(cfg, from)
  const hostDefaults: Partial<HostConfig> = { port: 22, auth: 'key', dockerCmd: 'docker', tmux: true, autoDiscover: true, knownIps: [], routes: [], autoRoutes: true, forwards: [], snippets: [] }
  cfg.hosts = cfg.hosts.map((h) => ({
    ...hostDefaults,
    ...h,
    moonlight: { ...DEFAULT_MOONLIGHT, ...(h.moonlight ?? {}) },
    sunshine: { ...DEFAULT_SUNSHINE, ...(h.sunshine ?? {}) }
  }))
  if (Array.isArray(cfg.sharedGroups)) {
    cfg.sharedGroups = cfg.sharedGroups.filter((g) => g && g.id && g.groupKey && g.subnet && g.portOffset)
    if (!cfg.sharedGroups.length) delete cfg.sharedGroups
  }
  stampDefaults(cfg)
  return cfg
}

export const store = new Store()
