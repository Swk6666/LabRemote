// 后台运行：关掉主窗口后留在系统托盘里、登录桌面后自动启动。
// 公用机要一直在线，同学才能看到它的名片，不能因为有人关了窗口、重启了电脑就下线。
// macOS 关掉窗口后程序本来就留在程序坞，只用得到「登录后自动启动」。
import { app, Menu, nativeImage, Notification, Tray } from 'electron'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import trayIcon from '../../build/linux-icons/256x256.png?asset'
import type { BackgroundStatus } from '../shared/types'
import { store } from './store'

/** 自动启动时带的参数：不打开窗口 */
export const HIDDEN_ARG = '--hidden'
const usesTray = process.platform !== 'darwin'

let tray: Tray | null = null
let trayKey = ''
let openWindow: () => void = () => {}
/** 这次是自动启动的，没有打开过窗口：就算没开「留在托盘」，也得有个地方能找到它 */
let startedHidden = false

/** 是不是登录后自动启动的（不打开窗口） */
export function launchedHidden(): boolean {
  return process.argv.includes(HIDDEN_ARG) || (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin)
}

/** 关掉窗口后留在托盘；没设置过时，公用机默认留下 */
const keepRunning = (): boolean => {
  const s = store.getSettings()
  return s.keepRunning ?? !!s.sharedHostServer
}

/** 没有窗口时程序要不要继续运行 */
export const staysInBackground = (): boolean => usesTray && (keepRunning() || startedHidden)

export function initBackground(opts: { show: () => void; hidden: boolean }): void {
  openWindow = opts.show
  startedHidden = opts.hidden
  store.on('settings-changed', refreshTray)
  refreshTray()
  try {
    // 程序换了位置（AppImage 挪了地方、换了安装目录）：自动启动的路径跟着改
    if (app.isPackaged && autostartEnabled()) setAutostart(true)
  } catch (e) {
    console.warn('更新自动启动项失败', e)
  }
}

/** 窗口打开了：之后关掉窗口时按设置来 */
export function windowOpened(): void {
  startedHidden = false
  refreshTray()
}

function refreshTray(): void {
  if (!staysInBackground()) {
    tray?.destroy()
    tray = null
    trayKey = ''
    return
  }
  const srv = store.getSettings().sharedHostServer
  const key = srv ? `${srv.groupName}/${srv.displayName}` : '-'
  if (tray && key === trayKey) return
  trayKey = key
  if (!tray) {
    try {
      tray = new Tray(trayImage())
    } catch (e) {
      // 桌面没有托盘也没关系：再打开一次 LabRemote，窗口就回来了
      console.warn('无法显示托盘图标', e)
      return
    }
    tray.setToolTip('LabRemote')
    tray.on('click', () => openWindow())
  }
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开 LabRemote', click: () => openWindow() },
      ...(srv ? [{ label: `公用服务器：${srv.groupName}`, enabled: false }] : []),
      { type: 'separator' },
      { label: srv ? '退出 LabRemote（公用服务器会下线）' : '退出 LabRemote', click: () => app.quit() }
    ])
  )
}

function trayImage(): Electron.NativeImage {
  const full = nativeImage.createFromPath(trayIcon)
  // Linux 的托盘自己会缩放，给大一点的才清楚
  if (process.platform === 'linux') return full.resize({ width: 48, height: 48, quality: 'best' })
  const img = nativeImage.createEmpty()
  for (const scale of [1, 1.5, 2]) {
    const px = Math.round(16 * scale)
    img.addRepresentation({ scaleFactor: scale, width: px, height: px, buffer: full.resize({ width: px, height: px, quality: 'best' }).toPNG() })
  }
  return img
}

/** 第一次关窗口后留在后台：说一声，免得以为已经退出了 */
export function hintStillRunning(): void {
  if (store.getSettings().keepRunningHinted) return
  store.updateSettings({ keepRunningHinted: true })
  if (!Notification.isSupported()) return
  const n = new Notification({
    title: 'LabRemote 还在后台运行',
    body: '点托盘图标，或者再打开一次 LabRemote，窗口就回来了。要彻底退出，请用托盘图标的菜单。'
  })
  n.on('click', () => openWindow())
  n.show()
}

// ---------- 登录后自动启动 ----------

const autostartFile = (): string => join(process.env['XDG_CONFIG_HOME'] || join(homedir(), '.config'), 'autostart', 'lab-remote.desktop')

/** 启动 LabRemote 的程序和参数。AppImage、Windows 便携版运行的是解压出来的临时文件，要用原来的那个文件 */
function launchCommand(): { path: string; args: string[] } {
  const path = process.env['APPIMAGE'] || process.env['PORTABLE_EXECUTABLE_FILE'] || process.execPath
  return { path, args: [...(app.isPackaged ? [] : [app.getAppPath()]), HIDDEN_ARG] }
}

function autostartEnabled(): boolean {
  if (process.platform !== 'linux') return app.getLoginItemSettings(launchCommand()).openAtLogin
  // 系统自带的「启动应用程序」里关掉它时，文件还在，只是多了一行
  return existsSync(autostartFile()) && !/^(Hidden=true|X-GNOME-Autostart-enabled=false)\s*$/m.test(readFileSync(autostartFile(), 'utf8'))
}

/** .desktop 的 Exec 里每个参数都加引号，特殊字符转义（文件里的反斜杠还要再转义一层） */
const desktopQuote = (s: string): string => `"${s.replace(/[\\"`$]/g, '\\$&').replace(/\\/g, '\\\\').replace(/%/g, '%%')}"`

function setAutostart(on: boolean): void {
  const { path, args } = launchCommand()
  if (process.platform !== 'linux') {
    app.setLoginItemSettings({ openAtLogin: on, path, args })
    return
  }
  const file = autostartFile()
  if (!on) return rmSync(file, { force: true })
  const text = `[Desktop Entry]
Type=Application
Name=LabRemote
Comment=登录后在后台运行，不打开窗口
Exec=${[path, ...args].map(desktopQuote).join(' ')}
Icon=lab-remote
Terminal=false
X-GNOME-Autostart-enabled=true
`
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

export function backgroundStatus(): BackgroundStatus {
  return { tray: usesTray, keepRunning: keepRunning(), autostart: autostartEnabled() }
}

export function setBackground(patch: Partial<Pick<BackgroundStatus, 'keepRunning' | 'autostart'>>): BackgroundStatus {
  if (patch.keepRunning !== undefined) store.updateSettings({ keepRunning: patch.keepRunning })
  if (patch.autostart !== undefined) setAutostart(patch.autostart)
  return backgroundStatus()
}
