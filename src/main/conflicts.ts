// 上传 / 下载前先看目标位置有没有同名的东西，有就让界面问用户：保留两份、覆盖还是跳过
import { promises as fs } from 'node:fs'
import { basename, join, posix } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ConflictPolicy, EnqueueResult, TransferJob } from '../shared/types'
import * as sftp from './sftp'
import * as transfers from './transfers'

interface Pending {
  hostId: string
  direction: 'up' | 'down'
  sources: string[]
  dest: string
}

/** 等用户选择的请求。界面重新加载后可能没人来答，只留最近的几个 */
const pending = new Map<string, Pending>()
const KEEP_PENDING = 20
/** 检查同名文件最多等这么久：连接不通时不要一直卡着 */
const CHECK_MS = 8000

function start(p: Pending, policy: ConflictPolicy): TransferJob {
  return p.direction === 'up'
    ? transfers.enqueueUpload(p.hostId, p.sources, p.dest, policy)
    : transfers.enqueueDownload(p.hostId, p.sources, p.dest, policy)
}

async function existingNames(p: Pending, names: string[]): Promise<Set<string>> {
  if (p.direction === 'up') return new Set(await sftp.existing(p.hostId, p.dest, names, CHECK_MS))
  const found = await Promise.all(
    names.map((n) =>
      fs.lstat(join(p.dest, n)).then(
        () => n,
        () => null
      )
    )
  )
  return new Set(found.filter((n): n is string => n !== null))
}

export async function enqueue(hostId: string, direction: 'up' | 'down', sources: string[], dest: string): Promise<EnqueueResult> {
  if (!sources.length) throw new Error('没有选择文件')
  const p: Pending = { hostId, direction, sources, dest }
  const names = sources.map((s) => (direction === 'up' ? basename(s) : posix.basename(s)))
  let taken: Set<string>
  try {
    taken = await existingNames(p, [...new Set(names)])
  } catch {
    // 连不上：照样加入队列（连上后会自动开始），但按「保留两份」处理，不会悄悄覆盖
    return { job: start(p, 'rename'), unchecked: true }
  }
  // 前面排着队、还没传到那里的，以及这次选中的几项之间重名的，也算
  for (const n of transfers.pendingNames(hostId, direction, dest)) taken.add(n)
  const dup = names.filter((n, i) => names.indexOf(n) !== i)
  const clash = [...new Set(names.filter((n) => taken.has(n) || dup.includes(n)))]
  // 没有同名的也用「保留两份」：检查之后、开始传之前别处新建了同名文件时，同样不会被覆盖
  if (!clash.length) return { job: start(p, 'rename') }
  const id = randomUUID()
  pending.set(id, p)
  for (const old of [...pending.keys()].slice(0, Math.max(0, pending.size - KEEP_PENDING))) pending.delete(old)
  return { conflict: { id, direction, dest, names: clash, total: sources.length } }
}

/** 用户的选择；policy 为 null 表示不传了 */
export function resolve(id: string, policy: ConflictPolicy | null): TransferJob | null {
  const p = pending.get(id)
  if (!p) throw new Error('这次传输已经处理过了，请重新选择文件')
  pending.delete(id)
  if (policy === null) return null
  if (!['overwrite', 'skip', 'rename'].includes(policy)) throw new Error('没有这种处理方式')
  return start(p, policy)
}
