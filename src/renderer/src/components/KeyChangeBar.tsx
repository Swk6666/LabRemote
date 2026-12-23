// 公用机的主机指纹和记录的不一样：可能是重装了系统，也可能是冒充的，用户核对过才更新
import type { HostConfig } from '../../../shared/types'
import { api } from '../api'
import { useApp } from '../context'
import { AsyncButton, Icon, useUi } from './ui'

export function KeyChangeBar({ host }: { host: HostConfig }) {
  const { keyChanges, refreshProbes } = useApp()
  const { toast, confirm } = useUi()
  const c = keyChanges.find((x) => x.hostId === host.id)
  if (!c) return null
  return (
    <div className="disc-bar error">
      <Icon name="alert" />
      <div className="disc-text">
        <b>这台公用机的主机指纹变了，先不要登录</b>
        <div className="muted small">
          可能是重装了系统，也可能是有人在共享组「{c.groupName}」里冒充它。请先问管理这台机器的人，指纹对得上再更新；确认之前，LabRemote 不会采用它的新地址（{c.address}）和新指纹。
        </div>
        <div className="small fingerprints">
          <span className="muted">原来的</span>
          <span className="mono">{c.oldFingerprint}</span>
          <span className="muted">现在的</span>
          <span className="mono">{c.newFingerprint}</span>
        </div>
      </div>
      <AsyncButton className="small" onClick={() => api.shared.answerKeyChange(host.id, c.newFingerprint, false)}>
        不更新
      </AsyncButton>
      <AsyncButton
        className="small"
        onClick={async () => {
          if (
            !(await confirm('已经和管理员核对过新的指纹了吗？更新以后，就会用你的密钥或密码登录这台机器。', {
              title: '更新主机指纹',
              okText: '核对过了，更新',
              danger: true
            }))
          )
            return
          await api.shared.answerKeyChange(host.id, c.newFingerprint, true)
          toast('已更新主机指纹', 'ok')
          refreshProbes(true)
        }}
      >
        更新指纹…
      </AsyncButton>
    </div>
  )
}
