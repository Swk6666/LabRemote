import { useEffect, useState } from 'react'
import type { Appearance, MoonlightStatus } from '../../../shared/types'
import { api, errMsg, formatAgo, formatTime } from '../api'
import { useApp } from '../context'
import { BackgroundOptions } from './BackgroundOptions'
import { AppIcon, AsyncButton, Field, Icon, Modal, NumberInput, Tile, useUi } from './ui'
import { ExportPanel, ImportPanel, SyncDirSetup } from './SyncPanels'
import { DeviceTab } from './ThisDevice'
import { isUpdateBusy, updatePercent } from './UpdateModal'

type Tab = 'device' | 'sync' | 'keys' | 'moonlight' | 'integration' | 'appearance' | 'terminal' | 'about'

/** [页面, 名称, 图标, 图标底色] */
const TABS: [Tab, string, string, string][] = [
  ['device', '本机', 'monitor', 'indigo'],
  ['sync', '同步与迁移', 'sync', 'green'],
  ['keys', 'SSH 密钥', 'key', 'orange'],
  ['moonlight', 'Moonlight', 'monitor', 'indigo'],
  ['integration', '系统集成', 'link', 'teal'],
  ['appearance', '外观', 'sun', 'blue'],
  ['terminal', '终端', 'terminal', 'graphite'],
  ['about', '关于', 'info', 'gray']
]

export function SettingsModal({ initialTab, onClose }: { initialTab?: string; onClose: () => void }) {
  const { updateState } = useApp()
  const [tab, setTab] = useState<Tab>((initialTab as Tab) || 'sync')
  const hasNewVersion = !!updateState?.release && updateState.phase !== 'up-to-date'
  return (
    <Modal title="设置" onClose={onClose} width={820}>
      <div className="settings">
        <div className="settings-nav">
          {TABS.map(([k, label, icon, color]) => (
            <button key={k} className={`settings-nav-btn ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>
              <Tile icon={icon} color={color} size={13} />
              {label}
              {k === 'about' && hasNewVersion && <span className="side-badge ok">新</span>}
            </button>
          ))}
        </div>
        <div className="settings-body">
          {tab === 'device' && <DeviceTab goTab={(t) => setTab(t as Tab)} />}
          {tab === 'sync' && <SyncTab />}
          {tab === 'keys' && <KeysTab />}
          {tab === 'moonlight' && <MoonlightTab />}
          {tab === 'integration' && <IntegrationTab />}
          {tab === 'appearance' && <AppearanceTab />}
          {tab === 'terminal' && <TerminalTab />}
          {tab === 'about' && <AboutTab onCloseSettings={onClose} />}
        </div>
      </div>
    </Modal>
  )
}

function SyncTab() {
  const { settings } = useApp()
  const { toast, confirm } = useUi()
  const [changing, setChanging] = useState(false)
  return (
    <div>
      <h3>自动同步</h3>
      <p className="muted small">
        把加密后的配置放进网盘文件夹（坚果云、OneDrive、iCloud Drive、Syncthing 都可以），其他电脑选同一个文件夹、输入同步密码，就能直接连上实验室服务器——密钥、主机指纹、端口转发、快捷命令都会一起同步。
      </p>
      {settings.syncDir && !changing ? (
        <div className="card">
          <div className="kv">
            <span>同步目录</span>
            <span className="mono">{settings.syncDir}</span>
            <span>上次同步</span>
            <span>
              {formatTime(settings.lastSyncAt ?? 0)} · {settings.lastSyncMessage ?? ''}
            </span>
          </div>
          <div className="row">
            <AsyncButton className="primary" onClick={() => api.sync.now().then((m) => toast(m, 'ok'))}>
              <Icon name="sync" /> 立即同步
            </AsyncButton>
            <label className="check">
              <input type="checkbox" checked={settings.autoSync} onChange={(e) => void api.settings.update({ autoSync: e.target.checked })} /> 自动同步
            </label>
            <span className="flex1" />
            <button className="btn" onClick={() => setChanging(true)}>
              更换目录
            </button>
            <AsyncButton
              className="danger ghost"
              onClick={async () => {
                if (await confirm('关闭同步？本机配置会保留，只是不再和同步目录同步。')) await api.sync.disable()
              }}
            >
              关闭同步
            </AsyncButton>
          </div>
        </div>
      ) : (
        <SyncDirSetup onDone={() => setChanging(false)} />
      )}
      <h3>导出（发给另一台电脑）</h3>
      <ExportPanel />
      <h3>导入</h3>
      <ImportPanel />
    </div>
  )
}

function KeysTab() {
  const { config } = useApp()
  const { toast, confirm, prompt } = useUi()
  return (
    <div>
      <p className="muted small">
        这里的密钥保存在 LabRemote 的加密配置中并随配置同步。在一台电脑上「生成 → 部署到服务器」一次，其他电脑同步配置后即可免密登录。
      </p>
      <div className="row">
        <AsyncButton
          className="primary"
          onClick={async () => {
            const name = await prompt('密钥名称', { defaultValue: 'LabRemote 密钥' })
            if (name !== null) {
              await api.keys.generate(name)
              toast('已生成 ed25519 密钥', 'ok')
            }
          }}
        >
          <Icon name="key" /> 生成新密钥
        </AsyncButton>
        <AsyncButton
          onClick={async () => {
            try {
              if (await api.keys.importFile()) toast('已导入', 'ok')
            } catch (e) {
              if (!/加密|密码/.test(errMsg(e))) throw e
              const pass = await prompt('私钥有密码保护，请输入密码后再次选择文件', { password: true })
              if (pass && (await api.keys.importFile(pass))) toast('已导入', 'ok')
            }
          }}
        >
          导入已有私钥（如 ~/.ssh/id_ed25519）…
        </AsyncButton>
      </div>
      <div className="key-list">
        {config.keys.map((k) => {
          const users = config.hosts.filter((h) => h.auth === 'key' && h.keyId === k.id).map((h) => h.name)
          return (
            <div key={k.id} className="card">
              <div className="card-title">
                <Icon name="key" /> {k.name} <span className="muted small">{k.type}</span>
                {k.hasPassphrase && <span className="pill">有密码</span>}
                <span className="flex1" />
                <span className="muted small">{formatTime(k.createdAt)}</span>
              </div>
              <div className="pubkey">{k.publicKey}</div>
              <div className="row">
                <span className="muted small flex1">{users.length ? `使用中：${users.join('、')}` : '未被使用'}</span>
                <AsyncButton className="small" onClick={() => api.sys.copy(k.publicKey).then(() => toast('已复制公钥', 'ok'))}>
                  <Icon name="copy" size={14} /> 复制公钥
                </AsyncButton>
                <AsyncButton
                  className="small danger ghost"
                  onClick={async () => {
                    if (await confirm(`删除密钥「${k.name}」？删除后所有电脑都无法再用它登录（同步后生效）。`, { danger: true })) await api.keys.remove(k.id)
                  }}
                >
                  <Icon name="trash" size={14} />
                </AsyncButton>
              </div>
            </div>
          )
        })}
        {config.keys.length === 0 && <div className="muted">还没有密钥</div>}
      </div>
    </div>
  )
}

function MoonlightTab() {
  const { settings } = useApp()
  const [st, setSt] = useState<MoonlightStatus | null>(null)
  const reload = (): Promise<void> => api.moonlight.status().then(setSt)
  useEffect(() => {
    void reload()
  }, [settings.moonlightPath])
  return (
    <div>
      <p className="muted small">Moonlight 需要在每台电脑上安装（它是本机的串流客户端）。LabRemote 会自动查找常见安装位置，找不到时可以手动指定。</p>
      <div className="card">
        <div className="kv">
          <span>状态</span>
          <span>{st ? (st.found ? '已找到' : '未找到') : '检测中…'}</span>
          <span>命令</span>
          <span className="mono">{st?.command ?? st?.hint ?? '-'}</span>
          <span>手动指定</span>
          <span className="mono">{settings.moonlightPath || '（自动查找）'}</span>
        </div>
        <div className="row">
          <AsyncButton onClick={() => api.settings.chooseMoonlight().then(reload)}>选择 Moonlight 程序…</AsyncButton>
          {api.platform === 'linux' && (
            <AsyncButton onClick={() => api.settings.update({ moonlightPath: 'flatpak' }).then(reload)}>使用 Flatpak 版</AsyncButton>
          )}
          {settings.moonlightPath && <AsyncButton onClick={() => api.settings.update({ moonlightPath: '' }).then(reload)}>恢复自动查找</AsyncButton>}
          <span className="flex1" />
          <AsyncButton onClick={() => api.sys.openExternal('https://github.com/moonlight-stream/moonlight-qt/releases')}>
            <Icon name="link" /> 下载 Moonlight
          </AsyncButton>
        </div>
      </div>
      <h3>远程桌面时</h3>
      <div className="card">
        <label className="check">
          <input type="checkbox" checked={settings.streamBall !== false} onChange={(e) => void api.settings.update({ streamBall: e.target.checked })} />{' '}
          在屏幕边上显示悬浮球：点开可以换分辨率和帧率、切换全屏 / 窗口、看快捷键，按住可以拖到别处
        </label>
        <p className="muted small">断开远程桌面后，每次都会问要不要锁定那台电脑的屏幕。</p>
      </div>
    </div>
  )
}

function IntegrationTab() {
  const { settings } = useApp()
  const { toast } = useUi()
  const [prefix, setPrefix] = useState(settings.sshAliasPrefix)
  const [cli, setCli] = useState<{ installed: boolean; path?: string; inPath: boolean; command: string } | null>(null)
  const loadCli = (): Promise<void> => api.sys.cliStatus().then(setCli)
  useEffect(() => {
    void loadCli()
  }, [])
  return (
    <div>
      <h3>~/.ssh/config</h3>
      <p className="muted small">
        把所有主机写入本机 ~/.ssh/config 的一个独立区块（不会改动你自己写的其他内容，第一次写入前会备份原文件）。之后可以直接在任何终端里 <code>ssh 别名</code>，VS Code Remote-SSH、scp、rsync 也都能直接用。私钥和
        known_hosts 放在 LabRemote 的数据目录里。点击「VS Code」「系统终端」按钮时会自动更新。
      </p>
      <div className="row">
        <Field label="别名前缀（可选）">
          <input className="input" value={prefix} onChange={(e) => setPrefix(e.target.value)} onBlur={() => void api.settings.update({ sshAliasPrefix: prefix.trim() })} />
        </Field>
      </div>
      <AsyncButton className="primary" onClick={() => api.sys.writeSshConfig().then((p) => toast(`已更新 ${p}`, 'ok'))}>
        写入 ~/.ssh/config
      </AsyncButton>

      <h3 style={{ marginTop: 22 }}>后台运行</h3>
      <BackgroundOptions />

      <h3 style={{ marginTop: 22 }}>命令行工具（labremote）</h3>
      <p className="muted small">
        在终端里同样可以控制 LabRemote，与当前界面实时同步（支持 <code>labremote status</code>、<code>labremote probe</code>、<code>labremote route add/learn</code>、
        <code>labremote ssh 主机</code>、<code>labremote desktop 主机</code>、<code>labremote doctor</code>、<code>labremote tun fix</code>，全部支持 <code>--json</code>）。
      </p>
      <div className="card">
        <div className="kv">
          <span>状态</span>
          <span>{cli ? (cli.installed ? (cli.inPath ? '已安装（可直接使用）' : '已安装（需将目录加入 PATH）') : '未安装') : '检测中…'}</span>
          <span>路径</span>
          <span className="mono">{cli?.path ?? '-'}</span>
        </div>
        <div className="row">
          <AsyncButton
            className="primary"
            onClick={async () => {
              const r = await api.sys.installCli()
              toast(r.message, 'ok')
              await loadCli()
            }}
          >
            {cli?.installed ? '更新 labremote 命令' : '安装 labremote 命令'}
          </AsyncButton>
          <AsyncButton className="ghost" onClick={() => api.sys.copy('labremote status').then(() => toast('已复制命令', 'ok'))}>
            复制示例命令
          </AsyncButton>
        </div>
      </div>
    </div>
  )
}

const APPEARANCES: [Appearance, string, ('light' | 'dark')[]][] = [
  ['system', '跟随系统', ['light', 'dark']],
  ['light', '浅色', ['light']],
  ['dark', '深色', ['dark']]
]

function AppearanceTab() {
  const { settings } = useApp()
  const current = settings.appearance ?? 'system'
  return (
    <div>
      <h3>外观</h3>
      <div className="appearance">
        {APPEARANCES.map(([k, label, halves]) => (
          <button key={k} className={`appearance-opt ${current === k ? 'active' : ''}`} onClick={() => void api.settings.update({ appearance: k })}>
            <span className="appearance-thumb">
              {halves.map((h) => (
                <span key={h} className={`thumb-half ${h}`}>
                  <span className="t-side" />
                  <span className="t-main">
                    <i />
                    <i />
                    <i />
                  </span>
                </span>
              ))}
            </span>
            {label}
          </button>
        ))}
      </div>
      <p className="muted small" style={{ marginTop: 14 }}>
        「跟随系统」会随系统的浅色 / 深色模式自动切换，终端配色也会一起切换。这个选项只保存在本机，不会同步到其他电脑。
      </p>
    </div>
  )
}

function TerminalTab() {
  const { settings } = useApp()
  return (
    <div className="form-grid">
      <Field label="终端字号" hint="9 ~ 32">
        <NumberInput clamp min={9} max={32} value={settings.terminalFontSize} onChange={(n) => void api.settings.update({ terminalFontSize: n })} />
      </Field>
      <div className="wide muted small">
        复制粘贴：选中即可右键复制，没有选中时右键粘贴；Windows / Linux 也可以用 Ctrl+Shift+C / Ctrl+Shift+V，macOS 用 ⌘C / ⌘V。
      </div>
    </div>
  )
}

function AboutTab({ onCloseSettings }: { onCloseSettings: () => void }) {
  const { settings, updateState, openUpdate } = useApp()
  const { toast } = useUi()
  const [info, setInfo] = useState<{ version: string; platform: string; dataDir: string } | null>(null)
  useEffect(() => void api.sys.info().then(setInfo), [])
  const busy = isUpdateBusy(updateState?.phase)
  const checking = updateState?.phase === 'checking'
  const pct = updatePercent(updateState)
  const rel = updateState?.release
  const statusLabel = (() => {
    if (!updateState || updateState.phase === 'idle') return '尚未检查'
    if (updateState.phase === 'checking') return '正在检查最新版本…'
    if (updateState.phase === 'up-to-date') return '已是最新版本'
    if (updateState.phase === 'available' && rel) return `发现新版本 v${rel.version}`
    if (updateState.phase === 'downloading') return `正在下载更新${pct != null ? `（${pct}%）` : '…'}`
    if (busy) return updateState.message || '正在安装更新…'
    if (updateState.phase === 'error') return `检查失败：${updateState.error ?? '未知错误'}`
    return '尚未检查'
  })()

  return (
    <div>
      <div className="row" style={{ gap: 14, margin: '2px 0 14px' }}>
        <AppIcon size={56} />
        <div>
          <h3 style={{ margin: 0, fontSize: 17 }}>LabRemote</h3>
          <div className="muted small">版本 {info?.version}</div>
        </div>
      </div>
      <p className="muted">SSH 终端 · Moonlight 远程桌面 · Docker 管理 · 文件传输 · 端口转发 · 配置同步</p>

      <div className="card" style={{ marginBottom: 14 }}>
        <div className="kv">
          <span>软件更新</span>
          <span>
            {statusLabel}
            {updateState?.checkedAt ? <span className="muted small"> · 上次检查：{formatAgo(updateState.checkedAt)}</span> : null}
          </span>
        </div>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <AsyncButton
            className={rel ? undefined : 'primary'}
            disabled={busy || checking}
            onClick={async () => {
              const st = await api.updater.check()
              if (st.phase === 'up-to-date') toast(`当前已是最新版本（v${st.currentVersion}）`, 'ok')
              else if (st.phase === 'available' && st.release) toast(`发现新版本 v${st.release.version}`, 'ok')
              else if (st.phase === 'error') toast(st.error || '检查更新失败，请检查网络或代理后重试', 'error')
              else if (isUpdateBusy(st.phase)) toast(st.message || '正在更新中…')
              else toast('检查更新未返回结果，请检查网络后重试', 'error')
            }}
          >
            <Icon name="refresh" size={14} /> {checking ? '检查中…' : '检查更新'}
          </AsyncButton>
          {rel && (
            <button
              className="btn primary"
              onClick={() => {
                onCloseSettings()
                openUpdate()
              }}
            >
              <Icon name="download" size={14} /> {busy ? '查看更新进度' : `更新到 v${rel.version}`}
            </button>
          )}
          <AsyncButton className="ghost" onClick={() => api.updater.openRelease()}>
            <Icon name="link" size={14} /> GitHub Releases
          </AsyncButton>
        </div>
        <label className="check" style={{ marginTop: 10 }}>
          <input
            type="checkbox"
            checked={settings.autoCheckUpdates !== false}
            onChange={(e) => void api.settings.update({ autoCheckUpdates: e.target.checked })}
          />{' '}
          启动时自动检查更新（发现新版在左下角提示，由你决定是否更新）
        </label>
      </div>

      <div className="kv">
        <span>平台</span>
        <span>{info?.platform}</span>
        <span>数据目录</span>
        <span className="mono">{info?.dataDir}</span>
      </div>
      <AsyncButton onClick={() => api.sys.openDataDir()}>
        <Icon name="folder" /> 打开数据目录
      </AsyncButton>
    </div>
  )
}
