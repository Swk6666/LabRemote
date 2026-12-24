import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { TMUX_EXIT_DETACHED, TMUX_EXIT_GONE } from '../../../shared/types'
import { api, errMsg, subscribeTerm, termWriter } from '../api'
import { watchUrls } from '../webWatch'
import { useWebPages, WebOffers } from './WebPages'

/** 终端配色跟随外观：深色参考 macOS 深色系统色，浅色参考 GitHub Light（白色文字也看得清） */
const DARK_THEME = {
  background: '#19191b',
  foreground: '#e5e5ea',
  cursor: '#0a84ff',
  cursorAccent: '#19191b',
  selectionBackground: 'rgba(10, 132, 255, 0.38)',
  black: '#3a3a3c',
  red: '#ff6961',
  green: '#4cd472',
  yellow: '#ffd60a',
  blue: '#409cff',
  magenta: '#da8fff',
  cyan: '#64d2ff',
  white: '#d1d1d6',
  brightBlack: '#8e8e93',
  brightRed: '#ff8a80',
  brightGreen: '#7ee08f',
  brightYellow: '#ffe066',
  brightBlue: '#70b7ff',
  brightMagenta: '#e5adff',
  brightCyan: '#8fdfff',
  brightWhite: '#ffffff'
}
const LIGHT_THEME = {
  background: '#ffffff',
  foreground: '#1d1d1f',
  cursor: '#007aff',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(0, 122, 255, 0.22)',
  black: '#24292f',
  red: '#cf222e',
  green: '#1a8f36',
  yellow: '#7d4e00',
  blue: '#0550ae',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#d73a49',
  brightGreen: '#22a447',
  brightYellow: '#9a6700',
  brightBlue: '#0969da',
  brightMagenta: '#a475f9',
  brightCyan: '#3192aa',
  brightWhite: '#8c959f'
}
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)')
const currentTheme = (): typeof DARK_THEME => (darkQuery.matches ? DARK_THEME : LIGHT_THEME)

const isMac = window.api.platform === 'darwin'
const HINT_KEY = 'labremote.tmuxHintSeen'
const MAX_RETRY = 40
/** 连上已有会话后这么久之内看到的网页地址，算屏幕上本来就有的 */
const REDRAW_MS = 3000

type State = 'connecting' | 'open' | 'reconnecting' | 'closed' | 'done'

/** 解码 OSC 52 里的 base64（UTF-8） */
function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64)
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

export function TerminalView(props: {
  hostId: string
  command?: string
  cwd?: string
  input?: string
  once?: boolean
  persistent?: boolean
  session?: string
  active: boolean
  fontSize: number
  onSession?: (name: string | undefined) => void
  onNotice?: (text: string) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const idRef = useRef<string | null>(null)
  const sessionRef = useRef<string | undefined>(props.session)
  const [state, setState] = useState<State>('connecting')
  const [session, setSession] = useState<string | undefined>(props.session)
  const [showHint, setShowHint] = useState(false)
  const stateRef = useRef(state)
  stateRef.current = state
  const reconnectRef = useRef<() => void>(() => {})
  // 容器里、一次性命令的终端不管：那里的 localhost 不一定是服务器自己
  const watchWeb = !props.command
  const web = useWebPages(props.hostId, () => sessionRef.current)
  const webRef = useRef(web)
  webRef.current = web

  useEffect(() => {
    const term = new Terminal({
      fontFamily: '"SF Mono", Menlo, "Cascadia Mono", Consolas, "JetBrains Mono", "DejaVu Sans Mono", "Noto Sans Mono CJK SC", "Microsoft YaHei Mono", monospace',
      fontSize: props.fontSize,
      cursorBlink: true,
      scrollback: 10000,
      theme: currentTheme(),
      macOptionIsMeta: true,
      // tmux 开了鼠标模式后，按住 Option(macOS)/Shift 拖动仍然可以用本地选择
      macOptionClickForcesSelection: true,
      rightClickSelectsWord: false
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new WebLinksAddon((_e, uri) => {
        if (!watchWeb || !webRef.current.openLink(uri)) void api.sys.openExternal(uri)
      }))
    term.open(ref.current!)
    termRef.current = term
    fitRef.current = fit
    try {
      fit.fit()
    } catch {
      /* 隐藏时尺寸为 0 */
    }

    // OSC 52：远端程序（例如 tmux 里拖动选中）把文本写入本机剪贴板。只允许写，不允许远端读取剪贴板
    term.parser.registerOscHandler(52, (data) => {
      const payload = data.slice(data.indexOf(';') + 1)
      if (payload && payload !== '?') {
        try {
          void api.sys.copy(decodeBase64Utf8(payload))
        } catch {
          /* 非法 base64 */
        }
      }
      return true
    })

    // Ctrl+Shift+C / Ctrl+Shift+V 复制粘贴（macOS 用 Cmd+C / Cmd+V 即可）
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true
      if (!isMac && e.ctrlKey && e.shiftKey && (e.code === 'KeyC' || e.code === 'KeyV')) {
        if (e.code === 'KeyC') {
          const sel = term.getSelection()
          if (sel) void api.sys.copy(sel)
        } else {
          void navigator.clipboard.readText().then((t) => term.paste(t))
        }
        e.preventDefault()
        return false
      }
      return true
    })

    let unsub: (() => void) | null = null
    let disposed = false
    let firstConnect = true
    let retry = 0
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let redrawUntil = 0
    const watcher = watchWeb ? watchUrls(term, (list) => webRef.current.found(list, Date.now() < redrawUntil)) : null

    const scheduleReconnect = (reason: string): void => {
      if (disposed) return
      if (retry >= MAX_RETRY) {
        setState('closed')
        term.write(`\r\n\x1b[31m[多次重连失败${reason ? '：' + reason : ''}] 按 Enter 重试\x1b[0m\r\n`)
        return
      }
      const delay = retry === 0 ? 1000 : Math.min(10000, 2000 * retry)
      retry++
      setState('reconnecting')
      term.write(`\r\n\x1b[33m[${reason || '连接断开'}，${delay / 1000}s 后自动重连（第 ${retry} 次），按 Enter 立即重连。服务器上的会话仍在运行]\x1b[0m`)
      retryTimer = setTimeout(() => void connect(), delay)
    }

    const connect = async (): Promise<void> => {
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      unsub?.()
      unsub = null
      const reattach = !!sessionRef.current
      setState(reattach && !firstConnect ? 'reconnecting' : 'connecting')
      if (firstConnect) term.write('\x1b[90m正在连接…\x1b[0m\r\n')
      try {
        const r = await api.term.open({
          hostId: props.hostId,
          cols: term.cols,
          rows: term.rows,
          command: props.command,
          persistent: props.persistent,
          session: sessionRef.current,
          // 目录和自动输入只在第一次打开时使用，重连时不能重复执行
          cwd: firstConnect ? props.cwd : undefined,
          input: firstConnect ? props.input : undefined
        })
        if (disposed) {
          api.term.close(r.id)
          return
        }
        firstConnect = false
        retry = 0
        idRef.current = r.id
        if (reattach) redrawUntil = Date.now() + REDRAW_MS
        if (r.session && r.session !== sessionRef.current) {
          sessionRef.current = r.session
          setSession(r.session)
          props.onSession?.(r.session)
          if (!localStorage.getItem(HINT_KEY)) setShowHint(true)
        }
        if (r.notice) {
          term.write(`\x1b[33m${r.notice}\x1b[0m\r\n`)
          props.onNotice?.(r.notice)
        }
        setState('open')
        unsub = subscribeTerm(
          r.id,
          termWriter(r.id, (d, done) => term.write(d, done)),
          (reason, lost, code) => {
            idRef.current = null
            const s = sessionRef.current
            if (lost && s) return scheduleReconnect(reason)
            webRef.current.clear()
            if (props.once) {
              setState('done')
              term.write(`\r\n\x1b[32m[命令已结束${reason ? '：' + reason : ''}] 可以关闭这个标签了\x1b[0m\r\n`)
              return
            }
            setState('closed')
            if (!s) {
              term.write(`\r\n\x1b[33m[会话已结束${reason ? '：' + reason : ''}] 按 Enter 重新连接\x1b[0m\r\n`)
              return
            }
            if (code === TMUX_EXIT_DETACHED) {
              term.write(`\r\n\x1b[33m[已从 tmux 会话 ${s} 分离，会话仍在后台运行] 按 Enter 重新连接\x1b[0m\r\n`)
              return
            }
            // 会话已经结束（或在别处被结束/改名）：按 Enter 新建一个会话，而不是重建同名的空会话
            const what = code === TMUX_EXIT_GONE ? `tmux 会话 ${s} 已不存在（可能已在别处结束或改名）` : `tmux 会话 ${s} 已结束`
            term.write(`\r\n\x1b[33m[${what}] 按 Enter 新建会话\x1b[0m\r\n`)
            sessionRef.current = undefined
            setSession(undefined)
            props.onSession?.(undefined)
          }
        )
      } catch (e) {
        // 已经有会话名（重连中）就继续自动重试，否则等用户按 Enter
        if (sessionRef.current && !firstConnect) return scheduleReconnect(`重连失败：${errMsg(e)}`)
        setState('closed')
        term.write(`\x1b[31m连接失败：${errMsg(e)}\x1b[0m\r\n\x1b[33m按 Enter 重试\x1b[0m\r\n`)
      }
    }
    reconnectRef.current = () => {
      retry = 0
      void connect()
    }

    term.onData((d) => {
      const st = stateRef.current
      if (st === 'closed' || st === 'reconnecting' || st === 'done') {
        if (d === '\r' && st !== 'done') reconnectRef.current()
        return
      }
      if (idRef.current) api.term.write(idRef.current, d)
    })
    term.onResize(({ cols, rows }) => {
      if (idRef.current) api.term.resize(idRef.current, cols, rows)
    })

    const ro = new ResizeObserver(() => {
      if (!ref.current || ref.current.offsetWidth === 0) return
      try {
        fit.fit()
      } catch {
        /* ignore */
      }
    })
    ro.observe(ref.current!)

    // 右键：有选中内容则复制，否则粘贴（类似 PuTTY / Windows Terminal）。
    // 先拦住右键的 mousedown/mouseup，不让它传给 tmux（否则 tmux 会弹出自己的菜单）
    const el = ref.current!
    const blockRight = (e: MouseEvent): void => {
      if (e.button === 2) e.stopPropagation()
    }
    const onContext = (e: MouseEvent): void => {
      e.preventDefault()
      const sel = term.getSelection()
      if (sel) {
        void api.sys.copy(sel)
        term.clearSelection()
      } else void navigator.clipboard.readText().then((t) => t && term.paste(t))
    }
    el.addEventListener('mousedown', blockRight, true)
    el.addEventListener('mouseup', blockRight, true)
    el.addEventListener('contextmenu', onContext)

    void connect()
    return () => {
      disposed = true
      if (retryTimer) clearTimeout(retryTimer)
      ro.disconnect()
      watcher?.dispose()
      unsub?.()
      el.removeEventListener('mousedown', blockRight, true)
      el.removeEventListener('mouseup', blockRight, true)
      el.removeEventListener('contextmenu', onContext)
      if (idRef.current) api.term.close(idRef.current)
      term.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 会话在「终端会话」页被改名时，标签会传入新名字，之后的重连用新名字
  useEffect(() => {
    sessionRef.current = props.session
    setSession(props.session)
  }, [props.session])

  // 系统 / 设置里切换浅色深色时，终端配色跟着变
  useEffect(() => {
    const onChange = (): void => {
      if (termRef.current) termRef.current.options.theme = currentTheme()
    }
    darkQuery.addEventListener('change', onChange)
    return () => darkQuery.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.fontSize = props.fontSize
      try {
        fitRef.current?.fit()
      } catch {
        /* ignore */
      }
    }
  }, [props.fontSize])

  useEffect(() => {
    if (props.active) {
      setTimeout(() => {
        try {
          fitRef.current?.fit()
        } catch {
          /* ignore */
        }
        termRef.current?.focus()
      }, 20)
    }
  }, [props.active])

  return (
    <div className="term-wrap" style={{ display: props.active ? 'flex' : 'none' }}>
      <div className="term" ref={ref} />
      {state === 'reconnecting' && <div className="term-status">重连中…</div>}
      <WebOffers web={web} onDone={() => termRef.current?.focus()} />
      {state === 'closed' && (
        <button className="btn primary term-reconnect" onClick={() => reconnectRef.current()}>
          重新连接
        </button>
      )}
      {showHint && session && (
        <div className="term-hint">
          <b>tmux 持久会话 {session}</b>
          <span>关闭标签、断网或电脑睡眠后，服务器上的程序继续运行；重连会回到原处，也可以在「终端会话」页查看和结束。</span>
          <span>滚轮翻看历史 · 拖动选中即复制 · 按住 {isMac ? 'Option' : 'Shift'} 拖动用本地选择 · 右键粘贴</span>
          <button
            className="btn small"
            onClick={() => {
              localStorage.setItem(HINT_KEY, '1')
              setShowHint(false)
              termRef.current?.focus()
            }}
          >
            知道了
          </button>
        </div>
      )}
    </div>
  )
}
