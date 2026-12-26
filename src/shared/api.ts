// 预加载脚本暴露给界面的 API（window.api）
import type {
  BackgroundStatus,
  ActiveForward,
  ComposeProject,
  ConfigNotice,
  ConflictPolicy,
  ContainerInfo,
  ContainerStats,
  DiscoveryState,
  EasyTierRelayOptimizeResult,
  EnqueueResult,
  ExecResult,
  ForwardFailure,
  HostConfig,
  ImageInfo,
  LocalDevice,
  LocalSettings,
  DeviceInvite,
  MeshSetupProgress,
  MoonlightInstallProgress,
  MoonlightStatus,
  OverlayState,
  ProbeResult,
  PublicConfig,
  RemoteText,
  ScreenSwitchResult,
  SftpEntry,
  SharedGroupInfo,
  SharedHostCard,
  SharedKeyChange,
  SharedHostServerInfo,
  Snippet,
  SshKeyInfo,
  StreamPatch,
  SunshineInstallProgress,
  SystemStats,
  HostUsage,
  TermOpenOptions,
  TermOpenResult,
  TextEncodingName,
  WriteTextResult,
  TmuxSession,
  TransferJob,
  UpdateState,
  WebPage
} from './types'

export type Unsubscribe = () => void
export type ContainerAction = 'start' | 'stop' | 'restart' | 'pause' | 'unpause' | 'rm' | 'kill'
export type ComposeAction = 'up' | 'stop' | 'restart' | 'down' | 'pull'

export interface MoonlightState {
  hostId: string
  running: boolean
  code?: number | null
  error?: string
}

export interface ImportResult {
  hosts: number
}

export interface JoinResult extends ImportResult {
  /** 本机原有、合并后保留下来的主机数 */
  kept: number
  /** 本机已经是最新的，什么都没变 */
  upToDate: boolean
}

export interface Api {
  platform: string
  config: {
    get(): Promise<PublicConfig>
    /** 启动时配置文件损坏的说明；没有问题返回 null */
    notice(): Promise<ConfigNotice | null>
    dismissNotice(): Promise<void>
    saveHost(h: HostConfig): Promise<HostConfig>
    deleteHost(id: string): Promise<void>
    reorderHosts(ids: string[]): Promise<void>
    resetHostKey(id: string): Promise<void>
    setGlobalSnippets(s: Snippet[]): Promise<void>
    /** 处理一处同步冲突；useOther：改用没用上的那份 */
    resolveConflict(id: string, useOther: boolean): Promise<void>
    onChanged(cb: (c: PublicConfig) => void): Unsubscribe
  }
  keys: {
    generate(name: string): Promise<SshKeyInfo>
    /** 弹出文件选择框；取消返回 null */
    importFile(passphrase?: string): Promise<SshKeyInfo | null>
    importText(name: string, privateKey: string, passphrase?: string): Promise<SshKeyInfo>
    remove(id: string): Promise<void>
    deploy(hostId: string, keyId: string, password: string): Promise<void>
  }
  settings: {
    get(): Promise<LocalSettings>
    update(patch: Partial<LocalSettings>): Promise<LocalSettings>
    chooseMoonlight(): Promise<LocalSettings>
    onChanged(cb: (s: LocalSettings) => void): Unsubscribe
  }
  sync: {
    now(): Promise<string>
    chooseDir(): Promise<string | null>
    inspectDir(dir: string): Promise<{ exists: boolean; device?: string; updatedAt?: number }>
    setup(dir: string, password: string): Promise<string>
    disable(): Promise<void>
    exportFile(password: string): Promise<string | null>
    exportText(password: string): Promise<string>
    importFile(password: string): Promise<ImportResult | null>
    importText(text: string, password: string): Promise<ImportResult>
    /** 粘贴邀请码 + 配对码加入我的设备（以前的配置码 + 导出密码也行） */
    join(text: string, pin: string): Promise<JoinResult>
    /** 马上和我的其他电脑同步一次（经 SSH，不需要网盘） */
    peerNow(): Promise<string>
    onStatus(cb: (msg: string) => void): Unsubscribe
  }
  ssh: {
    test(hostId: string): Promise<string>
    exec(hostId: string, command: string): Promise<ExecResult>
    disconnect(hostId: string): Promise<void>
  }
  term: {
    open(opts: TermOpenOptions): Promise<TermOpenResult>
    write(id: string, data: string): void
    resize(id: string, cols: number, rows: number): void
    close(id: string): void
    /** 终端已经处理完这么多字节的输出（流量控制：积压太多时主进程会暂停读取） */
    ack(id: string, bytes: number): void
    onData(cb: (id: string, data: Uint8Array) => void): Unsubscribe
    /** lost=true 表示连接断开（持久终端会自动重连），false 表示远端程序正常结束 */
    /** lost：连接断开（而不是远端程序退出）；code：远端程序的退出码 */
    onExit(cb: (id: string, reason: string, lost: boolean, code: number | null) => void): Unsubscribe
  }
  tmux: {
    list(hostId: string): Promise<{ available: boolean; sessions: TmuxSession[] }>
    kill(hostId: string, name: string): Promise<void>
    rename(hostId: string, from: string, to: string): Promise<void>
    capture(hostId: string, name: string, lines?: number): Promise<string>
  }
  docker: {
    containers(hostId: string): Promise<ContainerInfo[]>
    stats(hostId: string): Promise<ContainerStats[]>
    images(hostId: string): Promise<ImageInfo[]>
    action(hostId: string, id: string, action: ContainerAction): Promise<string>
    removeImage(hostId: string, id: string): Promise<string>
    inspect(hostId: string, id: string): Promise<string>
    composeList(hostId: string): Promise<ComposeProject[]>
    composeCommand(hostId: string, project: ComposeProject, action: ComposeAction): Promise<string>
    logsCommand(hostId: string, id: string): Promise<string>
    shellCommand(hostId: string, id: string, user?: string): Promise<string>
    pullCommand(hostId: string, image: string): Promise<string>
  }
  monitor: {
    stats(hostId: string): Promise<SystemStats>
    /** 谁启动了哪些进程、占用多少（只给标记为管理员的主机用） */
    usage(hostId: string): Promise<HostUsage>
  }
  sftp: {
    list(hostId: string, path: string): Promise<{ path: string; entries: SftpEntry[] }>
    mkdir(hostId: string, path: string): Promise<void>
    rename(hostId: string, from: string, to: string): Promise<void>
    remove(hostId: string, paths: string[]): Promise<void>
    /** 弹出选择框选择本地文件/文件夹，加入上传队列（取消选择返回 null）；有同名文件时不会加入，返回 conflict */
    uploadDialog(hostId: string, remoteDir: string, folders: boolean): Promise<EnqueueResult | null>
    /** 把本地文件（拖拽进来的）加入上传队列 */
    uploadPaths(hostId: string, localPaths: string[], remoteDir: string): Promise<EnqueueResult>
    /** 弹出选择框选择本地保存目录，加入下载队列 */
    downloadDialog(hostId: string, remotePaths: string[]): Promise<EnqueueResult | null>
    readText(hostId: string, path: string): Promise<RemoteText>
    /** encoding：读取时得到的编码。expected：读取时得到的 version，和服务器上现在的对不上就不保存；不填表示直接覆盖 */
    writeText(hostId: string, path: string, content: string, encoding: TextEncodingName, expected?: string): Promise<WriteTextResult>
    /** 拖拽进窗口的本地文件的真实路径 */
    pathForFile(file: File): string
  }
  /** 文件传输队列 */
  transfer: {
    list(): Promise<TransferJob[]>
    /** 回答「有同名文件怎么办」并加入队列；null 表示不传了 */
    resolveConflict(id: string, policy: ConflictPolicy | null): Promise<TransferJob | null>
    pause(id: string): Promise<void>
    /** 继续暂停的任务，或重试出错的任务（从断点接着传） */
    resume(id: string): Promise<void>
    /** 取消：停止并删除没传完的临时文件，已传完的文件保留 */
    cancel(id: string): Promise<void>
    /** 从列表里移除已结束的任务 */
    remove(id: string): Promise<void>
    clearFinished(): Promise<void>
    /** 在系统文件管理器里显示下载好的文件 */
    reveal(id: string): Promise<void>
    onUpdate(cb: (job: TransferJob) => void): Unsubscribe
    onRemoved(cb: (id: string) => void): Unsubscribe
  }
  /** 本机：让我的其他设备控制这台电脑 */
  device: {
    info(): Promise<LocalDevice>
    /** 加入（或更新）我的设备；Sunshine 账号用于其他电脑一键配对 */
    share(opts: { name?: string; sunshineUser?: string; sunshinePassword?: string }): Promise<LocalDevice>
    unshare(): Promise<LocalDevice>
    /** 把同步配置里的密钥写进本机的 authorized_keys */
    authorizeKey(): Promise<LocalDevice>
    /** 开启本机的 SSH 服务（会弹出系统的管理员授权），返回说明 */
    enableSsh(): Promise<string>
    verifySunshine(user: string, password: string): Promise<boolean>
    /** 一键写入/初始化本机 Sunshine 网页账号并重启服务（绕开浏览器欢迎页卡住，留空则自动生成随机账号） */
    setupSunshine(opts?: { username?: string; password?: string }): Promise<string>
    /** 自动下载安装本机 Sunshine（Ubuntu/Debian 或 Windows）并初始化账号启动 */
    installSunshine(opts?: { username?: string; password?: string }): Promise<string>
    onSunshineProgress(cb: (p: SunshineInstallProgress) => void): Unsubscribe
    openSunshineWeb(): Promise<void>
    sunshineDownload(): Promise<void>
    /** 一键「让其他电脑控制这台」：开 SSH 服务 → 授权密钥 → 加入我的设备 */
    enableControl(opts: { name?: string; sunshineUser?: string; sunshinePassword?: string }): Promise<{ device: LocalDevice; message: string }>
    /** 「添加电脑」：生成邀请码（已复制到剪贴板）和配对码 */
    createInvite(): Promise<DeviceInvite>
    /** 启动本机 Tailscale（跨网连接）；需要登录时会自动打开浏览器 */
    startTailscale(): Promise<string>
    /** Linux：为 tailscaled 服务配置本机代理并重启（解决校园网直连控制服务器超时） */
    configureTailscaleProxy(): Promise<string>
    /** 打开 Tailscale 下载页 */
    tailscaleDownload(): Promise<void>
    /** 一键配置 Clash Verge Rev 与内网 / Tailscale 共存（自动备份与校验） */
    fixClashVergeTun(): Promise<string>
    /** 一键全自动配置本机（Clash TUN 共存 + EasyTier 组网 + 单次授权安装 SSH/tmux/Sunshine + 账号初始化 + 加入设备组直连同步） */
    setupAll(opts?: {
      mode?: 'host' | 'client'
      name?: string
      forceReconfigure?: boolean
      installSunshine?: boolean
      sunshineUser?: string
      sunshinePassword?: string
      peers?: string[]
    }): Promise<{ device: LocalDevice; message: string; macNeedsManualSsh?: boolean }>
    /** 在老电脑上设置/更换个人设备组口令，并自动切换到口令派生的加密组网 */
    setPassphrase(opts: { passphrase: string; mode?: 'host' | 'client' }): Promise<{ device: LocalDevice; message: string }>
    /** 新电脑凭个人设备组口令免邀请码一键加入并配置（最多 1 次系统密码） */
    joinPassphrase(opts: {
      passphrase: string
      mode?: 'host' | 'client'
      name?: string
      installSunshine?: boolean
      sunshineUser?: string
      sunshinePassword?: string
      peers?: string[]
    }): Promise<{
      device: LocalDevice
      message: string
      pulledFromPeer?: boolean
      foundExisting?: boolean
      syncedHosts?: number
      syncedSharedGroups?: number
      isAdminDetected?: boolean
    }>
    /** 读取当前正在进行或最近一次一键配置的进度（防止切换界面丢失进度） */
    setupProgress(): Promise<MeshSetupProgress | null>
    /** 一键傻瓜式配置跨网直连（Clash Verge TUN 共存 + EasyTier 下载/加密组网/自启服务 + Sunshine 自动安装/初始化 + 同步） */
    setupMesh(opts?: {
      peers?: string[]
      forceReconfigure?: boolean
      installSunshine?: boolean
      sunshineUser?: string
      sunshinePassword?: string
    }): Promise<string>
    /** 保存自定义 EasyTier 引导节点列表（留空恢复内置国内公共节点，随配置同步） */
    setMeshPeers(peers: string[]): Promise<void>
    /** 免密码热优化本机与可达远端的 EasyTier 中继节点（热切掉高丢包/高延迟节点） */
    optimizeRelays(opts?: { forceCycle?: boolean; syncRemote?: boolean }): Promise<EasyTierRelayOptimizeResult>
    onMeshProgress(cb: (p: MeshSetupProgress) => void): Unsubscribe
  }
  /** 共享分组与实验室公用服务器（个人私组 + 共享公用机双网隔离） */
  shared: {
    /** 作为成员加入一个共享组（独立 EasyTier 共享网，绝不暴露个人电脑与私钥） */
    joinGroup(opts: { name?: string; passphrase: string }): Promise<{ group: SharedGroupInfo; cards: SharedHostCard[]; message: string }>
    /** 退出共享组并移除对应 EasyTier 共享网 */
    leaveGroup(groupId: string, removeHosts?: boolean): Promise<{ message: string }>
    /** 扫描已加入共享组内在线的公用服务器只读名片（并自动刷新已接入公用机的 IP 与线路） */
    scan(groupId?: string): Promise<SharedHostCard[]>
    /** 一键将发现的公用服务器（或上面的专属容器端口）接入到我的列表，使用自己的 SSH 密钥 */
    adoptHost(opts: {
      card: SharedHostCard
      name?: string
      username: string
      port?: number
      keyId?: string
      deployPassword?: string
    }): Promise<{ host: HostConfig; keyDeployed: boolean; message: string }>
    /** 一键将本机配置为实验室公用共享服务器（单向只读广播，绝不同步任何人的个人配置与密钥） */
    enableServer(opts: {
      groupName?: string
      passphrase: string
      displayName?: string
      defaultUsername?: string
      sshPort?: number
      shareDesktop?: boolean
      installSunshine?: boolean
      adminPassphrase?: string
    }): Promise<{ server: SharedHostServerInfo; device: LocalDevice; message: string }>
    /** 为运行中的公用服务器绑定或解除管理员零知识锚点（传入 null 解除） */
    setServerAdmin(adminPassphrase: string | null): Promise<{ device: LocalDevice; message: string }>
    /** 关闭本机的公用共享服务器模式 */
    disableServer(): Promise<{ device: LocalDevice; message: string }>
    /** 主机指纹和记录的不一样、等用户确认的公用机 */
    keyChanges(): Promise<SharedKeyChange[]>
    /** accept：确认是同一台，改用新指纹；fingerprint 是用户看到的那个新指纹 */
    answerKeyChange(hostId: string, fingerprint: string, accept: boolean): Promise<void>
    onKeyChanges(cb: (list: SharedKeyChange[]) => void): Unsubscribe
    /** 已同步到本机配置但 EasyTier 尚未启动对应虚拟网卡的共享组 */
    pendingMeshes(): Promise<SharedGroupInfo[]>
    /** 一键拉起所有已同步但尚未运行的共享组 EasyTier 网卡并扫描公用机 */
    applyMeshes(): Promise<{ message: string; cards: SharedHostCard[] }>
    onPendingMeshes(cb: (list: SharedGroupInfo[]) => void): Unsubscribe
  }
  forward: {
    list(): Promise<ActiveForward[]>
    start(hostId: string, forwardId: string): Promise<ActiveForward>
    stop(hostId: string, forwardId: string): Promise<void>
    open(hostId: string, forwardId: string): Promise<void>
    /** 服务器上这个端口有没有程序在监听（最多等 20 秒）；session 是终端所在的 tmux 会话 */
    findPage(hostId: string, port: number, session?: string): Promise<WebPage | null>
    /** 把服务器上的 http://localhost:端口 映射到本机并用浏览器打开，返回本机的地址 */
    openPage(hostId: string, url: string, session?: string): Promise<string>
    openSunshineWeb(hostId: string): Promise<void>
    onChanged(cb: (list: ActiveForward[]) => void): Unsubscribe
    /** 没能自动启动的转发和原因 */
    failures(): Promise<ForwardFailure[]>
    onFailures(cb: (list: ForwardFailure[]) => void): Unsubscribe
    /** 刚刚有一条没能自动启动（同样的原因只通知一次） */
    onAutoFailed(cb: (f: ForwardFailure) => void): Unsubscribe
  }
  moonlight: {
    status(): Promise<MoonlightStatus>
    /** 当前本机正在串流的主机 ID 列表 */
    active(): Promise<string[]>
    /** 开始远程桌面；返回提示（已经打开了的话不会再开一个） */
    stream(hostId: string, app?: string): Promise<string>
    pair(hostId: string): Promise<{ ok: boolean; manualPin?: string; message: string }>
    listApps(hostId: string): Promise<{ paired: boolean; apps: string[]; output: string }>
    sunshineApps(hostId: string): Promise<string[]>
    restartSunshine(hostId: string): Promise<string>
    /** 下载并安装 Moonlight（不需要管理员权限） */
    install(): Promise<string>
    onInstallProgress(cb: (p: MoonlightInstallProgress) => void): Unsubscribe
    onState(cb: (s: MoonlightState) => void): Unsubscribe
    onPaired(cb: (s: { hostId: string; ok: boolean }) => void): Unsubscribe
  }
  /** 远程桌面悬浮球窗口自己用 */
  overlay: {
    state(): Promise<OverlayState>
    onState(cb: (s: OverlayState) => void): Unsubscribe
    /** 展开 / 收起面板 */
    panel(open: boolean): Promise<void>
    dragStart(): Promise<void>
    /** 相对按下时的位移（屏幕坐标） */
    dragMove(dx: number, dy: number): Promise<void>
    dragEnd(moved: boolean): Promise<void>
    /** 换分辨率 / 帧率 / 全屏（自动重新连接） */
    apply(patch: StreamPatch): Promise<void>
    disconnect(): Promise<void>
    /** 打开面板/快捷键页时看一下那台电脑的屏幕（各按哪个 F 键切过去），结果随状态推过来 */
    screens(): Promise<void>
    /** 直接切到指定 F 键（1~13）对应的远程屏幕 */
    switchScreen(fKey: number): Promise<ScreenSwitchResult>
    /** macOS：引导用户前往「系统设置 → 隐私与安全性 → 辅助功能」授权 */
    requestAccessibility(): Promise<boolean>
    /** 断开后问的「要不要锁屏」 */
    answerLock(yes: boolean): Promise<void>
  }
  net: {
    /** 检测所有线路并选出当前使用的线路（force=true 时跳过后台缓存和退避立即重测） */
    probe(hostIds: string[], force?: boolean): Promise<ProbeResult[]>
    wake(hostId: string): Promise<string>
    /** 连上服务器读取它的 IPv6 / Tailscale / ZeroTier 地址，记为备用线路；返回说明文字 */
    learnRoutes(hostId: string): Promise<string>
    /** 当前线路变了（例如连接时自动换了线路） */
    onRouteChanged(cb: (hostId: string) => void): () => void
  }
  discovery: {
    /** 按指纹查找服务器的新 IP；ranges 留空则用默认范围（上次 IP 的 /24 + 主机设置里的额外范围） */
    start(hostId: string, ranges?: string): Promise<DiscoveryState>
    cancel(hostId: string): Promise<void>
    states(): Promise<DiscoveryState[]>
    /** 默认查找范围的文字说明 */
    defaultRanges(hostId: string): Promise<string>
    onState(cb: (s: DiscoveryState) => void): Unsubscribe
  }
  sys: {
    openExternal(url: string): Promise<void>
    writeSshConfig(): Promise<string>
    sshCommand(hostId: string): Promise<string>
    openSystemTerminal(hostId: string): Promise<void>
    openVSCode(hostId: string, path?: string): Promise<void>
    copy(text: string): Promise<void>
    info(): Promise<{ version: string; platform: string; dataDir: string }>
    openDataDir(): Promise<void>
    cliStatus(): Promise<{ installed: boolean; path?: string; inPath: boolean; command: string }>
    installCli(): Promise<{ path: string; inPath: boolean; message: string }>
    /** 关掉窗口后留在托盘、登录后自动启动 */
    background(): Promise<BackgroundStatus>
    setBackground(patch: Partial<BackgroundStatus>): Promise<BackgroundStatus>
  }
  /** 软件自动更新 */
  updater: {
    state(): Promise<UpdateState>
    check(): Promise<UpdateState>
    install(): Promise<UpdateState>
    cancel(): Promise<void>
    openRelease(): Promise<void>
    onState(cb: (s: UpdateState) => void): Unsubscribe
  }
}
