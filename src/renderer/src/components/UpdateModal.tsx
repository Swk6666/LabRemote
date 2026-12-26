// 软件更新弹窗：展示新版本信息、更新日志、下载进度并一键覆盖安装重启
import type { ReactNode } from 'react'
import type { UpdateInstallMode, UpdateState } from '../../../shared/types'
import { api, errMsg, formatBytes, formatTime } from '../api'
import { useApp } from '../context'
import { AppIcon, AsyncButton, Icon, Modal, useUi } from './ui'

export const isUpdateBusy = (phase?: UpdateState['phase']): boolean =>
  phase === 'downloading' || phase === 'verifying' || phase === 'installing' || phase === 'restarting'

export function hasVisibleUpdate(st: UpdateState | null, ignoredVersion?: string): boolean {
  if (!st) return false
  if (isUpdateBusy(st.phase)) return true
  if ((st.phase === 'available' || st.phase === 'error') && st.release && st.release.version !== ignoredVersion) return true
  return false
}

export function updatePercent(st: UpdateState | null): number | null {
  if (!st || st.phase !== 'downloading' || !st.total || st.total <= 0) return null
  return Math.min(100, Math.round(((st.received ?? 0) / st.total) * 100))
}

function installHint(mode: UpdateInstallMode): string {
  switch (mode) {
    case 'mac-dmg':
      return '点击「立即更新」会自动下载校验 dmg、替换应用程序并重新启动，配置与密钥都会保留。因使用临时签名，更新后首次启动若弹出钥匙串访问提示，请点「始终允许」。'
    case 'win-nsis':
      return '点击「立即更新」会自动下载安装包，关闭当前窗口后静默覆盖原安装目录并重启，配置与密钥都会保留。'
    case 'win-portable':
      return '点击「立即更新」会自动下载新版本便携程序，关闭当前窗口后替换旧文件并重启，配置与密钥都会保留。'
    case 'linux-deb':
      return '点击「立即更新」会下载新版 .deb 安装包，随后弹出系统管理员密码框完成覆盖安装并自动重启，配置与密钥都会保留。'
    case 'linux-appimage':
      return '点击「立即更新」会下载新版 AppImage，关闭当前窗口后替换原文件并重新启动，配置与密钥都会保留。'
    default:
      return '当前环境不支持一键覆盖安装，请前往 GitHub Releases 页面手动下载对应安装包，配置与密钥会保留。'
  }
}

/** 轻量渲染 GitHub Release Markdown（标题、列表、行内代码、表格跳过），不引入额外依赖 */
function renderNotes(text: string): ReactNode {
  const lines = text.split(/\r?\n/)
  const renderInline = (line: string): ReactNode[] => {
    const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g)
    return parts.map((p, i) => {
      if (p.startsWith('`') && p.endsWith('`') && p.length > 2) return <code key={i}>{p.slice(1, -1)}</code>
      if (p.startsWith('**') && p.endsWith('**') && p.length > 4) return <strong key={i}>{p.slice(2, -2)}</strong>
      return p
    })
  }
  return lines.map((raw, idx) => {
    const line = raw.trimEnd()
    if (!line.trim()) return <div key={idx} className="update-note-gap" />
    const h = /^(#{1,4})\s+(.+)$/.exec(line)
    if (h) return <div key={idx} className="update-note-h">{renderInline(h[2])}</div>
    const li = /^[-*]\s+(.+)$/.exec(line)
    if (li) {
      return (
        <div key={idx} className="update-note-li">
          <span className="update-note-dot">•</span>
          <span>{renderInline(li[1])}</span>
        </div>
      )
    }
    return <div key={idx} className="update-note-p">{renderInline(line)}</div>
  })
}

export function UpdateModal({ onClose }: { onClose: () => void }) {
  const { updateState, settings } = useApp()
  const { toast } = useUi()
  const st = updateState
  const rel = st?.release
  const busy = isUpdateBusy(st?.phase)
  const pct = updatePercent(st)
  const publishedMs = rel?.publishedAt ? Date.parse(rel.publishedAt) : 0

  const startInstall = async (): Promise<void> => {
    try {
      const next = await api.updater.install()
      if (next.phase === 'error' && next.error) toast(next.error, 'error')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const ignoreVersion = async (): Promise<void> => {
    if (!rel) return
    await api.settings.update({ ignoredUpdateVersion: rel.version })
    toast(`已忽略 v${rel.version} 的提醒，后续仍可在「设置 → 关于」中更新`)
    onClose()
  }

  const footer = (() => {
    if (st?.phase === 'downloading') {
      return (
        <>
          <AsyncButton className="ghost" onClick={() => api.updater.cancel()}>
            取消下载
          </AsyncButton>
          <span className="flex1" />
          <button className="btn primary" onClick={onClose}>
            后台下载
          </button>
        </>
      )
    }
    if (busy) {
      return (
        <>
          <span className="muted small flex1">{st?.message || '正在处理更新…'}</span>
          <button className="btn primary" disabled>
            {st?.phase === 'restarting' ? '正在重启…' : st?.phase === 'installing' ? '正在安装…' : '正在校验…'}
          </button>
        </>
      )
    }
    return (
      <>
        {rel && settings.ignoredUpdateVersion !== rel.version && (
          <AsyncButton className="ghost" onClick={ignoreVersion}>
            忽略此版本
          </AsyncButton>
        )}
        <AsyncButton className="ghost" onClick={() => api.updater.openRelease()}>
          <Icon name="link" size={14} /> 发布页
        </AsyncButton>
        <span className="flex1" />
        <button className="btn" onClick={onClose}>
          稍后
        </button>
        {rel ? (
          rel.canAutoInstall ? (
            <AsyncButton className="primary" onClick={startInstall}>
              <Icon name="download" size={14} /> {st?.phase === 'error' ? '重试更新' : '立即更新'}
            </AsyncButton>
          ) : (
            <AsyncButton className="primary" onClick={() => api.updater.openRelease()}>
              <Icon name="link" size={14} /> 打开下载页
            </AsyncButton>
          )
        ) : (
          <AsyncButton
            className="primary"
            onClick={async () => {
              const next = await api.updater.check()
              if (next.phase === 'up-to-date') toast(`当前已是最新版本（v${next.currentVersion}）`, 'ok')
              else if (next.phase === 'error') toast(next.error || '检查更新失败，请检查网络或代理后重试', 'error')
            }}
          >
            <Icon name="refresh" size={14} /> 重新检查
          </AsyncButton>
        )}
      </>
    )
  })()

  return (
    <Modal title="软件更新" onClose={() => st?.phase !== 'restarting' && onClose()} width={540} footer={footer}>
      <div className="update-head">
        <AppIcon size={44} />
        <div className="update-head-text">
          <div className="update-ver-row">
            <strong>LabRemote</strong>
            {rel ? (
              <>
                <span className="pill">v{st?.currentVersion}</span>
                <span className="muted">→</span>
                <span className="pill ok">v{rel.version}</span>
              </>
            ) : (
              <span className="pill">v{st?.currentVersion}</span>
            )}
          </div>
          <div className="muted small">
            {rel ? (
              <>
                {rel.assetName && <span className="mono">{rel.assetName}</span>}
                {rel.assetSize ? ` · ${formatBytes(rel.assetSize)}` : ''}
                {publishedMs > 0 ? ` · 发布于 ${formatTime(publishedMs)}` : ''}
              </>
            ) : (
              st?.message || '正在获取版本信息'
            )}
          </div>
        </div>
      </div>

      {rel?.notes && (
        <div className="update-notes-wrap">
          <div className="update-notes-label">更新说明</div>
          <div className="update-notes">{renderNotes(rel.notes)}</div>
        </div>
      )}

      {busy && (
        <div className="update-progress">
          <div className="update-progress-head">
            <span>{st?.message || '正在处理…'}</span>
            <span className="mono muted small">
              {st?.phase === 'downloading'
                ? `${pct != null ? `${pct}% · ` : ''}${formatBytes(st.received ?? 0)}${st.total ? ` / ${formatBytes(st.total)}` : ''}${st.speed ? ` · ${formatBytes(st.speed)}/s` : ''}`
                : ''}
            </span>
          </div>
          <div className="bar">
            <div
              className={`bar-fill ${st?.phase !== 'downloading' || pct == null ? 'indeterminate' : ''}`}
              style={st?.phase === 'downloading' && pct != null ? { width: `${pct}%` } : undefined}
            />
          </div>
        </div>
      )}

      {st?.phase === 'error' && st.error && (
        <div className="update-error">
          <Icon name="alert" size={15} />
          <div>
            <div>{st.error}</div>
            <div className="muted small" style={{ marginTop: 4 }}>
              可以点击「重试更新」，或点击「发布页」手动下载安装包覆盖安装。
            </div>
          </div>
        </div>
      )}

      {rel && !rel.canAutoInstall && rel.manualReason && (
        <div className="notice" style={{ marginTop: 12 }}>
          {rel.manualReason}
        </div>
      )}

      {st && rel?.canAutoInstall && !busy && (
        <p className="muted small" style={{ margin: '12px 0 0', lineHeight: 1.55 }}>
          {installHint(st.installMode)}
        </p>
      )}
    </Modal>
  )
}
