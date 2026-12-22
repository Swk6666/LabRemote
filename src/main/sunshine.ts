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

export async function sunshineRequest(
  hostId: string,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 15000
): Promise<ApiResponse> {
  const host = store.getHost(hostId)
  const sun = host.sunshine
  if (!sun.username || !sun.password) throw new Error('未填写 Sunshine Web 账号密码（主机设置 → Sunshine）')
  const port = sun.webPort || 47990
  const stream = await forwardOut(hostId, '127.0.0.1', port)
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<ApiResponse>((resolve, reject) => {
    const agent = new https.Agent({ keepAlive: false })
    agent.createConnection = () => tls.connect({ socket: stream, rejectUnauthorized: false })
    const cleanup = (): void => {
      try {
        agent.destroy()
      } catch {
        /* ignore */
      }
      try {
        stream.destroy()
      } catch {
        /* ignore */
      }
    }
    const req = https.request(
      {
        agent,
        method,
        host: '127.0.0.1',
        port,
        path,
        rejectUnauthorized: false,
        headers: {
          Authorization: 'Basic ' + Buffer.from(`${sun.username}:${sun.password}`).toString('base64'),
          Connection: 'close',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (d: Buffer) => chunks.push(d))
        res.on('end', () => {
          cleanup()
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
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Sunshine API 请求超时')))
    req.on('error', (e) => {
      cleanup()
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

/** 列出新版 Sunshine (v2026+) 当前挂起的配对会话 ID；旧版不支持 GET /api/pin 时返回空数组 */
export async function listPendingPairings(hostId: string): Promise<string[]> {
  const r = await sunshineRequest(hostId, 'GET', '/api/pin')
  if (r.status === 401) throw new Error('Sunshine 账号或密码错误')
  if (r.status >= 400) return []
  const j = r.json as { pairings?: { id?: string }[] } | undefined
  return (j?.pairings ?? []).map((p) => p?.id).filter((id): id is string => typeof id === 'string' && !!id)
}

/** 清理新版 Sunshine 上残留的未完成配对会话（避免报 409 A pairing session already exists） */
export async function clearPendingPairings(hostId: string): Promise<void> {
  const ids = await listPendingPairings(hostId)
  for (const pairing_id of ids) {
    await sunshineRequest(hostId, 'DELETE', '/api/pin', { pairing_id }).catch(() => {})
  }
}

/** 把 Moonlight 显示的 PIN 提交给 Sunshine（自动兼容新版 v2026 pairing_id 协议与旧版协议）。返回 true 表示 Sunshine 接受了 */
export async function submitPin(hostId: string, pin: string): Promise<boolean> {
  const name = `LabRemote-${hostname()}`
  const rGet = await sunshineRequest(hostId, 'GET', '/api/pin')
  if (rGet.status === 401) throw new Error('Sunshine 账号或密码错误')
  if (rGet.status === 200) {
    const j = rGet.json as { pairings?: { id?: string }[] } | undefined
    const ids = (j?.pairings ?? []).map((p) => p?.id).filter((id): id is string => typeof id === 'string' && !!id)
    if (!ids.length) return false
    // 优先提交最新建立的配对会话；Sunshine POST /api/pin 会等待最多 ping_timeout(默认10s)，给足 20s 超时
    for (const pairing_id of [...ids].reverse()) {
      const r = await sunshineRequest(hostId, 'POST', '/api/pin', { pairing_id, pin, name }, 20000)
      if (r.status === 401) throw new Error('Sunshine 账号或密码错误')
      const res = r.json as { status?: unknown } | undefined
      if (r.status < 400 && isTrue(res?.status)) return true
    }
    return false
  }
  if (rGet.status !== 404 && rGet.status !== 405) {
    throw new Error(`Sunshine 返回错误 ${rGet.status}：${rGet.body.slice(0, 200)}`)
  }
  // 兼容旧版 Sunshine（不支持 GET /api/pin）
  const r = await sunshineRequest(hostId, 'POST', '/api/pin', { pin, name }, 20000)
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

/** 通过 Sunshine Web API 结束当前挂起或运行中的应用会话（清理残留 SUNSHINE_SERVER_BUSY 状态） */
export async function closeSunshineApp(hostId: string): Promise<boolean> {
  const r = await sunshineRequest(hostId, 'POST', '/api/apps/close', {}, 8000)
  if (r.status === 401) return false
  const j = r.json as { status?: unknown } | undefined
  return r.status < 400 && (j?.status === undefined || isTrue(j.status))
}
