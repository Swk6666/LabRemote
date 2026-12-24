import { useApp } from '../context'
import { AppIcon, Icon, Tile } from './ui'
import { formatBytes, formatTime } from '../api'
import { hostStatus, visibleHosts } from '../hostStatus'
import { isActive, summary } from './Transfers'
import { hasVisibleUpdate, isUpdateBusy, updatePercent } from './UpdateModal'
import { OS_LABEL, type HostConfig } from '../../../shared/types'

/** 侧边栏主机图标的颜色：按 id 固定一种，多台主机时容易区分 */
const AVATAR_COLORS = ['blue', 'indigo', 'teal', 'purple', 'orange', 'pink', 'green']
function avatarColor(id: string): string {
  let h = 0
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return AVATAR_COLORS[h % AVATAR_COLORS.length]
}

export function Sidebar() {
  const { config, probes, streamingHosts, discovery, selectedHostId, selectHost, editHost, openSettings, settings, transfers, openTransfers, openConflicts, updateState, openUpdate } =
    useApp()
  const activeCount = transfers.filter(isActive).length
  const showUpdateBtn = hasVisibleUpdate(updateState, settings.ignoredUpdateVersion)
  const updateBusy = isUpdateBusy(updateState?.phase)
  const updatePct = updatePercent(updateState)
  const shared = !!settings.shareDevice && config.hosts.some((h) => h.deviceId && h.deviceId === settings.deviceId && !h.isSharedHost && !h.sharedGroupId)
  const sharedGroups = config.sharedGroups ?? []
  const groupIds = new Set(sharedGroups.map((g) => g.id))
  const allVisible = visibleHosts(config.hosts, settings.deviceId)
  const personalHosts = allVisible.filter((h) => !h.isSharedHost && !h.sharedGroupId)
  const ungroupedShared = allVisible.filter((h) => (h.isSharedHost || h.sharedGroupId) && (!h.sharedGroupId || !groupIds.has(h.sharedGroupId)))
  const hasSharedSections = sharedGroups.length > 0 || ungroupedShared.length > 0

  const renderHost = (h: HostConfig) => {
    const p = probes[h.id]
    const ownStreaming = !!streamingHosts[h.id]
    const st = hostStatus(h, p)
    const scanning = discovery[h.id]?.status === 'scanning'
    const dot = scanning ? 'warn pulse' : st.mismatch ? 'bad' : !p ? 'unknown' : st.online ? (st.fallback ? 'alt' : 'on') : 'off'
    const dotTitle = scanning
      ? '正在按主机指纹查找新 IP'
      : st.mismatch
        ? '这个 IP 上现在是另一台机器'
        : st.online
          ? `${st.route && st.route.kind !== 'lan' ? st.route.label : '直连'} · 延迟 ${st.latency} ms${ownStreaming ? ' · 串流中' : p?.sunshineBusy ? ' · 桌面正被占用' : ''}`
          : p
            ? '所有线路都连不上'
            : '检测中'
    return (
      <div
        key={h.id}
        className={`host-item ${selectedHostId === h.id ? 'active' : ''}`}
        onClick={() => selectHost(h.id)}
        onDoubleClick={() => editHost(h)}
      >
        <span className="host-avatar">
          <Tile icon={h.moonlight.enabled ? 'monitor' : 'server'} color={avatarColor(h.id)} size={15} />
          <span className={`status-dot ${dot}`} title={dotTitle} />
        </span>
        <div className="host-text">
          <div className="host-name">{h.name}</div>
          <div className="host-addr">
            {scanning ? (
              '正在查找新 IP…'
            ) : (
              <>
                {h.username ? `${h.username}@` : ''}
                {h.host || '未设置地址'}
                {h.port && h.port !== 22 ? `:${h.port}` : ''}
                {h.os && h.os !== 'linux' ? ` · ${OS_LABEL[h.os]}` : ''}
                {ownStreaming ? ' · 串流中' : p?.sunshineBusy ? ' · 桌面占用' : ''}
              </>
            )}
          </div>
        </div>
        <button
          className="btn ghost small icon-only host-edit"
          title="编辑"
          onClick={(e) => {
            e.stopPropagation()
            editHost(h)
          }}
        >
          <Icon name="edit" size={13} />
        </button>
      </div>
    )
  }

  return (
    <aside className="sidebar">
      <div className="brand">
        <AppIcon size={26} />
        LabRemote
      </div>
      <div className="host-list">
        <div className="side-section" style={{ paddingLeft: 4 }}>
          {hasSharedSections ? '我的设备' : '主机'}
        </div>
        {personalHosts.map(renderHost)}
        {sharedGroups.map((g) => {
          const items = allVisible.filter((h) => h.sharedGroupId === g.id)
          return (
            <div key={g.id} style={{ marginTop: 10 }}>
              <div className="side-section" style={{ paddingLeft: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="flex1">{g.name}</span>
                <span className="muted" style={{ fontSize: 10 }}>
                  共享
                </span>
              </div>
              {items.length > 0 ? (
                items.map(renderHost)
              ) : (
                <button className="btn ghost small" style={{ width: '100%', justifyContent: 'flex-start', opacity: 0.7 }} onClick={() => openSettings('device')}>
                  <Icon name="refresh" size={12} /> 去扫描并接入公用机
                </button>
              )}
            </div>
          )
        })}
        {ungroupedShared.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <div className="side-section" style={{ paddingLeft: 4 }}>
              共享主机
            </div>
            {ungroupedShared.map(renderHost)}
          </div>
        )}
        <button className="btn ghost add-host" onClick={() => editHost(null)}>
          <Icon name="plus" /> 添加主机
        </button>
      </div>
      <div className="side-bottom">
        {showUpdateBtn && updateState && (
          <button className="btn ghost side-btn update-btn" onClick={openUpdate}>
            <Icon name={updateState.phase === 'error' ? 'alert' : 'download'} />
            <span className="side-btn-text">
              {updateBusy ? '正在更新…' : updateState.phase === 'error' ? '更新失败' : '发现新版本'}
              <small>
                {updateBusy
                  ? updateState.phase === 'downloading' && updateState.speed
                    ? `${formatBytes(updateState.speed)}/s`
                    : updateState.message || '准备中…'
                  : updateState.phase === 'error'
                    ? '点击查看原因或重试'
                    : `v${updateState.release?.version} · 点击查看`}
              </small>
            </span>
            {updateState.phase === 'downloading' && updatePct != null ? (
              <span className="side-badge">{updatePct}%</span>
            ) : updateState.phase === 'error' ? (
              <span className="side-badge warn">!</span>
            ) : (
              <span className="side-badge ok">{updateBusy ? '…' : '新'}</span>
            )}
          </button>
        )}
        {!!config.syncConflicts?.length && (
          <button className="btn ghost side-btn" onClick={openConflicts}>
            <Icon name="alert" />
            <span className="side-btn-text">
              同步冲突
              <small>两台电脑都改过同一处</small>
            </span>
            <span className="side-badge warn">{config.syncConflicts.length}</span>
          </button>
        )}
        {transfers.length > 0 && (
          <button className="btn ghost side-btn" onClick={openTransfers}>
            <Icon name="layers" />
            <span className="side-btn-text">
              传输
              <small>{summary(transfers)}</small>
            </span>
            {activeCount > 0 && <span className="side-badge">{activeCount}</span>}
          </button>
        )}
        <button className="btn ghost side-btn" onClick={() => openSettings('device')}>
          <Icon name="monitor" />
          <span className="side-btn-text">
            本机与分组
            <small>
              {settings.sharedHostServer
                ? `公用机 · ${settings.sharedHostServer.groupName}`
                : shared
                  ? '其他电脑可以控制这台'
                  : config.inDeviceGroup
                    ? '已加入我的设备'
                    : '添加电脑 / 共享组'}
            </small>
          </span>
        </button>
        {(settings.syncDir || !config.inDeviceGroup) && (
          <button className="btn ghost side-btn" onClick={() => openSettings('sync')} title={settings.lastSyncMessage}>
            <Icon name="sync" />
            <span className="side-btn-text">
              {settings.syncDir ? '同步已开启' : '配置同步'}
              {settings.syncDir && settings.lastSyncAt ? <small>{formatTime(settings.lastSyncAt)}</small> : null}
            </span>
          </button>
        )}
        <button className="btn ghost side-btn" onClick={() => openSettings()}>
          <Icon name="settings" />
          <span className="side-btn-text">设置</span>
        </button>
      </div>
    </aside>
  )
}
