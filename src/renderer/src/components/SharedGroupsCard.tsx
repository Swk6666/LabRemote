// 设置 →「本机」里的「实验室共享组（公用机隔离）」卡片：
// 支持两种身份：
// 1. 成员（默认）：凭「实验室共享口令」加入一个或多个共享组，自动发现并一键接入共享公用机（用自己的 SSH 密钥，个人电脑互不可见）；
// 2. 公用服务器（例如实验室共享 GPU 机 bit-MS-7F04）：一键开启只读广播模式，绝不同步或保存任何人的个人配置与密钥。
import { useCallback, useEffect, useState } from 'react'
import { OS_LABEL, type LocalDevice, type SharedHostCard } from '../../../shared/types'
import { isRealName, normalizeName } from '../../../shared/real-name'
import { api, errMsg } from '../api'
import { useApp } from '../context'
import { BackgroundOptions } from './BackgroundOptions'
import { AsyncButton, Field, Icon, Tile, useUi } from './ui'

export function SharedGroupsCard({ device, onReload }: { device: LocalDevice; onReload: () => Promise<unknown> }) {
  const { config, settings, selectHost, refreshProbes } = useApp()
  const { toast, confirm } = useUi()
  const groups = config.sharedGroups ?? []
  const srv = device.sharedServer

  const [tab, setTab] = useState<'member' | 'server'>(srv ? 'server' : 'member')
  const [joinName, setJoinName] = useState('实验室公用机')
  const [joinPass, setJoinPass] = useState('')
  const [showJoinPass, setShowJoinPass] = useState(false)
  const [memberName, setMemberName] = useState(settings.memberName ?? '')

  const [cards, setCards] = useState<SharedHostCard[]>([])
  const [scanning, setScanning] = useState(false)
  const [adopting, setAdopting] = useState<SharedHostCard | null>(null)
  const [adoptName, setAdoptName] = useState('')
  const [adoptUser, setAdoptUser] = useState('')
  const [adoptPort, setAdoptPort] = useState('22')
  const [adoptKeyId, setAdoptKeyId] = useState('')
  const [adoptDeployPw, setAdoptDeployPw] = useState('')

  const [srvGroupName, setSrvGroupName] = useState(srv?.groupName ?? '实验室公用机')
  const [srvPass, setSrvPass] = useState('')
  const [showSrvPass, setShowSrvPass] = useState(false)
  const [srvDisplayName, setSrvDisplayName] = useState(srv?.displayName ?? device.hostname)
  const [srvDefaultUser, setSrvDefaultUser] = useState(srv?.defaultUsername ?? device.username)
  const [srvShareDesktop, setSrvShareDesktop] = useState(srv ? srv.shareDesktop : true)
  const [srvAdminPass, setSrvAdminPass] = useState('')
  const [showSrvAdminPass, setShowSrvAdminPass] = useState(false)

  const scan = useCallback(async (gid?: string) => {
    setScanning(true)
    try {
      const list = await api.shared.scan(gid)
      setCards(list)
      return list
    } finally {
      setScanning(false)
    }
  }, [])

  useEffect(() => {
    if (groups.length > 0) void scan().catch(() => {})
  }, [groups.length, scan])

  const openAdopt = (card: SharedHostCard): void => {
    setAdopting(card)
    setAdoptName(card.name)
    setAdoptUser(card.defaultUsername || 'bit')
    setAdoptPort(String(card.sshPort || 22))
    setAdoptKeyId(config.keys[0]?.id ?? '')
    setAdoptDeployPw('')
  }

  const doAdopt = async (): Promise<void> => {
    if (!adopting) return
    const port = Number(adoptPort) || adopting.sshPort || 22
    const res = await api.shared.adoptHost({
      card: adopting,
      name: adoptName.trim() || undefined,
      username: adoptUser.trim(),
      port,
      keyId: adoptKeyId || undefined,
      deployPassword: adoptDeployPw || undefined
    })
    toast(res.message, 'ok')
    setAdopting(null)
    setAdoptDeployPw('')
    selectHost(res.host.id)
    refreshProbes(true)
    void scan().catch(() => {})
  }

  return (
    <div className="card">
      <div className="card-title">
        <Tile icon="layers" color="teal" /> 共享分组与实验室公用机（双网隔离）
        {groups.length > 0 && <span className="pill ok">已加 {groups.length} 个共享组</span>}
        {srv && (
          <span className={`pill ${srv.running ? 'ok' : 'warn'}`}>
            公用服务器{srv.sharedIp ? ` · ${srv.sharedIp}` : ' · 启动中'}
          </span>
        )}
        {srv?.hasAdminVault && <span className="pill info">管理员锚点已绑定</span>}
        {srv?.shareDesktop && srv.autoPairReady && <span className="pill ok">成员免密配对已就绪</span>}
      </div>
      <p className="muted small">
        每人用自己的口令维持<b>个人私有分组</b>（互不可见、不共享密钥）；实验室公用机（如 <code>bit</code>）放在独立的<b>共享分组</b>里单向广播地址，谁也不串号、不泄露私钥。
      </p>

      <div className="seg" style={{ marginBottom: 12 }}>
        <button type="button" className={`seg-btn ${tab === 'member' ? 'active' : ''}`} onClick={() => setTab('member')}>
          我是成员（连接实验室公用机）
        </button>
        <button type="button" className={`seg-btn ${tab === 'server' ? 'active' : ''}`} onClick={() => setTab('server')}>
          把这台电脑设为公用服务器
        </button>
      </div>

      {tab === 'member' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="form-grid">
            <Field label="共享组名称" hint="侧边栏分组标题，如「实验室公用机」">
              <input className="input" value={joinName} onChange={(e) => setJoinName(e.target.value)} placeholder="实验室公用机" />
            </Field>
            <Field label="实验室共享口令（至少 10 位）" hint="同一共享口令会加入独立共享虚拟网，不影响你的个人设备组">
              <div className="row" style={{ gap: 6 }}>
                <input
                  className="input flex1"
                  type={showJoinPass ? 'text' : 'password'}
                  value={joinPass}
                  onChange={(e) => setJoinPass(e.target.value)}
                  placeholder="输入实验室共享口令"
                />
                <button type="button" className="btn small ghost" onClick={() => setShowJoinPass((v) => !v)}>
                  {showJoinPass ? '隐藏' : '显示'}
                </button>
              </div>
            </Field>
          </div>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <AsyncButton
              className="primary"
              disabled={joinPass.trim().length < 10}
              onClick={async () => {
                const res = await api.shared.joinGroup({ name: joinName.trim() || undefined, passphrase: joinPass })
                setJoinPass('')
                setCards(res.cards)
                toast(res.message, 'ok')
                await onReload()
                refreshProbes(true)
              }}
            >
              <Icon name="mesh" /> 加入共享组并扫描公用机
            </AsyncButton>
            {groups.length > 0 && (
              <AsyncButton
                onClick={async () => {
                  const list = await scan()
                  toast(list.length ? `扫描到 ${list.length} 台在线公用机` : '暂未发现新上线的公用机', 'ok')
                }}
                disabled={scanning}
              >
                <Icon name="refresh" /> {scanning ? '扫描中…' : '扫描在线公用机'}
              </AsyncButton>
            )}
          </div>

          {groups.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="muted small">已加入的共享组（会自动同步给你自己的其他设备）：</div>
              {groups.map((g) => {
                const mesh = device.easytier?.sharedMeshes?.find((m) => m.groupId === g.id)
                return (
                  <div key={g.id} className="row" style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--bg-subtle, rgba(128,128,128,0.08))' }}>
                    <div className="flex1">
                      <div>
                        <b>{g.name}</b>{' '}
                        <span className={`pill ${mesh?.running ? 'ok' : ''}`}>
                          {mesh?.running && mesh.ip ? `在线 · ${mesh.ip}` : `网段 10.126.${g.subnet}.0/24`}
                        </span>
                      </div>
                      <div className="muted small">
                        组 ID <span className="mono">{g.id}</span>
                        {mesh?.peers?.length ? ` · 共享网节点 ${mesh.peers.length} 台` : mesh?.running ? ' · 等待公用机上线' : ' · 本机尚未拉起该共享网卡'}
                      </div>
                    </div>
                    {!mesh?.running && (
                      <AsyncButton
                        className="small primary"
                        onClick={async () => {
                          const res = await api.shared.applyMeshes()
                          toast(res.message, 'ok')
                          setCards(res.cards)
                          await onReload()
                          refreshProbes(true)
                        }}
                      >
                        <Icon name="mesh" size={13} /> 拉起共享网卡
                      </AsyncButton>
                    )}
                    <AsyncButton
                      className="small danger ghost"
                      onClick={async () => {
                        const rmHosts = await confirm(`退出共享组「${g.name}」？\n点「确定」会同时从列表移除该组内的公用机条目。`, {
                          okText: '退出并移除',
                          danger: true
                        })
                        if (!rmHosts) return
                        const res = await api.shared.leaveGroup(g.id, true)
                        toast(res.message, 'ok')
                        setCards((prev) => prev.filter((c) => c.groupId !== g.id))
                        await onReload()
                      }}
                    >
                      退出
                    </AsyncButton>
                  </div>
                )
              })}
            </div>
          )}

          {groups.length > 0 && (
            <div className="form-grid">
              <Field
                label="我的真名（给公用机的管理员看）"
                wide
                hint="两个或三个汉字，没填的话第一次使用公用机时会问。管理员的「谁在用」里会显示这个名字，以及你启动的程序名和占用，不显示完整命令。改名后新开的终端才会用新名字"
              >
                <input
                  className="input"
                  value={memberName}
                  onChange={(e) => setMemberName(e.target.value)}
                  onBlur={() => {
                    const old = settings.memberName ?? ''
                    const v = normalizeName(memberName)
                    // 填得不对就改回原来的；填过之后不能清空
                    const good = isRealName(v)
                    setMemberName(good ? v : old)
                    if (v !== old && !good) toast('真名要填两个或三个汉字', 'error')
                    else if (v !== old) void api.settings.update({ memberName: v }).then(() => toast('已保存真名', 'ok')).catch((e) => toast(errMsg(e), 'error'))
                  }}
                  placeholder="例如：张三"
                />
              </Field>
            </div>
          )}

          {cards.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="muted small">发现的在线公用服务器（只读名片，接入时使用你自己的 SSH 密钥）：</div>
              {cards.map((card) => (
                <div
                  key={`${card.groupId}:${card.deviceId}`}
                  className="row"
                  style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle, rgba(128,128,128,0.08))', alignItems: 'center' }}
                >
                  <div className="flex1">
                    <div>
                      <b>{card.name}</b> <span className="pill">{card.groupName}</span>{' '}
                      <span className="muted small">{OS_LABEL[card.os]}</span>{' '}
                      {card.sunshineRunning && (
                        <span className={`pill ${card.sunshineBusy ? 'warn' : 'ok'}`}>
                          {card.sunshineBusy ? '桌面正被占用' : 'Sunshine 空闲'}
                        </span>
                      )}
                      {card.hostKeyChanged ? (
                        <span className="pill off">主机指纹变了，先核对</span>
                      ) : (
                        card.alreadyAdopted && <span className="pill ok">已接入</span>
                      )}
                    </div>
                    <div className="muted small mono">
                      共享网 {card.sharedIp}:{card.sshPort}
                      {card.lanIp ? ` · 校园网 ${card.lanIp}` : ''}
                    </div>
                  </div>
                  <button type="button" className="btn small primary" onClick={() => openAdopt(card)}>
                    <Icon name="plus" size={13} /> {card.alreadyAdopted ? '再接一个端口 / 容器' : '接入到我的列表'}
                  </button>
                </div>
              ))}
            </div>
          )}

          {adopting && (
            <div className="notice" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div>
                <b>接入公用机「{adopting.name}」</b>
                <span className="muted small">（可填原生端口 {adopting.sshPort}，或填你在该机器上专属 Docker 容器的 SSH 端口如 2222）</span>
              </div>
              <div className="form-grid">
                <Field label="显示名称">
                  <input className="input" value={adoptName} onChange={(e) => setAdoptName(e.target.value)} />
                </Field>
                <Field label="SSH 端口" hint={`宿主机默认 ${adopting.sshPort}；容器可填 2222 等`}>
                  <input className="input" type="number" value={adoptPort} onChange={(e) => setAdoptPort(e.target.value)} />
                </Field>
                <Field label="登录用户名">
                  <input className="input" value={adoptUser} onChange={(e) => setAdoptUser(e.target.value)} placeholder="bit" />
                </Field>
                <Field label="使用你的 SSH 密钥" hint="留空会自动为你生成一把独立密钥">
                  <select className="input" value={adoptKeyId} onChange={(e) => setAdoptKeyId(e.target.value)}>
                    <option value="">自动选用 / 生成我的密钥</option>
                    {config.keys.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.name} · {k.type}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="一次性登录密码（可选，用于自动部署你的公钥）" wide hint="仅用于把你的公钥写入服务器 authorized_keys，绝不保存密码">
                  <input
                    className="input"
                    type="password"
                    value={adoptDeployPw}
                    onChange={(e) => setAdoptDeployPw(e.target.value)}
                    placeholder="如果服务器里还没放你的公钥，填一次登录密码自动写入；已有公钥则留空"
                  />
                </Field>
              </div>
              <div className="row">
                <AsyncButton className="primary small" onClick={doAdopt} disabled={!adoptUser.trim()}>
                  确认接入
                </AsyncButton>
                <button type="button" className="btn small ghost" onClick={() => setAdopting(null)}>
                  取消
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="notice">
            <b>公用服务器安全承诺：</b>开启后本机仅向持有同一共享口令的同学<b>单向广播只读名片</b>（地址、指纹、桌面是否占用），<b>绝不拉取或保存任何人的个人主机列表、同步信箱或私钥</b>。
          </div>
          <div className="form-grid">
            <Field label="共享组名称">
              <input className="input" value={srvGroupName} onChange={(e) => setSrvGroupName(e.target.value)} placeholder="实验室公用机" />
            </Field>
            <Field label="实验室共享口令（至少 10 位）" hint="把这个口令发给允许使用这台公用机的同学">
              <div className="row" style={{ gap: 6 }}>
                <input
                  className="input flex1"
                  type={showSrvPass ? 'text' : 'password'}
                  value={srvPass}
                  onChange={(e) => setSrvPass(e.target.value)}
                  placeholder="设置或输入共享口令"
                />
                <button type="button" className="btn small ghost" onClick={() => setShowSrvPass((v) => !v)}>
                  {showSrvPass ? '隐藏' : '显示'}
                </button>
              </div>
            </Field>
            <Field label="对外显示名称">
              <input className="input" value={srvDisplayName} onChange={(e) => setSrvDisplayName(e.target.value)} placeholder={device.hostname} />
            </Field>
            <Field label="建议默认登录用户名" hint="同学接入时仍可自行修改为自己的账号">
              <input className="input" value={srvDefaultUser} onChange={(e) => setSrvDefaultUser(e.target.value)} placeholder={device.username} />
            </Field>
            <Field label="远程桌面共享" wide>
              <label className="check">
                <input type="checkbox" checked={srvShareDesktop} onChange={(e) => setSrvShareDesktop(e.target.checked)} /> 允许成员通过 Sunshine / Moonlight 远程桌面，并实时广播桌面占用状态防止误顶下线
              </label>
            </Field>
            <Field
              label="管理员个人口令（可选，推荐）"
              wide
              hint="仅保存不可逆身份校验与零知识密文中转锚点（绝不存明文口令与解密密钥）。绑定后你在任意新电脑输入你的个人口令即可自动拉回全部设备并识别管理员身份"
            >
              <div className="row" style={{ gap: 6 }}>
                <input
                  className="input flex1"
                  type={showSrvAdminPass ? 'text' : 'password'}
                  value={srvAdminPass}
                  onChange={(e) => setSrvAdminPass(e.target.value)}
                  placeholder={srv?.hasAdminVault ? '已绑定（留空保持不变，填新口令可更新）' : '输入管理员的个人口令（至少 10 位）'}
                />
                <button type="button" className="btn small ghost" onClick={() => setShowSrvAdminPass((v) => !v)}>
                  {showSrvAdminPass ? '隐藏' : '显示'}
                </button>
              </div>
            </Field>
          </div>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <AsyncButton
              className="primary"
              disabled={srvPass.trim().length < 10}
              onClick={async () => {
                try {
                  const res = await api.shared.enableServer({
                    groupName: srvGroupName.trim() || undefined,
                    passphrase: srvPass,
                    displayName: srvDisplayName.trim() || undefined,
                    defaultUsername: srvDefaultUser.trim() || undefined,
                    shareDesktop: srvShareDesktop,
                    adminPassphrase: srvAdminPass.trim() || undefined
                  })
                  setSrvPass('')
                  setSrvAdminPass('')
                  toast(res.message, 'ok')
                  await onReload()
                } catch (e) {
                  toast(errMsg(e), 'error')
                  throw e
                }
              }}
            >
              <Icon name="server" /> {srv ? '更新公用服务器配置' : '一键启用公用服务器模式'}
            </AsyncButton>
            {srv && srvAdminPass.trim().length >= 10 && (
              <AsyncButton
                onClick={async () => {
                  const res = await api.shared.setServerAdmin(srvAdminPass.trim())
                  setSrvAdminPass('')
                  toast(res.message, 'ok')
                  await onReload()
                }}
              >
                <Icon name="key" /> 仅更新管理员口令绑定
              </AsyncButton>
            )}
            {srv?.hasAdminVault && (
              <AsyncButton
                className="ghost"
                onClick={async () => {
                  if (!(await confirm('解除这台公用服务器上的管理员零知识锚点绑定？', { okText: '解除' }))) return
                  const res = await api.shared.setServerAdmin(null)
                  toast(res.message, 'ok')
                  await onReload()
                }}
              >
                解除管理员绑定
              </AsyncButton>
            )}
            {srv && (
              <AsyncButton
                className="danger ghost"
                onClick={async () => {
                  if (!(await confirm(`关闭本机的「${srv.groupName}」公用服务器广播与共享网卡？`, { okText: '关闭', danger: true }))) return
                  const res = await api.shared.disableServer()
                  toast(res.message, 'ok')
                  await onReload()
                }}
              >
                关闭公用服务器模式
              </AsyncButton>
            )}
          </div>
          {srv && srv.shareDesktop && !srv.autoPairReady && (
            <div className="notice warn row" style={{ gap: 10, alignItems: 'center' }}>
              <span className="flex1 small">
                本机尚未保存 Sunshine 网页账号：同学首次点「远程桌面」会提示尚未配对。点右侧一键初始化并保存在本机后，所有同共享组成员均可免密自动配对（密码绝不发给成员）。
              </span>
              <AsyncButton
                className="small primary"
                onClick={async () => {
                  const msg = await api.device.setupSunshine({})
                  toast(msg, 'ok')
                  await onReload()
                }}
              >
                开启成员免密配对
              </AsyncButton>
            </div>
          )}
          {srv && (
            <div>
              <BackgroundOptions />
              <div className="muted small">LabRemote 退出后，同学就看不到这台公用机了。建议两项都打开；电脑重启后，要有人登录桌面它才会启动。</div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
