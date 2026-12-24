import { useEffect, useRef, useState } from 'react'
import type { HostConfig, HostRoute } from '../../../shared/types'
import { emptyHost, newId } from '../../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../context'
import { AsyncButton, Field, Icon, isPort, Modal, NumberInput, useGuardedClose, useUi } from './ui'

type Tab = 'basic' | 'auth' | 'desktop' | 'advanced'

/** 用来比较有没有改过：没填和填了又清空算一样 */
const snapshot = (h: HostConfig): string => JSON.stringify(h, (_k, v: unknown) => (v === '' ? undefined : v))

export function HostEditor(props: { host: HostConfig | null; initialTab?: Tab; onClose: () => void }) {
  const { config, selectHost } = useApp()
  const { toast, confirm, prompt } = useUi()
  const isNew = !props.host
  const [draft, setDraft] = useState<HostConfig>(() => (props.host ? structuredClone(props.host) : { ...emptyHost(), keyId: config.keys[0]?.id }))
  /** 已保存的内容；和 draft 不一样就是有未保存的修改 */
  const [saved, setSaved] = useState(draft)
  const requestClose = useGuardedClose(snapshot(draft) !== snapshot(saved), props.onClose)
  /** 不是用户在表单里改的（自动更新、已经直接保存了的），不算未保存的修改 */
  const applySaved = (fn: (h: HostConfig) => HostConfig): void => {
    setDraft(fn)
    setSaved(fn)
  }
  const [tab, setTab] = useState<Tab>(props.initialTab ?? 'basic')

  // 编辑期间「自动查找」改了这台主机的地址：用户没动过地址栏的话跟着更新，避免保存时把旧 IP 写回去
  const liveHost = props.host ? config.hosts.find((h) => h.id === props.host!.id) : undefined
  const seenAddr = useRef(props.host?.host)
  useEffect(() => {
    if (!liveHost || liveHost.host === seenAddr.current) return
    const prev = seenAddr.current
    seenAddr.current = liveHost.host
    applySaved((d) => (d.host === prev ? { ...d, host: liveHost.host, knownIps: liveHost.knownIps } : d))
  }, [liveHost])
  const set = (patch: Partial<HostConfig>): void => setDraft((d) => ({ ...d, ...patch }))
  const setMoon = (patch: Partial<HostConfig['moonlight']>): void => setDraft((d) => ({ ...d, moonlight: { ...d.moonlight, ...patch } }))
  const setSun = (patch: Partial<HostConfig['sunshine']>): void => setDraft((d) => ({ ...d, sunshine: { ...d.sunshine, ...patch } }))
  const others = config.hosts.filter((h) => h.id !== draft.id)
  // 自动记录的线路以最新配置为准（编辑期间可能刚记录过），界面只编辑手动添加的
  const autoRoutes = (liveHost?.routes ?? draft.routes ?? []).filter((r) => r.auto)
  const manualRoutes = (draft.routes ?? []).filter((r) => !r.auto)
  const setManual = (list: HostRoute[]): void => setDraft((d) => ({ ...d, routes: [...(d.routes ?? []).filter((r) => r.auto), ...list] }))
  const patchRoute = (id: string, patch: Partial<HostRoute>): void => setManual(manualRoutes.map((r) => (r.id === id ? { ...r, ...patch } : r)))

  const validate = (): string | null => {
    if (!draft.name.trim()) return '请填写名称'
    if (!draft.host.trim()) return '请填写服务器地址'
    if (!isPort(draft.port)) return 'SSH 端口要在 1 ~ 65535 之间'
    if (!draft.username.trim()) return '请填写用户名'
    const kbps = draft.moonlight.bitrate ?? 0
    if (!(kbps >= 0 && kbps <= 500000)) return '远程桌面的码率要在 0 ~ 500000 之间，0 表示自动'
    if (!isPort(draft.sunshine.webPort)) return 'Sunshine 的 Web 端口要在 1 ~ 65535 之间'
    for (const r of manualRoutes) {
      if (r.port !== undefined && !isPort(r.port)) return `备用线路 ${r.address} 的端口不正确`
    }
    return null
  }

  const save = async (close = true): Promise<HostConfig | null> => {
    const err = validate()
    if (err) {
      toast(err, 'error')
      return null
    }
    const result = await api.config.saveHost({ ...draft, name: draft.name.trim(), host: draft.host.trim(), username: draft.username.trim() })
    const clean = (d: HostConfig): HostConfig => ({
      ...d,
      password: undefined,
      hasPassword: result.hasPassword,
      sunshine: { ...d.sunshine, password: undefined, hasPassword: result.sunshine.hasPassword }
    })
    setDraft(clean)
    setSaved(clean(draft))
    if (close) {
      selectHost(result.id)
      props.onClose()
    }
    return result
  }

  const generateKey = async (): Promise<void> => {
    const name = await prompt('给新密钥起个名字', { defaultValue: 'LabRemote 密钥' })
    if (name === null) return
    const k = await api.keys.generate(name)
    set({ keyId: k.id, auth: 'key' })
    toast('已生成 ed25519 密钥，接下来点击「部署公钥到服务器」', 'ok')
  }

  const importKey = async (): Promise<void> => {
    try {
      const k = await api.keys.importFile()
      if (k) set({ keyId: k.id, auth: 'key' })
    } catch (e) {
      if (/加密|密码/.test(errMsg(e))) {
        const pass = await prompt('该私钥有密码保护，请输入私钥密码（再次选择文件）', { password: true })
        if (pass) {
          const k = await api.keys.importFile(pass)
          if (k) set({ keyId: k.id, auth: 'key' })
        }
      } else throw e
    }
  }

  const deploy = async (): Promise<void> => {
    if (!draft.keyId) throw new Error('请先选择或生成密钥')
    const host = await save(false)
    if (!host) return
    const pw = await prompt(`输入 ${draft.username}@${draft.host} 的登录密码，用于把公钥写入服务器的 ~/.ssh/authorized_keys（密码不会保存）`, {
      password: true,
      title: '部署公钥'
    })
    if (!pw) return
    await api.keys.deploy(host.id, draft.keyId, pw)
    toast('公钥已部署，以后可以免密登录了', 'ok')
  }

  const remove = async (): Promise<void> => {
    if (!(await confirm(`确定删除主机「${draft.name}」？`, { danger: true, okText: '删除' }))) return
    await api.config.deleteHost(draft.id)
    props.onClose()
  }

  const key = config.keys.find((k) => k.id === draft.keyId)

  return (
    <Modal
      title={isNew ? '添加主机' : `编辑主机 · ${props.host?.name}`}
      onClose={requestClose}
      width={680}
      footer={
        <>
          {!isNew && (
            <AsyncButton className="danger ghost" onClick={remove}>
              <Icon name="trash" /> 删除主机
            </AsyncButton>
          )}
          <span className="flex1" />
          <button className="btn" onClick={props.onClose}>
            取消
          </button>
          <AsyncButton className="primary" onClick={() => save(true)}>
            保存
          </AsyncButton>
        </>
      }
    >
      <div className="seg">
        {(
          [
            ['basic', '基本'],
            ['auth', '登录方式'],
            ['desktop', '远程桌面'],
            ['advanced', '高级']
          ] as [Tab, string][]
        ).map(([k, label]) => (
          <button key={k} className={`seg-btn ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'basic' && (
        <div className="form-grid">
          <Field label="名称" wide>
            <input className="input" value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="实验室 Ubuntu" />
          </Field>
          <Field label="地址" hint="校园网 IP 或主机名">
            <input className="input" value={draft.host} onChange={(e) => set({ host: e.target.value })} placeholder="10.x.x.x" />
          </Field>
          <Field label="SSH 端口">
            <NumberInput min={1} max={65535} value={draft.port} onChange={(n) => set({ port: n })} />
          </Field>
          <Field label="用户名">
            <input className="input" value={draft.username} onChange={(e) => set({ username: e.target.value })} placeholder="ubuntu 上的用户名" />
          </Field>
          <Field label="持久终端" wide hint="需要服务器安装 tmux（sudo apt install tmux）；没有安装时自动退回普通终端">
            <label className="check">
              <input type="checkbox" checked={draft.tmux !== false} onChange={(e) => set({ tmux: e.target.checked })} /> 「SSH 终端」默认使用 tmux 持久会话：断网、关闭标签、电脑睡眠后程序继续运行，重连回到原处
            </label>
          </Field>
          <Field label="终端里的网页" wide hint="在终端里运行 Jupyter、TensorBoard 这类程序，出现 http://localhost:端口 时，经 SSH 映射到本机再用浏览器打开">
            <select
              className="input"
              value={draft.webPages ?? 'ask'}
              onChange={(e) => set({ webPages: e.target.value === 'ask' ? undefined : (e.target.value as HostConfig['webPages']) })}
            >
              <option value="ask">提示在本机打开</option>
              <option value="open">直接在本机打开</option>
              <option value="off">不提示</option>
            </select>
          </Field>
          <Field label="Docker 命令" hint="没有 docker 组权限可改为 sudo -n docker；也可以填 podman">
            <input className="input" value={draft.dockerCmd} onChange={(e) => set({ dockerCmd: e.target.value })} />
          </Field>
          <Field label="所属分组" hint="区分个人私有设备与实验室公用机">
            <select
              className="input"
              value={draft.sharedGroupId ?? ''}
              onChange={(e) => {
                const gid = e.target.value || undefined
                set({ sharedGroupId: gid, isSharedHost: gid ? true : draft.isSharedHost })
              }}
            >
              <option value="">我的设备（个人私有）</option>
              {(config.sharedGroups ?? []).map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}（共享组）
                </option>
              ))}
            </select>
          </Field>
          <Field label="公用机安全隔离" wide hint="公用共享主机绝不参与个人设备组的配置与密钥双向同步">
            <label className="check">
              <input
                type="checkbox"
                checked={!!draft.isSharedHost || !!draft.sharedGroupId}
                disabled={!!draft.sharedGroupId}
                onChange={(e) => set({ isSharedHost: e.target.checked || undefined })}
              />{' '}
              标记为公用共享主机（单向接入，不向它写入个人同步信箱）
            </label>
          </Field>
          {(!draft.os || draft.os === 'linux') && (
            <Field label="管理员" wide hint="只显示程序名和占用，不显示完整命令">
              <label className="check">
                <input type="checkbox" checked={!!draft.isAdmin} onChange={(e) => set({ isAdmin: e.target.checked || undefined })} /> 这台机器由我管理：在概览里显示「谁在用」，列出每个人启动的进程和占用
              </label>
            </Field>
          )}
          <Field label="备注" wide>
            <textarea className="input" rows={2} value={draft.notes ?? ''} onChange={(e) => set({ notes: e.target.value })} />
          </Field>
        </div>
      )}

      {tab === 'auth' && (
        <div className="form-grid">
          <Field label="登录方式" wide>
            <div className="radio-row">
              <label>
                <input type="radio" checked={draft.auth === 'key'} onChange={() => set({ auth: 'key' })} /> SSH 密钥（推荐）
              </label>
              <label>
                <input type="radio" checked={draft.auth === 'password'} onChange={() => set({ auth: 'password' })} /> 密码
              </label>
            </div>
          </Field>
          {draft.auth === 'key' ? (
            <>
              <Field label="密钥" wide hint="密钥保存在 LabRemote 的加密配置里，会随配置同步到你的其他电脑，那边无需再生成或部署">
                <div className="row">
                  <select className="input flex1" value={draft.keyId ?? ''} onChange={(e) => set({ keyId: e.target.value || undefined })}>
                    <option value="">（未选择）</option>
                    {config.keys.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.name} · {k.type}
                      </option>
                    ))}
                  </select>
                  <AsyncButton onClick={generateKey}>
                    <Icon name="key" /> 生成新密钥
                  </AsyncButton>
                  <AsyncButton onClick={importKey}>导入私钥…</AsyncButton>
                </div>
              </Field>
              {key && (
                <Field label="公钥" wide>
                  <div className="pubkey">{key.publicKey}</div>
                  <div className="row">
                    <AsyncButton onClick={() => api.sys.copy(key.publicKey).then(() => toast('已复制公钥', 'ok'))}>
                      <Icon name="copy" /> 复制公钥
                    </AsyncButton>
                    <AsyncButton className="primary" onClick={deploy}>
                      <Icon name="upload" /> 部署公钥到服务器
                    </AsyncButton>
                  </div>
                </Field>
              )}
            </>
          ) : (
            <Field label="密码" wide hint="密码会加密保存并随配置同步。更推荐用密钥登录">
              <div className="row">
                <input
                  className="input flex1"
                  type="password"
                  value={draft.password ?? ''}
                  placeholder={draft.hasPassword ? '已保存（留空表示不修改）' : ''}
                  onChange={(e) => set({ password: e.target.value })}
                />
                {draft.hasPassword && (
                  <button className="btn" onClick={() => set({ password: null, hasPassword: false })}>
                    清除
                  </button>
                )}
              </div>
            </Field>
          )}
          <Field label="跳板机（可选）" wide hint="直连和备用线路都连不上时，经一台能访问校园网的机器中转（最后一条线路）；Moonlight 串流不走跳板机">
            <select className="input" value={draft.jumpHostId ?? ''} onChange={(e) => set({ jumpHostId: e.target.value || undefined })}>
              <option value="">不使用</option>
              {others.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
      )}

      {tab === 'desktop' && (
        <div className="form-grid">
          <Field label="Moonlight" wide>
            <label className="check">
              <input type="checkbox" checked={draft.moonlight.enabled} onChange={(e) => setMoon({ enabled: e.target.checked })} /> 这台主机运行了 Sunshine，可以用 Moonlight 远程桌面
            </label>
          </Field>
          {draft.moonlight.enabled && (
            <>
              <Field label="串流地址" hint="留空则使用 SSH 地址">
                <input className="input" value={draft.moonlight.host ?? ''} onChange={(e) => setMoon({ host: e.target.value })} placeholder={draft.host} />
              </Field>
              <Field label="应用" hint="Sunshine 中的应用名，默认 Desktop">
                <input className="input" value={draft.moonlight.app} onChange={(e) => setMoon({ app: e.target.value })} />
              </Field>
              <Field label="分辨率">
                <select className="input" value={draft.moonlight.resolution ?? ''} onChange={(e) => setMoon({ resolution: e.target.value })}>
                  <option value="">跟随 Moonlight 设置</option>
                  <option value="1280x720">1280×720</option>
                  <option value="1920x1080">1920×1080</option>
                  <option value="2560x1440">2560×1440</option>
                  <option value="2560x1600">2560×1600</option>
                  <option value="3840x2160">3840×2160</option>
                </select>
              </Field>
              <Field label="帧率">
                <select className="input" value={draft.moonlight.fps ?? 0} onChange={(e) => setMoon({ fps: Number(e.target.value) })}>
                  <option value={0}>跟随 Moonlight 设置</option>
                  {[30, 60, 90, 120, 144].map((f) => (
                    <option key={f} value={f}>
                      {f} FPS
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="码率 (Kbps)" hint="0 = 自动；校园网有线可以试 30000~80000">
                <NumberInput min={0} max={500000} value={draft.moonlight.bitrate ?? 0} onChange={(n) => setMoon({ bitrate: n })} />
              </Field>
              <Field label="显示模式" hint={api.platform === 'darwin' ? 'Mac 上的全屏是原生全屏，远程桌面的悬浮球能显示在上面' : undefined}>
                <select
                  className="input"
                  value={api.platform === 'darwin' && draft.moonlight.displayMode === 'fullscreen' ? 'borderless' : (draft.moonlight.displayMode ?? '')}
                  onChange={(e) => setMoon({ displayMode: e.target.value as HostConfig['moonlight']['displayMode'] })}
                >
                  <option value="">跟随 Moonlight 设置</option>
                  <option value="windowed">窗口</option>
                  {api.platform === 'darwin' ? (
                    // macOS 的独占全屏会盖住所有窗口（Moonlight 在 Mac 上也不推荐），这里的「全屏」就是原生全屏
                    <option value="borderless">全屏</option>
                  ) : (
                    <>
                      <option value="borderless">无边框</option>
                      <option value="fullscreen">全屏</option>
                    </>
                  )}
                </select>
              </Field>
              <Field label="鼠标" wide>
                <label className="check">
                  <input type="checkbox" checked={!!draft.moonlight.absoluteMouse} onChange={(e) => setMoon({ absoluteMouse: e.target.checked })} />{' '}
                  远程桌面优化的鼠标模式（absolute mouse，办公推荐开启）
                </label>
              </Field>
              <Field label="其他 Moonlight 参数" wide hint="例如 --audio-config stereo --video-codec HEVC">
                <input className="input" value={draft.moonlight.extraArgs ?? ''} onChange={(e) => setMoon({ extraArgs: e.target.value })} />
              </Field>
              <div className="form-sep wide">Sunshine（服务器端）</div>
              <Field label="Sunshine Web 账号" hint="填写后可一键自动配对、读取应用列表；通过 SSH 隧道访问，不需要开放 47990 端口">
                <input className="input" value={draft.sunshine.username ?? ''} onChange={(e) => setSun({ username: e.target.value })} />
              </Field>
              <Field label="Sunshine Web 密码">
                <div className="row">
                  <input
                    className="input flex1"
                    type="password"
                    value={draft.sunshine.password ?? ''}
                    placeholder={draft.sunshine.hasPassword ? '已保存（留空表示不修改）' : ''}
                    onChange={(e) => setSun({ password: e.target.value })}
                  />
                  {draft.sunshine.hasPassword && (
                    <button className="btn" onClick={() => setSun({ password: null, hasPassword: false })}>
                      清除
                    </button>
                  )}
                </div>
              </Field>
              <Field label="Web 端口">
                <NumberInput min={1} max={65535} value={draft.sunshine.webPort} onChange={(n) => setSun({ webPort: n })} />
              </Field>
              <Field label="重启 Sunshine 的命令">
                <input className="input" value={draft.sunshine.restartCmd} onChange={(e) => setSun({ restartCmd: e.target.value })} />
              </Field>
            </>
          )}
        </div>
      )}

      {tab === 'advanced' && (
        <div className="form-grid">
          <Field label="SSH 别名" hint="写入 ~/.ssh/config 后可直接 ssh 别名，VS Code 也会用它">
            <input className="input" value={draft.alias ?? ''} onChange={(e) => set({ alias: e.target.value })} placeholder="lab" />
          </Field>
          <Field label="默认目录" hint="VS Code / 文件管理默认打开">
            <input className="input" value={draft.defaultDir ?? ''} onChange={(e) => set({ defaultDir: e.target.value })} placeholder={`/home/${draft.username || 'user'}`} />
          </Field>
          <div className="form-sep wide">备用线路（校外连接）</div>
          <Field
            label="自动记录"
            wide
            hint="主地址连不上时按 IPv6 → Tailscale → ZeroTier → 手动添加 → 跳板机 的顺序自动切换。每条线路都会先核对主机指纹，不会连错机器"
          >
            <label className="check">
              <input type="checkbox" checked={draft.autoRoutes !== false} onChange={(e) => set({ autoRoutes: e.target.checked })} />{' '}
              连上服务器时自动记下它的公网 IPv6 / EasyTier / Tailscale / ZeroTier 地址作为备用线路（会同步到其他电脑）
            </label>
          </Field>
          {draft.autoRoutes !== false && autoRoutes.length > 0 && (
            <div className="wide route-edit-list">
              {autoRoutes.map((r) => (
                <div key={r.id} className="route-auto-row">
                  <b>{r.kind === 'ipv6' ? 'IPv6' : r.kind === 'easytier' ? 'EasyTier' : r.kind === 'tailscale' ? 'Tailscale' : r.kind === 'zerotier' ? 'ZeroTier' : '备用地址'}</b>
                  <span className="mono flex1">{r.address}</span>
                  <span className="muted">自动记录{r.learnedAt ? ` · ${new Date(r.learnedAt).toLocaleDateString()}` : ''}</span>
                </div>
              ))}
            </div>
          )}
          <Field label="手动添加的地址" wide hint="例如学校 VPN 下的地址、frp / 端口映射的公网地址。端口留空则和主地址相同">
            <div className="route-edit-list">
              {manualRoutes.map((r) => (
                <div key={r.id} className="route-edit-row">
                  <select className="input" value={r.kind} onChange={(e) => patchRoute(r.id, { kind: e.target.value as HostRoute['kind'] })}>
                    <option value="custom">备用地址</option>
                    <option value="ipv6">IPv6</option>
                    <option value="easytier">EasyTier</option>
                    <option value="tailscale">Tailscale</option>
                    <option value="zerotier">ZeroTier</option>
                  </select>
                  <input className="input mono" value={r.address} placeholder="地址" onChange={(e) => patchRoute(r.id, { address: e.target.value.trim() })} />
                  <input
                    className="input"
                    value={r.port ?? ''}
                    placeholder={String(draft.port || 22)}
                    inputMode="numeric"
                    onChange={(e) => patchRoute(r.id, { port: e.target.value.trim() ? Number(e.target.value) : undefined })}
                  />
                  <input className="input" value={r.label ?? ''} placeholder="名称（可选）" onChange={(e) => patchRoute(r.id, { label: e.target.value })} />
                  <button className="btn ghost small icon-only" title="删除" onClick={() => setManual(manualRoutes.filter((x) => x.id !== r.id))}>
                    <Icon name="trash" size={14} />
                  </button>
                </div>
              ))}
              <div>
                <button className="btn small" onClick={() => setManual([...manualRoutes, { id: newId(), kind: 'custom', address: '' }])}>
                  <Icon name="plus" size={14} /> 添加地址
                </button>
              </div>
            </div>
          </Field>
          <div className="form-sep wide">IP 变化自动查找</div>
          <Field
            label="自动查找"
            wide
            hint="校园网 DHCP 可能会给服务器换 IP。只按主机指纹确认，不会连错机器；对其他机器只读取公钥，不会尝试登录"
          >
            <label className="check">
              <input type="checkbox" checked={draft.autoDiscover !== false} onChange={(e) => set({ autoDiscover: e.target.checked })} />{' '}
              连不上、或者这个 IP 上换成了别的机器时，自动在网段里查找服务器的新 IP 并更新（会同步到其他电脑）
            </label>
          </Field>
          <Field
            label="额外查找范围（可选）"
            wide
            hint={`默认只查当前 IP 所在的 /24${draft.knownIps?.length ? `；也会先试用过的 IP：${draft.knownIps.join('、')}` : ''}。可以写 10.20.0.0/22 或 10.21.5.10-10.21.5.200，用逗号分隔，最多 4096 个地址`}
          >
            <input
              className="input"
              value={draft.discoverRanges ?? ''}
              onChange={(e) => set({ discoverRanges: e.target.value })}
              placeholder="例如 10.20.0.0/22"
            />
          </Field>
          <div className="form-sep wide">网络唤醒 (Wake-on-LAN)</div>
          <Field label="MAC 地址" hint="服务器网卡 MAC，ip link 可查看">
            <input className="input" value={draft.mac ?? ''} onChange={(e) => set({ mac: e.target.value })} placeholder="aa:bb:cc:dd:ee:ff" />
          </Field>
          <Field label="定向广播地址（可选）" hint="例如 10.1.2.255">
            <input className="input" value={draft.wolBroadcast ?? ''} onChange={(e) => set({ wolBroadcast: e.target.value })} />
          </Field>
          <Field label="唤醒中继主机（可选）" wide hint="宿舍和实验室不在同一子网时，广播包过不去。可以让实验室里另一台常开的机器（树莓派/其他电脑）代发">
            <select className="input" value={draft.wolRelayHostId ?? ''} onChange={(e) => set({ wolRelayHostId: e.target.value || undefined })}>
              <option value="">不使用</option>
              {others.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
          </Field>
          <div className="form-sep wide">安全</div>
          <Field label="主机指纹" wide hint="第一次连接时自动记录，之后如果变化会拒绝连接，防止 IP 被分配给别人后连错机器">
            <div className="row">
              <code className="flex1 mono-box">{draft.hostKeyFingerprint ?? '尚未连接过'}</code>
              {draft.hostKeyFingerprint && !isNew && (
                <AsyncButton
                  onClick={async () => {
                    if (!(await confirm('只有在确认服务器重装过系统或更换过 SSH 主机密钥时才需要重置。继续？', { danger: true }))) return
                    await api.config.resetHostKey(draft.id)
                    applySaved((d) => ({ ...d, hostKeyFingerprint: undefined, hostKey: undefined }))
                  }}
                >
                  重置指纹
                </AsyncButton>
              )}
            </div>
          </Field>
        </div>
      )}
    </Modal>
  )
}
