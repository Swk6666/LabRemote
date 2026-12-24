import { useEffect, useState } from 'react'
import { OS_LABEL, type MeshSetupProgress, type SharedHostCard } from '../../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../context'
import { AppIcon, AsyncButton, Field, Icon, Spinner, Tile, useUi } from './ui'
import { ImportPanel, JoinPanel, SyncDirSetup } from './SyncPanels'

const isMac = api.platform === 'darwin'

export function Welcome() {
  const { editHost, config, openSettings, selectHost, refreshProbes } = useApp()
  const { toast, confirm } = useUi()
  const [mode, setMode] = useState<'start' | 'shared' | 'join' | 'sync' | 'import'>('start')

  // 第一步：统一个人口令入口（自动检测该口令下是否已有历史电脑/管理员整套配置；没有则直接引导填实验室公用口令）
  const [passphrase, setPassphrase] = useState('')
  const [showPass, setShowPass] = useState(false)
  const [alsoHost, setAlsoHost] = useState(false)
  const [busy, setBusy] = useState(false)
  const [prog, setProg] = useState<MeshSetupProgress | null>(null)
  const [noExistingHint, setNoExistingHint] = useState(false)

  // 第二步（该口令下还没有电脑时）：直接接入实验室公用服务器
  const [sharedGroupName, setSharedGroupName] = useState('实验室公用机')
  const [sharedPass, setSharedPass] = useState('')
  const [showSharedPass, setShowSharedPass] = useState(false)
  const [cards, setCards] = useState<SharedHostCard[]>([])
  const [adopting, setAdopting] = useState<SharedHostCard | null>(null)
  const [adoptUser, setAdoptUser] = useState('')
  const [adoptPort, setAdoptPort] = useState('22')
  const [adoptPwd, setAdoptPwd] = useState('')

  useEffect(() => {
    return api.device.onMeshProgress((p) => {
      setProg(p)
    })
  }, [])

  const startWithPassphrase = async (): Promise<void> => {
    const pw = passphrase.trim()
    if (pw.length < 10) return
    setBusy(true)
    setNoExistingHint(false)
    setProg({ phase: 'clash', message: '正在连接个人加密网络并检查该口令下已配置过的电脑…' })
    try {
      const res = await api.device.joinPassphrase({
        passphrase: pw,
        mode: alsoHost ? 'host' : 'client'
      })
      setPassphrase('')
      refreshProbes(true)
      if (res.foundExisting) {
        toast(res.message, 'ok')
      } else {
        setNoExistingHint(true)
        setMode('shared')
        toast('已建好你的个人口令分组。暂未发现历史电脑，现在可直接输入实验室公用口令接入公用服务器', 'ok')
      }
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const joinShared = async (): Promise<void> => {
    const pw = sharedPass.trim()
    if (pw.length < 10) return
    const res = await api.shared.joinGroup({ name: sharedGroupName.trim() || undefined, passphrase: pw })
    setSharedPass('')
    setCards(res.cards)
    toast(res.message, 'ok')
    refreshProbes(true)
    if (res.cards.length === 1 && !res.cards[0].alreadyAdopted) {
      const c = res.cards[0]
      setAdopting(c)
      setAdoptUser(c.defaultUsername || 'bit')
      setAdoptPort(String(c.sshPort || 22))
      setAdoptPwd('')
    }
  }

  const doAdopt = async (): Promise<void> => {
    if (!adopting) return
    const res = await api.shared.adoptHost({
      card: adopting,
      username: adoptUser.trim(),
      port: Number(adoptPort) || adopting.sshPort || 22,
      deployPassword: adoptPwd || undefined
    })
    toast(res.message, 'ok')
    setAdopting(null)
    setAdoptPwd('')
    selectHost(res.host.id)
    refreshProbes(true)
  }

  return (
    <div className="welcome scroll">
      <div className="welcome-inner">
        <div className="welcome-hero">
          <AppIcon size={76} />
          <h1>LabRemote</h1>
          <p className="muted">输入你的个人口令即可自动拉回你的全部电脑与权限；首次使用可接着输入实验室公用口令直接接入公用服务器。</p>
          {config.hosts.length > 0 && <p>从左侧选择一台电脑开始。</p>}
        </div>

        {mode === 'start' && (
          <>
            <div className="card welcome-form" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="card-title">
                <Tile icon="key" color="blue" /> 第一步：输入你的个人口令
              </div>
              <p className="muted small" style={{ margin: 0 }}>
                每个人设定一个属于自己的个人口令（至少 10 位）。若该口令之前配过电脑（或属于管理员口令），会自动同步全部个人设备、共享组和管理员权限；若还没有配过电脑，下一步可直接接入实验室公用服务器。
              </p>
              <Field label="个人口令（至少 10 位）" wide>
                <div className="row" style={{ gap: 6 }}>
                  <input
                    className="input flex1 mono"
                    type={showPass ? 'text' : 'password'}
                    value={passphrase}
                    disabled={busy}
                    placeholder="输入你自己的个人口令（例如姓名拼音 + 数字 + 符号）"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setPassphrase(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && passphrase.trim().length >= 10 && !busy) {
                        void startWithPassphrase()
                      }
                    }}
                  />
                  <button type="button" className="btn small ghost" onClick={() => setShowPass((v) => !v)}>
                    {showPass ? '隐藏' : '显示'}
                  </button>
                </div>
              </Field>
              {!isMac && (
                <label className="check">
                  <input type="checkbox" checked={alsoHost} disabled={busy} onChange={(e) => setAlsoHost(e.target.checked)} />
                  同时把这台电脑设为被控电脑（允许我的其他设备远程连接它）
                </label>
              )}
              {busy && prog && (
                <div className="notice row" style={{ gap: 8 }}>
                  <Spinner /> <span>{prog.message}</span>
                </div>
              )}
              <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <AsyncButton className="primary" disabled={busy || passphrase.trim().length < 10} onClick={startWithPassphrase}>
                  <Icon name="check" /> 进入并检查已有电脑
                </AsyncButton>
                <button type="button" className="btn" disabled={busy} onClick={() => setMode('shared')}>
                  <Icon name="layers" size={14} /> 直接输入实验室公用口令
                </button>
              </div>
            </div>

            <div className="welcome-cards" style={{ marginTop: 14 }}>
              <button className="welcome-card" onClick={() => openSettings('device')}>
                <Tile icon="monitor" color="green" large />
                <b>本机设置 / 公用服务器</b>
                <span className="muted small">把这台电脑设为被控电脑，或设为实验室公用共享服务器</span>
              </button>
              <button className="welcome-card" onClick={() => editHost(null)}>
                <Tile icon="plus" color="orange" large />
                <b>手动添加服务器</b>
                <span className="muted small">没装 LabRemote 的 Linux 服务器：填 IP 和用户名，部署密钥</span>
              </button>
            </div>
            <div className="welcome-more muted small">
              其他方式：
              <button className="btn ghost small" onClick={() => setMode('join')}>
                邀请码加入
              </button>
              <button className="btn ghost small" onClick={() => setMode('sync')}>
                网盘同步目录
              </button>
              <button className="btn ghost small" onClick={() => setMode('import')}>
                导入配置文件
              </button>
            </div>
          </>
        )}

        {mode === 'shared' && (
          <div className="card welcome-form" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="row">
              <button className="btn ghost small" onClick={() => setMode('start')}>
                ← 返回
              </button>
              <span className="flex1" />
              <button className="btn ghost small" onClick={() => openSettings('device')}>
                把本机设为被控端 →
              </button>
            </div>
            <div className="card-title">
              <Tile icon="layers" color="teal" /> {noExistingHint ? '第二步：输入实验室公用口令' : '接入实验室公用服务器'}
            </div>
            {noExistingHint && (
              <div className="notice">
                你的个人口令已启用，该口令下目前还没有其他在线电脑。现在输入<b>实验室公用口令</b>即可发现并接入实验室服务器（如 bit）；以后你换新电脑时，只需要输入你刚才设的<b>个人口令</b>就能自动同步回来，不用再配第二遍。
              </div>
            )}
            <div className="form-grid">
              <Field label="共享组名称">
                <input className="input" value={sharedGroupName} onChange={(e) => setSharedGroupName(e.target.value)} placeholder="实验室公用机" />
              </Field>
              <Field label="实验室公用口令（至少 10 位）">
                <div className="row" style={{ gap: 6 }}>
                  <input
                    className="input flex1"
                    type={showSharedPass ? 'text' : 'password'}
                    value={sharedPass}
                    onChange={(e) => setSharedPass(e.target.value)}
                    placeholder="输入实验室共享口令"
                  />
                  <button type="button" className="btn small ghost" onClick={() => setShowSharedPass((v) => !v)}>
                    {showSharedPass ? '隐藏' : '显示'}
                  </button>
                </div>
              </Field>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <AsyncButton className="primary" disabled={sharedPass.trim().length < 10} onClick={joinShared}>
                <Icon name="mesh" /> 加入并扫描实验室服务器
              </AsyncButton>
              {config.sharedGroups && config.sharedGroups.length > 0 && (
                <AsyncButton
                  onClick={async () => {
                    const list = await api.shared.scan()
                    setCards(list)
                    toast(list.length ? `扫描到 ${list.length} 台在线公用机` : '暂未发现新上线的公用机', 'ok')
                  }}
                >
                  <Icon name="refresh" /> 重新扫描
                </AsyncButton>
              )}
            </div>

            {cards.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div className="muted small">发现的在线公用服务器：</div>
                {cards.map((card) => (
                  <div
                    key={`${card.groupId}:${card.deviceId}`}
                    className="row"
                    style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle, rgba(128,128,128,0.08))', alignItems: 'center' }}
                  >
                    <div className="flex1">
                      <div>
                        <b>{card.name}</b> <span className="pill">{card.groupName}</span>{' '}
                        <span className="muted small">{OS_LABEL[card.os]}</span>
                      </div>
                      <div className="muted small mono">
                        共享网 {card.sharedIp}:{card.sshPort}
                        {card.lanIp ? ` · 校园网 ${card.lanIp}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn small primary"
                      onClick={() => {
                        setAdopting(card)
                        setAdoptUser(card.defaultUsername || 'bit')
                        setAdoptPort(String(card.sshPort || 22))
                        setAdoptPwd('')
                      }}
                    >
                      <Icon name="plus" size={13} /> 接入
                    </button>
                  </div>
                ))}
              </div>
            )}

            {adopting && (
              <div className="notice" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div>
                  <b>接入公用机「{adopting.name}」</b>
                </div>
                <div className="form-grid">
                  <Field label="登录用户名">
                    <input className="input" value={adoptUser} onChange={(e) => setAdoptUser(e.target.value)} placeholder="bit" />
                  </Field>
                  <Field label="SSH 端口" hint={`默认 ${adopting.sshPort}；容器可填 2222`}>
                    <input className="input" type="number" value={adoptPort} onChange={(e) => setAdoptPort(e.target.value)} />
                  </Field>
                  <Field label="一次性登录密码（用于自动部署你的 SSH 公钥，不保存）" wide>
                    <input
                      className="input"
                      type="password"
                      value={adoptPwd}
                      onChange={(e) => setAdoptPwd(e.target.value)}
                      placeholder="输入这台服务器的登录密码（如 bit 账号密码），自动免密"
                    />
                  </Field>
                </div>
                <div className="row">
                  <AsyncButton className="primary small" disabled={!adoptUser.trim()} onClick={doAdopt}>
                    确认接入
                  </AsyncButton>
                  <button type="button" className="btn small ghost" onClick={() => setAdopting(null)}>
                    取消
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {mode !== 'start' && mode !== 'shared' && (
          <div className="card welcome-form">
            <button className="btn ghost small" onClick={() => setMode('start')}>
              ← 返回
            </button>
            {mode === 'join' ? (
              <JoinPanel
                onDone={async (r, autoSetupStarted) => {
                  if (autoSetupStarted || isMac || !r || r.upToDate) return
                  if (
                    await confirm('左侧列表里就是你的其他电脑。要让它们也能控制这台电脑吗？以后也可以在左下角「本机」里一键配置。', {
                      title: '已加入我的设备',
                      okText: '去配置'
                    })
                  )
                    openSettings('device')
                }}
              />
            ) : mode === 'sync' ? (
              <SyncDirSetup />
            ) : (
              <ImportPanel />
            )}
          </div>
        )}
      </div>
    </div>
  )
}
