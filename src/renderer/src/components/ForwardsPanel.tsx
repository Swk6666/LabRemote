import { useState } from 'react'
import type { HostConfig, PortForward } from '../../../shared/types'
import { newId } from '../../../shared/types'
import { api } from '../api'
import { useApp } from '../context'
import { AsyncButton, Empty, Field, Icon, isPort, Modal, NumberInput, useGuardedClose, useUi } from './ui'

const PRESETS: Omit<PortForward, 'id'>[] = [
  { name: 'Jupyter', localPort: 8888, remoteHost: '127.0.0.1', remotePort: 8888, scheme: 'http' },
  { name: 'TensorBoard', localPort: 6006, remoteHost: '127.0.0.1', remotePort: 6006, scheme: 'http' },
  { name: 'Gradio', localPort: 7860, remoteHost: '127.0.0.1', remotePort: 7860, scheme: 'http' },
  { name: 'Streamlit', localPort: 8501, remoteHost: '127.0.0.1', remotePort: 8501, scheme: 'http' },
  { name: 'code-server', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 8080, scheme: 'http' },
  { name: 'Sunshine 管理页', localPort: 0, remoteHost: '127.0.0.1', remotePort: 47990, scheme: 'https' }
]

export function ForwardsPanel({ host, visible }: { host: HostConfig; visible: boolean }) {
  const { forwards, forwardFailures } = useApp()
  const { toast, confirm } = useUi()
  const [editing, setEditing] = useState<PortForward | null>(null)

  const save = async (list: PortForward[]): Promise<void> => {
    await api.config.saveHost({ ...host, forwards: list })
  }

  const active = (id: string) => forwards.find((f) => f.hostId === host.id && f.forwardId === id)
  const failure = (id: string) => forwardFailures.find((f) => f.hostId === host.id && f.forwardId === id)
  const temps = forwards.filter((f) => f.hostId === host.id && f.temp)

  return (
    <div className="panel scroll" style={{ display: visible ? undefined : 'none' }}>
      <div className="toolbar">
        <div className="muted small flex1">
          把服务器上只监听 127.0.0.1 的服务（Jupyter、TensorBoard、Web 界面…）通过 SSH 隧道映射到本机，不需要在服务器上开放端口。
        </div>
        <button className="btn primary" onClick={() => setEditing({ id: newId(), name: '', localPort: 0, remoteHost: '127.0.0.1', remotePort: 8000, scheme: 'http' })}>
          <Icon name="plus" /> 新建转发
        </button>
      </div>
      <div className="preset-row">
        <span className="muted small">快速添加：</span>
        {PRESETS.map((p) => (
          <AsyncButton
            key={p.name}
            className="small"
            onClick={async () => {
              if (host.forwards.some((f) => f.remotePort === p.remotePort && f.remoteHost === p.remoteHost)) {
                toast(`已经有 ${p.remotePort} 端口的规则了`)
                return
              }
              await save([...host.forwards, { ...p, id: newId() }])
            }}
          >
            {p.name}
          </AsyncButton>
        ))}
      </div>

      {host.forwards.length === 0 && !temps.length ? (
        <Empty>还没有端口转发规则</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>名称</th>
              <th>本机</th>
              <th>服务器</th>
              <th>状态</th>
              <th>自动启动</th>
              <th style={{ width: 240 }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {host.forwards.map((f) => {
              const a = active(f.id)
              const failed = a || !f.autoStart ? undefined : failure(f.id)
              return (
                <tr key={f.id}>
                  <td>
                    <b>{f.name || '未命名'}</b>
                  </td>
                  <td className="mono">127.0.0.1:{a?.localPort ?? (f.localPort || '随机')}</td>
                  <td className="mono">
                    {f.remoteHost}:{f.remotePort}
                  </td>
                  <td>
                    {a ? (
                      <span className="pill ok">运行中{a.connections ? ` · ${a.connections} 连接` : ''}</span>
                    ) : failed ? (
                      <>
                        <span className="pill off">自动启动失败</span>
                        <div className="small warn-text">{failed.error}</div>
                      </>
                    ) : (
                      <span className="pill">未启动</span>
                    )}
                    {a?.error && <div className="small warn-text">{a.error}</div>}
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      checked={!!f.autoStart}
                      title="连接到这台主机时自动启动"
                      onChange={(e) => void save(host.forwards.map((x) => (x.id === f.id ? { ...x, autoStart: e.target.checked } : x)))}
                    />
                  </td>
                  <td>
                    <div className="actions">
                      {a ? (
                        <AsyncButton className="small" onClick={() => api.forward.stop(host.id, f.id)}>
                          <Icon name="stop" size={14} /> 停止
                        </AsyncButton>
                      ) : (
                        <AsyncButton className="small" onClick={() => api.forward.start(host.id, f.id).then((r) => toast(`已映射到 127.0.0.1:${r.localPort}`, 'ok'))}>
                          <Icon name="play" size={14} /> 启动
                        </AsyncButton>
                      )}
                      {f.scheme !== 'none' && (
                        <AsyncButton className="small" title="在浏览器中打开" onClick={() => api.forward.open(host.id, f.id)}>
                          <Icon name="link" size={14} /> 打开
                        </AsyncButton>
                      )}
                      <button className="btn small ghost" onClick={() => setEditing(f)} title="编辑">
                        <Icon name="edit" size={14} />
                      </button>
                      <AsyncButton
                        className="small ghost danger"
                        title="删除"
                        onClick={async () => {
                          if (!(await confirm(`删除转发「${f.name}」？`))) return
                          await api.forward.stop(host.id, f.id)
                          await save(host.forwards.filter((x) => x.id !== f.id))
                        }}
                      >
                        <Icon name="trash" size={14} />
                      </AsyncButton>
                    </div>
                  </td>
                </tr>
              )
            })}
            {temps.map((a) => (
              <tr key={a.forwardId}>
                <td>
                  <b>{a.temp!.name}</b> <span className="muted small">(临时)</span>
                </td>
                <td className="mono">127.0.0.1:{a.localPort}</td>
                <td className="mono">
                  {a.temp!.remoteHost}:{a.temp!.remotePort}
                </td>
                <td>
                  <span className="pill ok">运行中{a.connections ? ` · ${a.connections} 连接` : ''}</span>
                  {a.error && <div className="small warn-text">{a.error}</div>}
                </td>
                <td />
                <td>
                  <div className="actions">
                    <AsyncButton className="small" onClick={() => api.forward.stop(host.id, a.forwardId)}>
                      <Icon name="stop" size={14} /> 停止
                    </AsyncButton>
                    <AsyncButton className="small" title="在浏览器中打开" onClick={() => api.sys.openExternal(`${a.temp!.scheme}://127.0.0.1:${a.localPort}/`)}>
                      <Icon name="link" size={14} /> 打开
                    </AsyncButton>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {editing && (
        <ForwardEditor
          fw={editing}
          onClose={() => setEditing(null)}
          onSave={async (fw) => {
            const exists = host.forwards.some((x) => x.id === fw.id)
            await save(exists ? host.forwards.map((x) => (x.id === fw.id ? fw : x)) : [...host.forwards, fw])
            if (active(fw.id) || failure(fw.id)) {
              await api.forward.stop(host.id, fw.id)
              toast('规则已修改，请重新启动该转发')
            }
            setEditing(null)
          }}
        />
      )}
    </div>
  )
}

function ForwardEditor(props: { fw: PortForward; onClose: () => void; onSave: (f: PortForward) => Promise<void> }) {
  const [f, setF] = useState(props.fw)
  const requestClose = useGuardedClose(JSON.stringify(f) !== JSON.stringify(props.fw), props.onClose)
  const set = (p: Partial<PortForward>): void => setF((x) => ({ ...x, ...p }))
  return (
    <Modal
      title="端口转发"
      onClose={requestClose}
      width={520}
      footer={
        <>
          <button className="btn" onClick={props.onClose}>
            取消
          </button>
          <AsyncButton
            className="primary"
            onClick={async () => {
              if (!isPort(f.remotePort)) throw new Error('服务器上的端口要在 1 ~ 65535 之间')
              if (f.localPort !== 0 && !isPort(f.localPort)) throw new Error('本机端口要在 1 ~ 65535 之间，0 表示随机分配')
              await props.onSave({ ...f, name: f.name.trim() || `端口 ${f.remotePort}` })
            }}
          >
            保存
          </AsyncButton>
        </>
      }
    >
      <div className="form-grid">
        <Field label="名称" wide>
          <input className="input" value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="例如 Jupyter" />
        </Field>
        <Field label="服务器上的地址" hint="一般是 127.0.0.1；也可以是服务器能访问到的其他机器">
          <input className="input" value={f.remoteHost} onChange={(e) => set({ remoteHost: e.target.value })} />
        </Field>
        <Field label="服务器上的端口">
          <NumberInput min={1} max={65535} value={f.remotePort} onChange={(n) => set({ remotePort: n })} />
        </Field>
        <Field label="本机端口" hint="0 表示随机分配">
          <NumberInput min={0} max={65535} value={f.localPort} onChange={(n) => set({ localPort: n })} />
        </Field>
        <Field label="浏览器打开方式">
          <select className="input" value={f.scheme ?? 'http'} onChange={(e) => set({ scheme: e.target.value as PortForward['scheme'] })}>
            <option value="http">http://</option>
            <option value="https">https://</option>
            <option value="none">不是网页（如数据库）</option>
          </select>
        </Field>
        <Field label="自动启动" wide>
          <label className="check">
            <input type="checkbox" checked={!!f.autoStart} onChange={(e) => set({ autoStart: e.target.checked })} /> 连上这台主机后自动启动该转发
          </label>
        </Field>
      </div>
    </Modal>
  )
}
