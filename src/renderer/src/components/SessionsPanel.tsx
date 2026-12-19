import { useCallback, useEffect, useRef, useState } from 'react'
import type { HostConfig, TmuxSession } from '../../../shared/types'
import { api, errMsg, formatAgo } from '../api'
import { useApp } from '../context'
import { AsyncButton, Empty, Icon, Modal, Spinner, useUi } from './ui'

/** 服务器上的 tmux 会话：断线、关标签、换电脑之后都能回到这里继续 */
export function SessionsPanel({ host, visible }: { host: HostConfig; visible: boolean }) {
  const { openTerminal, sessionRenamed } = useApp()
  const { toast, confirm, prompt } = useUi()
  const [data, setData] = useState<{ available: boolean; sessions: TmuxSession[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ name: string; text: string } | null>(null)

  const load = useCallback(async () => {
    try {
      setData(await api.tmux.list(host.id))
      setError(null)
    } catch (e) {
      setError(errMsg(e))
    }
  }, [host.id])

  useEffect(() => {
    if (!visible) return
    void load()
    const t = setInterval(() => !document.hidden && void load(), 5000)
    return () => clearInterval(t)
  }, [visible, load])

  const attach = (name: string): void => openTerminal({ hostId: host.id, persistent: true, session: name })

  const showPreview = async (name: string): Promise<void> => {
    setPreview({ name, text: await api.tmux.capture(host.id, name, 200) })
  }

  return (
    <div className="panel" style={{ display: visible ? undefined : 'none' }}>
      <div className="toolbar">
        <AsyncButton className="primary" onClick={async () => openTerminal({ hostId: host.id, persistent: true })}>
          <Icon name="layers" /> 新建持久终端
        </AsyncButton>
        <AsyncButton onClick={async () => openTerminal({ hostId: host.id, persistent: false })} title="不使用 tmux：关闭标签或断网后里面的程序会退出">
          <Icon name="terminal" /> 新建普通终端
        </AsyncButton>
        <span className="muted small flex1">
          {host.tmux === false
            ? '这台主机的「SSH 终端」按钮当前打开普通终端，可在主机设置里改为默认使用 tmux'
            : '「SSH 终端」按钮默认打开持久终端：关闭标签、断网、电脑睡眠后程序继续运行，回来接着用'}
        </span>
        <AsyncButton onClick={load} title="刷新">
          <Icon name="refresh" />
        </AsyncButton>
      </div>

      {error && <div className="notice error pre">{error}</div>}

      {data && !data.available && (
        <div className="notice warn">
          <div>
            服务器上没有安装 <b>tmux</b>，持久终端暂时不可用（会自动退回普通终端）。
          </div>
          <div className="row">
            <code className="mono-box flex1">sudo apt install -y tmux</code>
            <AsyncButton
              onClick={async () =>
                openTerminal({ hostId: host.id, persistent: false, title: '安装 tmux', input: 'sudo apt install -y tmux' })
              }
            >
              <Icon name="terminal" /> 在终端中安装
            </AsyncButton>
          </div>
        </div>
      )}

      <div className="scroll">
        {data === null ? (
          !error && (
            <Empty>
              <Spinner /> 正在读取会话…
            </Empty>
          )
        ) : data.available && data.sessions.length === 0 ? (
          <Empty>服务器上没有 tmux 会话。点「新建持久终端」或顶部的「SSH 终端」开始</Empty>
        ) : (
          data.sessions.length > 0 && (
            <table className="table">
              <thead>
                <tr>
                  <th>会话</th>
                  <th>状态</th>
                  <th>正在运行</th>
                  <th>目录</th>
                  <th>创建</th>
                  <th>最近活动</th>
                  <th style={{ width: 250 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {data.sessions.map((s) => (
                  <tr key={s.name}>
                    <td>
                      <b className="mono">{s.name}</b>
                      {s.windows > 1 && <span className="muted small"> · {s.windows} 个窗口</span>}
                    </td>
                    <td>
                      {s.attached > 0 ? <span className="pill ok">已连接 {s.attached}</span> : <span className="pill">后台运行</span>}
                    </td>
                    <td className="mono small">{s.command}</td>
                    <td className="mono small ellipsis" title={s.path}>
                      {s.path}
                    </td>
                    <td className="small muted" title={new Date(s.created).toLocaleString()}>
                      {formatAgo(s.created)}
                    </td>
                    <td className="small muted" title={new Date(s.activity).toLocaleString()}>
                      {formatAgo(s.activity)}
                    </td>
                    <td>
                      <div className="actions">
                        <button className="btn small primary" onClick={() => attach(s.name)}>
                          <Icon name="terminal" size={14} /> 连接
                        </button>
                        <AsyncButton className="small" title="不连接，直接看最后的输出" onClick={() => showPreview(s.name)}>
                          <Icon name="eye" size={14} /> 预览
                        </AsyncButton>
                        <AsyncButton
                          className="small ghost"
                          title="重命名"
                          onClick={async () => {
                            const to = await prompt('新的会话名（字母、数字、中文、- 和 _）', { title: '重命名会话', defaultValue: s.name })
                            if (!to?.trim() || to.trim() === s.name) return
                            await api.tmux.rename(host.id, s.name, to.trim())
                            sessionRenamed(host.id, s.name, to.trim())
                            await load()
                          }}
                        >
                          <Icon name="edit" size={14} />
                        </AsyncButton>
                        <AsyncButton
                          className="small ghost danger"
                          title="结束会话"
                          onClick={async () => {
                            const msg =
                              s.command && !/^(bash|zsh|fish|sh|dash)$/.test(s.command)
                                ? `结束会话 ${s.name}？里面正在运行的「${s.command}」会被终止。`
                                : `结束会话 ${s.name}？`
                            if (!(await confirm(msg, { danger: true, okText: '结束' }))) return
                            await api.tmux.kill(host.id, s.name)
                            toast(`已结束 ${s.name}`, 'ok')
                            await load()
                          }}
                        >
                          <Icon name="trash" size={14} />
                        </AsyncButton>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        )}
      </div>

      {preview && (
        <PreviewModal
          name={preview.name}
          text={preview.text}
          onRefresh={() => showPreview(preview.name)}
          onAttach={() => {
            attach(preview.name)
            setPreview(null)
          }}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  )
}

function PreviewModal(props: { name: string; text: string; onRefresh: () => Promise<void>; onAttach: () => void; onClose: () => void }) {
  const preRef = useRef<HTMLPreElement>(null)
  useEffect(() => {
    if (preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight
  }, [props.text])
  return (
    <Modal
      title={
        <>
          会话预览 · <span className="mono">{props.name}</span>
        </>
      }
      width={900}
      onClose={props.onClose}
      footer={
        <>
          <span className="muted small flex1">只读快照（最后 200 行）</span>
          <AsyncButton onClick={props.onRefresh}>
            <Icon name="refresh" /> 刷新
          </AsyncButton>
          <button className="btn primary" onClick={props.onAttach}>
            <Icon name="terminal" /> 连接
          </button>
        </>
      }
    >
      <pre ref={preRef} className="log tall">
        {props.text || '（空）'}
      </pre>
    </Modal>
  )
}
