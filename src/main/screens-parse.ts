// 远程桌面里切换那台电脑的屏幕：Sunshine 的快捷键 Ctrl+Alt+Shift+F1～F12 切到它屏幕列表里的第 1～12 个。
// 这里从那台电脑上 Sunshine 的日志（Linux 上再加 xrandr 的输出）看出每个 F 键对应哪块屏幕；
// 只做解析、不连网，可以单独测试。
//
// 列表怎么排，要看 Sunshine 用什么截屏：
// - X11：xrandr 列出的每个接口都算一个，没接屏幕的也算（所以常常不是从 F1 开始）；
//   选到没接屏幕的接口，Sunshine 就传整个桌面（所有屏幕拼在一起）
// - Windows：正在用的屏幕，先按显卡、再按接口排；第一个总是主屏（DXGI 先列出主屏所在的显卡和接口）
// - wlroots（Sway 等）：合成器的所有输出，按日志里列出的顺序
// - KMS 等：数的是显卡的图层，和屏幕对不上，只能按顺序试
import type { HostOS, RemoteScreen, RemoteScreens } from '../shared/types'

/** Sunshine 认 F1～F13：排在更后面的屏幕用键盘切不到 */
const MAX_KEY = 13

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

const size = (r: Rect): string => `${r.w}×${r.h}`
const lines = (text: string): string[] => text.split(/\r?\n/)

/** Sunshine 最后一次用的截屏方式：X11、KMS、Wayland's protocol、NvFBC、XDG portal、KWin ScreenCast */
export function captureBackend(log: string): string | undefined {
  let last: string | undefined
  for (const l of lines(log)) {
    const m = /Screencasting with (.+?)\s*$/.exec(l)
    if (m) last = m[1]
  }
  return last
}

// ---------- 屏幕的摆放 ----------

/**
 * 几块屏幕各在哪，和按摆放的顺序：左右排开的叫左边 / 中间 / 右边，上下叠着的叫上面 / 中间 / 下面，
 * 四块以上数第几块；有重叠（镜像、田字形等）看不出来时返回 null
 */
export function arrange(rects: Rect[]): { labels: string[]; order: number[] } | null {
  const n = rects.length
  if (n < 2) return null
  for (const axis of ['x', 'y'] as const) {
    const len = axis === 'x' ? 'w' : 'h'
    const order = rects.map((_, i) => i).sort((a, b) => rects[a][axis] - rects[b][axis])
    // 一块挨一块排开：后一块的起点不早于前一块的终点
    if (!order.every((i, k) => k === 0 || rects[i][axis] >= rects[order[k - 1]][axis] + rects[order[k - 1]][len])) continue
    const names =
      n === 2
        ? axis === 'x'
          ? ['左边', '右边']
          : ['上面', '下面']
        : n === 3
          ? axis === 'x'
            ? ['左边', '中间', '右边']
            : ['上面', '中间', '下面']
          : order.map((_, k) => `${axis === 'x' ? '从左数' : '从上数'}第 ${k + 1} 块`)
    const labels: string[] = new Array(n)
    order.forEach((i, k) => (labels[i] = names[k]))
    return { labels, order }
  }
  return null
}

// ---------- X11 ----------

interface X11Output {
  /** 从 0 数，加一就是 F 几 */
  index: number
  name: string
  connected: boolean
}

/**
 * Sunshine 最后一次列出的接口：「Detected display: HDMI-0 (id: 4)HDMI-0 connected: true」
 * （这一版会把名字打两遍；修好以后少一遍也认得）
 */
export function x11Outputs(log: string): X11Output[] {
  let list: X11Output[] = []
  for (const l of lines(log)) {
    if (/Detecting displays/.test(l)) {
      list = []
      continue
    }
    const m = /Detected display: (\S+) \(id: (\d+)\).*?connected: (\w+)/.exec(l)
    if (!m) continue
    const index = Number(m[2])
    if (index === 0) list = []
    list.push({ index, name: m[1], connected: m[3] === 'true' || m[3] === '1' })
  }
  // id 应该是 0、1、2……连着的；不是的话日志不完整，不能用
  return list.every((o, i) => o.index === i) ? list : []
}

/**
 * 每个接口最后一次被传时的位置（「Streaming display: HDMI-0 with res 5120x2880 offset by 5120x0」），
 * 和现在传的是哪个：null 是整个桌面（选到了没接屏幕的接口），undefined 是看不出来
 */
function x11Streamed(log: string): { rects: Map<string, Rect>; current?: string | null } {
  const rects = new Map<string, Rect>()
  let current: string | null | undefined
  for (const l of lines(log)) {
    const m = /Streaming display: (\S+) with res (\d+)x(\d+) offset by (-?\d+)x(-?\d+)/.exec(l)
    if (m) {
      rects.set(m[1], { w: Number(m[2]), h: Number(m[3]), x: Number(m[4]), y: Number(m[5]) })
      current = m[1]
    } else if (/defaulting to recording entire virtual desktop/.test(l)) current = null
  }
  return { rects, current }
}

export interface XrandrOutput {
  name: string
  connected: boolean
  primary: boolean
  /** 开着的接口才有（没接屏幕、或者在设置里关掉了的没有） */
  rect?: Rect
}

/** xrandr --query 里每个接口的那一行：「HDMI-0 connected primary 5120x2880+5120+0 (normal left …」 */
export function parseXrandr(text: string): XrandrOutput[] {
  const out: XrandrOutput[] = []
  for (const l of lines(text)) {
    const m = /^(\S+) (connected|disconnected)( primary)?(?: (\d+)x(\d+)\+(-?\d+)\+(-?\d+))?/.exec(l)
    if (!m) continue
    out.push({
      name: m[1],
      connected: m[2] === 'connected',
      primary: !!m[3],
      rect: m[4] ? { w: Number(m[4]), h: Number(m[5]), x: Number(m[6]), y: Number(m[7]) } : undefined
    })
  }
  return out
}

function x11Screens(log: string, xrandr: string): RemoteScreens | null {
  const list = x11Outputs(log)
  if (!list.length) return null
  const live = new Map(parseXrandr(xrandr).map((o) => [o.name, o]))
  const streamed = x11Streamed(log)
  // 每个接口现在是不是一块开着的屏幕：有 xrandr 就看 xrandr（是现在的情况），没有就看 Sunshine 列出时接没接
  const outs = list.map((o) => {
    const x = live.get(o.name)
    return x
      ? { ...o, screen: x.connected && !!x.rect, rect: x.connected ? x.rect : undefined, primary: x.primary }
      : { ...o, screen: o.connected, rect: o.connected ? streamed.rects.get(o.name) : undefined, primary: false }
  })
  const shown = outs.filter((o) => o.screen && o.index < MAX_KEY)
  if (!shown.length) return null
  const rects = shown.map((o) => o.rect)
  const ar = rects.every((r): r is Rect => !!r) ? arrange(rects) : null
  const rows: RemoteScreen[] = shown.map((o, i) => {
    const label = [ar?.labels[i], o.primary ? '主屏' : ''].filter(Boolean).join(' · ')
    return {
      keys: [o.index + 1],
      label: label || o.name,
      detail: [label ? o.name : '', o.rect ? size(o.rect) : ''].filter(Boolean).join(' · ') || undefined,
      current: streamed.current === o.name || undefined
    }
  })
  // 按屏幕的摆放从左到右（或从上到下）列
  const screens = ar ? ar.order.map((i) => rows[i]) : rows
  // 没接屏幕的接口：选它 Sunshine 就传整个桌面
  const empty = outs.find((o) => !o.screen && o.index < MAX_KEY)
  if (empty && shown.length > 1) {
    screens.push({
      keys: [empty.index + 1],
      label: `整个桌面（${shown.length} 块屏一起）`,
      detail: '拼成一个画面，字会小一些',
      current: streamed.current === null || undefined
    })
  }
  const first = Math.min(...shown.map((o) => o.index + 1))
  return {
    status: 'ok',
    screens,
    note: first > 1 ? '没接屏幕的接口也占一个 F 键，所以不从 F1 开始。' : undefined
  }
}

// ---------- Windows ----------

interface WinDevice {
  display_name?: string
  friendly_name?: string
  /** 没在用的屏幕是 null */
  info?: { primary?: boolean; origin_point?: { x: number; y: number }; resolution?: { width: number; height: number } } | null
}

/** 和 start 处的括号配对的那个括号的位置（跳过字符串里的括号）；没有返回 -1 */
function closing(s: string, start: number): number {
  let depth = 0
  let str = false
  let esc = false
  for (let i = start; i < s.length; i++) {
    const c = s[i]
    if (str) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') str = false
    } else if (c === '"') str = true
    else if (c === '[' || c === '{') depth++
    else if (c === ']' || c === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** Sunshine 启动时打出来的屏幕清单：「Currently available display devices:」后面跟一段 JSON */
export function windowsDevices(log: string): WinDevice[] | null {
  const at = log.lastIndexOf('Currently available display devices:')
  if (at < 0) return null
  const start = log.indexOf('[', at)
  const end = start < 0 ? -1 : closing(log, start)
  if (end < 0) return null
  try {
    const v: unknown = JSON.parse(log.slice(start, end + 1))
    return Array.isArray(v) ? (v as WinDevice[]) : null
  } catch {
    return null
  }
}

function windowsScreens(log: string): RemoteScreens | null {
  const devs = windowsDevices(log)
  if (!devs) return null
  const active = devs.flatMap((d) => {
    const i = d?.info
    if (!i?.resolution || !i.origin_point) return []
    const name = d.friendly_name?.trim() || d.display_name?.replace(/^\\\\\.\\/, '') || '显示器'
    return [{ name, primary: !!i.primary, rect: { x: i.origin_point.x, y: i.origin_point.y, w: i.resolution.width, h: i.resolution.height } }]
  })
  const p = active.findIndex((d) => d.primary)
  if (p < 0) return null
  const ar = arrange(active.map((d) => d.rect))
  const place = (i: number): string | undefined => ar?.labels[i]
  const detail = (i: number): string => `${active[i].name} · ${size(active[i].rect)}`
  const screens: RemoteScreen[] = [{ keys: [1], label: ['主屏', place(p)].filter(Boolean).join(' · '), detail: detail(p) }]
  // 其余几块按摆放从左到右（或从上到下）列
  const others = (ar ? ar.order : active.map((_, i) => i)).filter((i) => i !== p)
  if (others.length === 1) {
    const o = others[0]
    screens.push({ keys: [2], label: place(o) ?? active[o].name, detail: place(o) ? detail(o) : size(active[o].rect) })
  } else if (others.length > 1) {
    // 主屏以外的几块谁先谁后看显卡和接口，Windows 不保证顺序
    const keys = others.map((_, k) => k + 2).filter((k) => k <= MAX_KEY)
    const where = others.map((i) => place(i) ?? active[i].name).join('、')
    screens.push({ keys, label: `另外 ${others.length} 块：${where}`, detail: '哪个键对哪块不一定，按一下看看' })
  }
  return { status: 'ok', screens }
}

// ---------- wlroots（Sway 等） ----------

/** 「[wlgrab] Monitor 0 is DP-1: Dell Inc. DELL U2723QE …」，和「[wlgrab] Selected monitor [描述] for streaming」 */
function wlrScreens(log: string): RemoteScreens | null {
  let list: { index: number; name: string; desc: string }[] = []
  let open = false
  let selected: string | undefined
  for (const l of lines(log)) {
    if (/Start of Wayland monitor list/.test(l)) {
      list = []
      open = true
    } else if (/End of Wayland monitor list/.test(l)) open = false
    else if (open) {
      const m = /Monitor (\d+) is (.+?): (.*)$/.exec(l)
      if (m) list.push({ index: Number(m[1]), name: m[2], desc: m[3].trim() })
    } else {
      const s = /Selected monitor \[(.*)\] for streaming/.exec(l)
      if (s) selected = s[1]
    }
  }
  if (!list.length || !list.every((o, i) => o.index === i)) return null
  return {
    status: 'ok',
    screens: list
      .filter((o) => o.index < MAX_KEY)
      .map((o) => ({ keys: [o.index + 1], label: o.name, detail: o.desc || undefined, current: (!!selected && selected === o.desc) || undefined }))
  }
}

// ---------- 看不出来时 ----------

function guess(os: HostOS, note?: string): RemoteScreens {
  if (os === 'windows') {
    return {
      status: 'guess',
      screens: [
        { keys: [1], label: '主屏' },
        { keys: [2, 3], label: '其他屏幕', detail: '有几块就按到 F 几，按一下看看是哪块' }
      ],
      note
    }
  }
  return { status: 'guess', screens: [{ keys: [1, 2], label: '按顺序切到第 1、2……块屏幕' }], note }
}

/** 从 Sunshine 的日志（和 Linux 上 xrandr 的输出）算出每块屏幕按哪个 F 键；看不出来时给个大概的说明 */
export function buildScreens(os: HostOS, log: string, xrandr = ''): RemoteScreens {
  if (os === 'macos') return guess(os, '按一下看看是哪块屏幕。')
  if (!log.trim()) return guess(os, '没读到那台电脑上 Sunshine 的日志，只能按顺序试。')
  if (os === 'windows') return windowsScreens(log) ?? guess(os)
  const backend = captureBackend(log) ?? ''
  if (!backend || /X11/i.test(backend)) {
    const r = x11Screens(log, xrandr)
    if (r) return r
  }
  if (!backend || /Wayland/i.test(backend)) {
    const r = wlrScreens(log)
    if (r) return r
  }
  if (/KMS/i.test(backend)) return guess(os, '那台电脑的 Sunshine 用 KMS 截屏，F 键的顺序和屏幕的位置对不上，按一下看看是哪块。')
  return guess(os, '按一下看看是哪块屏幕。')
}
