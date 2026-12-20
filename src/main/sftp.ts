// SFTP 文件浏览与传输
import type { Client, SFTPWrapper, Stats } from 'ssh2'
import { posix } from 'node:path'
import type { SftpEntry } from '../shared/types'
import { getShared, exec, q } from './ssh'
import { store } from './store'
import * as transfers from './transfers'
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
  if (store.getHost(hostId).os === 'windows') {
    const s = await sftp(hostId)
    for (const p of paths) await removeTree(s, p)
    return
  }
  const r = await exec(hostId, `rm -rf -- ${paths.map(q).join(' ')}`, { timeoutMs: 120000 })
  if (r.code !== 0) throw new Error(r.stderr || '删除失败')
}

/** 用 SFTP 递归删除（Windows 主机用；符号链接只删链接本身） */
async function removeTree(s: SFTPWrapper, path: string): Promise<void> {
  const st = await cb<Stats>((d) => s.lstat(path, d))
  if (((st.mode ?? 0) & 0o170000) === 0o040000) {
    const list = await cb<{ filename: string }[]>((d) => s.readdir(path, d as never))
    for (const e of list) if (e.filename !== '.' && e.filename !== '..') await removeTree(s, posix.join(path, e.filename))
    await cb<void>((d) => s.rmdir(path, d))
  } else {
    await cb<void>((d) => s.unlink(path, d))
  }
}

/** 上传本地文件或文件夹到远程目录（经传输队列，等传完；界面用 transfers.enqueueUpload 不等待） */
export async function upload(hostId: string, localPaths: string[], remoteDir: string): Promise<void> {
  await transfers.wait(transfers.enqueueUpload(hostId, localPaths, remoteDir).id)
}

/** 下载远程文件或文件夹到本地目录（经传输队列，等传完） */
export async function download(hostId: string, remotePaths: string[], localDir: string): Promise<void> {
  await transfers.wait(transfers.enqueueDownload(hostId, remotePaths, localDir).id)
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
