// 远程桌面悬浮球：串流时浮在屏幕边上（可以拖动），点开能换分辨率 / 帧率、切换全屏和窗口、看快捷键；
// 远程桌面断开后问一句要不要锁定那台电脑的屏幕（每次都问）
import { app, BrowserWindow, globalShortcut, screen, shell, systemPreferences, type Display, type Rectangle } from 'electron'
import { join } from 'node:path'
import type { OverlayState, ScreenSwitchResult, StreamPatch } from '../shared/types'
import { store } from './store'
import * as moon from './moonlight'
import { keepUnlocked, lockScreen, lockState, type LockState } from './lockscreen'
import * as quality from './quality'
import { cachedScreens, forgetScreens, loadScreens, markCurrentScreen } from './screens'

/** 窗口大小：悬浮球本身 46px，四周留出阴影的位置 */
const BALL = 60
const PANEL_W = 320
const PANEL_H = 660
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
/** 刚断开、正在看锁没锁的电脑（值是这次检查的编号；又连上了就删掉，检查结果作废） */
const checking = new Map<string, number>()
let checkSeq = 0
let dragOrigin: Rectangle | null = null
let switchNotice: OverlayState['switchNotice']
let noticeTimer: ReturnType<typeof setTimeout> | null = null
/** 上一次通过悬浮球或热键切到的 F 键（用于 ` 键轮换切屏） */
const lastSwitchedKey = new Map<string, number>()
/** 串流期间由本模块注册的全局切屏快捷键 */
const registeredShortcuts = new Set<string>()
let switching = false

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

function hasAccessibility(): boolean {
  return process.platform !== 'darwin' || systemPreferences.isTrustedAccessibilityClient(false)
}

function setSwitchNotice(next?: OverlayState['switchNotice']): void {
  if (noticeTimer) {
    clearTimeout(noticeTimer)
    noticeTimer = null
  }
  switchNotice = next
  if (next && !next.needsAccessibility) {
    noticeTimer = setTimeout(() => {
      if (switchNotice === next) {
        switchNotice = undefined
        push()
      }
    }, 6000)
  }
  push()
}

function buildState(): OverlayState {
  const d = currentDisplay()
  const accessibility = hasAccessibility()
  if (accessibility && switchNotice?.needsAccessibility) switchNotice = undefined
  const st: OverlayState = {
    mode,
    side: ballPos().side,
    platform: process.platform,
    screen: nativeSize(d),
    refresh: Math.round(d.displayFrequency || 60),
    accessibility,
    ...(switchNotice ? { switchNotice } : {})
  }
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
        displayMode: moon.displayModeFor(h.moonlight.displayMode ?? ''),
        quality: quality.snapshot(h.id),
        screens: cachedScreens(h.id)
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
  else if (checking.size) {
    // 刚断开、正在看那台电脑锁没锁：先藏起来，不关窗口（马上要用它来问）
    if (win && !win.isDestroyed()) win.hide()
    return
  } else return close()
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
  if (open) refreshScreens(false)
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

/** 打开面板/快捷键页时：看一下那台电脑有哪些屏幕、现在传的是哪块，查到了推给面板 */
export function refreshScreens(force = false): void {
  const host = streamHost
  if (!host) return
  void loadScreens(host, force).then(() => {
    if (streamHost === host) push()
  })
}

/** 根据第 N 块屏幕（1 开始）解析对应的 Sunshine F 键；未查到时按顺序回退到 F1~F9 */
function screenKeyAt(hostId: string, slot: number): number {
  const list = cachedScreens(hostId)?.screens
  const row = list?.[slot - 1]
  if (row?.keys.length) return row.keys[0]
  return slot
}

/** 计算轮换切屏（⌃⌥⇧ + `）时的下一块屏幕 F 键 */
function nextCycleScreenKey(hostId: string): number {
  const sc = cachedScreens(hostId)
  // 优先只在独立物理屏幕之间轮换（忽略「整个桌面」拼接项）；如果只有 1 项则退回全部项
  const singleKeys = (sc?.screens ?? []).filter((r) => r.keys.length === 1 && !/^整个桌面/.test(r.label)).map((r) => r.keys[0])
  const allKeys = (sc?.screens ?? []).flatMap((r) => r.keys)
  const candidates = singleKeys.length >= 2 ? singleKeys : allKeys.length >= 2 ? allKeys : [1, 2]
  const curFromLog = sc?.screens.find((r) => r.current && r.keys.length === 1)?.keys[0]
  const cur = curFromLog ?? lastSwitchedKey.get(hostId)
  const idx = cur !== undefined ? candidates.indexOf(cur) : -1
  return candidates[(idx + 1) % candidates.length]
}

/** 直接切换到指定 F 键（1~13）对应的远程屏幕 */
export async function switchScreen(fKey: number, opts: { fromShortcut?: boolean } = {}): Promise<ScreenSwitchResult> {
  const host = streamHost
  if (!host) return { ok: false, error: '当前没有运行中的远程桌面' }
  if (switching) return { ok: true }
  switching = true
  try {
    const wasPanel = mode === 'panel'
    // macOS 未授权辅助功能时直接展开面板并提示一键授权，不再先收起又弹回
    if (process.platform === 'darwin' && !hasAccessibility()) {
      const res: ScreenSwitchResult = {
        ok: false,
        needsAccessibility: true,
        error: '需要授予 LabRemote「辅助功能」权限，才能直接点击切屏或按 ⌃⌥⇧+1/2 切换屏幕'
      }
      setSwitchNotice({ text: res.error!, needsAccessibility: true })
      if (!wasPanel) {
        mode = 'panel'
        refresh(true)
      }
      return res
    }
    if (wasPanel) {
      setPanel(false)
      await sleep(60)
    }
    const res = await moon.sendScreenSwitch(host, fKey, { focus: wasPanel || !opts.fromShortcut })
    if (res.ok) {
      lastSwitchedKey.set(host, fKey)
      markCurrentScreen(host, fKey)
      setSwitchNotice(undefined)
      // 给 Sunshine 一点时间把新屏幕写入日志，再刷新「正在看」标记
      setTimeout(() => {
        if (streamHost === host) refreshScreens(true)
      }, 700)
    } else {
      setSwitchNotice({ text: res.error || '切换屏幕失败', needsAccessibility: res.needsAccessibility })
      if (wasPanel || opts.fromShortcut || res.needsAccessibility) {
        mode = 'panel'
        refresh(true)
      }
    }
    return res
  } finally {
    switching = false
  }
}

/** macOS：请求并打开「系统设置 → 隐私与安全性 → 辅助功能」 */
export async function requestAccessibility(): Promise<boolean> {
  if (process.platform !== 'darwin') return true
  const ok = systemPreferences.isTrustedAccessibilityClient(true)
  if (!ok) {
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility').catch(() => {})
  }
  push()
  return ok
}

/** 串流期间注册免 fn、无系统冲突的全局切屏快捷键（⌃⌥⇧+1~9 与 ⌃⌥⇧+`），断开立即注销 */
function syncStreamShortcuts(): void {
  const want = !!streamHost && !lock && (process.platform === 'darwin' || process.platform === 'win32')
  if (!want) {
    unregisterStreamShortcuts()
    return
  }
  if (registeredShortcuts.size > 0) return
  for (let slot = 1; slot <= 9; slot++) {
    const accel = `Control+Alt+Shift+${slot}`
    try {
      if (globalShortcut.register(accel, () => {
        if (!streamHost) return
        void switchScreen(screenKeyAt(streamHost, slot), { fromShortcut: true })
      })) {
        registeredShortcuts.add(accel)
      }
    } catch {
      /* 已被其他软件占用时忽略 */
    }
  }
  const cycleAccel = 'Control+Alt+Shift+`'
  try {
    if (globalShortcut.register(cycleAccel, () => {
      if (!streamHost) return
      void switchScreen(nextCycleScreenKey(streamHost), { fromShortcut: true })
    })) {
      registeredShortcuts.add(cycleAccel)
    }
  } catch {
    /* ignore */
  }
}

export function unregisterStreamShortcuts(): void {
  for (const accel of registeredShortcuts) {
    try {
      globalShortcut.unregister(accel)
    } catch {
      /* ignore */
    }
  }
  registeredShortcuts.clear()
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
  syncStreamShortcuts()
}

function finishLock(cur: OverlayState['lock']): void {
  if (!cur || lock !== cur) return
  lock = undefined
  const next = lockQueue.shift()
  if (next) askLock(next)
  mode = 'ball'
  syncStreamShortcuts()
  refresh(!!lock)
}

/** 回答「要不要锁屏」；结果显示一会儿自动关掉，失败的话留着让用户看 */
export async function answerLock(yes: boolean): Promise<void> {
  const cur = lock
  if (!cur || (cur.phase === 'locking' && yes)) return
  // 「不用」、关掉结果；正在锁的时候按 Esc 只是把窗口收起来（锁屏请求已经发出去了，结果不再显示）
  if (cur.phase !== 'ask' || !yes) {
    // 选了「不用」：那台电脑如果设置了断开后自动锁屏，告诉它这次别锁
    if (cur.phase === 'ask') void keepUnlocked(cur.hostId)
    return finishLock(cur)
  }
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

/** 断开后先看一眼那台电脑是不是已经锁上了（例如那边设置了断开远程桌面就自动锁屏）：锁上了就不用问 */
const CHECK_TIMEOUT = 2500
/** 问着的时候跟着看多久：那台电脑自己锁屏（例如断开 15 秒后自动锁屏）就不用再答了 */
const WATCH_FOR = 30000
/** 不用问时的提示显示多久 */
const NOTICE_MS = 2200
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 正在进行的检查：连接卡住时不叠加新的检查 */
const inflight = new Map<string, Promise<LockState | null>>()

function stateWithin(hostId: string): Promise<LockState | null> {
  let p = inflight.get(hostId)
  if (!p) {
    p = lockState(hostId)
      .catch(() => null)
      .finally(() => inflight.delete(hostId))
    inflight.set(hostId, p)
  }
  return Promise.race([p, sleep(CHECK_TIMEOUT).then(() => null)])
}

async function afterDisconnect(hostId: string): Promise<void> {
  const token = ++checkSeq
  checking.set(hostId, token)
  const st = await stateWithin(hostId)
  // 这期间又连上了（onSession 会清掉），就不问了
  if (checking.get(hostId) !== token) return
  checking.delete(hostId)
  if (st === 'locked') notice(hostId, (name) => `「${name}」已经锁屏了`, '远程桌面断开后它自己锁上了，不用再锁。')
  else if (st === 'none') notice(hostId, (name) => `「${name}」上没有登录的桌面，不需要锁屏`)
  else {
    // 没锁，或者看不出来（例如连不上）：照常问
    askLock(hostId)
    if (lock?.hostId === hostId && lock.phase === 'ask') void watchWhileAsking(hostId)
  }
  // 问的时候要用键盘（回车锁屏、Esc 不用）；只是提示一下就不抢
  refresh(lock?.phase === 'ask')
}

/** 不用问的时候：显示一下就自己关掉，也不抢键盘 */
function notice(hostId: string, text: (name: string) => string, detail?: string): void {
  let name: string
  try {
    name = store.getHost(hostId).name
  } catch {
    return
  }
  // 正在问别的电脑：这条提示不打断它
  if (lock) return
  const done: NonNullable<OverlayState['lock']> = { hostId, hostName: name, phase: 'done', message: text(name), detail }
  lock = done
  setTimeout(() => finishLock(done), NOTICE_MS)
}

async function watchWhileAsking(hostId: string): Promise<void> {
  const until = Date.now() + WATCH_FOR
  while (Date.now() < until) {
    await sleep(1000)
    const cur = lock
    if (!cur || cur.hostId !== hostId || cur.phase !== 'ask') return
    const st = await stateWithin(hostId)
    if (lock !== cur || st !== 'locked') continue
    const done = { ...cur, phase: 'done' as const, message: `「${cur.hostName}」已经锁屏了`, detail: '它自己锁上了（那台电脑可能设置了断开后自动锁屏），不用再锁。' }
    lock = done
    push()
    setTimeout(() => finishLock(done), NOTICE_MS)
    return
  }
}

function onSession(hostId: string): void {
  checking.delete(hostId)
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
    switchNotice = undefined
    if (mode === 'panel') mode = 'ball'
  }
  // 串流开始时提前后台查一次屏幕清单，按 ⌃⌥⇧+1/2 或点开悬浮球时立刻可用
  refreshScreens(false)
  syncStreamShortcuts()
  refresh(false)
}

function onEnded(e: moon.StreamEnded): void {
  // 下次连上时屏幕可能换了
  forgetScreens(e.hostId)
  lastSwitchedKey.delete(e.hostId)
  if (streamHost === e.hostId) {
    streamHost = moon.activeStreams().find((h) => h !== e.hostId) ?? null
    switchNotice = undefined
    if (mode === 'panel') mode = 'ball'
  }
  syncStreamShortcuts()
  // 一开始就连不上 / 没配对的，不用问锁屏；自己断开的、在 Moonlight 里退出的、用着用着断掉的都问（已经锁上了就不问）。
  // 先登记这次检查（同步完成），下面的 refresh 就只把窗口藏起来、不关掉
  if (!e.neverConnected) void afterDisconnect(e.hostId)
  refresh(!!lock)
}

export function initOverlay(): void {
  app.on('will-quit', unregisterStreamShortcuts)
  moon.moonlightEvents.on('session', (e: { hostId: string; phase: 'running' | 'restarting' }) => {
    if (e.phase === 'running') onSession(e.hostId)
    else push()
  })
  moon.moonlightEvents.on('ended', (e: moon.StreamEnded) => onEnded(e))
  // 连接质量每秒更新：面板开着时刷新；收起时只在评级变了的时候刷新（悬浮球上的小圆点）
  quality.qualityEvents.on('update', (hostId: string, changed: boolean) => {
    if (hostId === streamHost && (mode === 'panel' || changed)) push()
  })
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
