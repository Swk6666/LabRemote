// 「谁在用」的身份标记：LabRemote 打开终端、进容器、执行命令时，带上一个环境变量说明是谁、哪台电脑。
// 从里面启动的程序会一直带着它，管理员据此知道进程是谁启动的（见 usage.ts）。
// 名字用 LC_ 开头，是因为 sshd 默认只接受 LANG 和 LC_*，这样服务器上不用改任何设置。
import { hostname, userInfo } from 'node:os'
import { isPublicMachine, isRealName, NEED_REAL_NAME, needsRealName } from '../shared/real-name'
import { store } from './store'
import { encodeMark, MARK_VAR, type MarkVia } from './usage-parse'

/** 这台电脑的称呼，和自动生成的 SSH 密钥的备注是同一个写法，两种认法能对上 */
export const thisComputer = (): string => `${userInfo().username}@${hostname()}`

/** 真名只告诉公用机，自己的其他主机只带电脑名 */
export function markValue(via: MarkVia, hostId: string): string {
  const name = store.getSettings().memberName
  return encodeMark(via, isPublicMachine(store.getHost(hostId)) && isRealName(name) ? name : '', thisComputer())
}

/** 直接打开的终端、直接执行的命令用的环境变量 */
export const markEnv = (hostId: string): Record<string, string> => ({ [MARK_VAR]: markValue('d', hostId) })

/** 在公用机上动手之前必须填过真名；界面看到这个错误会弹窗 */
export function requireRealName(hostId: string): void {
  if (needsRealName(store.getHost(hostId), store.getSettings().memberName))
    throw new Error(`${NEED_REAL_NAME}（两个或三个汉字）。命令行里可以运行：labremote settings set realName 张三`)
}
