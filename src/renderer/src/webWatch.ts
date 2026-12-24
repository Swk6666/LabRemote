// 盯着一个终端的输出，新出现「http://localhost:端口」时通知。
// 读的是 xterm 里已经排好的文字，不是原始输出：颜色、光标移动、tmux 重画都已经处理完了。
import type { IDisposable, Terminal } from '@xterm/xterm'
import { findLocalUrls, type LocalUrl } from '../../shared/web-url'

/** 输出停不停都隔这么久看一次 */
const SCAN_MS = 250
/** 一次刷过去太多时，只看最后这么多行 */
const MAX_LINES = 2000

export function watchUrls(term: Terminal, onFound: (found: LocalUrl[]) => void): IDisposable {
  let timer: ReturnType<typeof setTimeout> | null = null
  /** 上次看到哪一行（普通屏幕才有；行被挤出回滚区时 xterm 会自动调整） */
  let mark: ReturnType<Terminal['registerMarker']> | undefined
  /** 上次看的时候，每个端口的地址在屏幕上出现了几次、最下面一次在哪一行 */
  let before = new Map<number, { count: number; row: number }>()
  /** 用户自己敲的命令（例如 curl http://localhost:8080）不算程序打印的 */
  const typed: string[] = []

  const lineAt = (start: number): { text: string; next: number } => {
    const buf = term.buffer.active
    let text = ''
    let y = start
    do {
      const next = buf.getLine(y + 1)?.isWrapped
      text += buf.getLine(y)?.translateToString(!next) ?? ''
      y++
      if (!next) break
    } while (y < buf.length)
    return { text, next: y }
  }
  const startOf = (y: number): number => {
    while (y > 0 && term.buffer.active.getLine(y)?.isWrapped) y--
    return y
  }

  const scan = (): void => {
    timer = null
    const buf = term.buffer.active
    // 光标所在的行可能还没写完（或者用户正在输入），先不看
    const cursor = startOf(buf.baseY + buf.cursorY)
    const found: LocalUrl[] = []
    const now = new Map<number, { count: number; row: number; urls: LocalUrl[] }>()
    const read = (from: number, to: number, each: (u: LocalUrl, row: number) => void): void => {
      for (let y = from; y < to; ) {
        const { text, next } = lineAt(y)
        if (y !== cursor && text.includes('://') && !typed.some((t) => text.startsWith(t))) for (const u of findLocalUrls(text)) each(u, y)
        y = next
      }
    }

    const top = startOf(buf.baseY)
    if (buf.type === 'normal') {
      // 上次之后滚出屏幕的部分
      const last = mark && !mark.isDisposed ? mark.line : 0
      read(startOf(Math.max(last, top - MAX_LINES, 0)), top, (u) => found.push(u))
      mark?.dispose()
      mark = term.registerMarker(cursor - (buf.baseY + buf.cursorY))
    }
    // 屏幕上的部分会反复看到（tmux 每次都重画）：次数变多了，或者出现在更靠下的地方，才是新打印的
    read(top, buf.baseY + term.rows, (u, row) => {
      const e = now.get(u.port) ?? { count: 0, row: -1, urls: [] }
      now.set(u.port, { count: e.count + 1, row, urls: [...e.urls, u] })
    })
    for (const [port, e] of now) {
      const b = before.get(port)
      if (!b || e.count > b.count || e.row > b.row) found.push(...e.urls)
    }
    before = now
    if (found.length) onFound(found)
  }

  const subs = [
    term.onWriteParsed(() => {
      timer ??= setTimeout(scan, SCAN_MS)
    }),
    term.onData((d) => {
      if (d !== '\r') return
      const buf = term.buffer.active
      const text = lineAt(startOf(buf.baseY + buf.cursorY)).text.trimEnd()
      if (!text.includes('://') || typed.includes(text)) return
      typed.push(text)
      if (typed.length > 50) typed.shift()
    })
  ]
  return {
    dispose: () => {
      if (timer) clearTimeout(timer)
      for (const s of subs) s.dispose()
      mark?.dispose()
    }
  }
}
