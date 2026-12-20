// 设置 →「本机」：让我的其他设备控制这台电脑
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { OS_LABEL, type LocalDevice, type RouteKind } from '../../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../context'
import { ROUTE_COLOR, ROUTE_ICON } from '../hostStatus'
import { AsyncButton, Field, Icon, Spinner, Tile, useUi } from './ui'

const KIND_LABEL: Partial<Record<RouteKind, string>> = { lan: '校园网', ipv6: '公网 IPv6', tailscale: 'Tailscale', zerotier: 'ZeroTier', custom: '其他网卡' }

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

export function DeviceTab({ goTab }: { goTab: (tab: string) => void }) {
  const { settings } = useApp()
  const { toast, confirm } = useUi()
  const [d, setD] = useState<LocalDevice | null>(null)
  const [loadError, setLoadError] = useState('')
  const [name, setName] = useState('')
  const [sunUser, setSunUser] = useState('')
  const [sunPass, setSunPass] = useState('')
  const [checking, setChecking] = useState(false)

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
  const ready = d.ssh.running && d.ssh.keyAuthorized
  const hasMesh = d.addresses.some((a) => a.kind === 'tailscale' || a.kind === 'zerotier')
  const shareOpts = () => ({ name: name.trim() || undefined, sunshineUser: sunUser.trim() || undefined, sunshinePassword: sunPass || undefined })

  return (
    <div className="device-tab">
      <p className="muted small">
        在每台电脑的 LabRemote 里打开一次，这台电脑就会出现在你其他电脑的主机列表里：远程桌面、终端、传文件都能用，宿舍和实验室可以互相控制。
        它的地址变了会自动更新（开着 LabRemote 时每分钟检查一次）。
      </p>

      {!settings.syncDir && (
        <div className="notice warn row">
          <span className="flex1">还没有设置同步：加入后其他电脑看不到这台电脑。先设置同步目录，或者加入后重新导出配置码给其他电脑。</span>
          <button className="btn small" onClick={() => goTab('sync')}>
            去设置同步
          </button>
        </div>
      )}

      <div className="card">
        <div className="card-title">
          <Tile icon={d.os === 'linux' ? 'server' : 'monitor'} color="indigo" /> 这台电脑
          <span className="muted small">
            {os} · {d.username}@{d.hostname}
          </span>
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
                className="small primary"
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
            {!d.ssh.keyAuthorized && (
              <AsyncButton
                className="small primary"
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
            ok={d.sunshine.running}
            warn
            title="远程桌面（Sunshine）"
            detail={
              d.sunshine.running
                ? d.sunshine.hasAccount
                  ? '正在运行，已保存网页账号：其他电脑可以一键配对'
                  : '正在运行。在下面填上 Sunshine 网页的登录账号，其他电脑就能一键配对'
                : d.sunshine.installed
                  ? '已安装，但没有运行：打开 Sunshine 后再检测'
                  : `没有安装：只用终端和文件的话可以不装。要远程桌面就装上 Sunshine${d.os === 'macos' ? '（macOS 上需要允许屏幕录制和辅助功能）' : ''}`
            }
          >
            {d.sunshine.running ? (
              <AsyncButton className="small" onClick={() => api.device.openSunshineWeb()}>
                管理页
              </AsyncButton>
            ) : (
              !d.sunshine.installed && (
                <AsyncButton className="small" onClick={() => api.device.sunshineDownload()}>
                  下载 Sunshine
                </AsyncButton>
              )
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

      <div className="card">
        <div className="card-title">
          <Tile icon="layers" color={d.shared ? 'green' : 'gray'} /> 我的设备
          {d.shared && <span className="pill ok">其他电脑可以控制这台</span>}
        </div>
        <div className="form-grid device-form">
          <Field label="在其他电脑上显示的名字">
            <input className="input" value={name} placeholder={d.shared ? '不改就留空' : d.hostname} onChange={(e) => setName(e.target.value)} />
          </Field>
          <div />
          {d.sunshine.running && (
            <>
              <Field label="Sunshine 网页用户名" hint="用来让其他电脑一键配对，可以不填">
                <input className="input" value={sunUser} placeholder={d.sunshine.hasAccount ? '已保存，不改就留空' : '例如 admin'} onChange={(e) => setSunUser(e.target.value)} />
              </Field>
              <Field label="Sunshine 网页密码">
                <input
                  className="input"
                  type="password"
                  value={sunPass}
                  placeholder={d.sunshine.hasAccount ? '已保存，不改就留空' : ''}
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
                }}
              >
                不再让其他设备控制
              </AsyncButton>
            </>
          ) : (
            <>
              <AsyncButton
                className="primary"
                disabled={!ready}
                title={ready ? undefined : '先开启 SSH 服务并授权密钥'}
                onClick={async () => {
                  setD(await api.device.share(shareOpts()))
                  setSunPass('')
                  toast(settings.syncDir ? '已加入我的设备，其他电脑同步后就能看到' : '已加入我的设备。没有设置同步：需要重新导出配置码给其他电脑', 'ok')
                }}
              >
                <Icon name="check" /> 让我的其他设备控制这台电脑
              </AsyncButton>
              {!ready && <span className="muted small">先完成上面的 SSH 服务和登录密钥</span>}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
