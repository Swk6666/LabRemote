import { useCallback, useEffect, useState } from 'react'
import type { HostConfig, SftpEntry, TransferProgress } from '../../../shared/types'
import { api, errMsg, formatBytes, formatTime } from '../api'
import { useApp } from '../context'
import { AsyncButton, Empty, Icon, Modal, Spinner, useUi } from './ui'

function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`
}

function parentOf(p: string): string {
  if (p === '/' || !p) return '/'
  const i = p.replace(/\/+$/, '').lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

export function FilesPanel({ host, visible }: { host: HostConfig; visible: boolean }) {
  const { openTerminal } = useApp()
  const { toast, confirm, prompt } = useUi()
  const [path, setPath] = useState<string>(host.defaultDir || '~')
  const [input, setInput] = useState('')
  const [entries, setEntries] = useState<SftpEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [showHidden, setShowHidden] = useState(false)
  const [transfers, setTransfers] = useState<Record<string, TransferProgress>>({})
  const [dragOver, setDragOver] = useState(false)
  const [editing, setEditing] = useState<{ path: string; text: string; original: string } | null>(null)
  const [loaded, setLoaded] = useState(false)

  const load = useCallback(
    async (p: string) => {
      try {
        const r = await api.sftp.list(host.id, p)
        setPath(r.path)
        setInput(r.path)
        setEntries(r.entries)
        setSelected(new Set())
        setError(null)
      } catch (e) {
        setError(errMsg(e))
      }
    },
    [host.id]
  )

  useEffect(() => {
    if (visible && !loaded) {
      setLoaded(true)
      void load(path)
    }
  }, [visible, loaded, load, path])

  useEffect(
    () =>
      api.sftp.onProgress((p) => {
        setTransfers((t) => ({ ...t, [p.id]: p }))
        if (p.done) {
          setTimeout(() => setTransfers((t) => Object.fromEntries(Object.entries(t).filter(([k]) => k !== p.id))), p.error ? 10000 : 2500)
        }
      }),
    []
  )

  const refresh = (): Promise<void> => load(path)
  const shown = (entries ?? []).filter((e) => showHidden || !e.name.startsWith('.'))

  const open = async (e: SftpEntry): Promise<void> => {
    if (e.isDir) return load(e.path)
    if (e.size > 512 * 1024) {
      if (await confirm(`${e.name} 比较大（${formatBytes(e.size)}），要下载到本机吗？`)) await download([e.path])
      return
    }
    try {
      const text = await api.sftp.readText(host.id, e.path)
      if (text.includes('\u0000')) {
        if (await confirm(`${e.name} 看起来是二进制文件，要下载到本机吗？`)) await download([e.path])
        return
      }
      setEditing({ path: e.path, text, original: text })
    } catch (err) {
      toast(errMsg(err), 'error')
    }
  }

  const download = async (paths: string[]): Promise<void> => {
    const dir = await api.sftp.downloadDialog(host.id, paths)
    if (dir) toast(`已下载到 ${dir}`, 'ok')
  }

  const toggle = (p: string, multi: boolean): void => {
    setSelected((s) => {
      const n = new Set(multi ? s : [])
      if (s.has(p) && multi) n.delete(p)
      else n.add(p)
      return n
    })
  }

  const onDrop = async (e: React.DragEvent): Promise<void> => {
    e.preventDefault()
    setDragOver(false)
    const paths = [...e.dataTransfer.files].map((f) => api.sftp.pathForFile(f)).filter(Boolean)
    if (!paths.length) return
    try {
      await api.sftp.uploadPaths(host.id, paths, path)
      toast(`已上传 ${paths.length} 项`, 'ok')
      await refresh()
    } catch (err) {
      toast(errMsg(err), 'error')
    }
  }

  const sel = [...selected]

  return (
    <div
      className={`panel ${dragOver ? 'drag-over' : ''}`}
      style={{ display: visible ? undefined : 'none' }}
      onDragOver={(e) => {
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragOver(false)
      }}
      onDrop={onDrop}
    >
      <div className="toolbar">
        <button className="btn icon-only" title="上一级" onClick={() => load(parentOf(path))}>
          <Icon name="up" />
        </button>
        <button className="btn icon-only" title="主目录" onClick={() => load('~')}>
          <Icon name="home" />
        </button>
        <input
          className="input flex1 mono"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && load(input.trim() || '~')}
        />
        <AsyncButton onClick={refresh} title="刷新">
          <Icon name="refresh" />
        </AsyncButton>
      </div>
      <div className="toolbar">
        <AsyncButton
          onClick={async () => {
            if (await api.sftp.uploadDialog(host.id, path, false)) {
              toast('上传完成', 'ok')
              await refresh()
            }
          }}
        >
          <Icon name="upload" /> 上传文件
        </AsyncButton>
        <AsyncButton
          onClick={async () => {
            if (await api.sftp.uploadDialog(host.id, path, true)) {
              toast('上传完成', 'ok')
              await refresh()
            }
          }}
        >
          <Icon name="upload" /> 上传文件夹
        </AsyncButton>
        <AsyncButton disabled={!sel.length} onClick={() => download(sel)}>
          <Icon name="download" /> 下载{sel.length ? ` (${sel.length})` : ''}
        </AsyncButton>
        <AsyncButton
          onClick={async () => {
            const name = await prompt('新文件夹名称', { title: '新建文件夹' })
            if (!name?.trim()) return
            await api.sftp.mkdir(host.id, joinPath(path, name.trim()))
            await refresh()
          }}
        >
          <Icon name="plus" /> 新建文件夹
        </AsyncButton>
        <AsyncButton
          disabled={sel.length !== 1}
          onClick={async () => {
            const from = sel[0]
            const old = from.split('/').pop() ?? ''
            const name = await prompt('新名称', { title: '重命名', defaultValue: old })
            if (!name?.trim() || name === old) return
            await api.sftp.rename(host.id, from, joinPath(parentOf(from), name.trim()))
            await refresh()
          }}
        >
          <Icon name="edit" /> 重命名
        </AsyncButton>
        <AsyncButton
          className="danger ghost"
          disabled={!sel.length}
          onClick={async () => {
            if (!(await confirm(<>永久删除以下 {sel.length} 项？此操作不可恢复。<pre className="log">{sel.join('\n')}</pre></>, { danger: true, okText: '删除' })))
              return
            await api.sftp.remove(host.id, sel)
            toast('已删除', 'ok')
            await refresh()
          }}
        >
          <Icon name="trash" /> 删除
        </AsyncButton>
        <span className="flex1" />
        <label className="check">
          <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> 显示隐藏文件
        </label>
        <button className="btn" title="在这个目录打开终端" onClick={() => openTerminal({ hostId: host.id, cwd: path, title: path.split('/').pop() || '/' })}>
          <Icon name="terminal" /> 终端
        </button>
        <AsyncButton title="用 VS Code 打开这个目录" onClick={() => api.sys.openVSCode(host.id, path)}>
          <Icon name="code" /> VS Code
        </AsyncButton>
      </div>

      {error && <div className="notice error pre">{error}</div>}

      <div className="scroll">
        {entries === null ? (
          !error && (
            <Empty>
              <Spinner /> 正在读取目录…
            </Empty>
          )
        ) : shown.length === 0 ? (
          <Empty>空目录（可以把文件拖进来上传）</Empty>
        ) : (
          <table className="table files">
            <thead>
              <tr>
                <th>名称</th>
                <th style={{ width: 110 }}>大小</th>
                <th style={{ width: 160 }}>修改时间</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((e) => (
                <tr
                  key={e.path}
                  className={selected.has(e.path) ? 'selected' : ''}
                  onClick={(ev) => toggle(e.path, ev.ctrlKey || ev.metaKey || ev.shiftKey)}
                  onDoubleClick={() => open(e)}
                >
                  <td>
                    <span className={`file-icon ${e.isDir ? 'dir' : ''}`}>
                      <Icon name={e.isDir ? 'folder' : 'file'} size={15} />
                    </span>
                    {e.name}
                    {e.isLink && <span className="muted small"> ↗</span>}
                  </td>
                  <td className="small muted">{e.isDir ? '' : formatBytes(e.size)}</td>
                  <td className="small muted">{formatTime(e.mtime)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {Object.values(transfers).length > 0 && (
        <div className="transfers">
          {Object.values(transfers).map((t) => (
            <div key={t.id} className={`transfer ${t.error ? 'error' : ''}`}>
              <span>
                {t.direction === 'up' ? '↑' : '↓'} {t.name}
              </span>
              <span className="muted small">
                {t.error ? t.error : `${formatBytes(t.transferred)} / ${formatBytes(t.total)}${t.done ? ' ✓' : ''}`}
              </span>
              <div className="bar">
                <div className="bar-fill" style={{ width: `${t.total ? (t.transferred / t.total) * 100 : 100}%` }} />
              </div>
            </div>
          ))}
        </div>
      )}

      {editing && (
        <Modal
          title={<span className="mono">{editing.path}</span>}
          width={900}
          onClose={async () => {
            if (editing.text !== editing.original && !(await confirm('有未保存的修改，确定关闭？'))) return
            setEditing(null)
          }}
          footer={
            <>
              <span className="muted small flex1">小文件可直接编辑保存；大文件请下载或在终端里用 vim/nano</span>
              <button className="btn" onClick={() => setEditing(null)}>
                关闭
              </button>
              <AsyncButton
                className="primary"
                disabled={editing.text === editing.original}
                onClick={async () => {
                  await api.sftp.writeText(host.id, editing.path, editing.text)
                  setEditing({ ...editing, original: editing.text })
                  toast('已保存', 'ok')
                }}
              >
                保存
              </AsyncButton>
            </>
          }
        >
          <textarea
            className="input editor mono"
            spellCheck={false}
            value={editing.text}
            onChange={(e) => setEditing({ ...editing, text: e.target.value })}
          />
        </Modal>
      )}
    </div>
  )
}
