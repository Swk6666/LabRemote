import { createContext, useContext } from 'react'
import type { ActiveForward, DiscoveryState, ForwardFailure, HostConfig, LocalSettings, ProbeResult, PublicConfig, SharedGroupInfo, SharedKeyChange, TransferJob, UpdateState } from '../../shared/types'

export interface OpenTermOptions {
  hostId: string
  title?: string
  command?: string
  cwd?: string
  input?: string
  /** 一次性命令：结束后不提供重新连接，避免重复执行 */
  once?: boolean
  /** 使用 tmux 持久会话；不填则按主机设置（只对不带 command 的终端生效） */
  persistent?: boolean
  /** 连接已有的 tmux 会话 */
  session?: string
}

export interface AppState {
  config: PublicConfig
  settings: LocalSettings
  probes: Record<string, ProbeResult>
  /** 本机当前正在 Moonlight 串流中的主机 ID */
  streamingHosts: Record<string, boolean>
  /** 每台主机最近一次「查找新 IP」的状态 */
  discovery: Record<string, DiscoveryState>
  forwards: ActiveForward[]
  /** 没能自动启动的转发和原因 */
  forwardFailures: ForwardFailure[]
  /** 传输队列（所有主机） */
  transfers: TransferJob[]
  openTransfers: () => void
  /** 主机指纹和记录的不一样、等用户确认的公用机 */
  keyChanges: SharedKeyChange[]
  /** 已同步到配置但本机 EasyTier 尚未拉起对应网卡的共享组 */
  pendingSharedMeshes: SharedGroupInfo[]
  openConflicts: () => void
  selectedHostId: string | null
  selectHost: (id: string) => void
  openTerminal: (o: OpenTermOptions) => void
  /** 用公用机之前确认填过真名，没填就弹窗问；用户取消时返回 false */
  ensureRealName: (hostId: string) => Promise<boolean>
  /** 会话在「终端会话」页被改名后，同步已打开的标签（否则重连会找不到会话） */
  sessionRenamed: (hostId: string, from: string, to: string) => void
  editHost: (host: HostConfig | null, initialTab?: 'basic' | 'auth' | 'desktop' | 'advanced') => void
  openSettings: (tab?: string) => void
  /** 软件自动更新状态 */
  updateState: UpdateState | null
  openUpdate: () => void
  refreshProbes: (force?: boolean) => void
}

export const AppCtx = createContext<AppState | null>(null)

export function useApp(): AppState {
  const v = useContext(AppCtx)
  if (!v) throw new Error('AppCtx 缺失')
  return v
}
