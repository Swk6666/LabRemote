// 一键安装 Moonlight：远程桌面按钮和 Moonlight 卡片共用
import { useCallback, useEffect, useState } from 'react'
import type { MoonlightInstallProgress } from '../../../shared/types'
import { api, errMsg, formatBytes } from '../api'
import { useUi } from './ui'

export function installText(p: MoonlightInstallProgress | null): string | null {
  if (!p) return null
  if (p.phase === 'download') {
    if (!p.received) return p.message ?? '正在下载 Moonlight'
    return p.total ? `正在下载 ${formatBytes(p.received)} / ${formatBytes(p.total)}` : `正在下载 ${formatBytes(p.received)}`
  }
  if (p.phase === 'install') return '正在安装…'
  return null
}

/** 安装进度（任何地方发起的安装都会显示）和发起安装的函数；失败时提示改从官网下载 */
export function useMoonlightInstall(): { install: () => Promise<boolean>; progress: string | null } {
  const { toast, confirm } = useUi()
  const [p, setP] = useState<MoonlightInstallProgress | null>(null)
  useEffect(() => api.moonlight.onInstallProgress((x) => setP(x.phase === 'done' || x.phase === 'error' ? null : x)), [])
  const install = useCallback(async (): Promise<boolean> => {
    try {
      toast(await api.moonlight.install(), 'ok')
      return true
    } catch (e) {
      setP(null)
      const msg = (
        <>
          {errMsg(e)}
          <br />
          可以打开 Moonlight 的官网下载页手动安装。
        </>
      )
      if (await confirm(msg, { title: '自动安装没有成功', okText: '打开下载页' }))
        await api.sys.openExternal('https://github.com/moonlight-stream/moonlight-qt/releases/latest')
      return false
    }
  }, [toast, confirm])
  return { install, progress: installText(p) }
}
