// 远程桌面的连接质量：串流时每秒测一次到那台电脑的往返延迟（连 Sunshine 的端口，只握手、不发数据，
// 走的是 Moonlight 用的同一个地址），算出抖动和丢包；再加上 Moonlight 日志里的画面格式和「网络跟不上」的报告
import net from 'node:net'
import { lookup } from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import type { StreamQuality } from '../shared/types'

/** Sunshine 的 HTTP 端口：Moonlight 连接时也要用它，所以能用远程桌面就一定连得上（测试时可以换） */
const PROBE_PORT = Number(process.env['LABREMOTE_STREAM_PROBE_PORT']) || 47989
const EVERY = 1000
/** 1 秒没回应就算丢了（握手包丢了要等 1 秒才重发） */
const TIMEOUT = 1000
/** 曲线显示最近一分钟 */
const KEEP = 60
/** 延迟、抖动看最近 10 秒，丢包看最近 30 秒 */
const RECENT = 10
const LOSS_WINDOW = 30

/** update：hostId、评级有没有变化（悬浮球上的小圆点跟着变） */
export const qualityEvents = new EventEmitter()

interface Watch {
  hostId: string
  host: string
  route?: string
  /** 解析好的 IP（主机名只解析一次，不把查 DNS 的时间算进延迟） */
  ip?: string
  samples: (number | null)[]
  timer: NodeJS.Timeout
  busy: boolean
  level: StreamQuality['level']
  moonlightPoor: boolean
  video?: StreamQuality['video']
  bitrate?: number
}

const watches = new Map<string, Watch>()

const round1 = (v: number): number => Math.round(v * 10) / 10

/** 一次 TCP 握手的往返时间；端口没开（对方回了拒绝）也是一次完整的往返，照样算 */
function measure(host: string): Promise<number | null> {
  return new Promise((resolve) => {
    const start = performance.now()
    const sock = net.connect({ host, port: PROBE_PORT })
    let settled = false
    const done = (v: number | null): void => {
      if (settled) return
      settled = true
      sock.destroy()
      resolve(v === null ? null : round1(v))
    }
    sock.setTimeout(TIMEOUT, () => done(null))
    sock.once('connect', () => done(performance.now() - start))
    sock.once('error', (e: NodeJS.ErrnoException) => done(e.code === 'ECONNREFUSED' ? performance.now() - start : null))
  })
}

/** 按最近的测量结果评级（单独拿出来方便测试） */
export function summarize(samples: (number | null)[], moonlightPoor: boolean): Omit<StreamQuality, 'samples' | 'video' | 'bitrate' | 'route'> {
  const recent = samples.slice(-RECENT)
  const ok = recent.filter((v): v is number => v !== null)
  const lossPart = samples.slice(-LOSS_WINDOW)
  const loss = lossPart.length ? lossPart.filter((v) => v === null).length / lossPart.length : 0
  const last = samples.at(-1)
  const avg = ok.length ? round1(ok.reduce((a, b) => a + b, 0) / ok.length) : undefined
  let jitter: number | undefined
  if (ok.length >= 2) {
    let sum = 0
    for (let i = 1; i < ok.length; i++) sum += Math.abs(ok[i] - ok[i - 1])
    jitter = round1(sum / (ok.length - 1))
  }
  const peak = ok.length ? Math.max(...ok) : undefined
  const base = { rtt: last ?? undefined, avg, jitter, peak, loss: Math.round(loss * 1000) / 1000, moonlightPoor: moonlightPoor || undefined }

  // Moonlight 自己发现网络跟不上（画面丢包）：这是最直接的，优先看它
  if (moonlightPoor) return { ...base, level: 'poor', reason: 'moonlight' }
  if (samples.length >= 5 && samples.slice(-5).every((v) => v === null)) return { ...base, level: 'unreachable' }
  if (samples.length < 3) return { ...base, level: 'measuring' }
  const a = avg ?? 0
  const j = jitter ?? 0
  // 偶尔跳一下：比平均高出 40 ms 以上（Wi-Fi 常见；一直都高的算延迟高，不算这个）
  const spike = (peak ?? 0) - a > 40
  const level: StreamQuality['level'] = loss >= 0.1 || a > 100 || j > 40 ? 'poor' : loss > 0.02 || a > 40 || j > 12 || spike ? 'fair' : 'good'
  if (level === 'good') return { ...base, level }
  const reason: StreamQuality['reason'] = loss > 0.02 ? 'loss' : j > 12 || spike ? 'jitter' : 'latency'
  return { ...base, level, reason }
}

function emit(w: Watch): void {
  const s = summarize(w.samples, w.moonlightPoor)
  const changed = s.level !== w.level
  w.level = s.level
  qualityEvents.emit('update', w.hostId, changed)
}

async function tick(w: Watch): Promise<void> {
  if (w.busy) return
  w.busy = true
  try {
    const host = w.host
    let ip = w.ip
    if (!ip) {
      // 查不到（例如 DNS 暂时不通）就直接连主机名，下次再查
      ip = await lookup(host).then((r) => r.address).catch(() => undefined)
      if (ip && w.host === host) w.ip = ip
    }
    const rtt = await measure(ip ?? host)
    if (watches.get(w.hostId) !== w) return
    w.samples.push(rtt)
    if (w.samples.length > KEEP) w.samples.shift()
    emit(w)
  } finally {
    w.busy = false
  }
}

/** 开始（或者换了地址后继续）测这台电脑；换设置重新连接时不中断，曲线接着画 */
export function startWatch(hostId: string, host: string, route?: string): void {
  const cur = watches.get(hostId)
  if (cur) {
    if (cur.host !== host) {
      cur.host = host
      cur.ip = undefined
    }
    cur.route = route
    return
  }
  const w: Watch = { hostId, host, route, samples: [], busy: false, level: 'measuring', moonlightPoor: false, timer: setInterval(() => void tick(w), EVERY) }
  watches.set(hostId, w)
  void tick(w)
}

export function stopWatch(hostId: string): void {
  const w = watches.get(hostId)
  if (!w) return
  clearInterval(w.timer)
  watches.delete(hostId)
}

/** 新开了一个 Moonlight 进程（换设置重新连接）：它报告的画面和网络情况从头算 */
export function newProcess(hostId: string): void {
  const w = watches.get(hostId)
  if (!w) return
  w.video = undefined
  w.bitrate = undefined
  if (w.moonlightPoor) {
    w.moonlightPoor = false
    emit(w)
  }
}

/** Moonlight 的视频格式（moonlight-common-c 的 VIDEO_FORMAT_*） */
function codecOf(format: number): Pick<NonNullable<StreamQuality['video']>, 'codec' | 'tenBit' | 'yuv444'> {
  const codec = format & 0xf000 ? 'AV1' : format & 0x0f00 ? 'HEVC' : 'H.264'
  return { codec, tenBit: (format & 0xaa00) !== 0, yuv444: (format & 0xcc04) !== 0 }
}

const VIDEO_LINE = /Video stream is (\d+)x(\d+)x(\d+) \(format 0x([0-9a-f]+)\)/i
const BITRATE_LINE = /Video bitrate: (\d+) kbps/
/** 0 正常；1 网络跟不上（Moonlight 会在画面上提示「Slow connection to PC」） */
const STATUS_LINE = /Connection status update: (\d+)/

/** Moonlight 输出的一行日志 */
export function logLine(hostId: string, line: string): void {
  const w = watches.get(hostId)
  if (!w) return
  let m = VIDEO_LINE.exec(line)
  if (m) {
    w.video = { width: Number(m[1]), height: Number(m[2]), fps: Number(m[3]), ...codecOf(parseInt(m[4], 16)) }
    return emit(w)
  }
  m = BITRATE_LINE.exec(line)
  if (m) {
    w.bitrate = Number(m[1])
    return emit(w)
  }
  m = STATUS_LINE.exec(line)
  if (m) {
    const poor = m[1] === '1'
    if (poor !== w.moonlightPoor) {
      w.moonlightPoor = poor
      emit(w)
    }
  }
}

export function snapshot(hostId: string): StreamQuality | undefined {
  const w = watches.get(hostId)
  if (!w) return undefined
  return { ...summarize(w.samples, w.moonlightPoor), samples: [...w.samples], video: w.video, bitrate: w.bitrate, route: w.route }
}
