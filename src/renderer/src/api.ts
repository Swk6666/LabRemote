import type { Api } from '../../shared/api'
import { CONTROL_CALLS, NEED_REAL_NAME } from '../../shared/real-name'

declare global {
  interface Window {
    api: Api
  }
}

/** 弹窗问真名（App 里设置）；填好返回 true，取消返回 false */
let askRealName: (hostId: string) => Promise<boolean> = async () => false
export const setRealNameAsker = (f: typeof askRealName): void => {
  askRealName = f
}

type AnyFn = (...args: unknown[]) => Promise<unknown>

/** 在公用机上动手的操作：主进程说还没填真名时弹窗问，填完接着做刚才的操作 */
function withRealName(src: Api): Api {
  const out = { ...src } as unknown as Record<string, Record<string, AnyFn>>
  for (const name of CONTROL_CALLS) {
    const [group, fn] = name.split(':')
    const raw = out[group][fn]
    out[group] = {
      ...out[group],
      [fn]: async (...args) => {
        try {
          return await raw(...args)
        } catch (e) {
          if (!(e instanceof Error) || !e.message.startsWith(NEED_REAL_NAME)) throw e
          const hostId = typeof args[0] === 'string' ? args[0] : (args[0] as { hostId: string }).hostId
          if (!(await askRealName(hostId))) throw new Error('没有填写真名，已取消')
          return raw(...args)
        }
      }
    }
  }
  return out as unknown as Api
}

export const api: Api = withRealName(window.api)

// 所有终端共用一个数据订阅，按终端 id 分发；在处理函数注册前到达的数据先缓存
type DataFn = (d: Uint8Array) => void
type ExitFn = (reason: string, lost: boolean, code: number | null) => void
const dataHandlers = new Map<string, DataFn>()
const exitHandlers = new Map<string, ExitFn>()
const pendingData = new Map<string, Uint8Array[]>()
const pendingExit = new Map<string, [string, boolean, number | null]>()

api.term.onData((id, data) => {
  const h = dataHandlers.get(id)
  if (h) h(data)
  else {
    const list = pendingData.get(id) ?? []
    list.push(data)
    pendingData.set(id, list)
  }
})
api.term.onExit((id, reason, lost, code) => {
  const h = exitHandlers.get(id)
  if (h) h(reason, !!lost, code ?? null)
  else pendingExit.set(id, [reason, !!lost, code ?? null])
})

/** 攒够这么多再确认一次，不用每一小段都发消息 */
const ACK_BATCH = 64 * 1024
/** 窗口最小化 / 被挡住时浏览器会放慢定时器，终端处理得很慢：积压在这个范围内先确认，不拖慢服务器上的程序（xterm 积压到 50 MB 才会丢弃） */
const HIDDEN_BACKLOG = 32 * 1024 * 1024

/** 把输出写进终端，处理完后告诉主进程，让它知道能不能继续读 */
export function termWriter(id: string, write: (d: Uint8Array, done: () => void) => void): DataFn {
  let backlog = 0
  let acked = 0
  const ack = (n: number): void => {
    acked += n
    if (acked < ACK_BATCH) return
    api.term.ack(id, acked)
    acked = 0
  }
  return (d) => {
    const early = document.hidden && backlog < HIDDEN_BACKLOG
    backlog += d.length
    if (early) ack(d.length)
    write(d, () => {
      backlog -= d.length
      if (!early) ack(d.length)
    })
  }
}

export function subscribeTerm(id: string, onData: DataFn, onExit: ExitFn): () => void {
  dataHandlers.set(id, onData)
  exitHandlers.set(id, onExit)
  for (const d of pendingData.get(id) ?? []) onData(d)
  pendingData.delete(id)
  const pe = pendingExit.get(id)
  if (pe) {
    pendingExit.delete(id)
    onExit(pe[0], pe[1], pe[2])
  }
  return () => {
    dataHandlers.delete(id)
    exitHandlers.delete(id)
  }
}

export function formatBytes(n: number, digits = 1): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)))
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : digits)} ${units[i]}`
}

export function formatDuration(sec: number): string {
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  if (d) return `${d} 天 ${h} 小时`
  if (h) return `${h} 小时 ${m} 分`
  return `${m} 分钟`
}

/** 相对时间：刚刚 / 5 分钟前 / 3 小时前 / 2 天前 */
export function formatAgo(ms: number): string {
  if (!ms) return '-'
  const sec = Math.max(0, (Date.now() - ms) / 1000)
  if (sec < 60) return '刚刚'
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`
  if (sec < 86400) return `${Math.floor(sec / 3600)} 小时前`
  return `${Math.floor(sec / 86400)} 天前`
}

export function formatTime(ms: number): string {
  if (!ms) return '-'
  const d = new Date(ms)
  const pad = (x: number): string => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
