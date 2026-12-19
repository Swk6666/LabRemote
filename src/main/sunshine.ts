// 通过 SSH 隧道访问服务器本机的 Sunshine Web API（不需要把 47990 暴露到网络上）
import https from 'node:https'
import tls from 'node:tls'
import { hostname } from 'node:os'
import { forwardOut } from './ssh'
import { store } from './store'

interface ApiResponse {
  status: number
  body: string
  json?: unknown
}

export async function sunshineRequest(hostId: string, method: string, path: string, body?: unknown): Promise<ApiResponse> {
  const host = store.getHost(hostId)
  const sun = host.sunshine
  if (!sun.username || !sun.password) throw new Error('未填写 Sunshine Web 账号密码（主机设置 → Sunshine）')
  const port = sun.webPort || 47990
  const stream = await forwardOut(hostId, '127.0.0.1', port)
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<ApiResponse>((resolve, reject) => {
    const req = https.request(
      {
        method,
        host: '127.0.0.1',
        port,
        path,
        rejectUnauthorized: false,
        headers: {
          Authorization: 'Basic ' + Buffer.from(`${sun.username}:${sun.password}`).toString('base64'),
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
        },
        createConnection: () => tls.connect({ socket: stream, rejectUnauthorized: false })
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (d: Buffer) => chunks.push(d))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: unknown
          try {
            json = JSON.parse(text)
          } catch {
            /* 非 JSON */
          }
          resolve({ status: res.statusCode ?? 0, body: text, json })
        })
      }
    )
    req.setTimeout(10000, () => req.destroy(new Error('Sunshine API 请求超时')))
    req.on('error', (e) => {
      const msg = /ECONNREFUSED|Channel open failure|Connection refused/i.test(e.message)
        ? `服务器上的 Sunshine Web 端口 ${port} 无法连接，Sunshine 可能没有运行`
        : e.message
      reject(new Error(msg))
    })
    req.end(payload)
  })
}

function isTrue(v: unknown): boolean {
  return v === true || v === 'true'
}

/** 把 Moonlight 显示的 PIN 提交给 Sunshine。返回 true 表示 Sunshine 接受了 */
export async function submitPin(hostId: string, pin: string): Promise<boolean> {
  const r = await sunshineRequest(hostId, 'POST', '/api/pin', { pin, name: `LabRemote-${hostname()}` })
  if (r.status === 401) throw new Error('Sunshine 账号或密码错误')
  if (r.status >= 400) throw new Error(`Sunshine 返回错误 ${r.status}：${r.body.slice(0, 200)}`)
  const j = r.json as { status?: unknown } | undefined
  return isTrue(j?.status)
}

export async function listSunshineApps(hostId: string): Promise<string[]> {
  const r = await sunshineRequest(hostId, 'GET', '/api/apps')
  if (r.status === 401) throw new Error('Sunshine 账号或密码错误')
  const j = r.json as { apps?: { name: string }[] } | undefined
  return (j?.apps ?? []).map((a) => a.name)
}

export async function listSunshineClients(hostId: string): Promise<{ name: string; uuid: string }[]> {
  const r = await sunshineRequest(hostId, 'GET', '/api/clients/list')
  const j = r.json as { named_certs?: { name: string; uuid: string }[] } | undefined
  return j?.named_certs ?? []
}
