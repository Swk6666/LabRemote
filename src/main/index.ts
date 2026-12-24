import { app, BrowserWindow, Menu, nativeTheme, powerMonitor, shell, type MenuItemConstructorOptions } from 'electron'
import { join } from 'node:path'
import appIcon from '../../build/linux-icons/256x256.png?asset'
import { store } from './store'
import { registerIpc } from './ipc'
import { startCliServer, stopCliServer } from './cli-server'
import { dropAllConns as dropTransferConns, flush as flushTransfers } from './transfers'
import { initSync } from './sync'
import { stopMeshSyncServer } from './mesh-sync'
import { startSharedMeshLoop, stopSharedMeshLoop } from './shared-mesh'
import { notifyNetworkChanged, startRelayMonitor, stopRelayMonitor } from './mesh-relay'
import { dropAll, dropPersistentTerminals } from './ssh'
import { clearSshBackoff } from './tcp'
import { stopAll } from './forward'
import { HIDDEN_ARG, hintStillRunning, initBackground, launchedHidden, staysInBackground, windowOpened } from './background'
import { initUpdater, stopUpdater } from './updater'

let mainWindow: BrowserWindow | null = null
let quitting = false

// 可通过环境变量指定数据目录（便携模式 / 测试用）
if (process.env['LABREMOTE_USER_DATA']) app.setPath('userData', process.env['LABREMOTE_USER_DATA'])

/** 和界面的 --bg 一致，窗口刚打开、还没渲染时不会闪一下别的颜色 */
const windowBackground = (): string => (nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#f5f5f7')

/** 设置 → 外观：system 跟随系统，light / dark 固定（渲染进程的 prefers-color-scheme 会跟着变） */
function applyAppearance(): void {
  const want = store.getSettings().appearance ?? 'system'
  if (nativeTheme.themeSource !== want) nativeTheme.themeSource = want
}

function createWindow(): void {
  const mac = process.platform === 'darwin'
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 980,
    minHeight: 620,
    show: false,
    title: 'LabRemote',
    backgroundColor: windowBackground(),
    // macOS：隐藏标题栏，红绿灯按钮放进悬浮侧边栏的左上角
    ...(mac ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 22, y: 22 } } : {}),
    // Linux：窗口自己带上图标（直接运行 AppImage、没有 .desktop 文件对应时，程序坞和 Alt+Tab 也有图标）
    ...(process.platform === 'linux' ? { icon: appIcon } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  mainWindow.once('ready-to-show', () => mainWindow?.show())
  // 外部链接一律用系统浏览器打开，应用窗口本身不跳转
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (url !== mainWindow?.webContents.getURL()) e.preventDefault()
  })
  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
  // 留在托盘：只是把窗口藏起来，打开着的终端、没保存的文件都还在
  mainWindow.on('close', (e) => {
    if (quitting || !staysInBackground()) return
    e.preventDefault()
    mainWindow?.hide()
    hintStillRunning()
  })
  mainWindow.on('closed', () => (mainWindow = null))
  windowOpened()
}

/** 把主窗口叫到前面来；关掉了就重新打开 */
function showMainWindow(): void {
  if (!app.isReady()) return
  if (!mainWindow) return createWindow()
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function buildMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    // 关窗口不一定退出（见 background.ts），桌面又没有托盘时，从这里退出（按 Alt 显示菜单）
    process.platform === 'darwin' ? { role: 'appMenu' as const } : { label: '文件', submenu: [{ label: '退出 LabRemote', click: () => app.quit() }] },
    { role: 'editMenu' },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' }
      ]
    },
    { role: 'windowMenu' }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  // 已经在运行时又打开一次 LabRemote：把主窗口叫出来（登录后自动启动的那次不用）
  app.on('second-instance', (_e, argv) => {
    if (!argv.includes(HIDDEN_ARG)) showMainWindow()
  })

  app.whenReady().then(() => {
    store.init()
    applyAppearance()
    store.on('settings-changed', applyAppearance)
    nativeTheme.on('updated', () => mainWindow?.setBackgroundColor(windowBackground()))
    registerIpc()
    void startCliServer(showMainWindow).catch((e) => console.error('启动本地 CLI 服务失败', e))
    initSync()
    startSharedMeshLoop()
    startRelayMonitor()
    initUpdater()
    buildMenu()
    const hidden = launchedHidden()
    initBackground({ show: showMainWindow, hidden })
    if (!hidden) createWindow()
    // 睡眠唤醒后旧连接大多已失效，让 tmux 终端立即重连、EasyTier 立即刷新中继连接而不是等保活超时
    powerMonitor.on('resume', () => {
      clearSshBackoff()
      dropPersistentTerminals()
      // 传输用的连接多半也断了：立即断开，让传输任务马上重连续传
      dropTransferConns()
      notifyNetworkChanged()
    })
    // 点程序坞图标：主窗口关掉了就重新打开（远程桌面的悬浮球窗口不算）
    app.on('activate', () => {
      if (!mainWindow) createWindow()
    })
  })

  // 退出前先把传输进度写下来（最多等 2 秒），下次打开可以接着传
  app.on('before-quit', (e) => {
    if (quitting) return
    quitting = true
    e.preventDefault()
    void Promise.race([Promise.all([flushTransfers(), store.flush()]), new Promise((r) => setTimeout(r, 2000))]).finally(() => {
      stopRelayMonitor()
      stopSharedMeshLoop()
      stopUpdater()
      stopCliServer()
      stopMeshSyncServer()
      stopAll()
      dropAll()
      app.quit()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !staysInBackground()) app.quit()
  })
}
