// 设置 →「本机」：统一的一键全自动配置（被控 / 控制端）+ 添加电脑 / 邀请码加入 + 状态检测清单
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { OS_LABEL, type DeviceInvite, type LocalDevice, type MeshSetupProgress, type RouteKind, type SunshineInstallProgress } from '../../../shared/types'
import { api, errMsg, formatBytes, formatTime } from '../api'
import { useApp } from '../context'
import { ROUTE_COLOR, ROUTE_ICON } from '../hostStatus'
import { JoinPanel } from './SyncPanels'
import { SharedGroupsCard } from './SharedGroupsCard'
import { AsyncButton, Field, Icon, Spinner, Tile, useUi } from './ui'

const KIND_LABEL: Partial<Record<RouteKind, string>> = {
  lan: '校园网',
  ipv6: '公网 IPv6',
  easytier: 'EasyTier',
  tailscale: 'Tailscale',
  zerotier: 'ZeroTier',
  custom: '其他网卡'
}

function Check(props: { ok: boolean; title: string; detail: ReactNode; children?: ReactNode; warn?: boolean }) {
  const state = props.ok ? 'ok' : props.warn ? 'warn' : 'off'
  return (
    <div className={`device-check ${state}`}>
      <span className={`device-check-icon ${state}`}>
        <Icon name={props.ok ? 'check' : 'alert'} size={14} />
      </span>
      <div className="device-check-main">
        <div className="device-check-title">{props.title}</div>
        <div className="device-check-detail">{props.detail}</div>
      </div>
      {props.children && <div className="device-check-actions">{props.children}</div>}
    </div>
  )
}

/** 「添加电脑」生成的邀请：邀请码已经复制，配对码只在这里显示；若本机跨网网络未统一则顺手提示 */
function InviteBox({
  invite,
  meshNeedsAttention,
  meshBusy,
  onUnifyMesh,
  onClose
}: {
  invite: DeviceInvite
  meshNeedsAttention: boolean
  meshBusy: boolean
  onUnifyMesh: () => Promise<void>
  onClose: () => void
}) {
  const { toast } = useUi()
  return (
    <div className="invite-box">
      <div>
        <b>邀请码已复制。</b>发到新电脑后，在 LabRemote 里点「加入我的设备」粘贴并输入下面 8 位配对码，勾选「加入并一键配置」即可全自动接入：
      </div>
      <div className="invite-pin mono" aria-label="配对码">
        {invite.pin.slice(0, 4)} {invite.pin.slice(4)}
      </div>
      {meshNeedsAttention && (
        <div className="notice warn row">
          <span className="flex1">提醒：本机跨网直连尚未统一到当前设备组网络，新电脑一键接入后可能和这台不在同一个网络里。</span>
          <AsyncButton className="small primary" disabled={meshBusy} onClick={onUnifyMesh}>
            一键统一本机跨网
          </AsyncButton>
        </div>
      )}
      <div className="muted small">配对码只在这里显示，不要和邀请码一起发：邀请码里有登录密钥，两样都拿到才能解开。</div>
      <div className="row">
        <AsyncButton className="small" onClick={() => api.sys.copy(invite.code).then(() => toast('已复制邀请码', 'ok'))}>
          <Icon name="copy" size={14} /> 再复制一次邀请码
        </AsyncButton>
        <button className="btn small ghost" onClick={onClose}>
          完成
        </button>
      </div>
    </div>
  )
}

export function DeviceTab(_props: { goTab?: (tab: string) => void }) {
  const { settings, config, refreshProbes } = useApp()
  const { toast, confirm } = useUi()
  const [d, setD] = useState<LocalDevice | null>(null)
  const [loadError, setLoadError] = useState('')
  const [setupMode, setSetupMode] = useState<'host' | 'client' | null>(null)
  const [name, setName] = useState('')
  const [sunUser, setSunUser] = useState('')
  const [sunPass, setSunPass] = useState('')
  const [checking, setChecking] = useState(false)
  const [invite, setInvite] = useState<DeviceInvite | null>(null)
  const [showJoin, setShowJoin] = useState(false)
  const [showPassBox, setShowPassBox] = useState(false)
  const [pass1, setPass1] = useState('')
  const [pass2, setPass2] = useState('')
  const [showPassText, setShowPassText] = useState(false)
  const [showMore, setShowMore] = useState(false)
  const [meshProg, setMeshProg] = useState<MeshSetupProgress | null>(null)
  const [sunProg, setSunProg] = useState<SunshineInstallProgress | null>(null)
  const [meshPeersText, setMeshPeersText] = useState((config.meshPeers ?? []).join('\n'))

  useEffect(() => {
    setMeshPeersText((config.meshPeers ?? []).join('\n'))
  }, [config.meshPeers])

  const load = useCallback(async () => {
    setChecking(true)
    try {
      const x = await api.device.info()
      setD(x)
      setSetupMode((prev) => prev ?? (x.shared ? 'host' : x.os === 'macos' ? 'client' : 'host'))
      setLoadError('')
      return x
    } catch (e) {
      setLoadError(errMsg(e))
      return null
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    void load()
    // 若刚从欢迎页「加入并一键配置」跳转过来，立刻恢复正在进行的进度条
    void api.device.setupProgress().then((p) => {
      if (p && p.phase !== 'done' && p.phase !== 'error') setMeshProg(p)
    })
  }, [load])

  useEffect(() => {
    return api.device.onMeshProgress((p) => {
      setMeshProg(p)
      if (p.phase === 'done') {
        void load()
        refreshProbes(true)
      }
    })
  }, [load, refreshProbes])

  useEffect(() => api.device.onSunshineProgress((p) => setSunProg(p)), [])

  if (!d) {
    return <div className="device-tab">{loadError ? <div className="notice error">{loadError}</div> : <Spinner />}</div>
  }

  const os = OS_LABEL[d.os]
  const isMac = d.os === 'macos'
  const mode = setupMode ?? (d.shared ? 'host' : isMac ? 'client' : 'host')
  const sshReady = d.ssh.running && d.ssh.keyAuthorized
  const hasMesh = d.addresses.some((a) => a.kind === 'easytier' || a.kind === 'tailscale' || a.kind === 'zerotier')
  const et = d.easytier
  const tunOk = !d.proxyTun?.detected || d.proxyTun.compatible
  const meshReady = !!et?.running && !!et.groupMatched && tunOk
  const sunReady = !d.sunshine.hasDesktop || !d.sunshine.canAutoInstall || (d.sunshine.running && d.sunshine.hasAccount)
  const allReady = mode === 'host' ? meshReady && d.shared && sshReady && sunReady : meshReady
  const meshBusy = !!meshProg && meshProg.phase !== 'done' && meshProg.phase !== 'error'
  const sunBusy = !!sunProg && sunProg.phase !== 'done' && sunProg.phase !== 'error'
  const others = config.hosts.filter((h) => h.deviceId && h.deviceId !== settings.deviceId)

  const runOneClickSetup = async (targetMode: 'host' | 'client' = mode, skipConfirm = false): Promise<void> => {
    if (!skipConfirm) {
      const tips: string[] = []
      if (d.proxyTun?.detected && d.proxyTun.canAutoFix && !d.proxyTun.compatible) {
        tips.push('自动备份并配置 Clash Verge TUN 共存（严格保留原有置顶规则）')
      }
      if (!et?.installed) tips.push('自动下载安装 EasyTier，并按设备组密钥加密组网')
      else if (!et.running || !et.groupMatched) tips.push('将本机 EasyTier 统一到当前设备组加密网络并设为开机自启')
      if (targetMode === 'host') {
        if (!d.ssh.running) tips.push(isMac ? '打开 macOS 共享设置以便开启「远程登录」' : '自动安装并开启 SSH（及 tmux）并授权登录密钥')
        else if (!d.ssh.keyAuthorized) tips.push('自动授权设备组登录密钥')
        if (!d.sunshine.installed && d.sunshine.canAutoInstall && d.sunshine.hasDesktop) {
          tips.push('自动下载并安装 Sunshine，初始化远程桌面网页账号并启用自启')
        } else if (d.sunshine.installed && (!d.sunshine.hasAccount || !d.sunshine.running || (sunUser.trim() && sunPass))) {
          tips.push(sunUser.trim() && sunPass ? '用所填账号写入 Sunshine 并重启服务' : '自动初始化 Sunshine 账号并启动自启服务')
        }
        if (!d.shared) tips.push('把这台电脑加入「我的设备」，并经 EasyTier 加密直连同步给其他电脑')
      } else {
        tips.push('开启 EasyTier 内网直连加密同步，自动接收其他电脑上线通知')
      }
      if (!tips.length) tips.push('重新校验并应用跨网直连与设备组同步配置')
      if (
        !(await confirm(
          `将在本机执行一键全自动配置（${targetMode === 'host' ? '被控电脑' : '仅控制端'}）：\n• ${tips.join('\n• ')}\n\n所有需要管理员权限的步骤已合并，期间最多只需输入 1 次系统密码。是否继续？`,
          { okText: '开始一键配置' }
        ))
      )
        return
    }
    setMeshProg({ phase: 'clash', message: '准备开始一键配置…' })
    try {
      const res = await api.device.setupAll({
        mode: targetMode,
        name: name.trim() || undefined,
        sunshineUser: sunUser.trim() || undefined,
        sunshinePassword: sunPass || undefined
      })
      setD(res.device)
      setSunPass('')
      toast(res.message, 'ok')
      refreshProbes(true)
    } catch (e) {
      setMeshProg({ phase: 'error', message: errMsg(e) })
      throw e
    }
  }

  return (
    <div className="device-tab">
      <div className="card">
        <div className="card-title">
          <Tile icon={allReady ? 'check' : 'mesh'} color={allReady ? 'green' : 'blue'} /> 一键配置本机
          {allReady && <span className="pill ok">全部就绪</span>}
          {config.passphraseEnabled && <span className="pill ok">口令已启用</span>}
          {d.shared && <span className="pill ok">已开启被控</span>}
          {et?.running && et.ip && (
            <span className={`pill ${et.groupMatched ? 'ok' : ''}`}>
              跨网 · {et.ip}
              {!et.groupMatched ? '（旧网络）' : ''}
            </span>
          )}
          <span className="flex1" />
          <span className="muted small">
            {os} · {d.username}@{d.hostname}
          </span>
        </div>

        <p className="muted small">
          点下面一个按钮就能完成全部配置（Clash TUN 共存、EasyTier 加密组网、SSH / Sunshine 安装与初始化、设备组直连同步），多个系统步骤已合并为最多 1 次密码弹窗。
        </p>

        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`btn small ${mode === 'host' ? 'primary' : ''}`}
            disabled={meshBusy}
            onClick={() => setSetupMode('host')}
          >
            <Icon name="server" size={13} /> 被控电脑（允许其他电脑控制）
          </button>
          <button
            type="button"
            className={`btn small ${mode === 'client' ? 'primary' : ''}`}
            disabled={meshBusy}
            onClick={() => setSetupMode('client')}
          >
            <Icon name="monitor" size={13} /> 仅控制端（只用来连其他电脑）
          </button>
          <span className="flex1" />
          <button type="button" className="btn small ghost" onClick={() => setShowMore((v) => !v)}>
            {showMore ? '收起更多选项' : '更多选项…'}
          </button>
        </div>

        {!config.inDeviceGroup && (
          <div className="notice">
            如果是新电脑，先点下方「用邀请码加入」粘贴另一台电脑的邀请码，可直接「加入并一键配置」；如果这是第一台电脑，直接点「一键配好这台电脑」即可。
          </div>
        )}

        {et?.running && !et.groupMatched && config.inDeviceGroup && (
          <div className="notice warn">
            本机 EasyTier（{et.ip}）目前连着旧的独立网络，点下面按钮即可一键统一到设备组网络，之后所有新电脑都能直接和这台互通。
          </div>
        )}

        {d.shared && !sshReady && (
          <div className="notice warn">
            其他电脑现在 SSH 登录不了这台（{!d.ssh.running ? 'SSH 服务未运行' : '登录密钥未授权'}），点下方「一键配好这台电脑」可自动修复。
          </div>
        )}

        {meshProg && (
          <div className={`notice ${meshProg.phase === 'error' ? 'error' : ''}`}>
            {meshProg.message}
            {(meshProg.phase === 'download' || meshProg.phase === 'sunshine') && meshProg.received ? (
              <span className="mono">
                {' '}
                ({formatBytes(meshProg.received)}
                {meshProg.total ? ` / ${formatBytes(meshProg.total)}` : ''})
              </span>
            ) : null}
          </div>
        )}

        <div className="row" style={{ flexWrap: 'wrap' }}>
          <AsyncButton className={allReady ? '' : 'primary'} disabled={meshBusy || sunBusy} onClick={() => runOneClickSetup(mode)}>
            <Icon name={allReady ? 'refresh' : 'play'} size={14} />{' '}
            {allReady
              ? '重新应用一键配置'
              : et?.running && !et.groupMatched
                ? '统一网络并配好这台电脑'
                : mode === 'host'
                  ? '一键配好这台电脑（被控）'
                  : '一键配好跨网直连（控制端）'}
          </AsyncButton>
          <button
            type="button"
            className="btn"
            disabled={meshBusy}
            onClick={() => {
              setInvite(null)
              setShowJoin(false)
              setShowPassBox((v) => !v)
            }}
          >
            <Icon name="key" size={14} /> {config.passphraseEnabled ? '更换设备组口令' : '设置设备组口令'}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setInvite(null)
              setShowPassBox(false)
              setShowJoin((v) => !v)
            }}
          >
            口令 / 邀请码加入…
          </button>
          <AsyncButton
            className="ghost"
            onClick={async () => {
              setShowJoin(false)
              setShowPassBox(false)
              setInvite(await api.device.createInvite())
            }}
          >
            <Icon name="plus" size={14} /> 生成邀请码
          </AsyncButton>
          {config.inDeviceGroup && (
            <AsyncButton className="ghost" onClick={async () => { toast(await api.sync.peerNow(), 'ok'); refreshProbes(true) }} title="立即经 EasyTier 与 SSH 同步设备列表">
              <Icon name="sync" size={14} /> 立即同步
            </AsyncButton>
          )}
          {et?.running && (
            <AsyncButton
              className="ghost"
              onClick={async () => {
                const res = await api.device.optimizeRelays({ forceCycle: false, syncRemote: true })
                toast(res.message, res.ok ? 'ok' : 'error')
                await load()
                refreshProbes(true)
              }}
              title="免密码自动测速并热切换到低延迟、0 丢包的国内优质中继节点"
            >
              <Icon name="refresh" size={14} /> 优化中继
            </AsyncButton>
          )}
        </div>

        <p className="muted small" style={{ marginTop: 4 }}>
          {others.length > 0 ? `已加入 ${others.length} 台其他电脑` : '还没有其他电脑加入'}
          {et?.running && et.peers?.length
            ? ` · 跨网直连：${et.peers.map((p) => `${p.hostname} (${p.cost}${p.latencyMs != null ? ` ${p.latencyMs}ms` : ''})`).join('、')}`
            : ''}
          {config.inDeviceGroup && settings.peerSyncAt ? ` · ${settings.peerSyncMessage}（${formatTime(settings.peerSyncAt)}）` : ''}
        </p>

        {invite && (
          <InviteBox
            invite={invite}
            meshNeedsAttention={!meshReady}
            meshBusy={meshBusy}
            onUnifyMesh={() => runOneClickSetup(d.shared ? 'host' : mode, true)}
            onClose={() => setInvite(null)}
          />
        )}

        {showPassBox && (
          <div className="invite-box">
            <div className="form-grid device-form">
              <Field
                label="个人设备组口令（至少 10 位，建议 12 位以上字母 + 数字）"
                wide
                hint="不保存明文口令（用 scrypt 强派生为设备组密钥）。设置后，以后新电脑打开 LabRemote 直接手打这句口令就能免微信一键接入"
              >
                <div className="row">
                  <input
                    className="input flex1 mono"
                    type={showPassText ? 'text' : 'password'}
                    value={pass1}
                    placeholder="例如 MyLab2026xxxx"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setPass1(e.target.value)}
                  />
                  <button type="button" className="btn small ghost" onClick={() => setShowPassText((v) => !v)}>
                    {showPassText ? '隐藏' : '显示'}
                  </button>
                </div>
              </Field>
              <Field label="再输入一次确认" wide>
                <input
                  className="input mono"
                  type={showPassText ? 'text' : 'password'}
                  value={pass2}
                  placeholder="再次输入上面的口令"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setPass2(e.target.value)}
                />
              </Field>
            </div>
            <div className="row">
              <AsyncButton
                className="small primary"
                disabled={meshBusy || pass1.trim().length < 10 || pass1.trim() !== pass2.trim()}
                onClick={async () => {
                  if (pass1.trim() !== pass2.trim()) throw new Error('两次输入的口令不一致')
                  if (
                    config.inDeviceGroup &&
                    !(await confirm(
                      '启用/更换设备组口令会把本机 EasyTier 切换到新口令派生的加密网络（期间输入 1 次系统密码）。其他已有老电脑也输入一次同一口令即可切过来，之后所有新电脑都能直接凭口令免微信接入。是否继续？',
                      { okText: '确认启用' }
                    ))
                  )
                    return
                  const pw = pass1.trim()
                  setPass1('')
                  setPass2('')
                  setShowPassBox(false)
                  setMeshProg({ phase: 'config', message: '正在派生口令密钥并切换加密组网…' })
                  try {
                    const res = await api.device.setPassphrase({ passphrase: pw, mode: d.shared ? 'host' : mode })
                    setD(res.device)
                    toast(res.message, 'ok')
                    refreshProbes(true)
                  } catch (e) {
                    setMeshProg({ phase: 'error', message: errMsg(e) })
                    throw e
                  }
                }}
              >
                <Icon name="check" size={14} /> 启用口令并自动切换组网
              </AsyncButton>
              <button type="button" className="btn small ghost" onClick={() => setShowPassBox(false)}>
                取消
              </button>
            </div>
          </div>
        )}

        {showJoin && (
          <div className="invite-box">
            <JoinPanel onDone={() => setShowJoin(false)} />
          </div>
        )}

        {showMore && (
          <div className="invite-box">
            <div className="form-grid device-form">
              <Field label="在其他电脑上显示的名字">
                <input className="input" value={name} placeholder={d.shared ? '不改就留空' : d.hostname} onChange={(e) => setName(e.target.value)} />
              </Field>
              <div />
              <Field label="Sunshine 网页用户名（可选）" hint="留空会自动生成随机账号并写入 Sunshine；想指定固定账号再填">
                <input
                  className="input"
                  value={sunUser}
                  placeholder={d.sunshine.hasAccount ? '已保存，不改就留空' : '留空自动生成'}
                  onChange={(e) => setSunUser(e.target.value)}
                />
              </Field>
              <Field label="Sunshine 网页密码（可选）">
                <input
                  className="input"
                  type="password"
                  value={sunPass}
                  placeholder={d.sunshine.hasAccount ? '已保存，不改就留空' : '留空自动生成'}
                  onChange={(e) => setSunPass(e.target.value)}
                />
              </Field>
              <Field label="自定义 EasyTier 引导节点（每行一个，留空用内置国内节点）" wide hint="例如自建云服务器：tcp://你的服务器IP:11010">
                <textarea
                  className="input mono"
                  rows={2}
                  value={meshPeersText}
                  placeholder={'tcp://47.97.161.109:11010\ntcp://101.251.179.30:11010'}
                  onChange={(e) => setMeshPeersText(e.target.value)}
                />
              </Field>
            </div>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              {d.shared && (
                <AsyncButton
                  className="small primary"
                  onClick={async () => {
                    setD(await api.device.share({ name: name.trim() || undefined, sunshineUser: sunUser.trim() || undefined, sunshinePassword: sunPass || undefined }))
                    setSunPass('')
                    toast('已保存名称与 Sunshine 设置', 'ok')
                  }}
                >
                  仅保存名称 / Sunshine
                </AsyncButton>
              )}
              <AsyncButton
                className="small"
                onClick={async () => {
                  const list = meshPeersText
                    .split(/\r?\n/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                  await api.device.setMeshPeers(list)
                  toast(list.length ? `已保存 ${list.length} 个引导节点（重新应用一键配置后生效）` : '已恢复内置国内公共节点', 'ok')
                }}
              >
                保存引导节点
              </AsyncButton>
              <span className="flex1" />
              {d.shared && (
                <AsyncButton
                  className="small danger ghost"
                  onClick={async () => {
                    if (!(await confirm('从「我的设备」里移除这台电脑？其他电脑同步后就看不到它了。SSH 和 EasyTier 服务不会删除。', { okText: '移除', danger: true })))
                      return
                    setD(await api.device.unshare())
                  }}
                >
                  不再让其他设备控制
                </AsyncButton>
              )}
            </div>
          </div>
        )}
      </div>

      <SharedGroupsCard device={d} onReload={load} />

      <div className="card">
        <div className="card-title">
          <Tile icon="info" color="indigo" /> 本机状态与单项修复
          <span className="flex1" />
          <AsyncButton className="small" onClick={load} disabled={checking}>
            <Icon name="refresh" size={14} /> 重新检测
          </AsyncButton>
        </div>

        <div className="device-checks">
          <Check
            ok={!!et?.running && (!!et.groupMatched || !!et.sharedMeshes?.some((m) => m.running))}
            warn={!et?.running}
            title="跨网直连（EasyTier）"
            detail={
              et?.running ? (
                <>
                  已在线{et.ip && <span className="mono"> · 个人网 {et.ip}</span>}
                  {et.sharedMeshes?.map((m) => (
                    <span key={m.groupId} className="mono">
                      {' '}
                      · 共享网({m.groupId.slice(0, 6)}) {m.ip ?? '连接中'}
                    </span>
                  ))}
                  {et.ip && !et.groupMatched && config.inDeviceGroup ? '（旧独立网络，建议点上方按钮统一到设备组）' : ''}
                  {et.peers?.length
                    ? ` · 已连 ${et.peers.map((x) => `${x.hostname}(${x.cost}${x.latencyMs != null ? ` ${x.latencyMs}ms` : ''})`).join('、')}`
                    : ' · 国内 P2P 加密直连'}
                </>
              ) : et?.installed ? (
                '已安装但后台服务未运行：点上方一键配置即可启动'
              ) : (
                '未安装：点上方一键配置会自动下载并组成加密跨网直连'
              )
            }
          />

          {d.proxyTun?.detected && (
            <Check
              ok={d.proxyTun.compatible}
              warn
              title="代理 TUN 兼容"
              detail={
                d.proxyTun.compatible
                  ? d.proxyTun.app === 'clash-verge'
                    ? 'Clash Verge 已配置共存（已排除内网与跨网段，保留原有置顶规则）'
                    : '当前代理 TUN 未拦截内网与跨网段'
                  : `${d.proxyTun.issues.join('；')}${d.proxyTun.canAutoFix ? '。一键配置会自动备份原文件并安全修复' : ''}`
              }
            >
              {!d.proxyTun.compatible && (
                <>
                  {d.proxyTun.canAutoFix && (
                    <AsyncButton
                      className="small"
                      onClick={async () => {
                        if (
                          !(await confirm(
                            '将自动备份 Clash Verge 原配置文件（*.bak-labremote），添加内网 / 跨网路由排除并保留你原有的置顶自定义规则，校验通过后自动重启 Clash Verge。是否继续？',
                            { okText: '一键修复' }
                          ))
                        )
                          return
                        toast(await api.device.fixClashVergeTun(), 'ok')
                        await load()
                      }}
                    >
                      修复共存
                    </AsyncButton>
                  )}
                  <AsyncButton
                    className="small ghost"
                    onClick={() => api.sys.copy(d.proxyTun!.snippet).then(() => toast('已复制代理 TUN 共存配置片段', 'ok'))}
                  >
                    复制配置
                  </AsyncButton>
                </>
              )}
            </Check>
          )}

          <Check
            ok={d.ssh.running}
            warn={mode === 'client'}
            title="SSH 服务"
            detail={
              d.ssh.running ? (
                <>
                  正在运行（端口 {d.ssh.port}）{d.ssh.fingerprint && <span className="mono"> · {d.ssh.fingerprint.slice(0, 22)}…</span>}
                </>
              ) : mode === 'client' ? (
                '未开启（作为控制端不需要开启）'
              ) : (
                `没有开启：点上方「一键配好这台电脑」会自动开启。${isMac ? '（macOS 需在系统设置 → 共享里手动打开「远程登录」）' : ''}`
              )
            }
          >
            {!d.ssh.running && mode === 'host' && (
              <AsyncButton
                className="small"
                onClick={async () => {
                  toast(await api.device.enableSsh(), 'ok')
                  await load()
                }}
              >
                {isMac ? '打开共享设置' : '单独开启 SSH'}
              </AsyncButton>
            )}
          </Check>

          <Check
            ok={d.ssh.keyAuthorized}
            warn={mode === 'client'}
            title="登录密钥"
            detail={
              d.ssh.keyAuthorized
                ? `已授权「${d.keyName}」：其他电脑免密登录`
                : mode === 'client'
                  ? '未授权（作为控制端不需要授权）'
                  : '尚未授权：一键配置时会自动写入本机 authorized_keys'
            }
          >
            {!d.ssh.keyAuthorized && d.ssh.running && mode === 'host' && (
              <AsyncButton
                className="small"
                onClick={async () => {
                  setD(await api.device.authorizeKey())
                  toast('已授权密钥', 'ok')
                }}
              >
                授权密钥
              </AsyncButton>
            )}
          </Check>

          <Check
            ok={d.sunshine.running && d.sunshine.hasAccount}
            warn
            title="远程桌面（Sunshine）"
            detail={
              sunBusy && sunProg ? (
                <>
                  {sunProg.message}
                  {sunProg.phase === 'download' && sunProg.received ? (
                    <span className="mono">
                      {' '}
                      ({formatBytes(sunProg.received)}
                      {sunProg.total ? ` / ${formatBytes(sunProg.total)}` : ''})
                    </span>
                  ) : null}
                </>
              ) : d.sunshine.running ? (
                d.sunshine.hasAccount
                  ? '正在运行，已保存网页账号：其他电脑可以一键配对'
                  : d.sunshine.initialized
                    ? '正在运行：可点右侧「重设账号」同步给 LabRemote，或在「更多选项」填入原密码'
                    : '正在运行但未初始化账号：点右侧「初始化账号」自动配好（绕开浏览器欢迎页）'
              ) : d.sunshine.installed ? (
                '已安装但未运行：点右侧自动初始化并启动 Sunshine'
              ) : mode === 'client' ? (
                '未安装（作为控制端无需安装，已检测 Moonlight 客户端）'
              ) : d.sunshine.canAutoInstall ? (
                '未安装：点上方一键配置会自动安装并初始化，也可点右侧单独安装'
              ) : (
                `未安装：只用终端和文件可不装${isMac ? '（macOS 若作被控需手动允许屏幕录制和辅助功能）' : ''}`
              )
            }
          >
            {d.sunshine.installed ? (
              <>
                {(!d.sunshine.running || !d.sunshine.hasAccount || !!(sunUser.trim() && sunPass)) && (
                  <AsyncButton
                    className="small"
                    disabled={sunBusy || meshBusy}
                    title="停止 Sunshine → 修复权限 → 执行 sunshine --creds 写入账号 → 重启并保存（绕开浏览器欢迎页卡住）"
                    onClick={async () => {
                      const hasInput = !!(sunUser.trim() && sunPass)
                      if (
                        !hasInput &&
                        d.sunshine.initialized &&
                        !(await confirm('本机 Sunshine 已有账号。留空将生成新随机账号覆盖原 Sunshine 网页密码并保存到 LabRemote，是否继续？', {
                          okText: '生成并重设'
                        }))
                      )
                        return
                      const msg = await api.device.setupSunshine(hasInput ? { username: sunUser.trim(), password: sunPass } : {})
                      setSunPass('')
                      toast(msg, 'ok')
                      await load()
                    }}
                  >
                    {sunUser.trim() && sunPass ? '写入所填账号' : d.sunshine.initialized ? '重设账号' : '初始化账号'}
                  </AsyncButton>
                )}
                {d.sunshine.running && (
                  <AsyncButton className="small ghost" onClick={() => api.device.openSunshineWeb()}>
                    管理页
                  </AsyncButton>
                )}
              </>
            ) : d.sunshine.canAutoInstall ? (
              <>
                <AsyncButton
                  className="small"
                  disabled={sunBusy || meshBusy}
                  onClick={async () => {
                    const hasInput = !!(sunUser.trim() && sunPass)
                    if (
                      !(await confirm(
                        `将在本机自动下载并安装 Sunshine，完成后自动${hasInput ? `写入所填账号（${sunUser.trim()}）` : '生成随机网页账号'}并启动自启服务。\n\n安装过程会弹出一次系统管理员授权窗口，是否继续？`,
                        { okText: '一键安装' }
                      ))
                    )
                      return
                    setSunProg({ phase: 'download', message: '准备下载 Sunshine…' })
                    try {
                      const msg = await api.device.installSunshine(hasInput ? { username: sunUser.trim(), password: sunPass } : {})
                      setSunPass('')
                      toast(msg, 'ok')
                      await load()
                    } catch (e) {
                      setSunProg({ phase: 'error', message: errMsg(e) })
                      throw e
                    }
                  }}
                >
                  一键安装并初始化
                </AsyncButton>
                <AsyncButton className="small ghost" onClick={() => api.device.sunshineDownload()}>
                  手动下载
                </AsyncButton>
              </>
            ) : (
              <AsyncButton className="small ghost" onClick={() => api.device.sunshineDownload()}>
                下载 Sunshine
              </AsyncButton>
            )}
          </Check>

          <Check
            ok={d.tailscale?.state === 'running'}
            warn
            title="备用跨网（Tailscale）"
            detail={
              !d.tailscale?.installed ? (
                '未安装（可选备选线路；有 EasyTier 跨网直连时无需单独装）'
              ) : d.tailscale.state === 'running' ? (
                <>
                  已在线{d.tailscale.ip && <span className="mono"> · {d.tailscale.ip}</span>}
                  {d.tailscale.tailnet && ` · ${d.tailscale.tailnet}`}（作为 EasyTier 之外的自动备选线路）
                </>
              ) : d.tailscale.state === 'needsLogin' ? (
                `已安装但未登录${d.tailscale.hint ? `（${d.tailscale.hint}）` : ''}`
              ) : d.tailscale.state === 'starting' ? (
                `正在连接控制服务器${d.tailscale.hint ? `（${d.tailscale.hint}）` : ''}`
              ) : (
                `已安装但未启动${d.tailscale.hint ? `（${d.tailscale.hint}）` : ''}`
              )
            }
          >
            {!d.tailscale?.installed ? (
              <AsyncButton className="small ghost" onClick={() => api.device.tailscaleDownload()}>
                下载
              </AsyncButton>
            ) : (
              <>
                {d.tailscale.state !== 'running' && (
                  <AsyncButton
                    className="small"
                    onClick={async () => {
                      toast(await api.device.startTailscale(), 'ok')
                      await load()
                    }}
                  >
                    {d.tailscale.state === 'needsLogin' ? '登录' : '开启'}
                  </AsyncButton>
                )}
                {d.os === 'linux' && d.tailscale.state !== 'running' && d.tailscale.localProxyUrl && !d.tailscale.hasProxyConfig && (
                  <AsyncButton
                    className="small ghost"
                    title={`把本机代理 ${d.tailscale.localProxyUrl} 写进 tailscaled 服务`}
                    onClick={async () => {
                      toast(await api.device.configureTailscaleProxy(), 'ok')
                      await load()
                    }}
                  >
                    配代理
                  </AsyncButton>
                )}
              </>
            )}
          </Check>

          <Check
            ok={d.addresses.length > 0}
            warn={!hasMesh}
            title="网络地址"
            detail={
              d.addresses.length ? (
                <span className="device-addrs">
                  {d.addresses.map((a) => (
                    <span key={a.kind + a.address} className="device-addr">
                      <Tile icon={ROUTE_ICON[a.kind]} color={ROUTE_COLOR[a.kind]} size={11} />
                      {KIND_LABEL[a.kind] ?? a.kind} <span className="mono">{a.address}</span>
                    </span>
                  ))}
                </span>
              ) : (
                '这台电脑现在没有联网'
              )
            }
          />
        </div>
      </div>
    </div>
  )
}
