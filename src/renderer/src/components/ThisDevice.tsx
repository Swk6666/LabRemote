// 设置 →「本机」：一键让其他电脑控制这台；「添加电脑」把其他电脑加进来；用邀请码加入
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { OS_LABEL, type DeviceInvite, type LocalDevice, type MeshSetupProgress, type RouteKind, type SunshineInstallProgress } from '../../../shared/types'
import { api, errMsg, formatBytes, formatTime } from '../api'
import { useApp } from '../context'
import { ROUTE_COLOR, ROUTE_ICON } from '../hostStatus'
import { JoinPanel } from './SyncPanels'
import { AsyncButton, Field, Icon, Spinner, Tile, useUi } from './ui'

const KIND_LABEL: Partial<Record<RouteKind, string>> = { lan: '校园网', ipv6: '公网 IPv6', easytier: 'EasyTier', tailscale: 'Tailscale', zerotier: 'ZeroTier', custom: '其他网卡' }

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

/** 「添加电脑」生成的邀请：邀请码已经复制，配对码只在这里显示 */
function InviteBox({ invite, onClose }: { invite: DeviceInvite; onClose: () => void }) {
  const { toast } = useUi()
  return (
    <div className="invite-box">
      <div>
        <b>邀请码已复制。</b>用微信 / QQ / 邮件发到要加入的电脑上，在那台电脑的 LabRemote 里点「加入我的设备」粘贴，再输入配对码：
      </div>
      <div className="invite-pin mono" aria-label="配对码">
        {invite.pin.slice(0, 4)} {invite.pin.slice(4)}
      </div>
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
  const { settings, config } = useApp()
  const { toast, confirm } = useUi()
  const [d, setD] = useState<LocalDevice | null>(null)
  const [loadError, setLoadError] = useState('')
  const [name, setName] = useState('')
  const [sunUser, setSunUser] = useState('')
  const [sunPass, setSunPass] = useState('')
  const [checking, setChecking] = useState(false)
  const [invite, setInvite] = useState<DeviceInvite | null>(null)
  const [showJoin, setShowJoin] = useState(false)
  const [justEnabled, setJustEnabled] = useState(false)
  const [meshProg, setMeshProg] = useState<MeshSetupProgress | null>(null)
  const [sunProg, setSunProg] = useState<SunshineInstallProgress | null>(null)
  const [showMeshAdv, setShowMeshAdv] = useState(false)
  const [meshPeersText, setMeshPeersText] = useState((config.meshPeers ?? []).join('\n'))

  useEffect(() => {
    setMeshPeersText((config.meshPeers ?? []).join('\n'))
  }, [config.meshPeers])

  useEffect(() => api.device.onMeshProgress((p) => setMeshProg(p)), [])
  useEffect(() => api.device.onSunshineProgress((p) => setSunProg(p)), [])

  const load = useCallback(async () => {
    setChecking(true)
    try {
      const x = await api.device.info()
      setD(x)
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
  }, [load])

  if (!d) {
    return <div className="device-tab">{loadError ? <div className="notice error">{loadError}</div> : <Spinner />}</div>
  }

  const os = OS_LABEL[d.os]
  const isMac = d.os === 'macos'
  const ready = d.ssh.running && d.ssh.keyAuthorized
  const hasMesh = d.addresses.some((a) => a.kind === 'easytier' || a.kind === 'tailscale' || a.kind === 'zerotier')
  const et = d.easytier
  const tunOk = !d.proxyTun?.detected || d.proxyTun.compatible
  const meshReady = !!et?.running && !!et.groupMatched && tunOk
  const meshBusy = !!meshProg && meshProg.phase !== 'done' && meshProg.phase !== 'error'
  const sunBusy = !!sunProg && sunProg.phase !== 'done' && sunProg.phase !== 'error'
  const others = config.hosts.filter((h) => h.deviceId && h.deviceId !== settings.deviceId)
  const shareOpts = () => ({ name: name.trim() || undefined, sunshineUser: sunUser.trim() || undefined, sunshinePassword: sunPass || undefined })

  const runMeshSetup = async (forceReconfigure = true): Promise<void> => {
    const tips: string[] = []
    if (d.proxyTun?.detected && d.proxyTun.canAutoFix && !d.proxyTun.compatible) {
      tips.push('自动备份并配置 Clash Verge TUN 共存（严格保留原有置顶规则）')
    }
    if (!et?.installed) tips.push('自动下载并安装 EasyTier')
    tips.push('按设备组密钥生成加密组网配置，并弹出一次系统管理员密码框启动开机自启服务')
    if (d.sunshine.installed && !d.sunshine.hasAccount && (!d.sunshine.initialized || (sunUser.trim() && sunPass))) {
      tips.push(sunUser.trim() && sunPass ? '用填写的账号写入 Sunshine 并重启服务' : '自动初始化 Sunshine 账号并重启服务（无需打开浏览器网页）')
    } else if (!d.sunshine.installed && d.sunshine.canAutoInstall && d.sunshine.hasDesktop) {
      tips.push('检测到图形桌面且未安装 Sunshine，自动下载安装并初始化远程桌面账号（会再弹一次管理员授权）')
    }
    if (
      !(await confirm(`将在本机执行一键跨网直连配置：\n• ${tips.join('\n• ')}\n\n是否继续？`, {
        okText: '开始配置'
      }))
    )
      return
    setMeshProg({ phase: 'clash', message: '准备开始配置…' })
    try {
      const msg = await api.device.setupMesh({
        forceReconfigure,
        sunshineUser: sunUser.trim() || undefined,
        sunshinePassword: sunPass || undefined
      })
      setSunPass('')
      toast(msg, 'ok')
      await load()
    } catch (e) {
      setMeshProg({ phase: 'error', message: errMsg(e) })
      throw e
    }
  }

  const enable = async (): Promise<void> => {
    const r = await api.device.enableControl(shareOpts())
    setD(r.device)
    setSunPass('')
    toast(r.message, 'ok')
    if (r.device.shared) setJustEnabled(true)
  }

  return (
    <div className="device-tab">
      <p className="muted small">
        在要被控制的电脑上点「让其他电脑控制这台」，再用「添加电脑」把你的其他电脑加进来：它们的列表里就会出现这台，远程桌面、终端、传文件都能用。
        电脑之间经 SSH 直接同步，不需要网盘；这台电脑的地址变了也会自动更新。
      </p>

      <div className="card">
        <div className="card-title">
          <Tile icon={d.os === 'linux' ? 'server' : 'monitor'} color={d.shared ? 'green' : 'gray'} /> 让其他电脑控制这台
          {d.shared && <span className="pill ok">已开启</span>}
          <span className="muted small">
            {os} · {d.username}@{d.hostname}
          </span>
        </div>

        {isMac && !d.shared && (
          <p className="muted small">Mac 一般只用来控制其他电脑，不用开启这项：在要控制的电脑上开启后点「添加电脑」，邀请码在下面「用邀请码加入」里填。</p>
        )}
        {d.shared && !ready && (
          <div className="notice warn row">
            <span className="flex1">其他电脑现在登录不了这台：{!d.ssh.running ? 'SSH 服务没有运行' : '登录密钥没有授权'}。</span>
            <AsyncButton className="small primary" onClick={enable}>
              一键修复
            </AsyncButton>
          </div>
        )}

        <div className="form-grid device-form">
          <Field label="在其他电脑上显示的名字">
            <input className="input" value={name} placeholder={d.shared ? '不改就留空' : d.hostname} onChange={(e) => setName(e.target.value)} />
          </Field>
          <div />
          {(d.sunshine.installed || d.sunshine.running || d.sunshine.hasAccount) && (
            <>
              <Field label="Sunshine 网页用户名" hint="留空且未初始化时会自动生成并写入 Sunshine；填了新账号密码也会直接写入，不用去浏览器网页折腾">
                <input className="input" value={sunUser} placeholder={d.sunshine.hasAccount ? '已保存，不改就留空' : '留空自动生成，或填 admin'} onChange={(e) => setSunUser(e.target.value)} />
              </Field>
              <Field label="Sunshine 网页密码">
                <input
                  className="input"
                  type="password"
                  value={sunPass}
                  placeholder={d.sunshine.hasAccount ? '已保存，不改就留空' : '留空自动生成'}
                  onChange={(e) => setSunPass(e.target.value)}
                />
              </Field>
            </>
          )}
        </div>

        <div className="row">
          {d.shared ? (
            <>
              <AsyncButton
                className="primary"
                onClick={async () => {
                  setD(await api.device.share(shareOpts()))
                  setSunPass('')
                  toast('已更新', 'ok')
                }}
              >
                保存修改
              </AsyncButton>
              <span className="flex1" />
              <AsyncButton
                className="danger ghost"
                onClick={async () => {
                  if (!(await confirm('从「我的设备」里移除这台电脑？其他电脑同步后就看不到它了。SSH 服务和已授权的密钥不会改动。', { okText: '移除', danger: true })))
                    return
                  setD(await api.device.unshare())
                  setJustEnabled(false)
                }}
              >
                不再让其他设备控制
              </AsyncButton>
            </>
          ) : (
            <>
              <AsyncButton className={isMac ? '' : 'primary'} onClick={enable}>
                <Icon name="check" /> 让其他电脑控制这台
              </AsyncButton>
              <span className="muted small">
                {ready
                  ? '已经准备好了，点一下就行'
                  : isMac
                    ? '会打开系统设置：在「共享」里打开「远程登录」后再点一次'
                    : d.ssh.running
                      ? '会给其他电脑授权登录密钥'
                      : '会开启 SSH 服务并授权登录密钥，需要在弹出的窗口里确认管理员权限'}
              </span>
            </>
          )}
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          <Tile icon="layers" color="blue" /> 我的设备
          {others.length > 0 && <span className="muted small">{others.length} 台可以控制的电脑</span>}
          <span className="flex1" />
          {config.inDeviceGroup && (
            <AsyncButton className="small" onClick={async () => toast(await api.sync.peerNow(), 'ok')} title="马上和其他电脑核对一次配置">
              <Icon name="sync" size={14} /> 立即同步
            </AsyncButton>
          )}
        </div>
        {justEnabled && others.length === 0 && (
          <div className="notice row">
            <span className="flex1">下一步：点「添加电脑」，在你的其他电脑上用邀请码加入，它们就能控制这台了。</span>
          </div>
        )}
        {config.inDeviceGroup && settings.peerSyncAt ? (
          <p className="muted small">
            电脑之间自动同步 · {settings.peerSyncMessage} · {formatTime(settings.peerSyncAt)}
          </p>
        ) : null}
        <div className="row">
          <AsyncButton
            className="primary"
            onClick={async () => {
              setShowJoin(false)
              setInvite(await api.device.createInvite())
            }}
          >
            <Icon name="plus" /> 添加电脑
          </AsyncButton>
          <button
            className="btn"
            onClick={() => {
              setInvite(null)
              setShowJoin((v) => !v)
            }}
          >
            用邀请码加入…
          </button>
        </div>
        {invite && <InviteBox invite={invite} onClose={() => setInvite(null)} />}
        {showJoin && (
          <div className="invite-box">
            <JoinPanel onDone={() => setShowJoin(false)} />
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          <Tile icon="mesh" color={meshReady ? 'green' : 'teal'} /> 跨网直连（一键配置）
          {meshReady && <span className="pill ok">已就绪{et?.ip ? ` · ${et.ip}` : ''}</span>}
          {!meshReady && et?.running && <span className="pill ok">EasyTier 在线 · {et.ip}</span>}
          <span className="flex1" />
          <button className="btn small ghost" onClick={() => setShowMeshAdv((v) => !v)}>
            {showMeshAdv ? '收起节点设置' : '引导节点…'}
          </button>
        </div>
        <p className="muted small">
          在仅有 Clash Verge 的电脑上点一下即可完成全部跨网设置（控制端和被控端各点一次）：自动配置 Clash Verge TUN 共存（保留你原有的置顶自定义规则）、下载安装 EasyTier、用「我的设备」密钥加密组网并设为开机自启；带图形桌面的 Ubuntu/Debian 或 Windows 还会自动安装并初始化 Sunshine 远程桌面账号，无需去浏览器配网页。
        </p>
        {!config.inDeviceGroup && (
          <div className="notice">
            如果是新加入的电脑，建议先在上方「用邀请码加入」后再点此按钮，两台电脑会自动加入同一个加密网络；如果从这台电脑开始建组，直接点也可以。
          </div>
        )}
        {et?.running && !et.groupMatched && config.inDeviceGroup && (
          <div className="notice warn">
            本机 EasyTier 已运行（{et.ip}），但当前用的是独立配置；点下面「统一到设备组网络」后，以后新电脑一键配置即可自动和这台互通。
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
        <div className="row">
          <AsyncButton className={meshReady ? '' : 'primary'} disabled={meshBusy} onClick={() => runMeshSetup(true)}>
            <Icon name={meshReady ? 'refresh' : 'play'} size={14} />{' '}
            {meshReady ? '重新应用跨网配置' : et?.running && !et.groupMatched ? '统一到设备组网络' : '一键配置跨网直连'}
          </AsyncButton>
          {et?.running && et.peers?.length ? (
            <span className="muted small">
              已直连：{et.peers.map((p) => `${p.hostname} (${p.cost}${p.latencyMs != null ? ` ${p.latencyMs} ms` : ''})`).join('、')}
            </span>
          ) : (
            <span className="muted small">期间只需在弹出的系统窗口里确认一次管理员密码，无需敲任何命令</span>
          )}
        </div>
        {showMeshAdv && (
          <div className="invite-box">
            <Field
              label="自定义 EasyTier 引导节点（每行一个，留空则使用内置国内公共节点，随配置同步）"
              hint="例如自建云服务器：tcp://你的服务器IP:11010"
            >
              <textarea
                className="input mono"
                rows={3}
                value={meshPeersText}
                placeholder={'tcp://47.97.161.109:11010\ntcp://101.251.179.30:11010'}
                onChange={(e) => setMeshPeersText(e.target.value)}
              />
            </Field>
            <div className="row">
              <AsyncButton
                className="small primary"
                onClick={async () => {
                  const list = meshPeersText
                    .split(/\r?\n/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                  await api.device.setMeshPeers(list)
                  toast(list.length ? `已保存 ${list.length} 个引导节点（点「重新应用跨网配置」生效）` : '已恢复内置国内公共节点', 'ok')
                }}
              >
                保存节点列表
              </AsyncButton>
            </div>
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          <Tile icon="info" color="indigo" /> 检测详情
          <span className="flex1" />
          <AsyncButton className="small" onClick={load} disabled={checking}>
            <Icon name="refresh" size={14} /> 重新检测
          </AsyncButton>
        </div>

        <div className="device-checks">
          <Check
            ok={d.ssh.running}
            title="SSH 服务"
            detail={
              d.ssh.running ? (
                <>
                  正在运行（端口 {d.ssh.port}）{d.ssh.fingerprint && <span className="mono"> · {d.ssh.fingerprint.slice(0, 22)}…</span>}
                </>
              ) : (
                `没有开启：其他电脑的终端、文件、远程桌面配对都要经过它。${d.os === 'windows' ? '会安装 Windows 自带的 OpenSSH 服务，需要管理员权限' : d.os === 'macos' ? '在「系统设置 → 通用 → 共享」里打开「远程登录」' : '会安装并启动 openssh-server，需要输入一次系统密码'}`
              )
            }
          >
            {!d.ssh.running && (
              <AsyncButton
                className="small"
                onClick={async () => {
                  toast(await api.device.enableSsh(), 'ok')
                  await load()
                }}
              >
                {d.os === 'macos' ? '打开共享设置' : '开启 SSH 服务'}
              </AsyncButton>
            )}
          </Check>

          <Check
            ok={d.ssh.keyAuthorized}
            title="登录密钥"
            detail={
              d.ssh.keyAuthorized
                ? `已授权「${d.keyName}」：其他电脑用同步配置里的这把密钥免密登录`
                : d.keyName
                  ? `把同步配置里的密钥「${d.keyName}」加到 ${d.ssh.authorizedKeysPath}${d.ssh.needsAdmin ? '（Windows 管理员账户要写到这里，需要管理员权限）' : ''}`
                  : '还没有密钥：授权时会自动生成一把，并随配置同步到其他电脑'
            }
          >
            {!d.ssh.keyAuthorized && d.ssh.running && (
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
                    ? '正在运行。在上面填好 Sunshine 网页账号点保存，或点右侧「一键重设账号」直接写入'
                    : '正在运行但还没设置网页账号：点右侧「一键初始化账号」自动配好（无需打开浏览器网页）'
              ) : d.sunshine.installed ? (
                '已安装，但没有运行：点右侧「一键初始化账号」会自动写好账号并启动 Sunshine'
              ) : d.sunshine.canAutoInstall ? (
                '没有安装：只用终端和文件的话可以不装。要远程桌面点右侧「一键安装并初始化」，自动下载匹配本机系统的安装包并配好账号'
              ) : (
                `没有安装：只用终端和文件的话可以不装。要远程桌面就装上 Sunshine${d.os === 'macos' ? '（macOS 上需要允许屏幕录制和辅助功能）' : ''}`
              )
            }
          >
            {d.sunshine.installed ? (
              <>
                {(!d.sunshine.running || !d.sunshine.hasAccount || !!(sunUser.trim() && sunPass)) && (
                  <AsyncButton
                    className="small primary"
                    title="停止 Sunshine → 修复权限 → 执行 sunshine --creds 写入账号 → 重启并保存（绕开浏览器欢迎页卡住）"
                    onClick={async () => {
                      const hasInput = !!(sunUser.trim() && sunPass)
                      if (
                        !hasInput &&
                        d.sunshine.initialized &&
                        !(await confirm('本机 Sunshine 已有账号。现在留空将生成新的随机账号并覆盖原 Sunshine 网页密码（不影响 Moonlight 正常使用，且自动保存到 LabRemote）。是否继续？', {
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
                    {sunUser.trim() && sunPass ? '写入所填账号' : d.sunshine.initialized ? '一键重设账号' : '一键初始化账号'}
                  </AsyncButton>
                )}
                {d.sunshine.running && (
                  <AsyncButton className="small" onClick={() => api.device.openSunshineWeb()}>
                    管理页
                  </AsyncButton>
                )}
              </>
            ) : d.sunshine.canAutoInstall ? (
              <>
                <AsyncButton
                  className="small primary"
                  disabled={sunBusy || meshBusy}
                  title="自动下载匹配本机的 Sunshine 安装包（Ubuntu/Debian .deb 或 Windows .msi）→ 管理员授权安装 → 自动初始化网页账号并启用自启服务"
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
              <AsyncButton className="small" onClick={() => api.device.sunshineDownload()}>
                下载 Sunshine
              </AsyncButton>
            )}
          </Check>

          <Check
            ok={d.tailscale?.state === 'running'}
            warn
            title="跨网连接（Tailscale）"
            detail={
              !d.tailscale?.installed ? (
                '还没有安装：想在不同网络（校园网 / 家里 / 手机热点）间互联，在两台电脑上装 Tailscale 并登录同一账号即可'
              ) : d.tailscale.state === 'running' ? (
                <>
                  已在线{d.tailscale.ip && <span className="mono"> · {d.tailscale.ip}</span>}
                  {d.tailscale.tailnet && ` · ${d.tailscale.tailnet}`}（离开同一局域网也能自动切换互联）
                </>
              ) : d.tailscale.state === 'needsLogin' ? (
                `已安装但还没有登录：点右侧登录并选择与其他电脑相同的账号${d.tailscale.hint ? `（${d.tailscale.hint}）` : ''}`
              ) : d.tailscale.state === 'starting' ? (
                `正在连接 Tailscale 控制服务器${d.tailscale.hint ? `（${d.tailscale.hint}）` : ''}${d.os === 'linux' && d.tailscale.localProxyUrl && !d.tailscale.hasProxyConfig ? `；校园网直连超时时可点右侧「为 Tailscale 配代理」` : ''}`
              ) : (
                `已安装但没有启动：开启后离开同一局域网也能自动互联${d.tailscale.hint ? `（${d.tailscale.hint}）` : ''}`
              )
            }
          >
            {!d.tailscale?.installed ? (
              <AsyncButton className="small" onClick={() => api.device.tailscaleDownload()}>
                下载 Tailscale
              </AsyncButton>
            ) : (
              <>
                {d.tailscale.state !== 'running' && (
                  <AsyncButton
                    className="small primary"
                    onClick={async () => {
                      toast(await api.device.startTailscale(), 'ok')
                      await load()
                    }}
                  >
                    {d.tailscale.state === 'needsLogin' ? '登录 Tailscale' : '开启 Tailscale'}
                  </AsyncButton>
                )}
                {d.os === 'linux' && d.tailscale.state !== 'running' && d.tailscale.localProxyUrl && !d.tailscale.hasProxyConfig && (
                  <AsyncButton
                    className="small"
                    title={`把本机代理 ${d.tailscale.localProxyUrl} 写进 tailscaled 服务（解决校园网直连控制服务器超时）`}
                    onClick={async () => {
                      toast(await api.device.configureTailscaleProxy(), 'ok')
                      await load()
                    }}
                  >
                    为 Tailscale 配代理
                  </AsyncButton>
                )}
              </>
            )}
          </Check>

          {d.easytier?.installed && (
            <Check
              ok={d.easytier.running}
              warn
              title="跨网连接（EasyTier）"
              detail={
                d.easytier.running ? (
                  <>
                    已在线{d.easytier.ip && <span className="mono"> · {d.easytier.ip}</span>}
                    {d.easytier.peers?.length
                      ? ` · 已连 ${d.easytier.peers.map((x) => `${x.hostname}(${x.cost}${x.latencyMs != null ? ` ${x.latencyMs}ms` : ''})`).join('、')}`
                      : '（国内 P2P 组网，延迟低）'}
                  </>
                ) : (
                  '已安装但后台服务未运行'
                )
              }
            />
          )}

          {d.proxyTun?.detected && (
            <Check
              ok={d.proxyTun.compatible}
              warn
              title="代理 TUN 兼容"
              detail={
                d.proxyTun.compatible
                  ? d.proxyTun.app === 'clash-verge'
                    ? 'Clash Verge 已配置共存（已排除内网和 Tailscale 网段并放行 UDP 打洞）'
                    : '当前代理 TUN 未拦截内网与 Tailscale 网段'
                  : `${d.proxyTun.issues.join('；')}${d.proxyTun.canAutoFix ? '。一键配置会先备份原文件，并严格保留你原有的置顶自定义规则' : ''}`
              }
            >
              {!d.proxyTun.compatible && (
                <>
                  {d.proxyTun.canAutoFix && (
                    <AsyncButton
                      className="small primary"
                      onClick={async () => {
                        if (
                          !(await confirm(
                            '将自动备份 Clash Verge 原配置文件（*.bak-labremote），添加内网 / Tailscale / 教育网 IPv6 路由排除，并在原有自定义规则之后追加 Tailscale UDP 直连规则，校验通过后自动重启 Clash Verge。是否继续？',
                            { okText: '一键配置' }
                          ))
                        )
                          return
                        toast(await api.device.fixClashVergeTun(), 'ok')
                        await load()
                      }}
                    >
                      一键配置共存
                    </AsyncButton>
                  )}
                  <AsyncButton
                    className="small"
                    onClick={() => api.sys.copy(d.proxyTun!.snippet).then(() => toast('已复制代理 TUN 共存配置片段', 'ok'))}
                  >
                    复制配置
                  </AsyncButton>
                </>
              )}
            </Check>
          )}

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
        {!hasMesh && (
          <div className="route-hint">
            <Icon name="info" size={14} />
            <span>
              宿舍网、无线网常常不让别的电脑主动连进来，所以「在实验室连宿舍」可能连不上。遇到这种情况：两台电脑都装 Tailscale（或 ZeroTier）并登录同一个账号，
              LabRemote 会自动记下它的地址，连不上校园网地址时自动改用它，远程桌面也能用
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
