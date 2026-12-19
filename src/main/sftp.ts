// SFTP 文件浏览与传输
import type { Client, SFTPWrapper, Stats } from 'ssh2'
import { promises as fs } from 'node:fs'
import { basename, join } from 'node:path'
import { posix } from 'node:path'
import { EventEmitter } from 'node:events'
import type { SftpEntry, TransferProgress } from '../shared/types'
import { getShared, exec, q } from './ssh'

export const transferEvents = new EventEmitter()
const sftpCache = new WeakMap<Client, Promise<SFTPWrapper>>()

async function sftp(hostId: string): Promise<SFTPWrapper> {
  const c = await getShared(hostId)
  let p = sftpCache.get(c)
  if (!p) {
    p = new Promise<SFTPWrapper>((resolve, reject) => c.sftp((err, s) => (err ? reject(err) : resolve(s))))
    p.catch(() => sftpCache.delete(c))
    sftpCache.set(c, p)
    p.then((s) => s.on('close', () => sftpCache.delete(c))).catch(() => {})
  }
  return p
}

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFLNK = 0o120000

function cb<T>(fn: (done: (err: Error | null | undefined, v?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => fn((err, v) => (err ? reject(err) : resolve(v as T))))
}

export async function realpath(hostId: string, path: string): Promise<string> {
  const s = await sftp(hostId)
  return cb<string>((d) => s.realpath(path || '.', d))
}

export async function list(hostId: string, path: string): Promise<{ path: string; entries: SftpEntry[] }> {
  const s = await sftp(hostId)
  const dir = !path || path === '~' ? await realpath(hostId, '.') : path
  const items = await cb<{ filename: string; attrs: Stats }[]>((d) => s.readdir(dir, d as never))
  const entries: SftpEntry[] = await Promise.all(
    items.map(async (it) => {
      const full = posix.join(dir, it.filename)
      const mode = it.attrs.mode ?? 0
      const isLink = (mode & S_IFMT) === S_IFLNK
      let isDir = (mode & S_IFMT) === S_IFDIR
      if (isLink) {
        try {
          const st = await cb<Stats>((d) => s.stat(full, d))
          isDir = ((st.mode ?? 0) & S_IFMT) === S_IFDIR
        } catch {
          /* 坏链接 */
        }
      }
      return { name: it.filename, path: full, isDir, isLink, size: it.attrs.size ?? 0, mtime: (it.attrs.mtime ?? 0) * 1000, mode }
    })
  )
  entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))
  return { path: dir, entries }
}

export async function mkdir(hostId: string, path: string): Promise<void> {
  const s = await sftp(hostId)
  await cb<void>((d) => s.mkdir(path, d))
}

export async function rename(hostId: string, from: string, to: string): Promise<void> {
  const s = await sftp(hostId)
  await cb<void>((d) => s.rename(from, to, d))
}

export async function remove(hostId: string, paths: string[]): Promise<void> {
  for (const p of paths) {
    if (!p || p === '/' || p === '~' || !p.startsWith('/')) throw new Error(`拒绝删除：${p}`)
  }
  const r = await exec(hostId, `rm -rf -- ${paths.map(q).join(' ')}`, { timeoutMs: 120000 })
  if (r.code !== 0) throw new Error(r.stderr || '删除失败')
}

let seq = 0
function progress(p: TransferProgress): void {
  transferEvents.emit('progress', { ...p })
}

async function walkLocal(dir: string): Promise<{ file: string; rel: string; size: number }[]> {
  const out: { file: string; rel: string; size: number }[] = []
  const walk = async (abs: string, rel: string): Promise<void> => {
    for (const e of await fs.readdir(abs, { withFileTypes: true })) {
      const a = join(abs, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) await walk(a, r)
      else if (e.isFile()) out.push({ file: a, rel: r, size: (await fs.stat(a)).size })
    }
  }
  await walk(dir, '')
  return out
}

async function ensureRemoteDir(s: SFTPWrapper, dir: string, made: Set<string>): Promise<void> {
  if (made.has(dir) || dir === '/' || dir === '.') return
  await ensureRemoteDir(s, posix.dirname(dir), made)
  // 目录已存在时 mkdir 会报错，忽略即可
  await new Promise<void>((resolve) => s.mkdir(dir, () => resolve()))
  made.add(dir)
}

/** 上传本地文件或文件夹到远程目录 */
export async function upload(hostId: string, localPaths: string[], remoteDir: string): Promise<void> {
  const s = await sftp(hostId)
  for (const local of localPaths) {
    const st = await fs.stat(local)
    const name = basename(local)
    const files = st.isDirectory()
      ? (await walkLocal(local)).map((f) => ({ ...f, rel: `${name}/${f.rel}` }))
      : [{ file: local, rel: name, size: st.size }]
    const total = files.reduce((a, f) => a + f.size, 0)
    const id = `x${++seq}`
    const made = new Set<string>()
    let base = 0
    progress({ id, name, direction: 'up', transferred: 0, total, done: false })
    try {
      if (st.isDirectory()) await ensureRemoteDir(s, posix.join(remoteDir, name), made)
      for (const f of files) {
        const target = posix.join(remoteDir, f.rel)
        await ensureRemoteDir(s, posix.dirname(target), made)
        await cb<void>((d) =>
          s.fastPut(f.file, target, { step: (t) => progress({ id, name, direction: 'up', transferred: base + t, total, done: false }) }, d)
        )
        base += f.size
      }
      progress({ id, name, direction: 'up', transferred: total, total, done: true })
    } catch (e) {
      progress({ id, name, direction: 'up', transferred: base, total, done: true, error: (e as Error).message })
      throw e
    }
  }
}

async function walkRemote(s: SFTPWrapper, dir: string, rel: string, out: { path: string; rel: string; size: number }[]): Promise<void> {
  const items = await cb<{ filename: string; attrs: Stats }[]>((d) => s.readdir(dir, d as never))
  for (const it of items) {
    const p = posix.join(dir, it.filename)
    const r = `${rel}/${it.filename}`
    const kind = (it.attrs.mode ?? 0) & S_IFMT
    if (kind === S_IFDIR) await walkRemote(s, p, r, out)
    else if (kind !== S_IFLNK) out.push({ path: p, rel: r, size: it.attrs.size ?? 0 })
  }
}

/** 下载远程文件或文件夹到本地目录 */
export async function download(hostId: string, remotePaths: string[], localDir: string): Promise<void> {
  const s = await sftp(hostId)
  for (const remote of remotePaths) {
    const st = await cb<Stats>((d) => s.stat(remote, d))
    const name = posix.basename(remote)
    const isDir = ((st.mode ?? 0) & S_IFMT) === S_IFDIR
    const files: { path: string; rel: string; size: number }[] = []
    if (isDir) await walkRemote(s, remote, name, files)
    else files.push({ path: remote, rel: name, size: st.size ?? 0 })
    const total = files.reduce((a, f) => a + f.size, 0)
    const id = `x${++seq}`
    let base = 0
    progress({ id, name, direction: 'down', transferred: 0, total, done: false })
    try {
      if (isDir) await fs.mkdir(join(localDir, name), { recursive: true })
      for (const f of files) {
        const target = join(localDir, ...f.rel.split('/'))
        await fs.mkdir(join(target, '..'), { recursive: true })
        await cb<void>((d) =>
          s.fastGet(f.path, target, { step: (t) => progress({ id, name, direction: 'down', transferred: base + t, total, done: false }) }, d)
        )
        base += f.size
      }
      progress({ id, name, direction: 'down', transferred: total, total, done: true })
    } catch (e) {
      progress({ id, name, direction: 'down', transferred: base, total, done: true, error: (e as Error).message })
      throw e
    }
  }
}

export async function readText(hostId: string, path: string, maxBytes = 512 * 1024): Promise<string> {
  const s = await sftp(hostId)
  const st = await cb<Stats>((d) => s.stat(path, d))
  if ((st.size ?? 0) > maxBytes) throw new Error(`文件太大（${Math.round((st.size ?? 0) / 1024)} KB），请下载后查看`)
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    s.createReadStream(path)
      .on('data', (d: Buffer) => chunks.push(d))
      .on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      .on('error', reject)
  })
}

export async function writeText(hostId: string, path: string, content: string): Promise<void> {
  const s = await sftp(hostId)
  await cb<void>((d) => s.writeFile(path, content, d))
}
