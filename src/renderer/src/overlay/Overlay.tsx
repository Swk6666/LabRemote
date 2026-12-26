// 远程桌面悬浮球窗口：悬浮球 / 点开后的面板 / 断开后的锁屏询问，状态全部由主进程推过来
import { useEffect, useRef, useState } from 'react'
import { OS_LABEL, type HostOS, type OverlayState, type RemoteScreens, type StreamPatch, type StreamQuality } from '../../../shared/types'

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
  return <Ball restarting={s.stream?.phase === 'restarting'} level={s.stream?.quality?.level} />
}

// ---------- 悬浮球：点一下展开，按住拖动（松手贴到屏幕边上） ----------

function Ball({ restarting, level }: { restarting: boolean; level?: StreamQuality['level'] }) {
  const warn = level === 'fair' || level === 'poor'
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
    // 连接较差时不变淡，让人注意到
    <div className={`ball-wrap${idle && !restarting && level !== 'poor' ? ' idle' : ''}`} onPointerEnter={wake} onPointerLeave={wake}>
      <button
        className="ball"
        aria-label="远程桌面工具"
        title={warn ? `${LEVEL_TEXT[level]}：点开看详情` : '远程桌面工具：连接质量、换分辨率、全屏 / 窗口、看快捷键（按住可以拖动）'}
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
        {warn && <span className={`ball-dot ${level}`} />}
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
  const v = stream.quality?.video
  // 主机设置里没选的，显示 Moonlight 实际用的
  const summary = [
    stream.resolution ? fmtRes(stream.resolution) : v ? `${v.width}×${v.height}` : '默认分辨率',
    stream.fps ? `${stream.fps} 帧` : v ? `${v.fps} 帧` : '默认帧率',
    full ? '全屏' : windowed ? '窗口' : ''
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="panel">
      <div className="hd">
        <span className={`hd-dot${busy ? ' busy' : ` ${stream.quality?.level ?? ''}`}`} />
        <div className="hd-main">
          <div className="hd-title">{stream.hostName}</div>
          <div className="hd-sub">{busy ? '正在用新设置重新连接…' : summary}</div>
        </div>
        <button className="x" title="收起（Esc）" aria-label="收起" onClick={() => void api.panel(false)}>
          ×
        </button>
      </div>
      {stream.quality && <Quality q={stream.quality} />}
      <div className="seg" role="tablist">
        <button role="tab" className={tab === 'video' ? 'on' : ''} onClick={() => setTab('video')}>
          画面
        </button>
        <button role="tab" className={tab === 'keys' ? 'on' : ''} onClick={() => setTab('keys')}>
          快捷键
        </button>
      </div>
      <div className="body">
        {tab === 'video' ? (
          <VideoTab s={s} stream={stream} mac={mac} full={full} windowed={windowed} />
        ) : (
          <KeysTab s={s} mac={mac} os={stream.hostOs} screens={stream.screens} />
        )}
      </div>
      <div className="ft">
        <button className="danger" onClick={() => void api.disconnect()}>
          断开远程桌面
        </button>
      </div>
    </div>
  )
}

// ---------- 连接质量 ----------

const LEVEL_TEXT: Record<StreamQuality['level'], string> = {
  good: '连接很好',
  fair: '连接一般',
  poor: '连接较差',
  measuring: '正在测连接质量…',
  unreachable: '测不到延迟'
}

const REASON_TEXT: Record<NonNullable<StreamQuality['reason']>, string> = {
  moonlight: 'Moonlight 提示网络跟不上，画面会卡：换低一点的分辨率或帧率，或者在主机设置里调低码率',
  loss: '有丢包，画面可能花屏或卡一下：用 Wi-Fi 的话，换有线或 5 GHz 会好很多',
  jitter: '延迟忽高忽低，多半是 Wi-Fi 引起的：换有线或 5 GHz 会稳很多',
  latency: '延迟偏高：可能绕了远路，例如 Tailscale 没打通直连、走了中转'
}

const ms = (v?: number): string => (v === undefined ? '—' : v < 1 ? '<1 ms' : `${Math.round(v)} ms`)

function Bars({ level }: { level: StreamQuality['level'] }) {
  const n = level === 'good' ? 3 : level === 'fair' ? 2 : level === 'poor' ? 1 : 0
  return (
    <svg className="bars" width="16" height="14" viewBox="0 0 16 14" aria-hidden>
      {[0, 1, 2].map((i) => (
        <rect key={i} x={i * 5.5} y={9 - i * 4.5} width="4" height={5 + i * 4.5} rx="1" className={i < n ? 'on' : ''} />
      ))}
    </svg>
  )
}

/** 最近一分钟的延迟曲线：最新的在最右边；没有回应的那一秒画一道红线 */
function Spark({ samples }: { samples: (number | null)[] }) {
  const N = 60
  const H = 28
  const top = Math.max(20, ...samples.filter((v): v is number => v !== null)) * 1.15
  const x0 = N - samples.length
  const y = (v: number): string => (H - 2 - (v / top) * (H - 4)).toFixed(2)
  const segs: string[][] = []
  let cur: string[] = []
  samples.forEach((v, i) => {
    if (v === null) {
      if (cur.length) segs.push(cur)
      cur = []
    } else cur.push(`${x0 + i},${y(v)}`)
  })
  if (cur.length) segs.push(cur)
  return (
    <svg className="spark" viewBox={`0 0 ${N - 1} ${H}`} preserveAspectRatio="none" aria-hidden>
      <line className="base" x1="0" x2={N - 1} y1={H - 1.5} y2={H - 1.5} />
      {samples.map((v, i) => (v === null ? <rect key={`x${i}`} className="lost" x={x0 + i - 0.35} y="0" width="0.7" height={H} /> : null))}
      {segs.map((seg, i) => (
        // 单独一个点也画成一小段，不然看不见
        <polyline key={i} points={seg.length > 1 ? seg.join(' ') : `${Number(seg[0].split(',')[0]) - 0.4},${seg[0].split(',')[1]} ${seg[0]}`} />
      ))}
    </svg>
  )
}

function Quality({ q }: { q: StreamQuality }) {
  const v = q.video
  const video = [v ? `${v.codec}${v.tenBit ? ' 10 位' : ''}${v.yuv444 ? ' 4:4:4' : ''}` : '', q.bitrate ? `${Math.round(q.bitrate / 1000)} Mbps` : '']
    .filter(Boolean)
    .join(' · ')
  const known = q.samples.filter((x): x is number => x !== null)
  const hint = q.reason ? REASON_TEXT[q.reason] : q.level === 'unreachable' ? '那台电脑没有回应测速，不影响远程桌面' : ''
  return (
    <div className={`quality ${q.level}`}>
      <div className="q-top">
        <Bars level={q.level} />
        <span className="q-label">{LEVEL_TEXT[q.level]}</span>
        {q.rtt !== undefined && <span className="q-rtt">{ms(q.rtt)}</span>}
      </div>
      <Spark samples={q.samples} />
      <div className="q-meta">
        <span>抖动 {ms(q.jitter)}</span>
        <span>丢包 {Math.round(q.loss * 100)}%</span>
        {known.length > 0 && <span>一分钟内最高 {ms(Math.max(...known))}</span>}
      </div>
      {(q.route || video) && (
        <div className="q-meta">
          {q.route && <span>线路：{q.route}</span>}
          {video && <span>{video}</span>}
        </div>
      )}
      {hint && <div className="q-hint">{hint}</div>}
    </div>
  )
}

function AccessibilityHint({ s, mac }: { s: OverlayState; mac: boolean }) {
  const needsAcc = (mac && s.accessibility === false) || !!s.switchNotice?.needsAccessibility
  if (needsAcc) {
    return (
      <div className="switch-alert">
        <div className="switch-alert-text">
          {s.switchNotice?.text || 'Mac 需授予 LabRemote「辅助功能」权限，即可点击切屏或按 ⌃⌥⇧+1/2、⌃⌥⇧+` 直接切屏（免按 fn+F 键）。'}
        </div>
        <button className="switch-alert-btn" onClick={() => void api.requestAccessibility()}>
          开启辅助功能权限
        </button>
      </div>
    )
  }
  if (s.switchNotice) {
    return (
      <div className="switch-alert error">
        <div className="switch-alert-text">{s.switchNotice.text}</div>
      </div>
    )
  }
  return null
}

function hasMultiScreens(screens?: RemoteScreens): boolean {
  return !!screens && screens.status === 'ok' && screens.screens.length > 1
}

function VideoTab({ s, stream, mac, full, windowed }: { s: OverlayState; stream: Stream; mac: boolean; full: boolean; windowed: boolean }) {
  const set = (p: StreamPatch): void => void api.apply(p)
  const easyKeys = mac || s.platform === 'win32'
  const showScreens = hasMultiScreens(stream.screens)

  const res: { value: string; label: string; sub: string }[] = [{ value: s.screen, label: '本机屏幕', sub: fmtRes(s.screen) }]
  for (const [v, name] of RESOLUTIONS) if (v !== s.screen) res.push({ value: v, label: fmtRes(v), sub: name })
  if (stream.resolution && !res.some((o) => o.value === stream.resolution)) res.push({ value: stream.resolution, label: fmtRes(stream.resolution), sub: '主机设置里选的' })

  // 超过本机屏幕刷新率的帧率没有意义（但保留现在用的）
  const fps = [30, 60, 90, 120, 144].filter((f) => f <= Math.max(60, s.refresh))
  if (stream.fps && !fps.includes(stream.fps)) fps.push(stream.fps)
  fps.sort((a, b) => a - b)

  return (
    <>
      {showScreens && stream.screens && (
        <div className="sec">
          <div className="sec-label">切换屏幕（点一下即时切换，不断线）</div>
          <div className="chips two">
            {stream.screens.screens.flatMap((r, idx) =>
              r.keys.length === 1 ? (
                <button
                  key={`${r.keys[0]}-${r.label}`}
                  className={`chip${r.current ? ' on' : ''}`}
                  title={r.detail}
                  onClick={() => void api.switchScreen(r.keys[0])}
                >
                  {r.label}
                  <small>{easyKeys && idx < 9 ? `${mac ? '⌃⌥⇧' : 'Ctrl+Alt+Shift+'}${idx + 1} · F${r.keys[0]}` : `F${r.keys[0]}`}</small>
                </button>
              ) : (
                r.keys.map((k) => (
                  <button key={`k-${k}-${r.label}`} className="chip" title={r.detail || r.label} onClick={() => void api.switchScreen(k)}>
                    屏幕 {k}
                    <small>F{k}</small>
                  </button>
                ))
              )
            )}
          </div>
          <AccessibilityHint s={s} mac={mac} />
        </div>
      )}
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

const MODS: Key[] = ['ctrl', 'alt', 'shift']

/** 切换那台电脑的屏幕：支持点击直接切换、免 fn 数字热键（⌃⌥⇧+1~9 / ⌃⌥⇧+`）以及 Sunshine 原生 F 键 */
function ScreensSec({ s, screens, mac, os }: { s: OverlayState; screens?: RemoteScreens; mac: boolean; os: HostOS }) {
  const easyKeys = mac || s.platform === 'win32'
  return (
    <div className="sec">
      <div className="sec-label">
        切换屏幕：点击，或按住 <Combo keys={[MODS]} mac={mac} os={os} /> 再按{easyKeys ? '数字 / `' : ' F 键'}
      </div>
      {screens ? (
        <div className="screen-list">
          {screens.screens.map((r, idx) =>
            r.keys.length === 1 ? (
              <button
                type="button"
                className={`screen-btn${r.current ? ' on' : ''}`}
                key={`${r.keys.join()}${r.label}`}
                onClick={() => void api.switchScreen(r.keys[0])}
              >
                <span className="screen-key">
                  <kbd>{easyKeys && idx < 9 ? String(idx + 1) : `F${r.keys[0]}`}</kbd>
                </span>
                <span className="what">
                  <span className="screen-name">
                    {r.label}
                    {r.current && <span className="now">正在看</span>}
                  </span>
                  <small>{[r.detail, easyKeys && idx < 9 ? `对应 F${r.keys[0]}` : ''].filter(Boolean).join(' · ') || `按 F${r.keys[0]}`}</small>
                </span>
              </button>
            ) : (
              <div className="screen-multi" key={`${r.keys.join()}${r.label}`}>
                <div className="screen-multi-keys">
                  {r.keys.map((k) => (
                    <button type="button" key={k} className="key-chip" onClick={() => void api.switchScreen(k)}>
                      F{k}
                    </button>
                  ))}
                </div>
                <span className="what">
                  <span className="screen-name">{r.label}</span>
                  {r.detail && <small>{r.detail}</small>}
                </span>
              </div>
            )
          )}
        </div>
      ) : (
        <p className="note tight">正在看那台电脑接了哪些屏幕…</p>
      )}
      <AccessibilityHint s={s} mac={mac} />
      {screens?.note && <p className="note tight">{screens.note}</p>}
      {mac && s.accessibility !== false && (
        <p className="note tight">按 ⌃⌥⇧+` 可在多屏间快速轮换；若想直接按系统 F 键，需按住 fn（或在系统设置 → 键盘里打开标准功能键）。</p>
      )}
    </div>
  )
}

function KeysTab({ s, mac, os, screens }: { s: OverlayState; mac: boolean; os: HostOS; screens?: RemoteScreens }) {
  // 每次打开都重新查：在 Moonlight 里切了屏幕，「正在看」要跟着变
  useEffect(() => {
    void api.screens()
  }, [])
  const superName = os === 'windows' ? 'Win 键' : os === 'macos' ? '⌘' : 'Super（Win 键）'
  return (
    <>
      {/* 放在最前面：这一段因电脑而异，放在 Moonlight 的快捷键后面要滚动才看得到 */}
      <ScreensSec s={s} screens={screens} mac={mac} os={os} />
      <div className="sec">
        {/* Moonlight 的快捷键都是同样三个键加一个字母：三个键写在标题里，下面每行只写字母 */}
        <div className="sec-label">
          Moonlight：按住 <Combo keys={[MODS]} mac={mac} os={os} /> 再按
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
          : (lock.detail ?? '')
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
