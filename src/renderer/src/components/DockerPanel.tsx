import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ComposeProject, ContainerInfo, ContainerStats, HostConfig, ImageInfo } from '../../../shared/types'
import type { ContainerAction } from '../../../shared/api'
import { api, errMsg } from '../api'
import { useApp } from '../context'
import { AsyncButton, Empty, Icon, Modal, Spinner, useUi } from './ui'

type Tab = 'containers' | 'images' | 'compose'

function stateClass(state: string): string {
  if (state === 'running') return 'on'
  if (state === 'paused' || state === 'restarting') return 'warn'
  return 'off'
}

export function DockerPanel({ host, visible }: { host: HostConfig; visible: boolean }) {
  const { openTerminal } = useApp()
  const { toast, confirm, prompt } = useUi()
  const [tab, setTab] = useState<Tab>('containers')
  const [containers, setContainers] = useState<ContainerInfo[] | null>(null)
  const [stats, setStats] = useState<Record<string, ContainerStats>>({})
  const [images, setImages] = useState<ImageInfo[] | null>(null)
  const [compose, setCompose] = useState<ComposeProject[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [showAll, setShowAll] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [inspectText, setInspectText] = useState<{ title: string; text: string } | null>(null)

  const loadContainers = useCallback(async () => {
    try {
      setContainers(await api.docker.containers(host.id))
      setError(null)
    } catch (e) {
      setError(errMsg(e))
    }
  }, [host.id])

  const loadStats = useCallback(async () => {
    try {
      const list = await api.docker.stats(host.id)
      setStats(Object.fromEntries(list.map((s) => [s.ID.slice(0, 12), s])))
    } catch {
      /* stats 失败不影响列表 */
    }
  }, [host.id])

  const loadImages = useCallback(async () => {
    try {
      setImages(await api.docker.images(host.id))
      setError(null)
    } catch (e) {
      setError(errMsg(e))
    }
  }, [host.id])

  const loadCompose = useCallback(async () => {
    try {
      setCompose(await api.docker.composeList(host.id))
      setError(null)
    } catch (e) {
      setError(errMsg(e))
    }
  }, [host.id])

  const refresh = useCallback(async () => {
    if (tab === 'containers') await Promise.all([loadContainers(), loadStats()])
    else if (tab === 'images') await loadImages()
    else await loadCompose()
  }, [tab, loadContainers, loadStats, loadImages, loadCompose])

  useEffect(() => {
    if (!visible) return
    void refresh()
    if (tab !== 'containers') return
    const t = setInterval(() => {
      if (!document.hidden) void Promise.all([loadContainers(), loadStats()])
    }, 8000)
    return () => clearInterval(t)
  }, [visible, tab, refresh, loadContainers, loadStats])

  const act = async (c: ContainerInfo, action: ContainerAction): Promise<void> => {
    if (action === 'rm' && !(await confirm(`删除容器「${c.Names}」？容器内未持久化的数据会丢失。`, { danger: true, okText: '删除' }))) return
    if (action === 'stop' && !(await confirm(`停止容器「${c.Names}」？`))) return
    setBusy(c.ID)
    try {
      await api.docker.action(host.id, c.ID, action)
      toast(`${c.Names}：${action} 完成`, 'ok')
      await loadContainers()
      void loadStats()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  const shell = async (c: ContainerInfo): Promise<void> => {
    openTerminal({ hostId: host.id, title: `🐳 ${c.Names}`, command: await api.docker.shellCommand(host.id, c.ID) })
  }
  const logs = async (c: ContainerInfo): Promise<void> => {
    openTerminal({ hostId: host.id, title: `日志 ${c.Names}`, command: await api.docker.logsCommand(host.id, c.ID) })
  }

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase()
    return (containers ?? []).filter(
      (c) => (showAll || c.State === 'running') && (!f || c.Names.toLowerCase().includes(f) || c.Image.toLowerCase().includes(f))
    )
  }, [containers, filter, showAll])

  const running = (containers ?? []).filter((c) => c.State === 'running').length

  return (
    <div className="panel" style={{ display: visible ? undefined : 'none' }}>
      <div className="toolbar">
        <div className="seg small">
          <button className={`seg-btn ${tab === 'containers' ? 'active' : ''}`} onClick={() => setTab('containers')}>
            容器 {containers ? `(${running}/${containers.length})` : ''}
          </button>
          <button className={`seg-btn ${tab === 'images' ? 'active' : ''}`} onClick={() => setTab('images')}>
            镜像
          </button>
          <button className={`seg-btn ${tab === 'compose' ? 'active' : ''}`} onClick={() => setTab('compose')}>
            Compose
          </button>
        </div>
        {tab === 'containers' && (
          <>
            <input className="input search" placeholder="搜索名称 / 镜像" value={filter} onChange={(e) => setFilter(e.target.value)} />
            <label className="check">
              <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> 显示已停止
            </label>
          </>
        )}
        <span className="flex1" />
        {tab === 'images' && (
          <AsyncButton
            onClick={async () => {
              const img = await prompt('要拉取的镜像，例如 pytorch/pytorch:latest', { title: '拉取镜像' })
              if (img?.trim()) openTerminal({ hostId: host.id, title: `pull ${img.trim()}`, once: true, command: await api.docker.pullCommand(host.id, img.trim()) })
            }}
          >
            <Icon name="download" /> 拉取镜像
          </AsyncButton>
        )}
        <AsyncButton onClick={refresh} title="刷新">
          <Icon name="refresh" />
        </AsyncButton>
      </div>

      {error && <div className="notice error pre">{error}</div>}

      <div className="scroll">
        {tab === 'containers' &&
          (containers === null ? (
            !error && (
              <Empty>
                <Spinner /> 正在读取容器…
              </Empty>
            )
          ) : shown.length === 0 ? (
            <Empty>没有容器</Empty>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 24 }} />
                  <th>名称</th>
                  <th>镜像</th>
                  <th>状态</th>
                  <th>端口</th>
                  <th>CPU</th>
                  <th>内存</th>
                  <th style={{ width: 230 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((c) => {
                  const s = stats[c.ID.slice(0, 12)]
                  const isRunning = c.State === 'running'
                  return (
                    <tr key={c.ID}>
                      <td>
                        <span className={`status-dot ${stateClass(c.State)}`} />
                      </td>
                      <td>
                        <b>{c.Names}</b>
                        <div className="muted small mono">{c.ID.slice(0, 12)}</div>
                      </td>
                      <td className="ellipsis mono small" title={c.Image}>
                        {c.Image}
                      </td>
                      <td className="small">{c.Status}</td>
                      <td className="ellipsis small mono" title={c.Ports}>
                        {c.Ports || '-'}
                      </td>
                      <td className="small">{isRunning ? (s?.CPUPerc ?? '…') : '-'}</td>
                      <td className="small" title={s?.MemUsage}>
                        {isRunning ? (s ? s.MemUsage.split('/')[0].trim() : '…') : '-'}
                      </td>
                      <td>
                        <div className="actions">
                          {busy === c.ID ? (
                            <Spinner />
                          ) : isRunning ? (
                            <>
                              <button className="btn small" onClick={() => shell(c)} title="进入容器终端">
                                <Icon name="terminal" size={14} />
                              </button>
                              <button className="btn small" onClick={() => logs(c)} title="查看日志">
                                <Icon name="logs" size={14} />
                              </button>
                              <button className="btn small" onClick={() => act(c, 'restart')} title="重启">
                                <Icon name="refresh" size={14} />
                              </button>
                              <button className="btn small" onClick={() => act(c, 'stop')} title="停止">
                                <Icon name="stop" size={14} />
                              </button>
                            </>
                          ) : (
                            <>
                              <button className="btn small" onClick={() => act(c, c.State === 'paused' ? 'unpause' : 'start')} title="启动">
                                <Icon name="play" size={14} />
                              </button>
                              <button className="btn small" onClick={() => logs(c)} title="查看日志">
                                <Icon name="logs" size={14} />
                              </button>
                              <button className="btn small danger ghost" onClick={() => act(c, 'rm')} title="删除容器">
                                <Icon name="trash" size={14} />
                              </button>
                            </>
                          )}
                          <button
                            className="btn small ghost"
                            title="详细信息 (inspect)"
                            onClick={async () => {
                              try {
                                setInspectText({ title: c.Names, text: await api.docker.inspect(host.id, c.ID) })
                              } catch (e) {
                                toast(errMsg(e), 'error')
                              }
                            }}
                          >
                            <Icon name="info" size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          ))}

        {tab === 'images' &&
          (images === null ? (
            !error && (
              <Empty>
                <Spinner /> 正在读取镜像…
              </Empty>
            )
          ) : images.length === 0 ? (
            <Empty>没有镜像</Empty>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>仓库</th>
                  <th>标签</th>
                  <th>ID</th>
                  <th>大小</th>
                  <th>创建</th>
                  <th style={{ width: 60 }} />
                </tr>
              </thead>
              <tbody>
                {images.map((i) => (
                  <tr key={i.ID + i.Repository + i.Tag}>
                    <td className="mono">{i.Repository}</td>
                    <td className="mono">{i.Tag}</td>
                    <td className="mono small">{i.ID.replace('sha256:', '').slice(0, 12)}</td>
                    <td>{i.Size}</td>
                    <td className="small">{i.CreatedSince}</td>
                    <td>
                      <AsyncButton
                        className="small danger ghost"
                        title="删除镜像"
                        onClick={async () => {
                          const ref = i.Repository !== '<none>' ? `${i.Repository}:${i.Tag}` : i.ID
                          if (!(await confirm(`删除镜像 ${ref}？`, { danger: true, okText: '删除' }))) return
                          await api.docker.removeImage(host.id, ref)
                          toast('已删除', 'ok')
                          await loadImages()
                        }}
                      >
                        <Icon name="trash" size={14} />
                      </AsyncButton>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}

        {tab === 'compose' &&
          (compose === null ? (
            !error && (
              <Empty>
                <Spinner /> 正在读取…
              </Empty>
            )
          ) : compose.length === 0 ? (
            <Empty>没有 docker compose 项目（或服务器未安装 compose 插件）</Empty>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>项目</th>
                  <th>状态</th>
                  <th>配置文件</th>
                  <th style={{ width: 260 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {compose.map((p) => (
                  <tr key={p.Name}>
                    <td>
                      <b>{p.Name}</b>
                    </td>
                    <td className="small">{p.Status}</td>
                    <td className="small mono ellipsis" title={p.ConfigFiles}>
                      {p.ConfigFiles}
                    </td>
                    <td>
                      <div className="actions">
                        {(['up', 'restart', 'stop', 'down'] as const).map((a) => (
                          <AsyncButton
                            key={a}
                            className={`small ${a === 'down' ? 'danger ghost' : ''}`}
                            onClick={async () => {
                              if (a === 'down' && !(await confirm(`对 ${p.Name} 执行 docker compose down？会删除该项目的容器和网络。`, { danger: true }))) return
                              openTerminal({ hostId: host.id, title: `compose ${a} ${p.Name}`, once: true, command: await api.docker.composeCommand(host.id, p, a) })
                            }}
                          >
                            {a}
                          </AsyncButton>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}
      </div>

      {inspectText && (
        <Modal title={`inspect · ${inspectText.title}`} onClose={() => setInspectText(null)} width={820}>
          <pre className="log tall">{inspectText.text}</pre>
        </Modal>
      )}
    </div>
  )
}
