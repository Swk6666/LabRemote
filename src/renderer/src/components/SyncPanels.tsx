import { useState } from 'react'
import { api, formatTime } from '../api'
import type { JoinResult } from '../../../shared/api'
import { useApp } from '../context'
import { AsyncButton, Field, Icon, useUi } from './ui'

/** 设置同步目录（坚果云 / OneDrive / iCloud / Syncthing 等文件夹） */
export function SyncDirSetup({ onDone }: { onDone?: () => void }) {
  const { toast } = useUi()
  const [dir, setDir] = useState('')
  const [remote, setRemote] = useState<{ exists: boolean; device?: string; updatedAt?: number } | null>(null)
  const [pw, setPw] = useState('')
  const [pw2, setPw2] = useState('')

  const choose = async (): Promise<void> => {
    const d = await api.sync.chooseDir()
    if (!d) return
    setDir(d)
    setRemote(await api.sync.inspectDir(d))
  }

  return (
    <div className="form-grid">
      <Field label="同步目录" wide hint="选一个会被网盘自动同步的文件夹。配置会加密后保存为其中的 LabRemote.sync 文件">
        <div className="row">
          <input className="input flex1 mono" value={dir} readOnly placeholder="未选择" />
          <AsyncButton onClick={choose}>
            <Icon name="folder" /> 选择…
          </AsyncButton>
        </div>
      </Field>
      {remote?.exists && (
        <div className="notice wide">
          这个目录里已经有来自 <b>{remote.device ?? '其他电脑'}</b> 的配置（{formatTime(remote.updatedAt ?? 0)}）。输入当时设置的同步密码即可直接使用，
          {`本机现有配置会先备份`}。
        </div>
      )}
      <Field label="同步密码" hint="至少 6 位。每台电脑第一次设置时输入一次，之后自动记住">
        <input className="input" type="password" value={pw} onChange={(e) => setPw(e.target.value)} />
      </Field>
      {!remote?.exists && (
        <Field label="再输入一次">
          <input className="input" type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
        </Field>
      )}
      <div className="wide row">
        <AsyncButton
          className="primary"
          disabled={!dir || !pw}
          onClick={async () => {
            if (!remote?.exists && pw !== pw2) throw new Error('两次输入的密码不一致')
            const msg = await api.sync.setup(dir, pw)
            toast(msg, 'ok')
            onDone?.()
          }}
        >
          开启同步
        </AsyncButton>
      </div>
    </div>
  )
}

/** 从配置文件或配置码导入 */
/** 新电脑加入我的设备：默认用「个人设备组口令」免微信一键接入，也支持粘贴离线邀请码 */
export function JoinPanel({ onDone }: { onDone?: (r: JoinResult | null, autoSetupStarted: boolean) => void }) {
  const { toast } = useUi()
  const { openSettings, refreshProbes } = useApp()
  const isMac = api.platform === 'darwin'
  const [tab, setTab] = useState<'passphrase' | 'invite'>('passphrase')
  const [passphrase, setPassphrase] = useState('')
  const [showPass, setShowPass] = useState(false)
  const [text, setText] = useState('')
  const [pin, setPin] = useState('')
  const [autoSetup, setAutoSetup] = useState(true)
  const [setupMode, setSetupMode] = useState<'host' | 'client'>(isMac ? 'client' : 'host')

  const modeSelector = (
    <div className="row" style={{ marginTop: 8, gap: 8, flexWrap: 'wrap' }}>
      <button
        type="button"
        className={`btn small ${setupMode === 'host' ? 'primary' : ''}`}
        onClick={() => setSetupMode('host')}
      >
        作为被控电脑（跨网 + SSH + 远程桌面全自动）
      </button>
      <button
        type="button"
        className={`btn small ${setupMode === 'client' ? 'primary' : ''}`}
        onClick={() => setSetupMode('client')}
      >
        仅作为控制端（仅配跨网直连）
      </button>
    </div>
  )

  return (
    <div className="form-grid">
      <div className="wide row" style={{ gap: 8 }}>
        <button
          type="button"
          className={`btn small ${tab === 'passphrase' ? 'primary' : ''}`}
          onClick={() => setTab('passphrase')}
        >
          个人口令一键加入（推荐，免微信）
        </button>
        <button
          type="button"
          className={`btn small ${tab === 'invite' ? 'primary' : ''}`}
          onClick={() => setTab('invite')}
        >
          用邀请码加入（离线备用）
        </button>
      </div>

      {tab === 'passphrase' ? (
        <>
          <Field
            label="个人设备组口令"
            wide
            hint="输入你在老电脑「设置 → 本机 → 设置设备组口令」里设的口令（至少 10 位）。只要任意一台老电脑开着 LabRemote，就能自动拉回密钥和全部主机"
          >
            <div className="row">
              <input
                className="input flex1 mono"
                type={showPass ? 'text' : 'password'}
                value={passphrase}
                placeholder="输入你设置的个人设备组口令"
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setPassphrase(e.target.value)}
              />
              <button type="button" className="btn small ghost" onClick={() => setShowPass((v) => !v)}>
                {showPass ? '隐藏' : '显示'}
              </button>
            </div>
          </Field>
          <div className="wide">
            <div className="muted small">选择这台电脑的角色（全程最多只需输 1 次系统密码）：</div>
            {modeSelector}
          </div>
          <div className="wide row">
            <AsyncButton
              className="primary"
              disabled={passphrase.trim().length < 10}
              onClick={async () => {
                const pw = passphrase.trim()
                setPassphrase('')
                openSettings('device')
                onDone?.(null, true)
                void api.device
                  .joinPassphrase({ passphrase: pw, mode: setupMode })
                  .then((res) => {
                    toast(res.message, 'ok')
                    refreshProbes(true)
                  })
                  .catch((e) => {
                    toast(e instanceof Error ? e.message : String(e), 'error')
                  })
              }}
            >
              <Icon name="check" /> 用口令一键加入并配置
            </AsyncButton>
          </div>
        </>
      ) : (
        <>
          <Field label="邀请码" wide hint="在已经用着 LabRemote 的电脑上：左下角「本机」→「添加电脑」，邀请码会自动复制，粘贴到这里">
            <textarea className="input mono" rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder="LABREMOTE1:..." spellCheck={false} />
          </Field>
          <Field label="配对码" wide hint="那台电脑上显示的 8 位字母和数字，不区分大小写。以前导出的配置码在这里填导出密码">
            <input className="input mono" value={pin} placeholder="例如 K7M2 QX9P" autoComplete="off" spellCheck={false} onChange={(e) => setPin(e.target.value)} />
          </Field>
          <div className="wide">
            <label className="row" style={{ cursor: 'pointer', gap: 8 }}>
              <input type="checkbox" checked={autoSetup} onChange={(e) => setAutoSetup(e.target.checked)} />
              <span>
                <b>加入后立即一键配好这台电脑</b>
                <span className="muted small">（自动配置跨网直连，期间最多只需输 1 次系统密码）</span>
              </span>
            </label>
            {autoSetup && modeSelector}
          </div>
          <div className="wide row">
            <AsyncButton
              className="primary"
              disabled={!text.trim() || !pin.trim()}
              onClick={async () => {
                const r = await api.sync.join(text, pin)
                toast(
                  r.upToDate
                    ? '本机已经有这份配置了，是最新的'
                    : `已加入我的设备：共 ${r.hosts} 台电脑和服务器${r.kept ? `（本机原有的 ${r.kept} 台也保留了）` : ''}`,
                  'ok'
                )
                setText('')
                setPin('')
                if (autoSetup) {
                  openSettings('device')
                  onDone?.(r, true)
                  void api.device
                    .setupAll({ mode: setupMode })
                    .then((res) => {
                      toast(res.message, 'ok')
                      refreshProbes(true)
                    })
                    .catch((e) => {
                      toast(e instanceof Error ? e.message : String(e), 'error')
                    })
                } else {
                  onDone?.(r, false)
                }
              }}
            >
              <Icon name="check" /> {autoSetup ? '加入并一键配置' : '加入'}
            </AsyncButton>
          </div>
        </>
      )}
    </div>
  )
}

export function ImportPanel({ onDone }: { onDone?: () => void }) {
  const { toast, confirm } = useUi()
  const { config } = useApp()
  const [text, setText] = useState('')
  const [pw, setPw] = useState('')

  const guard = async (): Promise<boolean> =>
    config.hosts.length === 0 || (await confirm('导入会用新配置替换本机现有的主机和密钥（旧配置会自动备份）。继续？'))

  return (
    <div className="form-grid">
      <Field label="导出时设置的密码" wide>
        <input className="input" type="password" value={pw} onChange={(e) => setPw(e.target.value)} />
      </Field>
      <Field label="配置码" wide hint="在已配置好的电脑上：设置 → 同步与迁移 → 生成配置码，通过微信/邮件发过来粘贴到这里">
        <textarea className="input mono" rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder="LABREMOTE1:..." />
      </Field>
      <div className="wide row">
        <AsyncButton
          className="primary"
          disabled={!pw || !text.trim()}
          onClick={async () => {
            if (!(await guard())) return
            const r = await api.sync.importText(text, pw)
            toast(`导入成功：${r.hosts} 台主机`, 'ok')
            onDone?.()
          }}
        >
          导入配置码
        </AsyncButton>
        <AsyncButton
          disabled={!pw}
          onClick={async () => {
            if (!(await guard())) return
            const r = await api.sync.importFile(pw)
            if (r) {
              toast(`导入成功：${r.hosts} 台主机`, 'ok')
              onDone?.()
            }
          }}
        >
          <Icon name="file" /> 从文件导入…
        </AsyncButton>
      </div>
    </div>
  )
}

export function ExportPanel() {
  const { toast } = useUi()
  const [pw, setPw] = useState('')
  const [code, setCode] = useState('')
  return (
    <div className="form-grid">
      <Field label="导出密码" wide hint="导出内容包含私钥和密码，会用这个密码加密（至少 6 位）。在新电脑导入时需要输入">
        <input className="input" type="password" value={pw} onChange={(e) => setPw(e.target.value)} />
      </Field>
      <div className="wide row">
        <AsyncButton
          disabled={pw.length < 6}
          onClick={async () => {
            const c = await api.sync.exportText(pw)
            setCode(c)
            await api.sys.copy(c)
            toast('配置码已复制到剪贴板', 'ok')
          }}
        >
          <Icon name="copy" /> 生成配置码
        </AsyncButton>
        <AsyncButton
          disabled={pw.length < 6}
          onClick={async () => {
            const p = await api.sync.exportFile(pw)
            if (p) toast(`已导出到 ${p}`, 'ok')
          }}
        >
          <Icon name="download" /> 导出为文件…
        </AsyncButton>
      </div>
      {code && (
        <Field label="配置码（已复制）" wide>
          <textarea className="input mono" rows={4} readOnly value={code} onFocus={(e) => e.target.select()} />
        </Field>
      )}
    </div>
  )
}
