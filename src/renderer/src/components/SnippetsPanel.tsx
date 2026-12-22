import { useState } from 'react'
import type { HostConfig, Snippet } from '../../../shared/types'
import { newId } from '../../../shared/types'
import { api } from '../api'
import { useApp } from '../context'
import { AsyncButton, Empty, Field, Icon, Modal, useGuardedClose, useUi } from './ui'

const SUGGESTIONS: Omit<Snippet, 'id'>[] = [
  { name: 'GPU 状态', command: 'nvidia-smi' },
  { name: '实时 GPU', command: 'watch -n 1 nvidia-smi' },
  { name: '磁盘占用（家目录）', command: 'du -h --max-depth=1 ~ 2>/dev/null | sort -h | tail -20' },
  { name: '谁在登录', command: 'w' },
  { name: '资源占用 Top', command: 'htop || top' },
  { name: 'Docker 磁盘占用', command: 'docker system df' },
  { name: '清理悬空镜像', command: 'docker image prune -f' },
  { name: 'Sunshine 日志', command: 'journalctl --user -u sunshine -n 100 --no-pager' },
  { name: '显示 IP', command: "ip -4 -brief addr | grep -v '^lo'" }
]

export function SnippetsPanel({ host, visible }: { host: HostConfig; visible: boolean }) {
  const { config, openTerminal } = useApp()
  const { confirm } = useUi()
  const [editing, setEditing] = useState<{ s: Snippet; scope: 'host' | 'global' } | null>(null)
  const [output, setOutput] = useState<{ title: string; text: string; code: number | null } | null>(null)

  const saveHostSnippets = (list: Snippet[]): Promise<unknown> => api.config.saveHost({ ...host, snippets: list })
  const saveGlobal = (list: Snippet[]): Promise<unknown> => api.config.setGlobalSnippets(list)

  const runInTerminal = (s: Snippet): void => openTerminal({ hostId: host.id, title: s.name, input: s.command })
  const runCapture = async (s: Snippet): Promise<void> => {
    const r = await api.ssh.exec(host.id, s.command)
    setOutput({ title: s.name, text: (r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : '')).trimEnd() || '（无输出）', code: r.code })
  }

  const renderList = (list: Snippet[], scope: 'host' | 'global') =>
    list.length === 0 ? (
      <Empty>{scope === 'host' ? '这台主机还没有快捷命令' : '还没有通用快捷命令'}</Empty>
    ) : (
      <div className="snippets">
        {list.map((s) => (
          <div key={s.id} className="snippet">
            <div className="snippet-main">
              <b>{s.name}</b>
              <code className="mono small ellipsis">{s.command}</code>
            </div>
            <div className="actions">
              <button className="btn small primary" title="在新终端中执行" onClick={() => runInTerminal(s)}>
                <Icon name="terminal" size={14} /> 终端运行
              </button>
              <AsyncButton className="small" title="后台执行并显示输出（不适合交互式命令）" onClick={() => runCapture(s)}>
                <Icon name="play" size={14} /> 获取输出
              </AsyncButton>
              <button className="btn small ghost" onClick={() => setEditing({ s, scope })}>
                <Icon name="edit" size={14} />
              </button>
              <AsyncButton
                className="small ghost danger"
                onClick={async () => {
                  if (!(await confirm(`删除快捷命令「${s.name}」？`))) return
                  if (scope === 'host') await saveHostSnippets(host.snippets.filter((x) => x.id !== s.id))
                  else await saveGlobal(config.globalSnippets.filter((x) => x.id !== s.id))
                }}
              >
                <Icon name="trash" size={14} />
              </AsyncButton>
            </div>
          </div>
        ))}
      </div>
    )

  return (
    <div className="panel scroll" style={{ display: visible ? undefined : 'none' }}>
      <div className="section-head">
        <h3>本主机</h3>
        <button className="btn small" onClick={() => setEditing({ s: { id: newId(), name: '', command: '' }, scope: 'host' })}>
          <Icon name="plus" size={14} /> 添加
        </button>
      </div>
      {renderList(host.snippets, 'host')}
      <div className="section-head">
        <h3>通用（所有主机）</h3>
        <button className="btn small" onClick={() => setEditing({ s: { id: newId(), name: '', command: '' }, scope: 'global' })}>
          <Icon name="plus" size={14} /> 添加
        </button>
      </div>
      {renderList(config.globalSnippets, 'global')}
      <div className="section-head">
        <h3>常用推荐</h3>
      </div>
      <div className="preset-row">
        {SUGGESTIONS.filter((x) => !config.globalSnippets.some((g) => g.command === x.command)).map((x) => (
          <AsyncButton key={x.command} className="small" onClick={() => saveGlobal([...config.globalSnippets, { ...x, id: newId() }])}>
            <Icon name="plus" size={12} /> {x.name}
          </AsyncButton>
        ))}
      </div>

      {editing && (
        <SnippetEditor
          snippet={editing.s}
          onClose={() => setEditing(null)}
          onSave={async (s) => {
            const list = editing.scope === 'host' ? host.snippets : config.globalSnippets
            const next = list.some((x) => x.id === s.id) ? list.map((x) => (x.id === s.id ? s : x)) : [...list, s]
            if (editing.scope === 'host') await saveHostSnippets(next)
            else await saveGlobal(next)
            setEditing(null)
          }}
        />
      )}
      {output && (
        <Modal title={`${output.title} · 退出码 ${output.code ?? '?'}`} onClose={() => setOutput(null)} width={820}>
          <pre className="log tall">{output.text}</pre>
        </Modal>
      )}
    </div>
  )
}

function SnippetEditor(props: { snippet: Snippet; onClose: () => void; onSave: (s: Snippet) => Promise<void> }) {
  const [s, setS] = useState(props.snippet)
  const requestClose = useGuardedClose(s.name !== props.snippet.name || s.command !== props.snippet.command, props.onClose)
  return (
    <Modal
      title="快捷命令"
      onClose={requestClose}
      footer={
        <>
          <button className="btn" onClick={props.onClose}>
            取消
          </button>
          <AsyncButton
            className="primary"
            disabled={!s.command.trim()}
            onClick={() => props.onSave({ ...s, name: s.name.trim() || s.command.trim().slice(0, 30) })}
          >
            保存
          </AsyncButton>
        </>
      }
    >
      <div className="form-grid">
        <Field label="名称" wide>
          <input className="input" value={s.name} onChange={(e) => setS({ ...s, name: e.target.value })} />
        </Field>
        <Field label="命令" wide hint="「终端运行」会在新终端里输入这条命令；「获取输出」在后台执行并显示结果">
          <textarea className="input mono" rows={4} value={s.command} onChange={(e) => setS({ ...s, command: e.target.value })} />
        </Field>
      </div>
    </Modal>
  )
}
