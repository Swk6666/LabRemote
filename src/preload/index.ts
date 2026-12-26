import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { Api } from '../shared/api'

type Result = { ok: true; data: unknown } | { ok: false; error: string }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (channel: string) => async (...args: unknown[]): Promise<any> => {
  const r = (await ipcRenderer.invoke(channel, ...args)) as Result
  if (!r.ok) throw new Error(r.error)
  return r.data
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const on = (channel: string) => (cb: (...args: any[]) => void) => {
  const listener = (_e: IpcRendererEvent, ...args: unknown[]): void => cb(...args)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const api: Api = {
  platform: process.platform,
  config: {
    get: call('config:get'),
    notice: call('config:notice'),
    dismissNotice: call('config:dismissNotice'),
    saveHost: call('config:saveHost'),
    deleteHost: call('config:deleteHost'),
    reorderHosts: call('config:reorderHosts'),
    resetHostKey: call('config:resetHostKey'),
    setGlobalSnippets: call('config:setGlobalSnippets'),
    resolveConflict: call('config:resolveConflict'),
    onChanged: on('config:changed')
  },
  keys: {
    generate: call('keys:generate'),
    importFile: call('keys:importFile'),
    importText: call('keys:importText'),
    remove: call('keys:remove'),
    deploy: call('keys:deploy')
  },
  settings: {
    get: call('settings:get'),
    update: call('settings:update'),
    chooseMoonlight: call('settings:chooseMoonlight'),
    onChanged: on('settings:changed')
  },
  sync: {
    now: call('sync:now'),
    chooseDir: call('sync:chooseDir'),
    inspectDir: call('sync:inspectDir'),
    setup: call('sync:setup'),
    disable: call('sync:disable'),
    exportFile: call('sync:exportFile'),
    exportText: call('sync:exportText'),
    importFile: call('sync:importFile'),
    importText: call('sync:importText'),
    join: call('sync:join'),
    peerNow: call('sync:peerNow'),
    onStatus: on('sync:status')
  },
  ssh: {
    test: call('ssh:test'),
    exec: call('ssh:exec'),
    disconnect: call('ssh:disconnect')
  },
  term: {
    open: call('term:open'),
    write: (id, data) => ipcRenderer.send('term:write', id, data),
    resize: (id, cols, rows) => ipcRenderer.send('term:resize', id, cols, rows),
    close: (id) => ipcRenderer.send('term:close', id),
    ack: (id, bytes) => ipcRenderer.send('term:ack', id, bytes),
    onData: on('term:data'),
    onExit: on('term:exit')
  },
  tmux: {
    list: call('tmux:list'),
    kill: call('tmux:kill'),
    rename: call('tmux:rename'),
    capture: call('tmux:capture')
  },
  docker: {
    containers: call('docker:containers'),
    stats: call('docker:stats'),
    images: call('docker:images'),
    action: call('docker:action'),
    removeImage: call('docker:removeImage'),
    inspect: call('docker:inspect'),
    composeList: call('docker:composeList'),
    composeCommand: call('docker:composeCommand'),
    logsCommand: call('docker:logsCommand'),
    shellCommand: call('docker:shellCommand'),
    pullCommand: call('docker:pullCommand')
  },
  monitor: {
    stats: call('monitor:stats'),
    usage: call('monitor:usage')
  },
  sftp: {
    list: call('sftp:list'),
    mkdir: call('sftp:mkdir'),
    rename: call('sftp:rename'),
    remove: call('sftp:remove'),
    uploadDialog: call('sftp:uploadDialog'),
    uploadPaths: call('sftp:uploadPaths'),
    downloadDialog: call('sftp:downloadDialog'),
    readText: call('sftp:readText'),
    writeText: call('sftp:writeText'),
    pathForFile: (file: File) => webUtils.getPathForFile(file)
  },
  transfer: {
    list: call('transfer:list'),
    resolveConflict: call('transfer:resolveConflict'),
    pause: call('transfer:pause'),
    resume: call('transfer:resume'),
    cancel: call('transfer:cancel'),
    remove: call('transfer:remove'),
    clearFinished: call('transfer:clearFinished'),
    reveal: call('transfer:reveal'),
    onUpdate: on('transfer:update'),
    onRemoved: on('transfer:removed')
  },
  device: {
    info: call('device:info'),
    share: call('device:share'),
    unshare: call('device:unshare'),
    authorizeKey: call('device:authorizeKey'),
    enableSsh: call('device:enableSsh'),
    verifySunshine: call('device:verifySunshine'),
    setupSunshine: call('device:setupSunshine'),
    installSunshine: call('device:installSunshine'),
    onSunshineProgress: on('device:sunshineProgress'),
    openSunshineWeb: call('device:openSunshineWeb'),
    sunshineDownload: call('device:sunshineDownload'),
    enableControl: call('device:enableControl'),
    createInvite: call('device:createInvite'),
    startTailscale: call('device:startTailscale'),
    configureTailscaleProxy: call('device:configureTailscaleProxy'),
    tailscaleDownload: call('device:tailscaleDownload'),
    fixClashVergeTun: call('device:fixClashVergeTun'),
    setupMesh: call('device:setupMesh'),
    setupAll: call('device:setupAll'),
    setPassphrase: call('device:setPassphrase'),
    joinPassphrase: call('device:joinPassphrase'),
    setupProgress: call('device:setupProgress'),
    setMeshPeers: call('device:setMeshPeers'),
    optimizeRelays: call('device:optimizeRelays'),
    onMeshProgress: on('device:meshProgress')
  },
  shared: {
    joinGroup: call('shared:joinGroup'),
    leaveGroup: call('shared:leaveGroup'),
    scan: call('shared:scan'),
    adoptHost: call('shared:adoptHost'),
    enableServer: call('shared:enableServer'),
    setServerAdmin: call('shared:setServerAdmin'),
    disableServer: call('shared:disableServer'),
    keyChanges: call('shared:keyChanges'),
    answerKeyChange: call('shared:answerKeyChange'),
    onKeyChanges: on('shared:keyChangesChanged'),
    pendingMeshes: call('shared:pendingMeshes'),
    applyMeshes: call('shared:applyMeshes'),
    onPendingMeshes: on('shared:pendingMeshesChanged')
  },
  forward: {
    list: call('forward:list'),
    start: call('forward:start'),
    stop: call('forward:stop'),
    open: call('forward:open'),
    findPage: call('forward:findPage'),
    openPage: call('forward:openPage'),
    openSunshineWeb: call('forward:openSunshineWeb'),
    onChanged: on('forward:changed'),
    failures: call('forward:failures'),
    onFailures: on('forward:failures'),
    onAutoFailed: on('forward:autoFailed')
  },
  moonlight: {
    status: call('moonlight:status'),
    active: call('moonlight:active'),
    stream: call('moonlight:stream'),
    pair: call('moonlight:pair'),
    listApps: call('moonlight:listApps'),
    sunshineApps: call('moonlight:sunshineApps'),
    restartSunshine: call('moonlight:restartSunshine'),
    install: call('moonlight:install'),
    onInstallProgress: on('moonlight:installProgress'),
    onState: on('moonlight:state'),
    onPaired: on('moonlight:paired')
  },
  overlay: {
    state: call('overlay:state'),
    onState: on('overlay:state'),
    panel: call('overlay:panel'),
    dragStart: call('overlay:dragStart'),
    dragMove: call('overlay:dragMove'),
    dragEnd: call('overlay:dragEnd'),
    apply: call('overlay:apply'),
    disconnect: call('overlay:disconnect'),
    screens: call('overlay:screens'),
    switchScreen: call('overlay:switchScreen'),
    requestAccessibility: call('overlay:requestAccessibility'),
    answerLock: call('overlay:answerLock')
  },
  net: {
    probe: call('net:probe'),
    wake: call('net:wake'),
    learnRoutes: call('net:learnRoutes'),
    onRouteChanged: on('net:routeChanged')
  },
  discovery: {
    start: call('discovery:start'),
    cancel: call('discovery:cancel'),
    states: call('discovery:states'),
    defaultRanges: call('discovery:defaultRanges'),
    onState: on('discovery:state')
  },
  sys: {
    openExternal: call('sys:openExternal'),
    writeSshConfig: call('sys:writeSshConfig'),
    sshCommand: call('sys:sshCommand'),
    openSystemTerminal: call('sys:openSystemTerminal'),
    openVSCode: call('sys:openVSCode'),
    copy: call('sys:copy'),
    info: call('sys:info'),
    openDataDir: call('sys:openDataDir'),
    cliStatus: call('sys:cliStatus'),
    installCli: call('sys:installCli'),
    background: call('sys:background'),
    setBackground: call('sys:setBackground')
  },
  updater: {
    state: call('updater:state'),
    check: call('updater:check'),
    install: call('updater:install'),
    cancel: call('updater:cancel'),
    openRelease: call('updater:openRelease'),
    onState: on('updater:state')
  }
}

contextBridge.exposeInMainWorld('api', api)
