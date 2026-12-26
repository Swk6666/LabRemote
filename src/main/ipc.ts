import { BrowserWindow, clipboard, dialog, ipcMain, shell, type IpcMainInvokeEvent, type OpenDialogOptions } from 'electron'
import type { BackgroundStatus, ConflictPolicy, HostConfig, LocalSettings, Snippet, StreamPatch, TermOpenOptions, ComposeProject, TextEncodingName } from '../shared/types'
import type { ComposeAction, ContainerAction } from '../shared/api'
import { store } from './store'
import * as ssh from './ssh'
import * as docker from './docker'
import * as monitor from './monitor'
import { getUsage } from './usage'
import { markEnv, requireRealName } from './marker'
import { initPresence } from './presence'
import { CONTROL_CALLS, isRealName, normalizeName } from '../shared/real-name'
import * as sftp from './sftp'
import * as transfers from './transfers'
import * as conflicts from './conflicts'
import * as fwd from './forward'
import * as webPages from './web-pages'
import * as moon from './moonlight'
import * as sunshine from './sunshine'
import * as netTools from './net-tools'
import * as routes from './routes'
import * as keys from './keys'
import * as sync from './sync'
import * as peersync from './peersync'
import { installMoonlight, installEvents } from './moonlight-install'
import * as integ from './integrations'
import * as tmux from './tmux'
import * as discovery from './discovery'
import * as device from './device'
import * as netHelper from './network-helper'
import * as mesh from './mesh-setup'
import * as meshRelay from './mesh-relay'
import * as meshSync from './mesh-sync'
import * as setupAll from './setup-all'
import * as sharedMesh from './shared-mesh'
import { backgroundStatus, setBackground } from './background'
import * as overlay from './overlay'
import * as updater from './updater'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (e: IpcMainInvokeEvent, ...args: any[]) => unknown

const controls = new Set<string>(CONTROL_CALLS)

function handle(channel: string, fn: Handler): void {
  ipcMain.handle(channel, async (e, ...args) => {
    try {
      // 第一个参数是主机 ID（打开终端的是带 hostId 的对象）
      if (controls.has(channel)) requireRealName(typeof args[0] === 'string' ? args[0] : (args[0] as { hostId: string }).hostId)
      return { ok: true, data: await fn(e, ...args) }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false, error: message }
    }
  })
}

export function broadcast(channel: string, ...args: unknown[]): void {
  // 悬浮球窗口只要自己的状态，不用收终端输出这些
  for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed() && !overlay.isOverlay(w)) w.webContents.send(channel, ...args)
}

function win(e: IpcMainInvokeEvent): BrowserWindow | undefined {
  return BrowserWindow.fromWebContents(e.sender) ?? undefined
}

async function openDialog(e: IpcMainInvokeEvent, opts: OpenDialogOptions): Promise<string[] | null> {
  const w = win(e)
  const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts)
  return r.canceled || !r.filePaths.length ? null : r.filePaths
}

const DISPLAY_MODES = new Set(['', 'borderless', 'fullscreen', 'windowed'])

/** 悬浮球只能改这三项，值也要像样 */
function pickStreamPatch(p: StreamPatch): StreamPatch {
  const out: StreamPatch = {}
  if (typeof p?.resolution === 'string' && /^(\d{3,5}x\d{3,5})?$/.test(p.resolution)) out.resolution = p.resolution
  if (typeof p?.fps === 'number' && Number.isInteger(p.fps) && p.fps >= 0 && p.fps <= 240) out.fps = p.fps
  if (typeof p?.displayMode === 'string' && DISPLAY_MODES.has(p.displayMode)) out.displayMode = p.displayMode
  return out
}

let transfersReady: Promise<void> = Promise.resolve()

export function registerIpc(): void {
  // 读回上次没传完的队列（读完之前收到的传输请求先等它）
  transfersReady = transfers.initTransfers()
  // ---- 配置 ----
  handle('config:get', () => store.getPublic())
  handle('config:notice', () => store.getNotice())
  handle('config:dismissNotice', () => store.dismissNotice())
  handle('config:saveHost', (_e, h: HostConfig) => {
    const before = store.getFull().hosts.find((x) => x.id === h.id)
    const saved = store.saveHost(h)
    // 连接参数变了就断开旧连接
    if (before && (before.host !== h.host || before.port !== h.port || before.username !== h.username || before.keyId !== h.keyId || before.auth !== h.auth || before.jumpHostId !== h.jumpHostId)) {
      ssh.dropShared(h.id)
    }
    return saved
  })
  handle('config:deleteHost', (_e, id: string) => {
    fwd.stopAllForHost(id)
    ssh.dropShared(id)
    store.deleteHost(id)
  })
  handle('config:reorderHosts', (_e, ids: string[]) => store.reorderHosts(ids))
  handle('config:resetHostKey', (_e, id: string) => {
    ssh.dropShared(id)
    store.setHostKey(id, undefined, undefined)
  })
  handle('config:resolveConflict', (_e, id: string, useOther: boolean) => {
    const hostId = store.resolveConflict(id, !!useOther)
    // 可能换了端口、登录方式：下次用新的重新连接
    if (hostId && useOther) ssh.dropShared(hostId)
  })
  handle('config:setGlobalSnippets', (_e, s: Snippet[]) => store.setGlobalSnippets(s))

  // ---- 密钥 ----
  handle('keys:generate', (_e, name: string) => keys.generateKey(name))
  handle('keys:importFile', async (e, passphrase?: string) => {
    const files = await openDialog(e, { title: '选择私钥文件', properties: ['openFile', 'showHiddenFiles'] })
    return files ? keys.importKeyFile(files[0], passphrase) : null
  })
  handle('keys:importText', (_e, name: string, text: string, passphrase?: string) => keys.importKeyText(name, text, passphrase))
  handle('keys:remove', (_e, id: string) => store.deleteKey(id))
  handle('keys:deploy', async (_e, hostId: string, keyId: string, password: string) => {
    const key = store.getKey(keyId)
    if (!key) throw new Error('密钥不存在')
    await ssh.deployPublicKey(hostId, key.publicKey, password)
    store.patchHost(hostId, { auth: 'key', keyId })
    ssh.dropShared(hostId)
  })

  // ---- 本机设置 ----
  handle('settings:get', () => store.getSettings())
  handle('settings:update', (_e, patch: Partial<LocalSettings>) => {
    const { hasSyncPassword: _h, ...rest } = patch
    if (rest.memberName) {
      rest.memberName = normalizeName(rest.memberName)
      if (!isRealName(rest.memberName)) throw new Error('真名要填两个或三个汉字')
    }
    const s = store.updateSettings(rest)
    if ('autoSync' in patch) sync.startAutoSync()
    // ssh 配置里也带着名字
    if ('memberName' in patch) void integ.refreshSshConfigIfManaged().catch(() => {})
    return s
  })
  handle('settings:chooseMoonlight', async (e) => {
    const files = await openDialog(e, {
      title: '选择 Moonlight 程序',
      properties: process.platform === 'darwin' ? ['openFile', 'treatPackageAsDirectory'] : ['openFile']
    })
    return files ? store.updateSettings({ moonlightPath: files[0] }) : store.getSettings()
  })

  // ---- 同步 ----
  handle('sync:now', () => sync.syncNow())
  handle('sync:chooseDir', async (e) => (await openDialog(e, { title: '选择同步目录（例如坚果云/OneDrive/iCloud 里的一个文件夹）', properties: ['openDirectory', 'createDirectory'] }))?.[0] ?? null)
  handle('sync:inspectDir', (_e, dir: string) => sync.inspectDir(dir))
  handle('sync:setup', (_e, dir: string, password: string) => sync.setupSync(dir, password))
  handle('sync:disable', () => sync.disableSync())
  handle('sync:exportFile', async (e, password: string) => {
    if (!password || password.length < 6) throw new Error('导出密码至少 6 位')
    const w = win(e)
    const opts = { title: '导出配置', defaultPath: 'LabRemote-config.sync', filters: [{ name: 'LabRemote 配置', extensions: ['sync'] }] }
    const r = w ? await dialog.showSaveDialog(w, opts) : await dialog.showSaveDialog(opts)
    if (r.canceled || !r.filePath) return null
    await sync.exportToFile(r.filePath, password)
    return r.filePath
  })
  handle('sync:exportText', (_e, password: string) => {
    if (!password || password.length < 6) throw new Error('导出密码至少 6 位')
    return sync.exportToText(password)
  })
  handle('sync:importFile', async (e, password: string) => {
    const files = await openDialog(e, { title: '选择配置文件', properties: ['openFile'], filters: [{ name: 'LabRemote 配置', extensions: ['sync', 'json', 'txt'] }] })
    return files ? sync.importFrom({ kind: 'file', path: files[0] }, password, false) : null
  })
  handle('sync:importText', (_e, text: string, password: string) => sync.importFrom({ kind: 'text', text }, password, false))
  handle('sync:join', (_e, text: string, pin: string) => sync.joinWithCode(text, pin))
  handle('sync:peerNow', () => peersync.syncAll())

  // ---- SSH / 终端 ----
  handle('ssh:test', async (_e, hostId: string) => {
    const r = await ssh.exec(hostId, 'echo "$(whoami)@$(hostname)"; uname -srm', { timeoutMs: 15000 })
    return r.stdout.trim()
  })
  handle('ssh:exec', (_e, hostId: string, command: string) => ssh.exec(hostId, command, { timeoutMs: 120000, env: markEnv(hostId) }))
  handle('ssh:disconnect', (_e, hostId: string) => {
    fwd.stopAllForHost(hostId)
    ssh.dropShared(hostId)
  })
  handle('term:open', (e, opts: TermOpenOptions) => tmux.openSmartTerminal(e.sender, opts))
  ipcMain.on('term:write', (_e, id: string, data: string) => ssh.writeTerminal(id, data))
  ipcMain.on('term:resize', (_e, id: string, cols: number, rows: number) => ssh.resizeTerminal(id, cols, rows))
  ipcMain.on('term:ack', (_e, id: string, bytes: number) => ssh.ackTerminal(id, bytes))
  ipcMain.on('term:close', (_e, id: string) => ssh.closeTerminal(id))

  // ---- tmux 持久会话 ----
  handle('tmux:list', (_e, hostId: string) => tmux.listSessions(hostId))
  handle('tmux:kill', (_e, hostId: string, name: string) => tmux.killSession(hostId, name))
  handle('tmux:rename', (_e, hostId: string, from: string, to: string) => tmux.renameSession(hostId, from, to))
  handle('tmux:capture', (_e, hostId: string, name: string, lines?: number) => tmux.capture(hostId, name, lines))

  // ---- Docker ----
  handle('docker:containers', (_e, hostId: string) => docker.listContainers(hostId))
  handle('docker:stats', (_e, hostId: string) => docker.containerStats(hostId))
  handle('docker:images', (_e, hostId: string) => docker.listImages(hostId))
  handle('docker:action', (_e, hostId: string, id: string, action: ContainerAction) => docker.containerAction(hostId, id, action))
  handle('docker:removeImage', (_e, hostId: string, id: string) => docker.removeImage(hostId, id))
  handle('docker:inspect', (_e, hostId: string, id: string) => docker.inspect(hostId, id))
  handle('docker:composeList', (_e, hostId: string) => docker.composeList(hostId))
  handle('docker:composeCommand', (_e, hostId: string, p: ComposeProject, a: ComposeAction) => docker.composeCommand(hostId, p, a))
  handle('docker:logsCommand', (_e, hostId: string, id: string) => docker.logsCommand(hostId, id))
  handle('docker:shellCommand', (_e, hostId: string, id: string, user?: string) => docker.shellCommand(hostId, id, user))
  handle('docker:pullCommand', (_e, hostId: string, image: string) => docker.pullCommand(hostId, image))

  // ---- 监控 ----
  handle('monitor:stats', (_e, hostId: string) => monitor.getStats(hostId))
  handle('monitor:usage', (_e, hostId: string) => getUsage(hostId))

  // ---- SFTP ----
  handle('sftp:list', (_e, hostId: string, path: string) => sftp.list(hostId, path))
  handle('sftp:mkdir', (_e, hostId: string, path: string) => sftp.mkdir(hostId, path))
  handle('sftp:rename', (_e, hostId: string, from: string, to: string) => sftp.rename(hostId, from, to))
  handle('sftp:remove', (_e, hostId: string, paths: string[]) => sftp.remove(hostId, paths))
  // 上传下载只是加入传输队列，马上返回；进度经 transfer:update 推送。有同名文件时返回 conflict，界面问过用户再调 transfer:resolveConflict
  handle('sftp:uploadDialog', async (e, hostId: string, remoteDir: string, folders: boolean) => {
    const files = await openDialog(e, { title: folders ? '选择要上传的文件夹' : '选择要上传的文件', properties: [folders ? 'openDirectory' : 'openFile', 'multiSelections'] })
    if (!files) return null
    await transfersReady
    return conflicts.enqueue(hostId, 'up', files, remoteDir)
  })
  handle('sftp:uploadPaths', async (_e, hostId: string, paths: string[], remoteDir: string) => {
    await transfersReady
    return conflicts.enqueue(hostId, 'up', paths, remoteDir)
  })
  handle('sftp:downloadDialog', async (e, hostId: string, paths: string[]) => {
    const dirs = await openDialog(e, { title: '选择保存位置', properties: ['openDirectory', 'createDirectory'] })
    if (!dirs) return null
    await transfersReady
    return conflicts.enqueue(hostId, 'down', paths, dirs[0])
  })
  handle('transfer:list', async () => {
    await transfersReady
    return transfers.list()
  })
  handle('transfer:resolveConflict', (_e, id: string, policy: ConflictPolicy | null) => conflicts.resolve(id, policy))
  handle('transfer:pause', (_e, id: string) => transfers.pause(id))
  handle('transfer:resume', (_e, id: string) => transfers.resume(id))
  handle('transfer:cancel', (_e, id: string) => transfers.cancel(id))
  handle('transfer:remove', (_e, id: string) => transfers.remove(id))
  handle('transfer:clearFinished', () => transfers.clearFinished())
  handle('transfer:reveal', (_e, id: string) => shell.showItemInFolder(transfers.revealPath(id)))
  handle('sftp:readText', (_e, hostId: string, path: string) => sftp.readText(hostId, path))
  handle('sftp:writeText', (_e, hostId: string, path: string, content: string, encoding: TextEncodingName, expected?: string) =>
    sftp.writeText(hostId, path, content, encoding, expected)
  )

  // ---- 端口转发 ----
  handle('forward:list', () => fwd.listActive())
  handle('forward:failures', () => fwd.listFailures())
  handle('forward:start', (_e, hostId: string, id: string) => fwd.startById(hostId, id))
  handle('forward:stop', (_e, hostId: string, id: string) => fwd.stopForward(hostId, id))
  handle('forward:open', async (_e, hostId: string, id: string) => {
    const fw = store.getHost(hostId).forwards.find((f) => f.id === id)
    if (!fw) throw new Error('转发规则不存在')
    const a = await fwd.startForward(hostId, fw)
    const scheme = fw.scheme && fw.scheme !== 'none' ? fw.scheme : 'http'
    await shell.openExternal(`${scheme}://127.0.0.1:${a.localPort}/`)
  })
  handle('forward:findPage', (_e, hostId: string, port: number, session?: string) => webPages.findPage(hostId, port, session))
  handle('forward:openPage', (_e, hostId: string, url: string, session?: string) => webPages.openPage(hostId, url, session))
  handle('forward:openSunshineWeb', async (_e, hostId: string) => {
    const h = store.getHost(hostId)
    const a = await fwd.startForward(hostId, {
      id: '__sunshine',
      name: 'Sunshine 管理页',
      localPort: 0,
      remoteHost: '127.0.0.1',
      remotePort: h.sunshine.webPort || 47990,
      scheme: 'https'
    })
    await shell.openExternal(`https://127.0.0.1:${a.localPort}/`)
  })

  // ---- Moonlight / Sunshine ----
  handle('moonlight:status', () => moon.status())
  handle('moonlight:active', () => moon.activeStreams())
  handle('moonlight:stream', (_e, hostId: string, app?: string) => moon.stream(hostId, app))
  handle('moonlight:pair', (_e, hostId: string) => moon.pair(hostId))
  handle('moonlight:listApps', (_e, hostId: string) => moon.listApps(hostId))
  handle('moonlight:sunshineApps', (_e, hostId: string) => sunshine.listSunshineApps(hostId))
  handle('moonlight:restartSunshine', (_e, hostId: string) => moon.restartSunshine(hostId))
  handle('moonlight:install', () => installMoonlight())
  // ---- 远程桌面悬浮球 ----
  handle('overlay:state', () => overlay.getState())
  handle('overlay:panel', (_e, open: boolean) => overlay.setPanel(!!open))
  handle('overlay:dragStart', () => overlay.dragStart())
  handle('overlay:dragMove', (_e, dx: number, dy: number) => overlay.dragMove(Number(dx) || 0, Number(dy) || 0))
  handle('overlay:dragEnd', (_e, moved: boolean) => overlay.dragEnd(!!moved))
  handle('overlay:apply', (_e, patch: StreamPatch) => overlay.apply(pickStreamPatch(patch)))
  handle('overlay:disconnect', () => overlay.disconnect())
  handle('overlay:screens', () => overlay.refreshScreens())
  handle('overlay:switchScreen', (_e, fKey: number) => overlay.switchScreen(Number(fKey)))
  handle('overlay:requestAccessibility', () => overlay.requestAccessibility())
  handle('overlay:answerLock', (_e, yes: boolean) => overlay.answerLock(!!yes))

  // ---- 网络 ----
  handle('net:probe', (_e, ids: string[], force?: boolean) =>
    Promise.all(ids.map((id) => routes.probe(id, { force: !!force }).catch(() => null))).then((r) => r.filter(Boolean))
  )
  handle('discovery:start', (_e, hostId: string, ranges?: string) => discovery.discover(hostId, { ranges, trigger: 'manual', reason: 'manual' }))
  handle('discovery:cancel', (_e, hostId: string) => discovery.cancel(hostId))
  handle('discovery:states', () => discovery.states())
  handle('discovery:defaultRanges', (_e, hostId: string) => discovery.defaultRangeText(store.getHost(hostId)))
  handle('net:wake', (_e, hostId: string) => netTools.wake(hostId))
  handle('net:learnRoutes', (_e, hostId: string) => routes.learnNow(hostId))

  // ---- 本机（让我的其他设备控制这台电脑） ----
  handle('device:info', () => device.info())
  handle('device:share', (_e, opts: device.ShareOptions) => device.share(opts ?? {}))
  handle('device:unshare', () => device.unshare())
  handle('device:authorizeKey', () => device.authorizeKey())
  handle('device:enableSsh', () => device.enableSsh())
  handle('device:verifySunshine', (_e, user: string, password: string) => device.verifySunshine(user, password))
  handle('device:setupSunshine', async (_e, opts?: { username?: string; password?: string }) => {
    const r = await device.setupSunshineCreds(opts ?? {})
    return r.message
  })
  handle('device:installSunshine', async (_e, opts?: { username?: string; password?: string }) => {
    const r = await device.installSunshine(opts ?? {})
    return r.message
  })
  handle('device:openSunshineWeb', () => device.openSunshineWeb())
  handle('device:sunshineDownload', () => shell.openExternal(device.sunshineDownloadUrl()))
  handle('device:enableControl', (_e, opts: device.ShareOptions) => device.enableControl(opts ?? {}))
  handle('device:createInvite', async () => {
    const inv = await sync.createInvite()
    clipboard.writeText(inv.code)
    return inv
  })
  handle('device:startTailscale', async () => {
    const r = await netHelper.startTailscale()
    if (r.authUrl) await shell.openExternal(r.authUrl)
    if (r.status.state === 'running') void device.refresh().catch(() => {})
    return r.message
  })
  handle('device:configureTailscaleProxy', async () => {
    const r = await netHelper.configureTailscaleProxy()
    if (r.status.state === 'running') void device.refresh().catch(() => {})
    return r.message
  })
  handle('device:tailscaleDownload', () => shell.openExternal(netHelper.tailscaleDownloadUrl()))
  handle('device:fixClashVergeTun', async () => {
    const r = await netHelper.fixClashVergeTun()
    return r.message
  })
  handle('device:setupMesh', async (_e, opts?: mesh.MeshSetupOptions) => {
    const r = await mesh.setupOneClickMesh(opts ?? {})
    return r.message
  })
  handle('device:setupAll', (_e, opts?: setupAll.OneClickSetupOptions) => setupAll.setupThisDevice(opts ?? {}))
  handle('device:setPassphrase', (_e, opts: { passphrase: string; mode?: 'host' | 'client' }) => setupAll.setGroupPassphrase(opts))
  handle('device:joinPassphrase', (_e, opts: setupAll.JoinPassphraseOptions) => setupAll.joinByPassphrase(opts))
  handle('device:setupProgress', () => mesh.getSetupProgress())
  handle('device:setMeshPeers', (_e, peers: string[]) => store.setMeshPeers(Array.isArray(peers) ? peers : []))
  handle('device:optimizeRelays', (_e, opts?: { forceCycle?: boolean; syncRemote?: boolean }) =>
    meshRelay.optimizeRelays({
      forceCycle: !!opts?.forceCycle,
      includeOnlineDiscovery: true,
      syncRemote: opts?.syncRemote !== false
    })
  )

  // ---- 共享分组与公用服务器 ----
  handle('shared:joinGroup', (_e, opts: { name?: string; passphrase: string }) => sharedMesh.joinSharedGroup(opts))
  handle('shared:leaveGroup', (_e, groupId: string, removeHosts?: boolean) => sharedMesh.leaveSharedGroup(groupId, !!removeHosts))
  handle('shared:scan', (_e, groupId?: string) => sharedMesh.scanSharedGroups(groupId))
  handle(
    'shared:adoptHost',
    (
      _e,
      opts: {
        card: import('../shared/types').SharedHostCard
        name?: string
        username: string
        port?: number
        keyId?: string
        deployPassword?: string
      }
    ) => sharedMesh.adoptSharedHost(opts)
  )
  handle(
    'shared:enableServer',
    (
      _e,
      opts: {
        groupName?: string
        passphrase: string
        displayName?: string
        defaultUsername?: string
        sshPort?: number
        shareDesktop?: boolean
        installSunshine?: boolean
        adminPassphrase?: string
      }
    ) => sharedMesh.enableSharedServer(opts)
  )
  handle('shared:setServerAdmin', (_e, adminPassphrase: string | null) => sharedMesh.setSharedServerAdmin(adminPassphrase))
  handle('shared:disableServer', () => sharedMesh.disableSharedServer())
  handle('shared:keyChanges', () => sharedMesh.pendingKeyChanges())
  handle('shared:answerKeyChange', (_e, hostId: string, fingerprint: string, accept: boolean) => {
    sharedMesh.answerKeyChange(hostId, fingerprint, accept)
    if (accept) ssh.dropShared(hostId)
  })
  handle('shared:pendingMeshes', () => sharedMesh.refreshPendingSharedMeshes(false))
  handle('shared:applyMeshes', () => sharedMesh.applyPendingSharedMeshes())

  // ---- 系统集成 ----
  handle('sys:openExternal', (_e, url: string) => {
    if (!/^(https?|vscode):\/\//.test(url)) throw new Error('不允许打开该链接')
    return shell.openExternal(url)
  })
  handle('sys:writeSshConfig', () => integ.writeSshConfig())
  handle('sys:sshCommand', (_e, hostId: string) => integ.sshCommand(hostId))
  handle('sys:openSystemTerminal', (_e, hostId: string) => integ.openSystemTerminal(hostId))
  handle('sys:openVSCode', (_e, hostId: string, path?: string) => integ.openVSCode(hostId, path))
  handle('sys:copy', (_e, text: string) => clipboard.writeText(text))
  handle('sys:info', () => integ.appInfo())
  handle('sys:openDataDir', () => shell.openPath(store.dataDir).then(() => undefined))
  handle('sys:cliStatus', () => integ.cliStatus())
  handle('sys:installCli', () => integ.installCli())
  handle('sys:background', () => backgroundStatus())
  handle('sys:setBackground', (_e, patch: Partial<BackgroundStatus>) => setBackground(patch))

  // ---- 自动更新 ----
  handle('updater:state', () => updater.getUpdateState())
  handle('updater:check', () => updater.checkForUpdates({ silent: false }))
  handle('updater:install', () => updater.downloadAndInstall())
  handle('updater:cancel', () => updater.cancelUpdate())
  handle('updater:openRelease', () => updater.openReleasePage())

  // ---- 主进程 -> 界面 推送 ----
  store.on('config-changed', () => broadcast('config:changed', store.getPublic()))
  store.on('settings-changed', () => broadcast('settings:changed', store.getSettings()))
  sharedMesh.sharedEvents.on('key-changes', () => broadcast('shared:keyChangesChanged', sharedMesh.pendingKeyChanges()))
  sharedMesh.sharedEvents.on('pending-meshes', () => broadcast('shared:pendingMeshesChanged', sharedMesh.pendingSharedMeshes()))
  sync.syncEvents.on('status', (m: string) => broadcast('sync:status', m))
  peersync.peerEvents.on('status', (m: string) => broadcast('sync:status', m))
  installEvents.on('progress', (p) => broadcast('moonlight:installProgress', p))
  device.sunshineInstallEvents.on('progress', (p) => broadcast('device:sunshineProgress', p))
  mesh.meshEvents.on('progress', (p) => broadcast('device:meshProgress', p))
  fwd.forwardEvents.on('changed', (l) => broadcast('forward:changed', l))
  fwd.forwardEvents.on('failures', (l) => broadcast('forward:failures', l))
  fwd.forwardEvents.on('autoFailed', (f) => broadcast('forward:autoFailed', f))
  fwd.initAutoStart()
  transfers.transferEvents.on('update', (j) => broadcast('transfer:update', j))
  transfers.transferEvents.on('removed', (id) => broadcast('transfer:removed', id))
  moon.moonlightEvents.on('state', (s) => broadcast('moonlight:state', s))
  moon.moonlightEvents.on('paired', (s) => broadcast('moonlight:paired', s))
  discovery.discoveryEvents.on('state', (s) => broadcast('discovery:state', s))
  updater.updaterEvents.on('state', (s) => broadcast('updater:state', s))
  peersync.setOnPulledAutoShare(async () => {
    await device.authorizeKey()
    await device.share({})
    await peersync.syncAll()
  })
  discovery.initDiscovery()
  routes.setSunshineLiveChecker({
    isOwnStream: (id) => moon.activeStreams().includes(id),
    queryShared: (h) => sharedMesh.querySharedHostSunshineBusy(h),
    queryMesh: (ip) => meshSync.queryMeshSunshineStatus(ip)
  })
  routes.initRoutes()
  device.initDevice()
  peersync.initPeerSync()
  overlay.initOverlay()
  initPresence()
  routes.routeEvents.on('changed', (hostId: string) => broadcast('net:routeChanged', hostId))
  // 已经写入过 ~/.ssh/config 的话，主机地址等变化（包括从其他电脑同步过来的）自动更新那个区块，ssh lab 一直可用
  let sshCfgTimer: ReturnType<typeof setTimeout> | null = null
  const refreshSshCfg = (): void => {
    if (sshCfgTimer) clearTimeout(sshCfgTimer)
    sshCfgTimer = setTimeout(() => void integ.refreshSshConfigIfManaged().catch((e) => console.error('更新 ~/.ssh/config 失败', e)), 1000)
  }
  store.on('config-changed', refreshSshCfg)
  // 线路变了（例如离开校园网后改用 Tailscale）：ssh 别名的 HostName 跟着改
  routes.routeEvents.on('active', refreshSshCfg)
}
