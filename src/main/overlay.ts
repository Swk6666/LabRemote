// 远程桌面悬浮球：串流时浮在屏幕边上（可以拖动），点开能换分辨率 / 帧率、切换全屏和窗口、看快捷键；
// 远程桌面断开后问一句要不要锁定那台电脑的屏幕（每次都问）
import { app, BrowserWindow, screen, type Display, type Rectangle } from 'electron'
import { join } from 'node:path'
import type { OverlayState, StreamPatch } from '../shared/types'
import { store } from './store'
import * as moon from './moonlight'
import { lockScreen } from './lockscreen'

/** 窗口大小：悬浮球本身 46px，四周留出阴影的位置 */
const BALL = 60
const PANEL_W = 320
const PANEL_H = 490
const LOCK_W = 400
const LOCK_H = 190
/** 离屏幕边缘 */
const EDGE = 2

let win: BrowserWindow | null = null
let ready = false
/** 悬浮球所在的屏幕 id（第一次出现时取鼠标所在的屏幕，拖到别的屏幕就跟过去） */
let displayId: number | null = null
/** 悬浮球对应的远程桌面 */
let streamHost: string | null = null
let mode: OverlayState['mode'] = 'ball'
let lock: OverlayState['lock']
const lockQueue: string[] = []
let dragOrigin: Rectangle | null = null

const ballEnabled = (): boolean => store.getSettings().streamBall !== false

function ballPos(): { side: 'left' | 'right'; y: number } {
  const p = store.getSettings().streamBallPos
  return p && (p.side === 'left' || p.side === 'right') && Number.isFinite(p.y) ? p : { side: 'right', y: 0.3 }
}

function currentDisplay(): Display {
  const d = displayId !== null ? screen.getAllDisplays().find((x) => x.id === displayId) : undefined
  if (d) return d
  const next = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  displayId = next.id
  return next
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))

function ballBounds(): Rectangle {
  const wa = currentDisplay().workArea
  const p = ballPos()
  const x = p.side === 'right' ? wa.x + wa.width - BALL - EDGE : wa.x + EDGE
  const y = Math.round(wa.y + clamp(p.y, 0, 1) * Math.max(0, wa.height - BALL))
  return { x, y, width: BALL, height: BALL }
}

/** 面板贴着悬浮球往屏幕里展开 */
function panelBounds(): Rectangle {
  const wa = currentDisplay().workArea
  const b = ballBounds()
  const height = Math.min(PANEL_H, wa.height)
  const x = ballPos().side === 'right' ? b.x + b.width - PANEL_W : b.x
  const y = Math.round(clamp(b.y + b.height / 2 - height / 2, wa.y, wa.y + wa.height - height))
  return { x, y, width: PANEL_W, height }
}

function lockBounds(): Rectangle {
  const wa = currentDisplay().workArea
  return { x: Math.round(wa.x + (wa.width - LOCK_W) / 2), y: Math.round(wa.y + wa.height * 0.3), width: LOCK_W, height: LOCK_H }
}

/** 本机屏幕的实际像素（Mac 的 Retina 屏是逻辑尺寸乘缩放比例），取偶数 */
function nativeSize(d: Display): string {
  const even = (n: number): number => Math.round(n / 2) * 2
  return `${even(d.size.width * d.scaleFactor)}x${even(d.size.height * d.scaleFactor)}`
}

function buildState(): OverlayState {
  const d = currentDisplay()
  const st: OverlayState = { mode, side: ballPos().side, platform: process.platform, screen: nativeSize(d), refresh: Math.round(d.displayFrequency || 60) }
  if (streamHost) {
    try {
      const h = store.getHost(streamHost)
      st.stream = {
        hostId: h.id,
        hostName: h.name,
        hostOs: h.os ?? 'linux',
        phase: moon.sessionPhase(h.id) ?? 'running',
        resolution: h.moonlight.resolution ?? '',
        fps: h.moonlight.fps ?? 0,
        displayMode: moon.displayModeFor(h.moonlight.displayMode ?? '')
      }
    } catch {
      // 主机刚被删除
    }
  }
  if (lock) st.lock = lock
  return st
}

function push(): void {
  if (win && ready && !win.webContents.isDestroyed()) win.webContents.send('overlay:state', buildState())
}

export function getState(): OverlayState {
  return buildState()
}

/** 悬浮球窗口（主进程广播消息时跳过它） */
export function isOverlay(w: BrowserWindow): boolean {
  return w === win
}

function ensureWindow(): BrowserWindow {
  if (win && !win.isDestroyed()) return win
  const mac = process.platform === 'darwin'
  ready = false
  const w = new BrowserWindow({
    ...ballBounds(),
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    title: 'LabRemote 悬浮球',
    // macOS：面板窗口能浮在全屏的应用（Moonlight 的原生全屏）上面，点它不会把焦点从 Moonlight 抢走
    ...(mac ? { type: 'panel', acceptFirstMouse: true, hiddenInMissionControl: true } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  win = w
  w.setAlwaysOnTop(true, mac ? 'pop-up-menu' : 'screen-saver')
  // 每个桌面（macOS 的每个空间，包括全屏应用自己的空间）都显示；跳过进程类型切换，不然程序坞图标会被藏起来
  w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  w.webContents.on('will-navigate', (e) => e.preventDefault())
  // 点到别处（例如回到 Moonlight 里）就收起面板
  w.on('blur', () => {
    if (mode === 'panel') setPanel(false)
  })
  w.once('ready-to-show', () => {
    ready = true
    push()
    reveal(mode === 'lock')
  })
  w.on('closed', () => {
    if (win === w) {
      win = null
      ready = false
    }
  })
  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) void w.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/overlay.html`)
  else void w.loadFile(join(__dirname, '../renderer/overlay.html'))
  return w
}

function reveal(focus: boolean): void {
  if (!win || !ready) return
  if (focus) {
    // macOS 的面板窗口拿到键盘输入，但不会把 LabRemote 切到前台
    win.show()
    win.focus()
  } else if (!win.isVisible()) win.showInactive()
}

/** 收起面板后把键盘还给 Moonlight */
function releaseFocus(): void {
  if (!win || !win.isFocused()) return
  if (process.platform === 'darwin') {
    win.hide()
    win.showInactive()
  } else if (process.platform === 'win32') win.blur()
}

function close(): void {
  dragOrigin = null
  if (win && !win.isDestroyed()) win.destroy()
  win = null
  ready = false
}

/** 按现在的状态决定显示什么：锁屏询问优先，其次是悬浮球 / 面板，都没有就关掉窗口 */
function refresh(focus = false): void {
  if (lock) mode = 'lock'
  else if (streamHost && ballEnabled()) mode = mode === 'panel' ? 'panel' : 'ball'
  else return close()
  const w = ensureWindow()
  w.setBounds(mode === 'panel' ? panelBounds() : mode === 'lock' ? lockBounds() : ballBounds())
  push()
  reveal(focus)
}

export function setPanel(open: boolean): void {
  if (lock || !streamHost) return
  if (open === (mode === 'panel')) return
  mode = open ? 'panel' : 'ball'
  dragOrigin = null
  refresh(open)
  if (!open) releaseFocus()
}

export function dragStart(): void {
  if (win && mode === 'ball') dragOrigin = win.getBounds()
}

export function dragMove(dx: number, dy: number): void {
  if (!win || !dragOrigin) return
  win.setPosition(Math.round(dragOrigin.x + dx), Math.round(dragOrigin.y + dy))
}

/** 松手：贴到最近的屏幕左边或右边，记住位置 */
export function dragEnd(moved: boolean): void {
  if (!win || !dragOrigin) return
  dragOrigin = null
  if (!moved) return
  const b = win.getBounds()
  const center = { x: b.x + b.width / 2, y: b.y + b.height / 2 }
  const d = screen.getDisplayNearestPoint(center)
  displayId = d.id
  const wa = d.workArea
  const side = center.x < wa.x + wa.width / 2 ? 'left' : 'right'
  const y = clamp((b.y - wa.y) / Math.max(1, wa.height - BALL), 0, 1)
  store.updateSettings({ streamBallPos: { side, y: Math.round(y * 1000) / 1000 } })
  refresh()
  // 按住拖动时悬浮球拿到了键盘，松手后还给 Moonlight
  releaseFocus()
}

export function apply(patch: StreamPatch): void {
  if (!streamHost) return
  moon.applyStreamOptions(streamHost, patch)
  push()
}

export function disconnect(): void {
  if (!streamHost) return
  const host = streamHost
  setPanel(false)
  moon.disconnect(host)
}

function askLock(hostId: string): void {
  let name: string
  try {
    name = store.getHost(hostId).name
  } catch {
    return
  }
  if (lock) {
    if (lock.hostId !== hostId && !lockQueue.includes(hostId)) lockQueue.push(hostId)
    return
  }
  lock = { hostId, hostName: name, phase: 'ask' }
}

function finishLock(cur: OverlayState['lock']): void {
  if (!cur || lock !== cur) return
  lock = undefined
  const next = lockQueue.shift()
  if (next) askLock(next)
  mode = 'ball'
  refresh(!!lock)
}

/** 回答「要不要锁屏」；结果显示一会儿自动关掉，失败的话留着让用户看 */
export async function answerLock(yes: boolean): Promise<void> {
  const cur = lock
  if (!cur || (cur.phase === 'locking' && yes)) return
  // 「不用」、关掉结果；正在锁的时候按 Esc 只是把窗口收起来（锁屏请求已经发出去了，结果不再显示）
  if (cur.phase !== 'ask' || !yes) return finishLock(cur)
  const busy = { ...cur, phase: 'locking' as const }
  lock = busy
  push()
  try {
    const message = await lockScreen(cur.hostId)
    if (lock !== busy) return
    const done = { ...busy, phase: 'done' as const, message }
    lock = done
    push()
    setTimeout(() => finishLock(done), 1800)
  } catch (e) {
    if (lock !== busy) return
    lock = { ...busy, phase: 'error', message: (e as Error).message }
    push()
  }
}

function onSession(hostId: string): void {
  // 这台电脑又连上了：不用再问锁屏
  const i = lockQueue.indexOf(hostId)
  if (i >= 0) lockQueue.splice(i, 1)
  if (lock?.hostId === hostId && lock.phase === 'ask') {
    lock = undefined
    const next = lockQueue.shift()
    if (next) askLock(next)
  }
  if (streamHost !== hostId) {
    streamHost = hostId
    if (mode === 'panel') mode = 'ball'
  }
  refresh(false)
}

function onEnded(e: moon.StreamEnded): void {
  if (streamHost === e.hostId) {
    streamHost = moon.activeStreams().find((h) => h !== e.hostId) ?? null
    if (mode === 'panel') mode = 'ball'
  }
  // 一开始就连不上 / 没配对的，不用问锁屏；自己断开的、在 Moonlight 里退出的、用着用着断掉的都问
  if (!e.neverConnected) askLock(e.hostId)
  refresh(!!lock)
}

export function initOverlay(): void {
  moon.moonlightEvents.on('session', (e: { hostId: string; phase: 'running' | 'restarting' }) => {
    if (e.phase === 'running') onSession(e.hostId)
    else push()
  })
  moon.moonlightEvents.on('ended', (e: moon.StreamEnded) => onEnded(e))
  // 主机改名、在主机设置里改了分辨率等
  store.on('config-changed', () => {
    if (streamHost) {
      try {
        store.getHost(streamHost)
      } catch {
        streamHost = null
        return refresh()
      }
    }
    push()
  })
  // 在设置里关掉 / 打开悬浮球
  store.on('settings-changed', () => {
    if (!dragOrigin && (win || streamHost)) refresh()
  })
  const onDisplays = (): void => {
    if (win && !dragOrigin) refresh()
  }
  screen.on('display-removed', onDisplays)
  screen.on('display-added', onDisplays)
  screen.on('display-metrics-changed', onDisplays)
}
