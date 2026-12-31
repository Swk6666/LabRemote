// 主进程与界面共用的数据结构

export type AuthType = 'key' | 'password'

/** 主机的操作系统：决定哪些功能可用（tmux、容器、资源占用只支持 Linux） */
export type HostOS = 'linux' | 'macos' | 'windows'

export const OS_LABEL: Record<HostOS, string> = { linux: 'Linux', macos: 'macOS', windows: 'Windows' }

export interface PortForward {
  id: string
  name: string
  /** 本地监听端口，0 表示随机 */
  localPort: number
  /** 从服务器视角看的目标地址，通常是 127.0.0.1 */
  remoteHost: string
  remotePort: number
  /** 打开浏览器时使用的协议 */
  scheme?: 'http' | 'https' | 'none'
  autoStart?: boolean
}

export interface Snippet {
  id: string
  name: string
  command: string
}

export interface MoonlightOptions {
  enabled: boolean
  /** Moonlight 连接地址，留空则用 SSH 地址 */
  host?: string
  app: string
  resolution?: string
  fps?: number
  /** Kbps */
  bitrate?: number
  displayMode?: '' | 'borderless' | 'fullscreen' | 'windowed'
  absoluteMouse?: boolean
  extraArgs?: string
}

export interface SunshineOptions {
  webPort: number
  username?: string
  /** 密码在发往界面时会被去掉，只保留 hasPassword */
  password?: string | null
  hasPassword?: boolean
  restartCmd: string
}

export interface HostConfig {
  id: string
  name: string
  host: string
  port: number
  username: string
  auth: AuthType
  keyId?: string
  /** 同 sunshine.password：界面里 undefined 表示不修改，null 表示清除 */
  password?: string | null
  hasPassword?: boolean
  jumpHostId?: string
  /** 首次连接记录的主机指纹 (SHA256:xxx)，用于防止连错机器 */
  hostKeyFingerprint?: string
  /** 主机公钥 "ssh-ed25519 AAAA..."，写入 known_hosts 用，让系统 ssh / VS Code 免确认 */
  hostKey?: string
  /** 写入 ~/.ssh/config 的别名，例如 lab */
  alias?: string
  /** docker / sudo docker / podman */
  dockerCmd: string
  /** 终端默认使用 tmux 持久会话（断线不丢失），默认开启 */
  tmux?: boolean
  /** 终端里出现这台机器自己的网页地址（http://localhost:端口）时：提示在本机打开（不设置就是它）、直接打开、不管 */
  webPages?: 'open' | 'off'
  /** 连不上或主机指纹不符时，自动在网段里按指纹查找服务器的新 IP，默认开启 */
  autoDiscover?: boolean
  /** 额外的查找范围，例如 "10.20.0.0/22, 10.21.5.10-10.21.5.200"；默认只查上次 IP 所在的 /24 */
  discoverRanges?: string
  /** 服务器用过的 IP（最近的在前），查找时优先尝试 */
  knownIps?: string[]
  /** 备用线路：校外时用的 IPv6 / Tailscale / ZeroTier 地址，或手动添加的地址（主地址 host 连不上时自动切换） */
  routes?: HostRoute[]
  /** 连上服务器后自动记录它的 IPv6 / Tailscale / ZeroTier 地址作为备用线路，默认开启 */
  autoRoutes?: boolean
  /** 默认打开的目录 */
  defaultDir?: string
  /** Wake-on-LAN */
  mac?: string
  wolBroadcast?: string
  wolRelayHostId?: string
  moonlight: MoonlightOptions
  sunshine: SunshineOptions
  forwards: PortForward[]
  snippets: Snippet[]
  notes?: string
  /** 操作系统；不填表示还没检测（按 Linux 处理，第一次连上时自动检测） */
  os?: HostOS
  /**
   * 这台主机是某台电脑在 LabRemote「本机」里自己加入的：值是那台电脑上 LabRemote 的设备 ID。
   * 它的地址、主机指纹由那台电脑自己维护（IP 变了会自动更新），其他电脑不需要再记录线路
   */
  deviceId?: string
  /**
   * 所属共享分组 ID：留空表示属于个人私有的「我的设备」；非空对应某一个共享组（如「实验室公用机」）
   */
  sharedGroupId?: string
  /**
   * 公用共享主机标记：true 表示单向接入的实验室公用机（或公用机上的个人容器），
   * 绝不向它推送个人同步信箱 ~/.labremote/sync.lrs，也不会从它拉取他人个人配置
   */
  isSharedHost?: boolean
  /** 我是这台机器的管理员：在概览里显示「谁在用」（谁启动了哪些进程、占用多少） */
  isAdmin?: boolean
}

/** 共享网络分组（脱敏，供界面显示；含密钥的完整版本仅保存在主进程 config.json） */
export interface SharedGroupInfo {
  id: string
  name: string
  /** 共享虚拟网段第三段（127..246），对应 10.126.<subnet>.0/24 */
  subnet: number
  /** 监听端口偏移（1..20），实际监听 11010 + portOffset */
  portOffset: number
  joinedAt: number
}

/** 本机作为「公用共享服务器」运行的配置与状态（不含共享组密钥） */
export interface SharedHostServerInfo {
  groupId: string
  groupName: string
  subnet: number
  portOffset: number
  displayName: string
  defaultUsername?: string
  sshPort: number
  shareDesktop: boolean
  /** 是否已绑定管理员个人口令（仅存不可逆校验与零知识密文中转锚点，绝不保存明文口令与解密密钥） */
  hasAdminVault?: boolean
  /** 本机是否已保存本地 Sunshine 账号（开启后同共享组成员可免密一键自动配对 Moonlight，不泄露密码） */
  autoPairReady?: boolean
  running?: boolean
  sharedIp?: string
}

/** 共享组内某台公用服务器广播的只读名片（严禁包含任何密码、私钥或个人配置） */
export interface SharedHostCard {
  groupId: string
  groupName: string
  deviceId: string
  name: string
  os: HostOS
  hostname: string
  defaultUsername?: string
  sshPort: number
  hostKeyFingerprint?: string
  hostKey?: string
  lanIp?: string
  sharedIp: string
  ipv6?: string
  sunshineInstalled: boolean
  sunshineRunning: boolean
  sunshineBusy: boolean
  /** 公用服务器是否支持同共享组成员免密码自动配对 Moonlight（经 47996 HMAC 代理提交 4 位 PIN） */
  autoPairReady?: boolean
  /** 若公用服务器绑定了管理员口令，这里放其不可逆身份摘要（供管理员客户端自动识别并开启 isAdmin，无法反推口令） */
  adminId?: string
  updatedAt: number
  /** 本机列表里是否已经接入了这台公用机 */
  alreadyAdopted?: boolean
  adoptedHostId?: string
  /** 名片上的主机指纹和已接入时记录的不一样，等用户确认（见 SharedKeyChange） */
  hostKeyChanged?: boolean
}

/**
 * 公用机名片上的主机指纹和记录的不一样：可能是重装了系统，也可能是有人冒充（共享组里的人都知道口令，都能发名片）。
 * 用户确认之前，新的指纹和地址都不采用
 */
export interface SharedKeyChange {
  hostId: string
  groupName: string
  oldFingerprint: string
  newFingerprint: string
  /** 新名片上的地址 */
  address: string
}

/** 单个共享 EasyTier 虚拟网络的实时状态 */
export interface SharedMeshStatus {
  groupId: string
  instanceName: string
  running: boolean
  ip?: string
  hostname?: string
  /** 当前运行中的共享 EasyTier 实际网络名（来自 easytier-cli node config） */
  networkName?: string
  peers?: { ipv4: string; hostname: string; cost: string; latencyMs?: number }[]
}

export interface SshKeyInfo {
  id: string
  name: string
  type: string
  publicKey: string
  createdAt: number
  hasPassphrase: boolean
}

/** 两台电脑在互相同步之前改了同一处：先用了较新的，另一份留着让用户挑 */
export interface SyncConflict {
  id: string
  /** 哪台主机的设置；不是主机设置时没有 */
  hostName?: string
  /** 改的是什么，例如「名称」 */
  what: string
  current: SyncConflictSide
  other: SyncConflictSide
}
export interface SyncConflictSide {
  /** 在哪台电脑上改的 */
  device: string
  at: number
  text: string
}

/** 会被同步到其他电脑的配置（界面拿到的是去掉密钥/密码后的版本） */
export interface PublicConfig {
  updatedAt: number
  hosts: HostConfig[]
  keys: SshKeyInfo[]
  globalSnippets: Snippet[]
  /** 已经加入「我的设备」（有设备组密钥）：电脑之间会直接同步配置 */
  inDeviceGroup?: boolean
  /** 当前设备组是否已启用个人口令（启用后新电脑直接输入口令即可免邀请码加入） */
  passphraseEnabled?: boolean
  /** 可选：自定义 EasyTier 引导/中继节点列表（为空则用内置国内公共节点，随配置同步） */
  meshPeers?: string[]
  /** 已加入的共享组列表（例如「实验室公用机」；随个人配置同步给自己的其他设备，但不含任何密钥明文） */
  sharedGroups?: SharedGroupInfo[]
  /** 同步时发现两边都改过的地方，等用户挑 */
  syncConflicts?: SyncConflict[]
}

/** 只属于本机、不参与同步的设置 */
export interface LocalSettings {
  moonlightPath?: string
  syncDir?: string
  hasSyncPassword: boolean
  autoSync: boolean
  lastSyncAt?: number
  lastSyncMessage?: string
  terminalFontSize: number
  /** 写入 ~/.ssh/config 时使用的别名前缀 */
  sshAliasPrefix: string
  /** 浅色 / 深色；不设置就跟随系统。只保存在本机 */
  appearance?: Appearance
  /** 这台电脑上 LabRemote 的设备 ID（第一次启动时生成，不同步） */
  deviceId?: string
  /** 打开了「让我的其他设备控制这台电脑」 */
  shareDevice?: boolean
  /** 新电脑用口令加入时若老电脑暂时离线，记下标记；拉到老电脑配置后自动授权公钥并开启被控 */
  pendingAutoShare?: boolean
  /** Windows 管理员账户：已经用管理员权限授权过的密钥（普通权限读不了那个文件，只能记下来） */
  deviceKeyAuthorized?: string
  /** 上次和我的其他电脑直接同步（经 SSH）的时间和结果 */
  peerSyncAt?: number
  peerSyncMessage?: string
  /** 远程桌面时在屏幕边上显示悬浮球；不设置表示显示 */
  streamBall?: boolean
  /** 悬浮球停在屏幕哪一边、离顶部多远（0 顶部 ~ 1 底部） */
  streamBallPos?: { side: 'left' | 'right'; y: number }
  /** 本机是否作为公用共享服务器运行（脱敏信息） */
  sharedHostServer?: SharedHostServerInfo
  /** 关掉窗口后留在系统托盘继续运行（Linux / Windows）；不设置时，公用服务器留下、其他电脑退出 */
  keepRunning?: boolean
  /** 我的真名（两个或三个汉字）：用公用机之前要填，管理员在「谁在用」里看到的就是它 */
  memberName?: string
  /** 已经提示过「还在后台运行」 */
  keepRunningHinted?: boolean
  /** 启动时自动检查软件更新（默认开启） */
  autoCheckUpdates?: boolean
  /** 已忽略提示的版本号（在侧边栏不再提醒，仍可在「关于」页手动更新） */
  ignoredUpdateVersion?: string
}

/** 后台运行的设置 */
export interface BackgroundStatus {
  /** 这个系统上「留在托盘」有没有用（macOS 关掉窗口本来就不退出） */
  tray: boolean
  keepRunning: boolean
  autostart: boolean
}

/** 悬浮球里能直接改的串流设置（改完自动重新连接） */
export type StreamPatch = Partial<Pick<MoonlightOptions, 'resolution' | 'fps' | 'displayMode'>>

/** 远程桌面悬浮球（单独的小窗口）的状态 */
export interface OverlayState {
  /** ball 悬浮球；panel 点开后的面板；lock 断开后问要不要锁屏 */
  mode: 'ball' | 'panel' | 'lock'
  /** 悬浮球停在屏幕哪一边，面板往另一边展开 */
  side: 'left' | 'right'
  /** 本机系统，决定快捷键怎么写 */
  platform: string
  /** 本机屏幕的实际像素，例如 2940x1912 */
  screen: string
  /** 本机屏幕的刷新率 */
  refresh: number
  /** macOS 上是否已授予「辅助功能」权限（决定能否由 LabRemote 直接点击切屏或使用免 fn 快捷键） */
  accessibility?: boolean
  /** 最近一次切屏反馈（需要授权或切屏失败时在面板内提示） */
  switchNotice?: { text: string; needsAccessibility?: boolean }
  stream?: {
    hostId: string
    hostName: string
    hostOs: HostOS
    /** restarting：换了设置，正在重新连接 */
    phase: 'running' | 'restarting'
    resolution: string
    fps: number
    /** 这台电脑上实际用的显示模式（macOS 上的全屏是 borderless） */
    displayMode: MoonlightOptions['displayMode']
    quality?: StreamQuality
    /** 那台电脑的几块屏幕各按哪个 F 键切过去（串流启动与打开面板时自动查询） */
    screens?: RemoteScreens
  }
  lock?: {
    hostId: string
    hostName: string
    phase: 'ask' | 'locking' | 'done' | 'error'
    message?: string
    /** 没问就结束时说明一下为什么（例如那台电脑自己锁上了） */
    detail?: string
  }
}

/** 通过悬浮球或快捷热键切换远程屏幕的结果 */
export interface ScreenSwitchResult {
  ok: boolean
  needsAccessibility?: boolean
  error?: string
}

/**
 * 远程电脑上的一块屏幕：按住 Ctrl+Alt+Shift（Mac 上 ⌃⌥⇧）再按 F 几，Sunshine 就改传这块屏幕。
 * 主进程从那台电脑上 Sunshine 的日志（Linux 上再加 xrandr）里看出来
 */
export interface RemoteScreen {
  /** 对应的 F 键；有好几个时是说哪个键对哪块不一定（例如 Windows 上三块以上的屏幕） */
  keys: number[]
  /** 例如「左边」「右边 · 主屏」「整个桌面（2 块屏一起）」 */
  label: string
  /** 小字：接口或显示器的名字、分辨率，例如「HDMI-0 · 5120×2880」 */
  detail?: string
  /** 现在传过来的就是它 */
  current?: boolean
}

export interface RemoteScreens {
  /** ok 查到了每块屏幕；guess 查不到，只能按 Sunshine 的规则说个大概 */
  status: 'ok' | 'guess'
  screens: RemoteScreen[]
  /** 补充说明，例如 F 键为什么不是从 F1 开始、为什么只能按顺序试 */
  note?: string
}

/** 远程桌面的连接质量（悬浮球面板里显示）：LabRemote 每秒测一次延迟，加上 Moonlight 日志里报告的情况 */
export interface StreamQuality {
  /** good 很好；fair 一般；poor 较差；measuring 刚开始测；unreachable 那台电脑不回应测试 */
  level: 'good' | 'fair' | 'poor' | 'measuring' | 'unreachable'
  /** 不是「很好」的主要原因 */
  reason?: 'moonlight' | 'loss' | 'jitter' | 'latency'
  /** 最近一分钟每秒一次的往返延迟（毫秒）；null 是那一次没有回应（丢包） */
  samples: (number | null)[]
  /** 最新一次的延迟（没有回应时没有） */
  rtt?: number
  /** 最近 10 秒的平均延迟、抖动（相邻两次相差多少的平均）、最高延迟 */
  avg?: number
  jitter?: number
  peak?: number
  /** 最近 30 秒没有回应的比例（0～1） */
  loss: number
  /** Moonlight 报告网络跟不上（它自己也会在画面上提示降低码率） */
  moonlightPoor?: boolean
  /** Moonlight 日志里的实际画面 */
  video?: { width: number; height: number; fps: number; codec: 'H.264' | 'HEVC' | 'AV1'; tenBit: boolean; yuv444: boolean }
  /** Moonlight 用的码率（kbps） */
  bitrate?: number
  /** 走的哪条线路，例如「校园网」「Tailscale」 */
  route?: string
}

/** 「添加电脑」生成的邀请：邀请码发到新电脑上粘贴，配对码在新电脑上输入 */
export interface DeviceInvite {
  code: string
  pin: string
}

/** 一键安装 Moonlight 的进度 */
export interface MoonlightInstallProgress {
  phase: 'download' | 'install' | 'done' | 'error'
  received?: number
  total?: number
  message?: string
}

/** 一键安装/初始化本机 Sunshine 的进度 */
export interface SunshineInstallProgress {
  phase: 'download' | 'install' | 'setup' | 'done' | 'error'
  received?: number
  total?: number
  message: string
}

/** 一键配置跨网直连（EasyTier + Clash Verge TUN 共存 + Sunshine 安装/初始化）的进度 */
export interface MeshSetupProgress {
  phase: 'clash' | 'download' | 'config' | 'service' | 'sunshine' | 'sync' | 'done' | 'error'
  received?: number
  total?: number
  message: string
}

/** 本机 Tailscale 状态（设置 →「本机」与主机概览提示用） */
export interface LocalTailscaleStatus {
  installed: boolean
  /** running 已在线；stopped 已安装未启动；needsLogin 需登录；starting 启动中或连不上控制服务器；unavailable 未安装或后台未运行 */
  state: 'running' | 'stopped' | 'needsLogin' | 'starting' | 'unavailable'
  ip?: string
  tailnet?: string
  authUrl?: string
  /** Linux 上检测到本机运行着本地 HTTP 代理时记录其地址（用于一键给 tailscaled 配代理） */
  localProxyUrl?: string
  /** Linux 上 tailscaled 是否已配置代理 */
  hasProxyConfig?: boolean
  hint?: string
}

/** 从本机 Tailscale 看到的对端状态 */
export interface TailscalePeerInfo {
  online: boolean
  /** 上次在线时间戳（毫秒），在线时为空 */
  lastSeenAt?: number
  /** direct 直连打洞；relay 经中转服务器 */
  connection?: 'direct' | 'relay'
  /** 中转区域代码（如 hkg / sin / nue） */
  relay?: string
}

/** 本机代理软件 TUN 模式与内网/Tailscale 的兼容状态 */
export interface LocalProxyTunStatus {
  /** 是否检测到代理 TUN 网卡或 Clash Verge */
  detected: boolean
  /** TUN 虚拟网卡当前是否开启 */
  tunActive: boolean
  app?: 'clash-verge' | 'other'
  /** 是否已排除内网和 Tailscale 网段并放行 Tailscale UDP */
  compatible: boolean
  /** 检测到的问题说明 */
  issues: string[]
  /** 检测到 Clash Verge 配置目录时支持一键修复 */
  canAutoFix: boolean
  /** 给其他代理软件参考的配置片段 */
  snippet: string
}

/** 本机 EasyTier 状态（国内低延迟 P2P 跨网组网） */
export interface LocalEasyTierStatus {
  installed: boolean
  running: boolean
  ip?: string
  hostname?: string
  /** 当前运行中的个人 EasyTier 实际网络名（来自 easytier-cli node config） */
  networkName?: string
  /** 当前本机 EasyTier 配置是否已使用「我的设备」统一派生网络（新电脑一键即可互通） */
  groupMatched?: boolean
  peers?: { ipv4: string; hostname: string; cost: string; latencyMs?: number }[]
  /** 已接入的共享组 EasyTier 实例状态（双网隔离，独立虚拟网卡与网段） */
  sharedMeshes?: SharedMeshStatus[]
}

/** EasyTier 中继自动择优 / 热切换结果 */
export interface EasyTierRelayOptimizeResult {
  ok: boolean
  added: string[]
  removed: string[]
  cycled: boolean
  syncedHosts?: string[]
  relays: { uri: string; status: number }[]
  publicPeers: { hostname: string; latMs?: number; lossPct?: number; tunnel?: string }[]
  devicePeers: { ipv4: string; hostname: string; cost: string; latMs?: number; lossPct?: number }[]
  message: string
}

/** 本机作为被控电脑的状态（设置 →「本机」） */
export interface LocalDevice {
  deviceId: string
  os: HostOS
  hostname: string
  username: string
  /** 已加入「我的设备」时对应的主机 */
  hostId?: string
  shared: boolean
  ssh: {
    running: boolean
    port: number
    fingerprint?: string
    /** 同步配置里的密钥已经写进本机的 authorized_keys */
    keyAuthorized: boolean
    authorizedKeysPath: string
    /** Windows 管理员账户的公钥要写到 ProgramData 里，需要管理员权限 */
    needsAdmin: boolean
  }
  sunshine: {
    running: boolean
    installed: boolean
    webPort: number
    hasAccount: boolean
    initialized?: boolean
    /** 当前系统是否支持自动下载并安装 Sunshine（Ubuntu/Debian 或 Windows） */
    canAutoInstall?: boolean
    /** 当前电脑是否检测到图形桌面环境 */
    hasDesktop?: boolean
  }
  moonlight: boolean
  /** 本机 Tailscale 状态（跨网连接） */
  tailscale?: LocalTailscaleStatus
  /** 本机 EasyTier 状态（国内低延迟跨网连接） */
  easytier?: LocalEasyTierStatus
  /** 本机代理 TUN 兼容检测（仅在检测到 TUN 或 Clash Verge 时有意义） */
  proxyTun?: LocalProxyTunStatus
  /** 本机现在的地址：主地址 + 自动记录的线路 */
  primary?: string
  addresses: { kind: RouteKind; address: string; iface: string }[]
  /** 用来登录这台电脑的密钥（同步配置里的） */
  keyName?: string
  /** 本机作为公用共享服务器运行时的状态 */
  sharedServer?: SharedHostServerInfo
}

export type Appearance = 'system' | 'light' | 'dark'

export interface ExecResult {
  code: number | null
  stdout: string
  stderr: string
}

/**
 * 线路类型：lan 是主机设置里的主地址；jump 是经跳板机；其余是备用线路。
 * 自动选择：主地址（lan）通时始终优先；否则在可用备用线路中自动选延迟最低的；都不可用时回退跳板机
 */
export type RouteKind = 'lan' | 'ipv6' | 'easytier' | 'tailscale' | 'zerotier' | 'custom' | 'jump'

/** 主机的备用线路（主地址和跳板机不在这里） */
export interface HostRoute {
  id: string
  kind: Exclude<RouteKind, 'lan' | 'jump'>
  address: string
  /** 不填则和主地址的 SSH 端口相同 */
  port?: number
  /** 手动添加时的名字，例如「学校 VPN」 */
  label?: string
  /** 连上服务器后自动读取到的（每次连上会刷新）；手动添加的为 false */
  auto?: boolean
  learnedAt?: number
}

/** 一条线路这次的检测结果 */
export interface RouteStatus {
  id: string
  kind: RouteKind
  label: string
  address: string
  port: number
  /** SSH 端口连接耗时；null 表示不通。经跳板机时是跳板机本身的耗时 */
  latency: number | null
  /** 读取主机公钥核对的结果；mismatch 表示这个地址上现在是别的机器，不会使用 */
  identity?: 'ok' | 'mismatch'
  auto?: boolean
}

export interface ProbeResult {
  hostId: string
  /** 当前选用线路的耗时；null 表示所有线路都不通 */
  ssh: number | null
  sunshine: number | null
  /** Sunshine 当前是否已有客户端正在串流桌面（来自 47989 /serverinfo，零密码开销） */
  sunshineBusy?: boolean
  checkedAt: number
  /** 这次检测的主地址（检测期间地址可能被改掉） */
  address?: string
  /** 主地址：端口能连上时，对方是不是我们的服务器（按主机指纹）；'mismatch' 说明这个 IP 现在是别的机器 */
  identity?: 'ok' | 'mismatch'
  /** 当前选用的线路 id（'lan' / 'jump' / 备用线路 id） */
  route?: string
  /** 所有线路的检测结果，按优先级排列 */
  routes?: RouteStatus[]
  /** 当主机有 Tailscale 线路时，附带本机 Tailscale 状态与对端在线信息，方便界面提示 */
  tailscale?: {
    localState: LocalTailscaleStatus['state']
    localInstalled: boolean
    peer?: TailscalePeerInfo
  }
}

/** 按主机指纹查找服务器新 IP 的状态 */
export interface DiscoveryState {
  hostId: string
  status: 'scanning' | 'found' | 'notFound' | 'error' | 'cancelled'
  /** auto：离线/指纹不符时自动发起；manual：用户点击 */
  trigger: 'auto' | 'manual'
  /** 发起原因 */
  reason: 'offline' | 'mismatch' | 'manual'
  /** 查找范围的文字说明，例如 10.1.2.0/24 */
  ranges: string
  total: number
  scanned: number
  /** 扫描到开着 SSH 端口的机器数 */
  sshHosts: number
  oldIp?: string
  foundIp?: string
  message?: string
  startedAt: number
  finishedAt?: number
  /** 下次自动查找的时间（没找到时按退避间隔） */
  nextAutoAt?: number
}


export interface ContainerInfo {
  ID: string
  Names: string
  Image: string
  Status: string
  State: string
  Ports: string
  RunningFor: string
  CreatedAt?: string
  Command?: string
  Labels?: string
}

export interface ContainerStats {
  ID: string
  Name: string
  CPUPerc: string
  MemUsage: string
  MemPerc: string
  NetIO: string
  BlockIO: string
  PIDs: string
}

export interface ImageInfo {
  ID: string
  Repository: string
  Tag: string
  Size: string
  CreatedSince: string
}

export interface ComposeProject {
  Name: string
  Status: string
  ConfigFiles: string
}

export interface GpuInfo {
  index: number
  uuid: string
  name: string
  util: number
  memUsed: number
  memTotal: number
  temp: number
  power: number | null
}

export interface GpuProcess {
  pid: number
  gpuIndex: number | null
  memUsed: number
  user: string
  container: string
  containerName?: string
  command: string
}

export interface DiskInfo {
  fs: string
  mount: string
  size: number
  used: number
}

export interface SystemStats {
  hostname: string
  os: string
  kernel: string
  uptimeSec: number
  load: [number, number, number]
  cpuCount: number
  cpuPercent: number | null
  memTotal: number
  memAvailable: number
  swapTotal: number
  swapFree: number
  disks: DiskInfo[]
  gpus: GpuInfo[]
  gpuProcs: GpuProcess[]
  loggedInUsers: number
  sunshineActive: string
}

/** 「谁在用」里的一行：同一个人在同一个地方启动的同名程序合并成一行 */
export interface UsageRow {
  /** 程序名，解释器会带上脚本名（python train.py）；不含其他参数 */
  label: string
  /** 在哪里启动的：tmux 会话、容器、终端、SSH 登录 */
  where: string
  pids: number[]
  /** 占用的 CPU，100 表示一个核 */
  cpu: number
  /** 字节 */
  mem: number
  /** MB */
  gpuMem: number
  gpus: number[]
  /** 最早启动的那个进程已经运行了多久（秒） */
  ageSec: number
}

/** 怎么认出来的：LabRemote 的标记 / 登录用的密钥 / 只能按来源地址推断 / 认不出 */
export type UsageVia = 'mark' | 'key' | 'addr' | 'none'

export interface UsagePerson {
  id: string
  name: string
  /** 名字以外的补充：电脑名、来源地址 */
  detail?: string
  via: UsageVia
  /** 正在用这台机器的远程桌面 */
  desktop: boolean
  cpu: number
  mem: number
  gpuMem: number
  /** 占用明显的 */
  rows: UsageRow[]
  /** 几乎不占资源的（空闲的 shell、后台小程序） */
  idle: UsageRow[]
}

export interface HostUsage {
  people: UsagePerson[]
  /** 其他系统账号的进程：现在登录的账号没有权限看是谁启动的 */
  otherAccounts: { user: string; count: number }[]
}

export interface SftpEntry {
  name: string
  path: string
  isDir: boolean
  isLink: boolean
  size: number
  mtime: number
  mode: number
}

export interface ActiveForward {
  hostId: string
  forwardId: string
  localPort: number
  connections: number
  error?: string
  /** 临时转发（ID 以 __ 开头，不在主机的转发规则里）：界面显示它需要的信息 */
  temp?: Pick<PortForward, 'name' | 'remoteHost' | 'remotePort' | 'scheme'>
}

/** 服务器上正在监听某个端口的程序 */
export interface WebPage {
  /** 从服务器上连它用的地址：127.0.0.1 或 ::1 */
  remoteHost: string
  /** 这次监听的编号，程序重新启动后会变；macOS / Windows 上没有 */
  key?: string
  /** self 这个终端里启动的；other 别的终端或别人启动的；unknown 看不出来 */
  owner: 'self' | 'other' | 'unknown'
}

/** 启动时发现配置文件读不出来 */
export interface ConfigNotice {
  /** config.json（主机、密钥等） */
  config?: {
    error: string
    /** 损坏的文件另存成了什么名字（在数据目录里） */
    brokenCopy?: string
    /** 用哪个时间的备份恢复的；没有可用的备份时为空 */
    restoredFrom?: number
    /** 恢复出来的主机数 */
    hosts: number
  }
  /** settings.json（这台电脑自己的设置），已恢复成默认值 */
  settings?: { brokenCopy?: string }
}

/** 没能自动启动的转发 */
export interface ForwardFailure {
  hostId: string
  forwardId: string
  name: string
  error: string
}

export interface MoonlightStatus {
  found: boolean
  command?: string
  version?: string
  hint?: string
}

/**
 * 传输任务状态：
 * queued 排队中；running 传输中；paused 已暂停（可以接着传）；waiting 网络断了，等一会儿自动重试；
 * done 完成；failed 出错（可以重试，已传完的部分保留）；cancelled 已取消（临时文件已删除）
 */
export type TransferStatus = 'queued' | 'running' | 'paused' | 'waiting' | 'done' | 'failed' | 'cancelled'

/** 一个传输任务（一次上传或下载，可以包含多个文件和文件夹） */
export type TextEncodingName = 'utf8' | 'utf8-bom' | 'utf16le' | 'utf16be' | 'gbk'

/** 在线编辑用的文本文件内容（换行符保持原样） */
export interface RemoteText {
  text: string
  /** null：认不出编码，只能看不能改 */
  encoding: TextEncodingName | null
  /** 文件内容的校验值：保存时用来看服务器上的文件有没有被别人改过 */
  version: string
}

/** 保存文本文件的结果；changed / missing 时没有保存，服务器上的文件没动 */
export type WriteTextResult =
  | { status: 'saved'; version: string }
  /** 打开之后，服务器上的文件被改过了；mtime 是它现在的修改时间 */
  | { status: 'changed'; mtime: number }
  /** 打开之后，服务器上的文件被删掉或改名了 */
  | { status: 'missing' }

/** 目标位置已有同名文件时怎么办 */
export type ConflictPolicy = 'overwrite' | 'skip' | 'rename'

/** 加入传输队列的结果：直接加入了，或者有同名项目、要先问用户 */
export type EnqueueResult =
  | {
      job: TransferJob
      /** 没能检查有没有同名文件（连不上服务器）：有的话会自动保留两份 */
      unchecked?: boolean
    }
  | { conflict: TransferConflict }

export interface TransferConflict {
  id: string
  direction: 'up' | 'down'
  dest: string
  /** 同名的项目 */
  names: string[]
  /** 这次一共要传几项 */
  total: number
}

export interface TransferJob {
  id: string
  hostId: string
  hostName: string
  direction: 'up' | 'down'
  /** 显示用的名字，例如 data 或「a.txt 等 3 项」 */
  name: string
  /** 目标目录（上传是服务器上的目录，下载是本机目录） */
  dest: string
  status: TransferStatus
  /** 总字节数（还在列出文件时为 0） */
  total: number
  transferred: number
  files: number
  filesDone: number
  /** 正在传的文件（相对路径） */
  current?: string
  /** 正在列出文件夹里的文件 */
  scanning?: boolean
  /** 正在核对续传文件的 sha256 */
  verifying?: boolean
  /** 字节/秒 */
  speed: number
  /** 预计剩余秒数 */
  eta?: number
  error?: string
  /** 网络断开后已自动重试的次数 */
  retries: number
  /** 下次自动重试的时间 */
  nextRetryAt?: number
  /** 有文件是从断点接着传的 */
  resumed?: boolean
  /** 因为目标位置已有同名文件而跳过的个数 */
  skipped?: number
  /** 关闭应用时还没传完，重新打开后处于暂停状态 */
  interrupted?: boolean
  createdAt: number
  startedAt?: number
  finishedAt?: number
}

export interface TermOpenOptions {
  hostId: string
  cols: number
  rows: number
  /** 不填则打开登录 shell；填写则执行这条命令（带 pty） */
  command?: string
  cwd?: string
  /** 打开 shell 后自动输入的内容（例如快捷命令） */
  input?: string
  /** 使用 tmux 持久会话（只对不带 command 的终端生效） */
  persistent?: boolean
  /** 要连接的 tmux 会话名；不填则新建一个 lr-N */
  session?: string
}

/** tmux 包装命令的退出码：要连接的会话已经不存在 */
export const TMUX_EXIT_GONE = 7
/** tmux 包装命令的退出码：客户端被分离（例如按了 Ctrl-b d），会话仍在运行 */
export const TMUX_EXIT_DETACHED = 8

export interface TermOpenResult {
  id: string
  /** 实际连接的 tmux 会话名；没有用上 tmux 时为空 */
  session?: string
  /** 需要提示给用户的信息（例如服务器没装 tmux） */
  notice?: string
}

export interface TmuxSession {
  name: string
  /** 毫秒时间戳 */
  created: number
  activity: number
  /** 当前有几个客户端连着 */
  attached: number
  windows: number
  command: string
  path: string
}

export type SyncSource =
  | { kind: 'file'; path: string }
  | { kind: 'text'; text: string }
  | { kind: 'dir'; dir: string }

export const DEFAULT_MOONLIGHT: MoonlightOptions = {
  enabled: true,
  app: 'Desktop',
  resolution: '',
  fps: 60,
  bitrate: 0,
  displayMode: '',
  absoluteMouse: true,
  extraArgs: ''
}

export const DEFAULT_SUNSHINE: SunshineOptions = {
  webPort: 47990,
  username: '',
  restartCmd: 'systemctl --user restart app-dev.lizardbyte.app.Sunshine.service || systemctl --user restart sunshine'
}

export function newId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)
}

export function emptyHost(): HostConfig {
  return {
    id: newId(),
    name: '实验室 Ubuntu',
    host: '',
    port: 22,
    username: '',
    auth: 'key',
    dockerCmd: 'docker',
    tmux: true,
    autoDiscover: true,
    knownIps: [],
    routes: [],
    autoRoutes: true,
    moonlight: { ...DEFAULT_MOONLIGHT },
    sunshine: { ...DEFAULT_SUNSHINE },
    forwards: [],
    snippets: []
  }
}

/** 软件自动更新状态 */
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'restarting'
  | 'error'

export type UpdateInstallMode = 'mac-dmg' | 'win-nsis' | 'win-portable' | 'linux-deb' | 'linux-appimage' | 'dev' | 'unsupported'

export interface UpdateReleaseInfo {
  version: string
  tag: string
  name?: string
  notes?: string
  publishedAt?: string
  releaseUrl: string
  assetName?: string
  assetSize?: number
  assetUrl?: string
  /** 是否支持当前安装方式一键覆盖安装并重启 */
  canAutoInstall: boolean
  /** 不能一键覆盖时的原因说明 */
  manualReason?: string
}

export interface UpdateState {
  phase: UpdatePhase
  currentVersion: string
  installMode: UpdateInstallMode
  release?: UpdateReleaseInfo
  received?: number
  total?: number
  /** 下载速度（字节/秒） */
  speed?: number
  message?: string
  error?: string
  checkedAt?: number
}
