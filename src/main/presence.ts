// 远程桌面走的是 Moonlight，服务器上看不出是谁。用公用机的桌面时，顺着 SSH 在那边留一个带身份标记的小进程，
// 管理员的「谁在用」里就能看到是谁。断开远程桌面它马上退出；网络断了，90 秒收不到消息也会自己退出
import type { ClientChannel } from 'ssh2'
import { isPublicMachine } from '../shared/real-name'
import { markEnv } from './marker'
import { moonlightEvents } from './moonlight'
import { getShared } from './ssh'
import { store } from './store'
import { DESKTOP_TAG } from './usage-parse'

const HOLD = `bash -c 'while read -r -t 90 _; do :; done' ${DESKTOP_TAG}`

interface Presence {
  timer: ReturnType<typeof setInterval>
  ch?: ClientChannel
  opening: boolean
}
const held = new Map<string, Presence>()

function open(hostId: string, p: Presence): void {
  if (p.opening || p.ch) return
  p.opening = true
  getShared(hostId)
    .then(
      (c) =>
        new Promise<void>((resolve, reject) =>
          c.exec(HOLD, { env: markEnv(hostId) }, (err, ch) => {
            if (err) return reject(err)
            ch.on('close', () => {
              if (p.ch === ch) p.ch = undefined
            })
            ch.on('error', () => {})
            ch.resume()
            ch.stderr.resume()
            // 打开的这一会儿里远程桌面已经结束了
            if (held.get(hostId) !== p) ch.end()
            else p.ch = ch
            resolve()
          })
        )
    )
    // 连不上就等下一轮再试，不影响远程桌面本身
    .catch(() => {})
    .finally(() => {
      p.opening = false
    })
}

function start(hostId: string): void {
  const h = store.getHost(hostId)
  if (held.has(hostId) || !isPublicMachine(h) || (h.os && h.os !== 'linux')) return
  const p: Presence = {
    opening: false,
    timer: setInterval(() => {
      if (p.ch) p.ch.write('\n')
      else open(hostId, p)
    }, 30_000)
  }
  held.set(hostId, p)
  open(hostId, p)
}

function stop(hostId: string): void {
  const p = held.get(hostId)
  if (!p) return
  held.delete(hostId)
  clearInterval(p.timer)
  p.ch?.end()
}

export function initPresence(): void {
  moonlightEvents.on('state', (s: { hostId: string; running: boolean }) => (s.running ? start(s.hostId) : stop(s.hostId)))
}
