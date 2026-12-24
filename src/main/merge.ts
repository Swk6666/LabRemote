// 配置合并：几台电脑各自改了配置后再同步，逐项合并，不会整份互相覆盖。
//
// 做法：把配置拆成一项一项的小条目（路径 → 值），例如 h/<主机>/name、h/<主机>/forwards/<转发>、k/<密钥>。
// 每个条目记着「谁、在什么时候」最后改的（印记，存在 syncMeta 里，随配置一起同步）：
// - 只有一边改过的条目，用改过的那份；两边都改过同一条，用较新的，另一份记进 syncConflicts 让用户挑；
// - 删除也留下印记，所以分得清「这边删掉了」和「那边新加的」；
// - 每份配置记着已经看过每台电脑到什么时候的修改（seen），据此判断两处修改是不是各改各的。
//
// 和旧版本（0.3.3 及以前）兼容：配置的格式没变，只是多了两个旧版本会原样保留的字段。旧版本改了配置但不会更新印记，
// 所以印记里存着值的校验值：对不上就知道是旧版本改的，按那份配置的 updatedAt 算。
import { createHash } from 'node:crypto'
import type { HostConfig, HostRoute, PortForward, Snippet, SyncConflict } from '../shared/types'
import type { FullConfig } from './store'

/** [修改时间, 哪台电脑改的, 值的校验值]；校验值为空表示已删除，电脑为空表示不知道是谁改的 */
export type Stamp = [t: number, by: string, hash: string]

export interface SyncMeta {
  stamps: Record<string, Stamp>
  /** 已经看过每台电脑到什么时候的修改 */
  seen: Record<string, number>
  /** 电脑的名字，给用户看 */
  names: Record<string, string>
  /** 主机的排列顺序：谁、什么时候排的，以及现在的顺序。加减主机不算重新排列 */
  order?: [t: number, by: string, ids: string[]]
}

interface Side {
  by: string
  t: number
  /** 没有这一项表示删除 */
  v?: unknown
}

/** 两边都改过的一处：win 是现在用的，lose 是没用上的 */
export interface ConflictRecord {
  id: string
  path: string
  win: Side
  lose: Side
}

/** 这台电脑（id 见 deviceTag） */
export interface Editor {
  id: string
  name: string
}

type Flat = Map<string, unknown>

const MAX_CONFLICTS = 50

/** 印记里用的电脑编号：设备 ID 的短校验值 */
export const deviceTag = (deviceId: string): string => createHash('sha256').update(deviceId).digest('base64url').slice(0, 8)

/** 键的顺序不影响结果，几台电脑算出来的才一样 */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v) ?? 'null'
}

const hashOf = (v: unknown): string => createHash('sha256').update(canonical(v)).digest('base64url').slice(0, 11)

// ---------- 拆开与拼回 ----------

/** 必须一起变的字段算作一项，不能一半用这边、一半用那边 */
const HOST_UNITS: Record<string, string> = { hostKeyFingerprint: 'hostKey', hostKey: 'hostKey', auth: 'login', keyId: 'login', password: 'login' }
/** 单独处理的顶层字段，其余的都放进 c/<字段名> */
const TOP_SPECIAL = new Set(['version', 'updatedAt', 'syncMeta', 'syncConflicts', 'hosts', 'keys', 'globalSnippets', 'sharedGroups', 'removedDevices', 'groupKey', 'passphraseEnabled'])

const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

function flattenHost(h: HostConfig, out: Flat): void {
  const p = `h/${h.id}`
  out.set(p, 1)
  const units: Record<string, Record<string, unknown>> = {}
  for (const [k, v] of Object.entries(h)) {
    if (k === 'id' || v === undefined) continue
    if (HOST_UNITS[k]) (units[HOST_UNITS[k]] ??= {})[k] = v
    else if (k === 'forwards' || k === 'snippets') for (const x of v as (PortForward | Snippet)[]) out.set(`${p}/${k}/${x.id}`, x)
    else if (k === 'routes') {
      const auto = (v as HostRoute[]).filter((r) => r.auto)
      if (auto.length) out.set(`${p}/routesAuto`, auto)
      for (const r of v as HostRoute[]) if (!r.auto) out.set(`${p}/routes/${r.id}`, r)
    } else if (k === 'moonlight' || k === 'sunshine') {
      for (const [sub, x] of Object.entries(v as object)) if (x !== undefined) out.set(`${p}/${k}.${sub}`, x)
    } else out.set(`${p}/${k}`, v)
  }
  for (const [u, v] of Object.entries(units)) out.set(`${p}/${u}`, v)
}

function flatten(cfg: FullConfig): Flat {
  const out: Flat = new Map()
  for (const [k, v] of Object.entries(cfg)) if (!TOP_SPECIAL.has(k) && v !== undefined) out.set(`c/${k}`, v)
  if (cfg.groupKey) out.set('c/groupKey', defined({ groupKey: cfg.groupKey, passphraseEnabled: cfg.passphraseEnabled }))
  for (const h of cfg.hosts) flattenHost(h, out)
  for (const k of cfg.keys) out.set(`k/${k.id}`, k)
  for (const s of cfg.globalSnippets) out.set(`s/${s.id}`, s)
  for (const g of cfg.sharedGroups ?? []) out.set(`g/${g.id}`, g)
  for (const d of cfg.removedDevices ?? []) out.set(`rd/${d}`, 1)
  for (const c of cfg.syncConflicts ?? []) out.set(`x/${c.id}`, c)
  return out
}

function unflatten(flat: Flat): Omit<FullConfig, 'updatedAt'> {
  const top: Record<string, unknown> = {}
  const hosts = new Map<string, Record<string, unknown>>()
  const keys: unknown[] = []
  const snippets: unknown[] = []
  const groups: unknown[] = []
  const removed: string[] = []
  const conflicts: unknown[] = []
  for (const p of flat.keys()) {
    const m = /^h\/([^/]+)$/.exec(p)
    if (m) hosts.set(m[1], { id: m[1], forwards: [], snippets: [], routes: [], moonlight: {}, sunshine: {} })
  }
  for (const [p, raw] of flat) {
    // 拼出来的配置之后会被直接修改，不能和来源共用对象
    const v = structuredClone(raw)
    const [kind, id, field, sub] = p.split('/')
    if (kind === 'k') keys.push(v)
    else if (kind === 's') snippets.push(v)
    else if (kind === 'g') groups.push(v)
    else if (kind === 'rd') removed.push(id)
    else if (kind === 'x') conflicts.push(v)
    else if (kind === 'c') {
      if (id === 'groupKey') Object.assign(top, v)
      else top[id] = v
    } else if (kind === 'h' && field) {
      const h = hosts.get(id)
      if (!h) continue
      if (sub) (h[field] as unknown[]).push(v)
      else if (field === 'routesAuto') h.routes = [...(v as unknown[]), ...(h.routes as unknown[])]
      else if (field === 'hostKey' || field === 'login') Object.assign(h, v)
      else {
        const dot = field.indexOf('.')
        if (dot > 0) (h[field.slice(0, dot)] as Record<string, unknown>)[field.slice(dot + 1)] = v
        else h[field] = v
      }
    }
  }
  return defined({
    ...top,
    version: 1,
    hosts: [...hosts.values()],
    keys,
    globalSnippets: snippets,
    sharedGroups: groups.length ? groups : undefined,
    removedDevices: removed.length ? removed : undefined,
    syncConflicts: conflicts.length ? conflicts : undefined
  }) as unknown as Omit<FullConfig, 'updatedAt'>
}

const hostOf = (path: string): string | undefined => /^h\/([^/]+)/.exec(path)?.[1]
const isHostField = (path: string): boolean => /^h\/[^/]+\/./.test(path)

// ---------- 印记 ----------

/** 和印记对比，找出改过、加上的条目（带新的校验值）和删掉的条目 */
function diff(flat: Flat, stamps: Record<string, Stamp>): { changed: [string, string][]; gone: string[] } {
  const changed: [string, string][] = []
  for (const [p, v] of flat) {
    const h = hashOf(v)
    if (stamps[p]?.[2] !== h) changed.push([p, h])
  }
  return { changed, gone: Object.keys(stamps).filter((p) => stamps[p][2] !== '' && !flat.has(p)) }
}

function apply(meta: SyncMeta, d: { changed: [string, string][]; gone: string[] }, flat: Flat, stamp: (p: string) => [number, string]): void {
  for (const [p, h] of d.changed) meta.stamps[p] = [...stamp(p), h]
  for (const p of d.gone) {
    // 主机整个删掉了：只留主机本身的印记
    if (isHostField(p) && !flat.has(`h/${hostOf(p)}`)) continue
    meta.stamps[p] = [...stamp(p), '']
  }
  for (const p of Object.keys(meta.stamps)) if (isHostField(p) && !flat.has(`h/${hostOf(p)}`)) delete meta.stamps[p]
}

/** 更新记下的主机顺序；真的重新排列过（不只是加减主机）才换成新的时间，返回有没有重新排列 */
function stampOrder(cfg: FullConfig, meta: SyncMeta, stamp: () => [number, string]): boolean {
  const ids = cfg.hosts.map((h) => h.id)
  const prev = meta.order
  const moved = !!prev && reordered(prev[2], ids)
  meta.order = !prev || moved ? [...stamp(), ids] : [prev[0], prev[1], ids]
  return moved
}

function reordered(a: string[], b: string[]): boolean {
  const inA = new Set(a)
  const inB = new Set(b)
  return a.filter((x) => inB.has(x)).join() !== b.filter((x) => inA.has(x)).join()
}

/** 本机改了配置：给改动过的条目盖上印记，返回有没有改动。bump=false：只更新校验值，不算是「刚改的」 */
export function stampChanges(cfg: FullConfig, me: Editor, now: number, bump = true): boolean {
  const meta = (cfg.syncMeta ??= { stamps: {}, seen: {}, names: {} })
  const flat = flatten(cfg)
  const d = diff(flat, meta.stamps)
  // 比自己以前的修改、比看到过的别人对这几项的修改都晚：几台电脑的时钟不准时，后改的也能盖过先改的
  let t = Math.max(now, (meta.seen[me.id] ?? 0) + 1)
  const order = meta.order
  const moved = stampOrder(cfg, meta, () => (bump ? [(t = Math.max(t, (order?.[0] ?? 0) + 1)), me.id] : [order?.[0] ?? 0, order?.[1] ?? '']))
  if (!d.changed.length && !d.gone.length && !moved) return false
  if (!bump) {
    apply(meta, d, flat, (p) => [meta.stamps[p]?.[0] ?? 0, meta.stamps[p]?.[1] ?? ''])
    return true
  }
  for (const p of [...d.changed.map(([x]) => x), ...d.gone]) t = Math.max(t, (meta.stamps[p]?.[0] ?? 0) + 1)
  apply(meta, d, flat, () => [t, me.id])
  if (moved) meta.order![0] = t
  meta.seen[me.id] = t
  meta.names[me.id] = me.name
  return true
}

/**
 * 读进来的配置：补上缺的印记。要在补默认值之前调用。
 * from 是这份配置从哪台电脑来的；旧版本改过的条目算在它头上，时间按这份配置的 updatedAt
 */
export function adoptStamps(cfg: FullConfig, from?: Editor): void {
  const old = cfg.syncMeta
  const at = cfg.updatedAt || 0
  const meta: SyncMeta = { stamps: { ...old?.stamps }, seen: { ...old?.seen }, names: { ...old?.names }, order: old?.order }
  cfg.syncMeta = meta
  const flat = flatten(cfg)
  const d = diff(flat, meta.stamps)
  if (!old?.order) stampOrder(cfg, meta, () => [at, ''])
  else stampOrder(cfg, meta, () => [Math.max(at, old.order![0] + 1), `old:${from?.id ?? 'local'}`])
  if (!d.changed.length && !d.gone.length) return
  if (!old?.stamps || !Object.keys(old.stamps).length) {
    // 从来没有印记（旧版本的配置、邀请码、导出的文件）：只知道整份配置的时间
    apply(meta, d, flat, () => [at, ''])
    return
  }
  const id = `old:${from?.id ?? 'local'}`
  let t = Math.max(at, meta.seen[id] ?? 0)
  for (const p of [...d.changed.map(([x]) => x), ...d.gone]) t = Math.max(t, (meta.stamps[p]?.[0] ?? 0) + 1)
  apply(meta, d, flat, () => [t, id])
  meta.seen[id] = t
  if (from) meta.names[id] = from.name
}

/** 补默认值之后调用：默认值不是谁改的，任何一台电脑上真正设置过的值都比它优先 */
export function stampDefaults(cfg: FullConfig): void {
  const flat = flatten(cfg)
  apply(cfg.syncMeta!, diff(flat, cfg.syncMeta!.stamps), flat, () => [0, ''])
}

/** 导出、邀请码里不带逐项的印记（太长），只留看过谁的修改 */
export function withoutStamps(cfg: FullConfig): FullConfig {
  const { syncConflicts: _c, syncMeta, ...rest } = cfg
  return { ...rest, syncMeta: { stamps: {}, seen: syncMeta?.seen ?? {}, names: syncMeta?.names ?? {} } }
}

// ---------- 合并 ----------

/** 哪个印记更晚；时间一样时也要有固定的先后，几台电脑各自合并的结果才一样 */
function later(a: Stamp, b: Stamp): boolean {
  if (a[0] !== b[0]) return a[0] > b[0]
  if (a[1] !== b[1]) return a[1] > b[1]
  return a[2] >= b[2]
}

/** 程序自己会改的字段（换 IP、记录线路、悬浮球里换分辨率……）：两边不一样时用新的就行，不打扰用户，也不算「用户改过这台主机」 */
const AUTO_FIELDS = new Set(['host', 'knownIps', 'routesAuto', 'hostKey', 'os', 'deviceId', 'moonlight.resolution', 'moonlight.fps', 'moonlight.displayMode'])

function byUser(path: string): boolean {
  const [kind, , field] = path.split('/')
  if (kind === 'h') return !field || !AUTO_FIELDS.has(field)
  return kind === 'k' || kind === 's' || path === 'c/meshPeers'
}

/** 这处修改是知道来源的，而且另一边还没看到过 */
const unseen = (s: Stamp, other: SyncMeta): boolean => !!s[1] && s[0] > (other.seen[s[1]] ?? 0)

export interface MergeResult {
  cfg: FullConfig
  /** 和本机原来的内容不一样（只是印记不同不算） */
  changed: boolean
  /** 本机什么都不用动（包括印记） */
  sameAsLocal: boolean
  /** 对方什么都不用动：不用再发给它 */
  sameAsRemote: boolean
  /** 这次新发现的冲突 */
  conflicts: number
}

/** 两份配置里所有印记的指纹：一样就是完全一致 */
const metaKey = (m: SyncMeta): string => canonical([m.stamps, m.seen, m.order])

function valuesKey(cfg: FullConfig): string {
  const s = cfg.syncMeta!.stamps
  return Object.keys(s)
    .filter((p) => s[p][2] !== '' && !p.startsWith('x/'))
    .sort()
    .map((p) => `${p} ${s[p][2]}`)
    .concat(cfg.hosts.map((h) => h.id))
    .join('\n')
}

/** 合并两份配置。两份都要先经过 normalizeConfig（印记是全的） */
export function mergeConfigs(local: FullConfig, remote: FullConfig, me: Editor, now: number): MergeResult {
  const lm = local.syncMeta!
  const rm = remote.syncMeta!
  const L = flatten(local)
  const R = flatten(remote)
  // 转发、快捷命令等的先后顺序跟着较新的那份，另一份多出来的排在后面（主机的顺序单独处理）
  const [first, second] = local.updatedAt >= remote.updatedAt ? [L, R] : [R, L]
  const paths = new Set([...first.keys(), ...second.keys(), ...Object.keys(lm.stamps), ...Object.keys(rm.stamps)])

  const out: Flat = new Map()
  const meta: SyncMeta = { stamps: {}, seen: { ...lm.seen }, names: { ...rm.names, ...lm.names } }
  for (const [d, t] of Object.entries(rm.seen)) meta.seen[d] = Math.max(t, meta.seen[d] ?? 0)

  // 先定每台主机留不留。只有一边有、另一边是删掉的：那边没见过的修改里有用户改的，就留下来
  const revived = new Set<string>()
  const dropped = new Set<string>()
  const found: ConflictRecord[] = []
  const conflict = (path: string, win: Side, lose: Side): void => {
    found.push({ id: hashOf([path, win.t, win.by, lose.t, lose.by]), path, win, lose })
  }
  for (const p of paths) {
    if (hostOf(p) !== p.slice(2) || !p.startsWith('h/') || L.has(p) === R.has(p)) continue
    const [mine, tomb, goneMeta] = L.has(p) ? [lm, rm.stamps[p], rm] : [rm, lm.stamps[p], lm]
    if (!tomb || later(mine.stamps[p], tomb)) continue
    // 那边把它从「我的设备」里移除了（例如电脑丢了）：以移除为准，不能因为别处改过几个字就又加回来
    const deviceId = (L.has(p) ? L : R).get(`${p}/deviceId`) as string | undefined
    if (deviceId && (L.has(p) ? R : L).has(`rd/${deviceId}`)) {
      dropped.add(p)
      continue
    }
    const edits = Object.keys(mine.stamps).filter((x) => x.startsWith(`${p}/`) && byUser(x) && unseen(mine.stamps[x], goneMeta))
    if (edits.length) {
      revived.add(p)
      const last = edits.map((x) => mine.stamps[x]).reduce((a, b) => (later(a, b) ? a : b))
      conflict(p, { by: last[1], t: last[0], v: 1 }, { by: tomb[1], t: tomb[0] })
    } else dropped.add(p)
  }

  for (const p of paths) {
    const hp = isHostField(p) ? `h/${hostOf(p)}` : p
    if (dropped.has(hp)) {
      if (p === hp) meta.stamps[p] = L.has(p) ? rm.stamps[p] : lm.stamps[p]
      continue
    }
    const sl = lm.stamps[p]
    const sr = rm.stamps[p]
    const useLocal = !sr || (!!sl && (revived.has(p) ? L.has(p) : later(sl, sr)))
    const [win, lose, from, other] = useLocal ? [sl, sr, L, R] : [sr, sl, R, L]
    meta.stamps[p] = win
    if (from.has(p)) out.set(p, from.get(p))
    if (!lose || win[2] === lose[2] || revived.has(p) || !byUser(p)) continue
    if (unseen(sl, rm) && unseen(sr, lm)) {
      const side = (s: Stamp, f: Flat): Side => ({ by: s[1], t: s[0], ...(f.has(p) ? { v: structuredClone(f.get(p)) } : {}) })
      conflict(p, side(win, from), side(lose, other))
    }
  }

  const cfg = { ...unflatten(out), updatedAt: 0, syncMeta: meta } as FullConfig
  // 拼好之后再整理：这些改动都算本机做的，下面一起盖印记
  for (const c of found) cfg.syncConflicts = [...(cfg.syncConflicts ?? []).filter((x) => x.path !== c.path), c]
  sortHosts(cfg, lm.order!, rm.order!)
  tidy(cfg, [local, remote])
  // 留下来的主机：让「还在」盖过另一边的删除
  if (revived.size) {
    const t = Math.max(now, (meta.seen[me.id] ?? 0) + 1, ...[...revived].map((p) => Math.max(lm.stamps[p]?.[0] ?? 0, rm.stamps[p]?.[0] ?? 0) + 1))
    for (const p of revived) meta.stamps[p] = [t, me.id, hashOf(1)]
    meta.seen[me.id] = t
    meta.names[me.id] = me.name
  }
  stampChanges(cfg, me, now)

  const key = metaKey(meta)
  const sameAsLocal = key === metaKey(lm)
  const sameAsRemote = key === metaKey(rm)
  cfg.updatedAt = sameAsRemote
    ? Math.max(local.updatedAt, remote.updatedAt)
    : sameAsLocal && local.updatedAt > remote.updatedAt
      ? local.updatedAt
      : Math.max(now, local.updatedAt + 1, remote.updatedAt + 1)
  return { cfg, changed: valuesKey(cfg) !== valuesKey(local), sameAsLocal, sameAsRemote, conflicts: found.length }
}

/** 主机的顺序用后排的那份；那份里没有的，按另一份里的先后接在后面 */
function sortHosts(cfg: FullConfig, a: NonNullable<SyncMeta['order']>, b: NonNullable<SyncMeta['order']>): void {
  const aWins = a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2].join() >= b[2].join()
  const [win, lose] = aWins ? [a, b] : [b, a]
  const at = new Map([...new Set([...win[2], ...lose[2]])].map((id, i) => [id, i]))
  cfg.hosts.sort((x, y) => (at.get(x.id) ?? at.size) - (at.get(y.id) ?? at.size))
  cfg.syncMeta!.order = [win[0], win[1], cfg.hosts.map((h) => h.id)]
}

/** 合并后各条目之间可能对不上，理顺 */
function tidy(cfg: FullConfig, sources: FullConfig[]): void {
  // 一边删了密钥，另一边的主机正用着它：把密钥留下来
  for (const h of cfg.hosts) {
    if (h.auth !== 'key' || !h.keyId || cfg.keys.some((k) => k.id === h.keyId)) continue
    const k = sources.flatMap((s) => s.keys).find((x) => x.id === h.keyId)
    if (k) cfg.keys.push(structuredClone(k))
  }
  // 两台电脑各自接入了同一台公用机的同一个账号：留一份（两份里都加过转发或快捷命令的话就都留着）
  const plain = (h: HostConfig): boolean => !h.forwards.length && !h.snippets.length
  const same = (a: HostConfig, b: HostConfig): boolean => a.deviceId === b.deviceId && a.sharedGroupId === b.sharedGroupId && a.username === b.username && a.port === b.port
  const onlyIn = (s: FullConfig, o: FullConfig, h: HostConfig): boolean => s.hosts.some((x) => x.id === h.id) && !o.hosts.some((x) => x.id === h.id)
  const [a, b] = sources
  for (const h of [...cfg.hosts].sort((x, y) => (x.id < y.id ? 1 : -1))) {
    if (!h.deviceId || !plain(h)) continue
    const twin = cfg.hosts.find((x) => x.id !== h.id && same(x, h) && ((onlyIn(a, b, x) && onlyIn(b, a, h)) || (onlyIn(b, a, x) && onlyIn(a, b, h))))
    if (!twin) continue
    cfg.hosts = cfg.hosts.filter((x) => x.id !== h.id)
    for (const x of cfg.hosts) {
      if (x.jumpHostId === h.id) x.jumpHostId = twin.id
      if (x.wolRelayHostId === h.id) x.wolRelayHostId = twin.id
    }
  }
  const ids = new Set(cfg.hosts.map((h) => h.id))
  for (const h of cfg.hosts) {
    if (h.jumpHostId && !ids.has(h.jumpHostId)) delete h.jumpHostId
    if (h.wolRelayHostId && !ids.has(h.wolRelayHostId)) delete h.wolRelayHostId
  }
  pruneConflicts(cfg)
}

/** 冲突之后又改过同一处、或者主机已经删掉的：不用再问了 */
export function pruneConflicts(cfg: FullConfig): void {
  if (!cfg.syncConflicts) return
  const flat = flatten(cfg)
  const keep = cfg.syncConflicts.filter((c) => {
    if (isHostField(c.path) && !flat.has(`h/${hostOf(c.path)}`)) return false
    return flat.has(c.path) === 'v' in c.win && (!flat.has(c.path) || hashOf(flat.get(c.path)) === hashOf(c.win.v))
  })
  cfg.syncConflicts = keep.length ? keep.slice(-MAX_CONFLICTS) : undefined
  if (!cfg.syncConflicts) delete cfg.syncConflicts
}

/** 用户挑好了：useOther 改用没用上的那份。返回要不要删主机（「删除」没用上、用户又选了它） */
export function settleConflict(cfg: FullConfig, id: string, useOther: boolean): { cfg: FullConfig; deleteHost?: string; hostId?: string } {
  const c = cfg.syncConflicts?.find((x) => x.id === id)
  if (!c) return { cfg }
  const hostId = hostOf(c.path)
  const next: FullConfig = { ...cfg, syncConflicts: cfg.syncConflicts!.filter((x) => x.id !== id) }
  if (!next.syncConflicts!.length) delete next.syncConflicts
  if (!useOther) return { cfg: next, hostId }
  if (c.path === `h/${hostId}`) return { cfg: next, deleteHost: hostId, hostId }
  const flat = flatten(next)
  if ('v' in c.lose) flat.set(c.path, c.lose.v)
  else flat.delete(c.path)
  const cfg2 = { ...unflatten(flat), updatedAt: cfg.updatedAt, syncMeta: cfg.syncMeta } as FullConfig
  // 改回去的登录方式用的密钥已经不在了（另一边删了）：不能改成一个登录不了的
  for (const h of cfg2.hosts) if (h.id === hostId && h.auth === 'key' && h.keyId && !cfg2.keys.some((k) => k.id === h.keyId)) throw new Error('那份登录方式用的密钥已经删除了，没法改回去')
  return { cfg: cfg2, hostId }
}

// ---------- 给用户看 ----------

const LABELS: Record<string, string> = {
  name: '名称',
  host: '地址',
  port: 'SSH 端口',
  username: '用户名',
  login: '登录方式',
  jumpHostId: '跳板机',
  alias: 'SSH 别名',
  dockerCmd: 'Docker 命令',
  tmux: '持久终端',
  webPages: '终端里的网页',
  autoDiscover: '自动查找新 IP',
  discoverRanges: '额外查找范围',
  autoRoutes: '自动记录线路',
  defaultDir: '默认目录',
  mac: '网卡 MAC 地址',
  wolBroadcast: '唤醒广播地址',
  wolRelayHostId: '唤醒中转主机',
  notes: '备注',
  sharedGroupId: '所属分组',
  isSharedHost: '公用机标记',
  isAdmin: '管理员标记',
  'moonlight.enabled': '远程桌面开关',
  'moonlight.host': '串流地址',
  'moonlight.app': '串流应用',
  'moonlight.bitrate': '串流码率',
  'moonlight.absoluteMouse': '鼠标模式',
  'moonlight.extraArgs': 'Moonlight 参数',
  'sunshine.webPort': 'Sunshine 端口',
  'sunshine.username': 'Sunshine 账号',
  'sunshine.password': 'Sunshine 密码',
  'sunshine.restartCmd': '重启 Sunshine 的命令'
}

function showValue(cfg: FullConfig, path: string, side: Side): string {
  if (!('v' in side)) return '已删除'
  const v = side.v as never
  const [kind, , field, sub] = path.split('/')
  if (kind === 'h' && !field) return '保留'
  if (kind === 'k') return `密钥「${(v as { name: string }).name}」`
  if (kind === 's' || field === 'snippets') return `${(v as Snippet).name}：${(v as Snippet).command}`
  if (field === 'forwards' && sub) {
    const f = v as PortForward
    return `${f.name || '未命名'}：本机 ${f.localPort || '随机'} → ${f.remoteHost}:${f.remotePort}`
  }
  if (field === 'routes') return [(v as HostRoute).label, (v as HostRoute).address, (v as HostRoute).port].filter(Boolean).join(' ')
  if (field === 'login') {
    const l = v as Pick<HostConfig, 'auth' | 'keyId'>
    return l.auth === 'password' ? '用密码登录（密码不显示）' : `用密钥「${cfg.keys.find((k) => k.id === l.keyId)?.name ?? '未选择'}」登录`
  }
  if (field === 'sunshine.password') return '（密码，不显示）'
  if (field === 'jumpHostId' || field === 'wolRelayHostId') return cfg.hosts.find((h) => h.id === (v as string))?.name ?? '已删除的主机'
  if (field === 'webPages') return v === 'open' ? '直接打开' : v === 'off' ? '不提示' : '提示在本机打开'
  if (field === 'sharedGroupId') return cfg.sharedGroups?.find((g) => g.id === (v as string))?.name ?? '已退出的分组'
  if (typeof v === 'boolean') return v ? '开' : '关'
  const text = typeof v === 'string' ? v : JSON.stringify(v)
  return text === '' ? '（空）' : text.length > 200 ? `${text.slice(0, 200)}…` : text
}

/** 去掉密码后的冲突列表，给界面用 */
export function publicConflicts(cfg: FullConfig, meId?: string): SyncConflict[] {
  const who = (by: string): string => (by === meId ? '这台电脑' : (cfg.syncMeta?.names[by] ?? '另一台电脑'))
  return (cfg.syncConflicts ?? []).map((c) => {
    const [kind, , field, sub] = c.path.split('/')
    const item = (c.win.v ?? c.lose.v) as { name?: string; label?: string } | undefined
    const what =
      kind === 'k'
        ? 'SSH 密钥'
        : kind === 's'
          ? '通用快捷命令'
          : kind === 'c'
            ? '组网中继节点'
            : !field
              ? '一边删了，一边改过'
              : sub
                ? `${field === 'forwards' ? '端口转发' : field === 'snippets' ? '快捷命令' : '手动添加的线路'}「${item?.name ?? item?.label ?? ''}」`
                : (LABELS[field] ?? field)
    return {
      id: c.id,
      hostName: cfg.hosts.find((h) => h.id === hostOf(c.path))?.name,
      what,
      current: { device: who(c.win.by), at: c.win.t, text: showValue(cfg, c.path, c.win) },
      other: { device: who(c.lose.by), at: c.lose.t, text: showValue(cfg, c.path, c.lose) }
    }
  })
}
