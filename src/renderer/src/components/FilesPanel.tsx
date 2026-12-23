import { useCallback, useEffect, useRef, useState } from 'react'
import type { EnqueueResult, HostConfig, SftpEntry, TextEncodingName } from '../../../shared/types'
import { eolLabel, restoreEol, toLf } from '../../../shared/eol'
import { api, errMsg, formatBytes, formatTime } from '../api'
import { useApp } from '../context'
import { AsyncButton, Empty, Icon, Modal, Spinner, useGuardedClose, useUi } from './ui'
import { TransferDock } from './Transfers'

function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`
}

function parentOf(p: string): string {
  if (p === '/' || !p) return '/'
  const i = p.replace(/\/+$/, '').lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

interface Editing {
  path: string
  /** 文本框里的内容（一律 \n 换行） */
  text: string
  original: string
  /** 服务器上的内容，换行符保持原样 */
  raw: string
  /** null：认不出编码，只读 */
  encoding: TextEncodingName | null
  /** 打开（或上次保存）时服务器上的内容是哪一版 */
  version: string
}

const ENCODING_LABEL: Record<TextEncodingName, string | null> = {
  utf8: null,
  'utf8-bom': 'UTF-8 BOM',
  utf16le: 'UTF-16 LE',
  utf16be: 'UTF-16 BE',
  gbk: 'GBK'
}

export function FilesPanel({ host, visible }: { host: HostConfig; visible: boolean }) {
  const { openTerminal, transfers } = useApp()
  const { toast, confirm, prompt, choose } = useUi()
  const [path, setPath] = useState<string>(host.defaultDir || '~')
  const [input, setInput] = useState('')
  const [entries, setEntries] = useState<SftpEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [showHidden, setShowHidden] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [editing, setEditing] = useState<Editing | null>(null)
  const closeEditor = useGuardedClose(!!editing && editing.text !== editing.original, () => setEditing(null))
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

  // 上传到当前目录的任务完成（或者传了一部分后停下）时刷新列表
  const seen = useRef<Record<string, string>>({})
  useEffect(() => {
    let changed = false
    for (const j of transfers) {
      if (j.hostId !== host.id || j.direction !== 'up') continue
      const prev = seen.current[j.id]
      seen.current[j.id] = j.status
      if (prev && prev !== j.status && j.status !== 'running' && j.status !== 'queued' && (j.dest === path || j.dest === path.replace(/\/+$/, ''))) changed = true
    }
    if (changed && visible) void load(path)
  }, [transfers, host.id, path, visible, load])

  const refresh = (): Promise<void> => load(path)
  const shown = (entries ?? []).filter((e) => showHidden || !e.name.startsWith('.'))

  const open = async (e: SftpEntry): Promise<void> => {
    if (e.isDir) return load(e.path)
    if (e.size > 512 * 1024) {
      if (await confirm(`${e.name} 比较大（${formatBytes(e.size)}），要下载到本机吗？`)) await download([e.path])
      return
    }
    await openEditor(e.path).catch((err) => toast(errMsg(err), 'error'))
  }

  const openEditor = async (file: string): Promise<void> => {
    const { text: raw, encoding, version } = await api.sftp.readText(host.id, file)
    if (raw.includes('\u0000')) {
      if (await confirm(`${file.split('/').pop()} 看起来是二进制文件，要下载到本机吗？`)) await download([file])
      return
    }
    const text = toLf(raw)
    setEditing({ path: file, text, original: text, raw, encoding, version })
  }

  // 下载和上传都只是加入传输队列，进度显示在下面的「传输」区域
  const download = async (paths: string[]): Promise<void> => queued(await api.sftp.downloadDialog(host.id, paths))
  const upload = async (folders: boolean): Promise<void> => queued(await api.sftp.uploadDialog(host.id, path, folders))

  // 目标位置有同名的就先问怎么办
  const queued = async (r: EnqueueResult | null): Promise<void> => {
    if (!r) return
    if ('job' in r) {
      if (r.unchecked) toast('暂时连不上服务器，已加入队列；如果有同名文件，会保留两份')
      return
    }
    const { id, names, total, dest, direction } = r.conflict
    const what = names.length === 1 ? `「${names[0]}」` : ` ${names.length} 个同名项目`
    const v = await choose(
      <>
        {direction === 'up' ? '服务器' : '本机'}的 <span className="mono">{dest}</span> 里已经有{what}
        {total > names.length ? `（这次一共 ${total} 项）` : ''}。
        {names.length > 1 && <pre className="log">{names.slice(0, 50).join('\n') + (names.length > 50 ? `\n…… 等 ${names.length} 项` : '')}</pre>}
        <div className="muted small conflict-hint">
          保留两份：新的自动改名，例如 name (1).txt。覆盖和跳过对文件夹是合并：只替换或跳过里面同名的文件，其他文件不动。
        </div>
      </>,
      {
        title: '已有同名文件',
        cancelText: direction === 'up' ? '不上传' : '不下载',
        choices: [
          { value: 'skip', label: '跳过同名' },
          { value: 'overwrite', label: '覆盖', className: 'danger' },
          { value: 'rename', label: '保留两份', className: 'primary' }
        ]
      }
    )
    await api.transfer.resolveConflict(id, v as 'skip' | 'overwrite' | 'rename' | null)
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
      await queued(await api.sftp.uploadPaths(host.id, paths, path))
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
          onClick={() => upload(false)}
        >
          <Icon name="upload" /> 上传文件
        </AsyncButton>
        <AsyncButton
          onClick={() => upload(true)}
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

      <TransferDock hostId={host.id} />

      {editing && (
        <Modal
          title={<span className="mono">{editing.path}</span>}
          width={900}
          onClose={closeEditor}
          footer={
            <>
              <span className="muted small flex1">
                {[editing.encoding && ENCODING_LABEL[editing.encoding], eolLabel(editing.raw)].filter(Boolean).map((l) => `${l} · `)}
                {editing.encoding ? '小文件可直接编辑保存；大文件请下载或在终端里用 vim/nano' : '只读'}
              </span>
              <button className="btn" onClick={closeEditor}>
                关闭
              </button>
              <AsyncButton
                className="primary"
                disabled={!editing.encoding || editing.text === editing.original}
                onClick={async () => {
                  const { path: file, text, encoding, version } = editing
                  if (!encoding) return
                  const raw = restoreEol(editing.raw, text)
                  let r = await api.sftp.writeText(host.id, file, raw, encoding, version)
                  if (r.status !== 'saved') {
                    const changed = r.status === 'changed'
                    const v = await choose(
                      r.status === 'changed'
                        ? `你打开之后，服务器上的这个文件又被改过（${formatTime(r.mtime)}），可能是别人或程序改的。你的修改还没有保存。`
                        : '你打开之后，服务器上的这个文件被删掉或改名了。你的修改还没有保存。',
                      {
                        title: changed ? '文件被改过了' : '文件不在了',
                        cancelText: '先不保存',
                        choices: [
                          ...(changed ? [{ value: 'reload', label: '放弃我的修改，重新打开' }] : []),
                          { value: 'force', label: changed ? '用我的覆盖' : '重新创建并保存', className: changed ? 'danger' : 'primary' }
                        ]
                      }
                    )
                    if (v === 'reload') return openEditor(file)
                    if (v !== 'force') return
                    r = await api.sftp.writeText(host.id, file, raw, encoding)
                    if (r.status !== 'saved') return
                  }
                  const saved = r.version
                  // 保存期间可能又改了几个字：只更新「已保存的内容」，不动正在编辑的
                  setEditing((cur) => (cur?.path === file ? { ...cur, original: text, raw, version: saved } : cur))
                  toast('已保存', 'ok')
                }}
              >
                保存
              </AsyncButton>
            </>
          }
        >
          {!editing.encoding && (
            <div className="notice warn editor-notice">没认出这个文件的编码（不是 UTF-8、UTF-16 或 GBK），只能查看，不能保存，以免写坏内容。需要修改请下载后处理。</div>
          )}
          <textarea
            className="input editor mono"
            spellCheck={false}
            readOnly={!editing.encoding}
            value={editing.text}
            onChange={(e) => setEditing({ ...editing, text: e.target.value })}
          />
        </Modal>
      )}
    </div>
  )
}
