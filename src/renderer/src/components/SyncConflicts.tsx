// 同步时发现两台电脑都改过同一处：列出两份，让用户挑
import type { SyncConflict, SyncConflictSide } from '../../../shared/types'
import { api, formatTime } from '../api'
import { useApp } from '../context'
import { AsyncButton, Modal } from './ui'

export function SyncConflictsModal({ onClose }: { onClose: () => void }) {
  const list = useApp().config.syncConflicts ?? []
  return (
    <Modal title="同步冲突" onClose={onClose} width={620}>
      {list.length ? (
        <>
          <p className="muted small conflict-intro">
            下面这些地方，两台电脑在互相同步之前都改过。现在用的是较新的那份，另一份还留着。处理结果会同步到你的其他电脑。
          </p>
          {list.map((c) => (
            <ConflictCard key={c.id} c={c} />
          ))}
        </>
      ) : (
        <p className="muted">都处理好了，没有冲突。</p>
      )}
    </Modal>
  )
}

function ConflictCard({ c }: { c: SyncConflict }) {
  return (
    <div className="conflict-card">
      <b>
        {c.hostName ? `${c.hostName} · ` : ''}
        {c.what}
      </b>
      <div className="conflict-sides">
        <Side side={c.current} label="现在用的" />
        <Side side={c.other} label="没用上的" />
      </div>
      <div className="row">
        <span className="flex1" />
        <AsyncButton className="small" onClick={() => api.config.resolveConflict(c.id, true)}>
          改用没用上的
        </AsyncButton>
        <AsyncButton className="small primary" onClick={() => api.config.resolveConflict(c.id, false)}>
          保持现在的
        </AsyncButton>
      </div>
    </div>
  )
}

function Side({ side, label }: { side: SyncConflictSide; label: string }) {
  return (
    <div>
      <div className="muted small">
        {label} · {side.device} · {formatTime(side.at)}
      </div>
      <div className="conflict-value">{side.text}</div>
    </div>
  )
}
