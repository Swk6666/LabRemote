// 本地端口转发：127.0.0.1:本地端口 -> 服务器上的 remoteHost:remotePort
import net from 'node:net'
import { EventEmitter } from 'node:events'
import type { ActiveForward, PortForward } from '../shared/types'
import { forwardOut } from './ssh'
import { store } from './store'

interface Running {
  server: net.Server
  info: ActiveForward
  sockets: Set<net.Socket>
}

const running = new Map<string, Running>()
export const forwardEvents = new EventEmitter()

const keyOf = (hostId: string, forwardId: string): string => `${hostId}:${forwardId}`

export function listActive(): ActiveForward[] {
  return [...running.values()].map((r) => ({ ...r.info }))
}

function changed(): void {
  forwardEvents.emit('changed', listActive())
}

export async function startForward(hostId: string, fw: PortForward): Promise<ActiveForward> {
  const key = keyOf(hostId, fw.id)
  const existing = running.get(key)
  if (existing) return { ...existing.info }

  const sockets = new Set<net.Socket>()
  const info: ActiveForward = { hostId, forwardId: fw.id, localPort: 0, connections: 0 }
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
  changed()
  return { ...info }
}

export function stopForward(hostId: string, forwardId: string): void {
  const key = keyOf(hostId, forwardId)
  const r = running.get(key)
  if (!r) return
  running.delete(key)
  for (const s of r.sockets) s.destroy()
  r.server.close()
  changed()
}

export function stopAllForHost(hostId: string): void {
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

/** 启动主机上所有标记为自动启动的转发 */
export async function autoStart(hostId: string): Promise<void> {
  for (const fw of store.getHost(hostId).forwards.filter((f) => f.autoStart)) {
    await startForward(hostId, fw).catch(() => {})
  }
}
