// 远程桌面悬浮球窗口：悬浮球 / 点开后的面板 / 断开后的锁屏询问，状态全部由主进程推过来
import { useEffect, useRef, useState } from 'react'
import { OS_LABEL, type HostOS, type OverlayState, type StreamPatch } from '../../../shared/types'

type Stream = NonNullable<OverlayState['stream']>
type Lock = NonNullable<OverlayState['lock']>

const api = window.api.overlay

export function Overlay() {
  const [s, setS] = useState<OverlayState | null>(null)
  useEffect(() => {
    // 先订阅推送：推送到得比主动读取早时，不要被旧状态盖掉
    let pushed = false
    const off = api.onState((st) => {
      pushed = true
      setS(st)
    })
    void api.state().then((st) => {
      if (!pushed) setS(st)
    })
    return off
  }, [])
  if (!s) return null
  if (s.mode === 'lock' && s.lock) return <LockPrompt lock={s.lock} />
  if (s.mode === 'panel' && s.stream) return <Panel s={s} stream={s.stream} />
  return <Ball restarting={s.stream?.phase === 'restarting'} />
}

// ---------- 悬浮球：点一下展开，按住拖动（松手贴到屏幕边上） ----------

function Ball({ restarting }: { restarting: boolean }) {
  const [idle, setIdle] = useState(false)
  const idleTimer = useRef(0)
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  const frame = useRef(0)
  const pending = useRef<[number, number] | null>(null)

  // 不碰它几秒后变淡，少挡画面
  const wake = (): void => {
    setIdle(false)
    window.clearTimeout(idleTimer.current)
    idleTimer.current = window.setTimeout(() => setIdle(true), 2500)
  }
  useEffect(() => {
    wake()
    return () => window.clearTimeout(idleTimer.current)
  }, [])

  const flush = (): void => {
    frame.current = 0
    const p = pending.current
    pending.current = null
    if (p) void api.dragMove(p[0], p[1])
  }

  return (
    <div className={`ball-wrap${idle && !restarting ? ' idle' : ''}`} onPointerEnter={wake} onPointerLeave={wake}>
      <button
        className="ball"
        aria-label="远程桌面工具"
        title="远程桌面工具：换分辨率、全屏 / 窗口、看快捷键（按住可以拖动）"
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') void api.panel(true)
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { x: e.screenX, y: e.screenY, moved: false }
          void api.dragStart()
          wake()
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!d) return
          const dx = e.screenX - d.x
          const dy = e.screenY - d.y
          if (!d.moved && Math.hypot(dx, dy) < 4) return
          d.moved = true
          pending.current = [dx, dy]
          if (!frame.current) frame.current = requestAnimationFrame(flush)
        }}
        onPointerUp={() => {
          const d = drag.current
          drag.current = null
          if (!d) return
          if (frame.current) {
            cancelAnimationFrame(frame.current)
            flush()
          }
          void api.dragEnd(d.moved).then(() => {
            if (!d.moved) void api.panel(true)
          })
          wake()
        }}
        onPointerCancel={() => {
          const d = drag.current
          drag.current = null
          if (d) void api.dragEnd(d.moved)
        }}
      >
        <span className="ring r1" />
        <span className="ring r2" />
        <span className="ring r3" />
        {restarting && <span className="ball-spin" />}
      </button>
    </div>
  )
}

// ---------- 面板 ----------

const RESOLUTIONS: [string, string][] = [
  ['3840x2160', '4K'],
  ['2560x1440', '2K'],
  ['1920x1080', '1080p'],
  ['1280x720', '720p']
]

const fmtRes = (r: string): string => r.replace('x', '×')

function Panel({ s, stream }: { s: OverlayState; stream: Stream }) {
  const [tab, setTab] = useState<'video' | 'keys'>('video')
  useEffect(() => {
    // 松开 Esc 时才收起：按下和松开都留在这个窗口里，不会有半个按键漏到 Moonlight（再传到那台电脑）
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') void api.panel(false)
    }
    window.addEventListener('keyup', onKey)
    return () => window.removeEventListener('keyup', onKey)
  }, [])

  const mac = s.platform === 'darwin'
  const busy = stream.phase === 'restarting'
  const full = stream.displayMode === 'fullscreen' || stream.displayMode === 'borderless'
  const windowed = stream.displayMode === 'windowed'
  const summary = [
    stream.resolution ? fmtRes(stream.resolution) : '默认分辨率',
    stream.fps ? `${stream.fps} 帧` : '默认帧率',
    full ? '全屏' : windowed ? '窗口' : ''
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="panel">
      <div className="hd">
        <span className={`hd-dot${busy ? ' busy' : ''}`} />
        <div className="hd-main">
          <div className="hd-title">{stream.hostName}</div>
          <div className="hd-sub">{busy ? '正在用新设置重新连接…' : summary}</div>
        </div>
        <button className="x" title="收起（Esc）" aria-label="收起" onClick={() => void api.panel(false)}>
          ×
        </button>
      </div>
      <div className="seg" role="tablist">
        <button role="tab" className={tab === 'video' ? 'on' : ''} onClick={() => setTab('video')}>
          画面
        </button>
        <button role="tab" className={tab === 'keys' ? 'on' : ''} onClick={() => setTab('keys')}>
          快捷键
        </button>
      </div>
      <div className="body">{tab === 'video' ? <VideoTab s={s} stream={stream} mac={mac} full={full} windowed={windowed} /> : <KeysTab mac={mac} os={stream.hostOs} />}</div>
      <div className="ft">
        <button className="danger" onClick={() => void api.disconnect()}>
          断开远程桌面
        </button>
      </div>
    </div>
  )
}

function VideoTab({ s, stream, mac, full, windowed }: { s: OverlayState; stream: Stream; mac: boolean; full: boolean; windowed: boolean }) {
  const set = (p: StreamPatch): void => void api.apply(p)

  const res: { value: string; label: string; sub: string }[] = [{ value: s.screen, label: '本机屏幕', sub: fmtRes(s.screen) }]
  for (const [v, name] of RESOLUTIONS) if (v !== s.screen) res.push({ value: v, label: fmtRes(v), sub: name })
  if (stream.resolution && !res.some((o) => o.value === stream.resolution)) res.push({ value: stream.resolution, label: fmtRes(stream.resolution), sub: '主机设置里选的' })

  // 超过本机屏幕刷新率的帧率没有意义（但保留现在用的）
  const fps = [30, 60, 90, 120, 144].filter((f) => f <= Math.max(60, s.refresh))
  if (stream.fps && !fps.includes(stream.fps)) fps.push(stream.fps)
  fps.sort((a, b) => a - b)

  return (
    <>
      <div className="sec">
        <div className="sec-label">分辨率</div>
        <div className="chips three">
          {res.map((o) => (
            <button key={o.value} className={`chip${stream.resolution === o.value ? ' on' : ''}`} onClick={() => set({ resolution: o.value })}>
              {o.label}
              <small>{o.sub}</small>
            </button>
          ))}
        </div>
      </div>
      <div className="sec">
        <div className="sec-label">帧率（本机屏幕最高 {s.refresh}）</div>
        <div className="chips">
          {fps.map((f) => (
            <button key={f} className={`chip${stream.fps === f ? ' on' : ''}`} onClick={() => set({ fps: f })}>
              {f}
            </button>
          ))}
        </div>
      </div>
      <div className="sec">
        <div className="sec-label">显示方式</div>
        <div className="chips two">
          <button className={`chip${full ? ' on' : ''}`} onClick={() => set({ displayMode: mac ? 'borderless' : 'fullscreen' })}>
            全屏
          </button>
          <button className={`chip${windowed ? ' on' : ''}`} onClick={() => set({ displayMode: 'windowed' })}>
            窗口
          </button>
        </div>
      </div>
      <p className="note">改了会自动重新连接，几秒钟就好；也会记住，下次远程桌面接着用。</p>
    </>
  )
}

// ---------- 快捷键 ----------

type Key = 'ctrl' | 'alt' | 'shift' | 'super' | (string & {})

function keyLabel(k: Key, mac: boolean, os: HostOS): string {
  if (k === 'ctrl') return mac ? '⌃' : 'Ctrl'
  if (k === 'alt') return mac ? '⌥' : 'Alt'
  if (k === 'shift') return mac ? '⇧' : 'Shift'
  if (k === 'super') return mac ? '⌘' : os === 'windows' ? 'Win' : 'Super'
  return k
}

/** Moonlight 自己的快捷键：都是 Ctrl+Alt+Shift（Mac 上是 ⌃⌥⇧）加一个字母 */
const MOONLIGHT_KEYS: [string, string][] = [
  ['Q', '断开远程桌面'],
  ['X', '切换全屏 / 窗口'],
  ['Z', '鼠标键盘回到本机 / 回去'],
  ['S', '显示延迟、帧率统计'],
  ['V', '打出本机剪贴板的文字'],
  ['D', '最小化'],
  ['M', '切换鼠标模式']
]

/**
 * 在那台电脑里常用的组合键（按 Moonlight 的对应关系：Mac 的 ⌃ 是 Ctrl，⌥ 是 Alt，⌘ 是 Win / Super）。
 * keys 里后面几组只写和第一组不同的那个键：[['ctrl', 'C'], ['V']] 显示成「Ctrl C / V」
 */
function hostKeys(os: HostOS): { keys: Key[][]; text: string }[] {
  if (os === 'windows') {
    return [
      { keys: [['ctrl', 'C'], ['V']], text: '复制 / 粘贴' },
      { keys: [['alt', 'Tab']], text: '切换窗口' },
      { keys: [['super']], text: '开始菜单' },
      { keys: [['ctrl', 'shift', 'Esc']], text: '任务管理器' }
    ]
  }
  if (os === 'macos') {
    return [
      { keys: [['super', 'C'], ['V']], text: '复制 / 粘贴' },
      { keys: [['super', 'Space']], text: '聚焦搜索' }
    ]
  }
  return [
    { keys: [['ctrl', 'C'], ['V']], text: '复制 / 粘贴' },
    { keys: [['ctrl', 'shift', 'C'], ['V']], text: '终端里复制 / 粘贴' },
    { keys: [['alt', 'Tab']], text: '切换窗口' },
    { keys: [['super']], text: '活动概览、搜索应用' },
    { keys: [['super', 'L']], text: '锁屏' }
  ]
}

function Combo({ keys, mac, os }: { keys: Key[][]; mac: boolean; os: HostOS }) {
  return (
    <span className="combo">
      {keys.map((combo, i) => (
        <span key={i} className="combo">
          {i > 0 && <span className="or">/</span>}
          {combo.map((k) => (
            <kbd key={k}>{keyLabel(k, mac, os)}</kbd>
          ))}
        </span>
      ))}
    </span>
  )
}

function KeysTab({ mac, os }: { mac: boolean; os: HostOS }) {
  const mods: Key[] = ['ctrl', 'alt', 'shift']
  const superName = os === 'windows' ? 'Win 键' : os === 'macos' ? '⌘' : 'Super（Win 键）'
  return (
    <>
      <div className="sec">
        {/* Moonlight 的快捷键都是同样三个键加一个字母：三个键写在标题里，下面每行只写字母 */}
        <div className="sec-label">
          Moonlight：按住 <Combo keys={[mods]} mac={mac} os={os} /> 再按
        </div>
        <div className="keys">
          {MOONLIGHT_KEYS.map(([k, text]) => (
            <div className="key-row" key={k}>
              <Combo keys={[[k]]} mac={mac} os={os} />
              <span className="what">{text}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="sec">
        <div className="sec-label">在远程的 {OS_LABEL[os]} 里</div>
        {mac && (
          <p className="note tight">
            Mac 键盘：⌃ Control = Ctrl，⌥ Option = Alt，⌘ Command = {superName}
          </p>
        )}
        <div className="keys">
          {hostKeys(os).map((r) => (
            <div className="key-row" key={r.text}>
              <Combo keys={r.keys} mac={mac} os={os} />
              <span className="what">{r.text}</span>
            </div>
          ))}
        </div>
      </div>
    </>
  )
}

// ---------- 断开后问要不要锁屏 ----------

function LockIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="4.5" y="10.5" width="15" height="10" rx="2.5" />
      <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
    </svg>
  )
}

function CheckIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  )
}

function LockPrompt({ lock }: { lock: Lock }) {
  const yes = useRef<HTMLButtonElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (lock.phase === 'ask') yes.current?.focus()
    else if (lock.phase === 'error') close.current?.focus()
  }, [lock.phase])
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') void api.answerLock(false)
    }
    window.addEventListener('keyup', onKey)
    return () => window.removeEventListener('keyup', onKey)
  }, [])

  const title =
    lock.phase === 'done' ? lock.message : lock.phase === 'error' ? '没有锁上' : `锁定「${lock.hostName}」的屏幕？`
  const text =
    lock.phase === 'ask'
      ? '远程桌面已经断开。锁屏后，在那台电脑跟前也要输入密码才能用。'
      : lock.phase === 'locking'
        ? '正在锁屏…'
        : lock.phase === 'error'
          ? lock.message
          : ''
  return (
    <div className="lock-card" role="dialog" aria-label="锁屏">
      <div className={`lock-icon ${lock.phase}`}>{lock.phase === 'done' ? <CheckIcon /> : <LockIcon />}</div>
      <div className="lock-main">
        <div className="lock-title">{title}</div>
        {text && <div className="lock-text">{text}</div>}
        <div className="lock-actions">
          {lock.phase === 'ask' && (
            <>
              <button className="btn" onClick={() => void api.answerLock(false)}>
                不用
              </button>
              <button ref={yes} className="btn primary" onClick={() => void api.answerLock(true)}>
                锁屏
              </button>
            </>
          )}
          {lock.phase === 'locking' && <span className="spinner" />}
          {(lock.phase === 'error' || lock.phase === 'done') && (
            <button ref={close} className="btn" onClick={() => void api.answerLock(false)}>
              关闭
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
