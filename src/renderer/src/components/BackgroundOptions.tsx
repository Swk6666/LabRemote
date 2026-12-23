// 关掉窗口后留在托盘、登录后自动启动：「系统集成」和「公用服务器」两处共用
import { useEffect, useState } from 'react'
import type { BackgroundStatus } from '../../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../context'
import { useUi } from './ui'

export function BackgroundOptions() {
  const { settings } = useApp()
  const { toast } = useUi()
  const [st, setSt] = useState<BackgroundStatus | null>(null)
  // 开关公用服务器会改变「留在托盘」的默认值
  useEffect(() => {
    void api.sys.background().then(setSt)
  }, [settings.keepRunning, !!settings.sharedHostServer])
  if (!st) return null
  const set = (patch: Partial<BackgroundStatus>): void =>
    void api.sys.setBackground(patch).then(setSt, (e) => toast(errMsg(e), 'error'))
  return (
    <div className="bg-options">
      {st.tray && (
        <label className="check">
          <input type="checkbox" checked={st.keepRunning} onChange={(e) => set({ keepRunning: e.target.checked })} /> 关掉窗口后继续在后台运行（留在系统托盘）
        </label>
      )}
      <label className="check">
        <input type="checkbox" checked={st.autostart} onChange={(e) => set({ autostart: e.target.checked })} /> 登录桌面后自动启动，不打开窗口
      </label>
    </div>
  )
}
