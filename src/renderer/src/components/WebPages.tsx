// 终端里出现 http://localhost:端口 时，提示把服务器上的网页在本机打开
import { useCallback, useRef, useState } from 'react'
import type { WebPage } from '../../../shared/types'
import { betterUrl, parseLocalUrl, type LocalUrl } from '../../../shared/web-url'
import { api, errMsg } from '../api'
import { useApp } from '../context'
import { AsyncButton, Icon, useUi } from './ui'

interface Offer {
  port: number
  url: string
  owner: WebPage['owner']
}

/** 有的程序换了端口后，最后仍然打印原来的端口；刚发现过这个终端自己的网页时，不再提别人占着的那个 */
const OWN_MS = 60_000
/** 自动打开过的网页（主机、端口、编号）：两个标签连着同一个会话时只开一次 */
const autoOpened = new Set<string>()

export interface WebPages {
  offers: Offer[]
  /** 终端里新出现了这些地址；old 表示是重新连上时屏幕上本来就有的，只提示、不自动打开 */
  found: (list: LocalUrl[], old: boolean) => void
  /** 打开终端里点到的链接；不是本机网页地址就返回 false */
  openLink: (url: string) => boolean
  open: (o: Offer) => Promise<void>
  /** 打开，并且以后这台主机的网页都直接打开 */
  openAlways: (o: Offer) => Promise<void>
  dismiss: (port: number) => void
  clear: () => void
}

export function useWebPages(hostId: string, session: () => string | undefined): WebPages {
  const { config } = useApp()
  const { toast } = useUi()
  const [offers, setOffers] = useState<Offer[]>([])
  const host = config.hosts.find((h) => h.id === hostId)
  const hostRef = useRef(host)
  hostRef.current = host
  /** 正在核对的端口，和目前见到的最合适的地址 */
  const checking = useRef(new Map<number, string>())
  /** 每个端口上次核对到的是哪一次监听：同一次只提示一回，程序重新启动后再提示 */
  const seen = useRef(new Map<number, string>())
  const ownAt = useRef(0)

  const dismiss = useCallback((port: number) => setOffers((os) => os.filter((o) => o.port !== port)), [])
  const clear = useCallback(() => setOffers([]), [])

  const openUrl = useCallback(
    async (url: string): Promise<void> => {
      const local = await api.forward.openPage(hostId, url, session())
      const port = parseLocalUrl(url)?.port
      setOffers((os) => os.filter((o) => o.port !== port))
      toast(`已在浏览器打开 ${local}`, 'ok')
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hostId, toast]
  )

  const check = async (port: number, first: string, old: boolean): Promise<void> => {
    const known = checking.current.get(port)
    if (known) {
      checking.current.set(port, betterUrl(known, first))
      return
    }
    checking.current.set(port, first)
    let page: WebPage | null = null
    try {
      page = await api.forward.findPage(hostId, port, session())
    } catch {
      /* 连接断了之类：不打扰，链接仍然可以点 */
    }
    const url = checking.current.get(port) ?? first
    checking.current.delete(port)
    if (!page) return dismiss(port)

    const key = page.key ?? 'unknown'
    if (seen.current.get(port) === key) {
      setOffers((os) => os.map((o) => (o.port === port ? { ...o, url: betterUrl(o.url, url) } : o)))
      return
    }
    if (page.owner === 'other' && Date.now() - ownAt.current < OWN_MS) return
    seen.current.set(port, key)
    if (page.owner === 'self') {
      ownAt.current = Date.now()
      setOffers((os) => os.filter((o) => o.owner !== 'other'))
    }
    if (hostRef.current?.webPages === 'open' && page.owner !== 'other' && !old) {
      const id = `${hostId}:${port}:${key}`
      if (autoOpened.has(id)) return
      autoOpened.add(id)
      dismiss(port)
      try {
        return await openUrl(url)
      } catch (e) {
        toast(errMsg(e), 'error')
      }
    }
    const owner = page.owner
    setOffers((os) => [...os.filter((o) => o.port !== port), { port, url, owner }].slice(-3))
  }

  const found = (list: LocalUrl[], old: boolean): void => {
    if (hostRef.current?.webPages === 'off') return
    const best = new Map<number, string>()
    for (const u of list) best.set(u.port, best.has(u.port) ? betterUrl(best.get(u.port)!, u.url) : u.url)
    for (const [port, url] of best) void check(port, url, old)
  }

  const open = async (o: Offer): Promise<void> => {
    dismiss(o.port)
    await openUrl(o.url)
  }

  return {
    offers,
    found,
    openLink: (url) => {
      if (!parseLocalUrl(url)) return false
      openUrl(url).catch((e) => toast(errMsg(e), 'error'))
      return true
    },
    open,
    openAlways: async (o) => {
      if (hostRef.current) await api.config.saveHost({ ...hostRef.current, webPages: 'open' })
      await open(o)
    },
    dismiss,
    clear
  }
}

export function WebOffers({ web, onDone }: { web: WebPages; onDone: () => void }) {
  if (!web.offers.length) return null
  return (
    <div className="web-offers">
      {web.offers.map((o) => (
        <div key={o.port} className="web-offer">
          <div className="web-offer-text">
            <b>服务器上有网页可以打开</b>
            <span className="mono" title={o.url}>
              {o.url}
            </span>
            {o.owner === 'other' && <span className="warn-text">占用这个端口的程序不是在这个终端里启动的，可能是别人的网页</span>}
          </div>
          <div className="web-offer-actions">
            {o.owner !== 'other' && (
              <AsyncButton className="small" title="打开，并且以后这台主机的网页都直接打开；可以在主机设置里改回来" onClick={() => web.openAlways(o).finally(onDone)}>
                以后直接打开
              </AsyncButton>
            )}
            <AsyncButton className="small primary" onClick={() => web.open(o).finally(onDone)}>
              在本机打开
            </AsyncButton>
            <button
              className="btn small ghost"
              title="不用"
              onClick={() => {
                web.dismiss(o.port)
                onDone()
              }}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}
