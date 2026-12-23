// 用公用机之前要填真名：主进程和界面共用的规则
import type { HostConfig } from './types'

/** 出现在错误信息开头，界面据此弹窗让用户填，填完接着做刚才的操作 */
export const NEED_REAL_NAME = '使用公用机前要先填写真名'

/** 输入法可能在字之间带上空格 */
export const normalizeName = (s: string): string => s.replace(/\s+/g, '')

/** 两个或三个汉字 */
export const isRealName = (s: string | undefined): s is string => /^\p{Script=Han}{2,3}$/u.test(s ?? '')

type HostFlags = Pick<HostConfig, 'isSharedHost' | 'sharedGroupId' | 'isAdmin'>

export const isPublicMachine = (h: HostFlags): boolean => !!(h.isSharedHost || h.sharedGroupId)

/** 管理员自己不用填 */
export const needsRealName = (h: HostFlags, name: string | undefined): boolean => isPublicMachine(h) && !h.isAdmin && !isRealName(name)

/** 会在那台机器上运行程序、改动东西的操作（写法是 IPC 通道名，也就是 api.<组>.<函数>）；只是查看状态的不算 */
export const CONTROL_CALLS = [
  'term:open',
  'ssh:exec',
  'tmux:kill',
  'tmux:rename',
  'docker:action',
  'docker:removeImage',
  'docker:shellCommand',
  'docker:composeCommand',
  'docker:pullCommand',
  'sftp:mkdir',
  'sftp:rename',
  'sftp:remove',
  'sftp:writeText',
  'sftp:uploadDialog',
  'sftp:uploadPaths',
  'moonlight:stream',
  'moonlight:restartSunshine',
  'sys:openVSCode',
  'sys:openSystemTerminal'
] as const
