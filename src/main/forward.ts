// 本地端口转发：127.0.0.1:本地端口 -> 服务器上的 remoteHost:remotePort
import net from 'node:net'
import { EventEmitter } from 'node:events'
import type { ActiveForward, ForwardFailure, PortForward } from '../shared/types'
import { forwardOut, sshEvents } from './ssh'
import { store } from './store'

interface Running {
  server: net.Server
  info: ActiveForward
  sockets: Set<net.Socket>
}

const running = new Map<string, Running>()
/** 没能自动启动的转发和原因，启动成功或规则改了就清掉 */
const failures = new Map<string, ForwardFailure>()
/** 这次运行里已经启动过的转发：之后手动停掉的，不会因为又连了一次就自己启动 */
const started = new Set<string>()
/** 事件：changed(ActiveForward[])、failures(ForwardFailure[])、autoFailed(ForwardFailure) */
export const forwardEvents = new EventEmitter()

const keyOf = (hostId: string, forwardId: string): string => `${hostId}:${forwardId}`

export function listActive(): ActiveForward[] {
  return [...running.values()].map((r) => ({ ...r.info }))
}

function changed(): void {
  forwardEvents.emit('changed', listActive())
}

export function listFailures(): ForwardFailure[] {
  return [...failures.values()]
}

function setFailure(key: string, f: ForwardFailure | null): void {
  if (f) failures.set(key, f)
  else if (!failures.delete(key)) return
  forwardEvents.emit('failures', listFailures())
}

export async function startForward(hostId: string, fw: PortForward): Promise<ActiveForward> {
  const key = keyOf(hostId, fw.id)
  const existing = running.get(key)
  if (existing) return { ...existing.info }

  const sockets = new Set<net.Socket>()
  const info: ActiveForward = { hostId, forwardId: fw.id, localPort: 0, connections: 0 }
  if (fw.id.startsWith('__')) info.temp = { name: fw.name, remoteHost: fw.remoteHost, remotePort: fw.remotePort, scheme: fw.scheme }
  const server = net.createServer((sock) => {
    sockets.add(sock)
    info.connections++
    changed()
    sock.on('error', () => {})
    sock.on('close', () => {
      sockets.delete(sock)
      info.connections = Math.max(0, info.connections - 1)
      changed()
    })
    sock.pause()
    forwardOut(hostId, fw.remoteHost || '127.0.0.1', fw.remotePort)
      .then((stream) => {
        if (sock.destroyed) {
          stream.close()
          return
        }
        if (info.error) {
          info.error = undefined
          changed()
        }
        stream.on('error', () => sock.destroy())
        sock.pipe(stream).pipe(sock)
        sock.resume()
        sock.on('close', () => stream.close())
      })
      .catch((e: Error) => {
        info.error = e.message
        changed()
        sock.destroy()
      })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      reject(new Error(e.code === 'EADDRINUSE' ? `本地端口 ${fw.localPort} 已被占用，换一个端口或设为 0（随机）` : e.message))
    })
    server.listen(fw.localPort || 0, '127.0.0.1', () => resolve())
  })
  server.on('error', () => {})
  info.localPort = (server.address() as net.AddressInfo).port
  running.set(key, { server, info, sockets })
  started.add(key)
  setFailure(key, null)
  changed()
  return { ...info }
}

export function stopForward(hostId: string, forwardId: string): void {
  const key = keyOf(hostId, forwardId)
  setFailure(key, null)
  const r = running.get(key)
  if (!r) return
  running.delete(key)
  for (const s of r.sockets) s.destroy()
  r.server.close()
  changed()
}

export function stopAllForHost(hostId: string): void {
  for (const f of listFailures()) if (f.hostId === hostId) setFailure(keyOf(hostId, f.forwardId), null)
  for (const r of [...running.values()]) if (r.info.hostId === hostId) stopForward(hostId, r.info.forwardId)
}

export function stopAll(): void {
  for (const r of [...running.values()]) stopForward(r.info.hostId, r.info.forwardId)
}

export async function startById(hostId: string, forwardId: string): Promise<ActiveForward> {
  const fw = store.getHost(hostId).forwards.find((f) => f.id === forwardId)
  if (!fw) throw new Error('转发规则不存在')
  return startForward(hostId, fw)
}

/** 启动主机上标记为自动启动、这次运行里还没启动过的转发 */
async function autoStart(hostId: string): Promise<void> {
  const host = store.getFull().hosts.find((h) => h.id === hostId)
  for (const fw of host?.forwards ?? []) {
    const key = keyOf(hostId, fw.id)
    if (!fw.autoStart || started.has(key)) continue
    try {
      await startForward(hostId, fw)
    } catch (e) {
      const f: ForwardFailure = { hostId, forwardId: fw.id, name: fw.name, error: e instanceof Error ? e.message : String(e) }
      // 每次连接都会再试一次（端口可能已经空出来了），同样的原因只提醒一次
      const repeated = failures.get(key)?.error === f.error
      setFailure(key, f)
      if (!repeated) forwardEvents.emit('autoFailed', f)
    }
  }
}

/** 连上主机时（开终端、看文件、刷新概览……不管哪种系统）自动启动转发 */
export function initAutoStart(): void {
  sshEvents.on('connected', (hostId: string) => void autoStart(hostId))
}
