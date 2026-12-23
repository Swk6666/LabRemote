// 通过 SSH 执行 docker 命令管理远程容器
import type { ComposeProject, ContainerInfo, ContainerStats, ImageInfo } from '../shared/types'
import { exec, q } from './ssh'
import { store } from './store'
import { markValue } from './marker'
import { MARK_VAR } from './usage-parse'

const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9_.\-:/@]*$/

function dockerCmd(hostId: string): string {
  return (store.getHost(hostId).dockerCmd || 'docker').trim()
}

function checkRef(ref: string): string {
  if (!SAFE_REF.test(ref)) throw new Error(`非法的容器/镜像名：${ref}`)
  return ref
}

function explain(stderr: string, dc: string): string {
  if (/permission denied.*docker\.sock/i.test(stderr))
    return '没有权限访问 Docker：请在服务器上执行 `sudo usermod -aG docker $USER` 后重新登录，或在主机设置里把 Docker 命令改为 `sudo -n docker`（需配置免密 sudo）'
  if (/command not found|not found/i.test(stderr) && !/No such/i.test(stderr)) return `服务器上找不到 ${dc} 命令`
  if (/sudo: a password is required|a terminal is required/i.test(stderr))
    return 'sudo 需要密码：请为 docker 配置免密 sudo，或把用户加入 docker 组'
  return stderr.trim()
}

async function run(hostId: string, args: string, timeoutMs = 30000): Promise<string> {
  const dc = dockerCmd(hostId)
  const r = await exec(hostId, `${dc} ${args}`, { timeoutMs })
  if (r.code !== 0) throw new Error(explain(r.stderr || r.stdout, dc) || `docker 命令失败 (code ${r.code})`)
  return r.stdout
}

function parseJsonLines<T>(text: string): T[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l) as T
      } catch {
        return null
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null) as T[]
}

export async function listContainers(hostId: string): Promise<ContainerInfo[]> {
  return parseJsonLines<ContainerInfo>(await run(hostId, `ps -a --format '{{json .}}'`))
}

export async function containerStats(hostId: string): Promise<ContainerStats[]> {
  return parseJsonLines<ContainerStats>(await run(hostId, `stats --no-stream --format '{{json .}}'`, 40000))
}

export async function listImages(hostId: string): Promise<ImageInfo[]> {
  return parseJsonLines<ImageInfo>(await run(hostId, `images --format '{{json .}}'`))
}

const ACTIONS = ['start', 'stop', 'restart', 'pause', 'unpause', 'rm', 'kill'] as const
export type ContainerAction = (typeof ACTIONS)[number]

export async function containerAction(hostId: string, id: string, action: ContainerAction): Promise<string> {
  if (!ACTIONS.includes(action)) throw new Error('不支持的操作')
  const flag = action === 'rm' ? ' -f' : ''
  return run(hostId, `${action}${flag} ${checkRef(id)}`, 90000)
}

export async function removeImage(hostId: string, id: string): Promise<string> {
  return run(hostId, `rmi ${checkRef(id)}`, 60000)
}

export async function inspect(hostId: string, id: string): Promise<string> {
  const out = await run(hostId, `inspect ${checkRef(id)}`)
  try {
    return JSON.stringify(JSON.parse(out), null, 2)
  } catch {
    return out
  }
}

export async function composeList(hostId: string): Promise<ComposeProject[]> {
  try {
    const out = await run(hostId, `compose ls -a --format json`)
    const arr = JSON.parse(out || '[]')
    return Array.isArray(arr) ? arr : []
  } catch (e) {
    // 没有安装 compose 插件时不算错误
    if (e instanceof Error && /compose|unknown/i.test(e.message)) return []
    throw e
  }
}

const COMPOSE_ACTIONS = ['up', 'stop', 'restart', 'down', 'pull'] as const
export type ComposeAction = (typeof COMPOSE_ACTIONS)[number]

/** 返回需要在终端里执行的 compose 命令（让用户能看到完整输出） */
export function composeCommand(hostId: string, project: ComposeProject, action: ComposeAction): string {
  if (!COMPOSE_ACTIONS.includes(action)) throw new Error('不支持的操作')
  const dc = dockerCmd(hostId)
  const files = (project.ConfigFiles || '')
    .split(',')
    .map((f) => f.trim())
    .filter(Boolean)
    .map((f) => `-f ${q(f)}`)
    .join(' ')
  const target = files || `-p ${q(project.Name)}`
  const sub = action === 'up' ? 'up -d' : action
  return `${dc} compose ${target} ${sub}`
}

export function logsCommand(hostId: string, id: string, tail = 300): string {
  return `${dockerCmd(hostId)} logs -f --tail ${Math.max(1, Math.floor(tail))} ${checkRef(id)}`
}

export function shellCommand(hostId: string, id: string, user?: string): string {
  const u = user ? `-u ${checkRef(user)} ` : ''
  // 优先 bash，没有就用 sh
  return `${dockerCmd(hostId)} exec -it -e ${MARK_VAR}=${markValue('c', hostId)} ${u}${checkRef(id)} sh -c 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'`
}

export function pullCommand(hostId: string, image: string): string {
  return `${dockerCmd(hostId)} pull ${checkRef(image)}`
}
