import { useApp } from '../context'
import { AppIcon, Icon, Tile } from './ui'
import { formatTime } from '../api'

/** 侧边栏主机图标的颜色：按 id 固定一种，多台主机时容易区分 */
const AVATAR_COLORS = ['blue', 'indigo', 'teal', 'purple', 'orange', 'pink', 'green']
function avatarColor(id: string): string {
  let h = 0
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return AVATAR_COLORS[h % AVATAR_COLORS.length]
}

export function Sidebar() {
  const { config, probes, discovery, selectedHostId, selectHost, editHost, openSettings, settings } = useApp()
  return (
    <aside className="sidebar">
      <div className="brand">
        <AppIcon size={26} />
        LabRemote
      </div>
      <div className="side-section">主机</div>
      <div className="host-list">
        {config.hosts.map((h) => {
          const p = probes[h.id]
          const online = p?.ssh != null
          const mismatch = online && p?.identity === 'mismatch'
          const scanning = discovery[h.id]?.status === 'scanning'
          const dot = scanning ? 'warn pulse' : mismatch ? 'bad' : !p ? 'unknown' : online ? 'on' : h.jumpHostId ? 'unknown' : 'off'
          const dotTitle = scanning
            ? '正在按主机指纹查找新 IP'
            : mismatch
              ? '这个 IP 上现在是另一台机器'
              : online
                ? `SSH 延迟 ${p!.ssh} ms`
                : '离线或无法直接探测'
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
        })}
        <button className="btn ghost add-host" onClick={() => editHost(null)}>
          <Icon name="plus" /> 添加主机
        </button>
      </div>
      <div className="side-bottom">
        <button className="btn ghost side-btn" onClick={() => openSettings('sync')} title={settings.lastSyncMessage}>
          <Icon name="sync" />
          <span className="side-btn-text">
            {settings.syncDir ? '同步已开启' : '配置同步'}
            {settings.syncDir && settings.lastSyncAt ? <small>{formatTime(settings.lastSyncAt)}</small> : null}
          </span>
        </button>
        <button className="btn ghost side-btn" onClick={() => openSettings()}>
          <Icon name="settings" />
          <span className="side-btn-text">设置</span>
        </button>
      </div>
    </aside>
  )
}
