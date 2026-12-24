// 认出文字里「这台机器自己的网页地址」（http://localhost:8080 这样的）：主进程和界面共用
export interface LocalUrl {
  port: number
  url: string
}

const HOST = String.raw`(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])`
const FIND = new RegExp(String.raw`\bhttps?://${HOST}:\d{1,5}(?!\d)(?:[/?#][\w\-.~:/?#[\]@!$&()*+,;=%]*)?`, 'gi')
const WHOLE = new RegExp(`^${HOST}$`, 'i')

/** 是不是带端口的本机网页地址；不是就返回 null */
export function parseLocalUrl(text: string): (LocalUrl & { https: boolean; path: string }) | null {
  let u: URL
  try {
    u = new URL(text)
  } catch {
    return null
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !WHOLE.test(u.hostname)) return null
  // 写了 :80 / :443 时 URL 会把端口省略掉
  const https = u.protocol === 'https:'
  const port = u.port ? Number(u.port) : https ? 443 : 80
  if (!port) return null
  return { port, url: text, https, path: u.pathname + u.search + u.hash }
}

export function findLocalUrls(text: string): LocalUrl[] {
  const out: LocalUrl[] = []
  for (const m of text.matchAll(FIND)) {
    // 句末的标点不算网址的一部分
    const p = parseLocalUrl(m[0].replace(/[.,;:!?)\]*]+$/, ''))
    if (p) out.push({ port: p.port, url: p.url })
  }
  return out
}

/** 同一个端口出现几个地址时用哪个：带 token 的（Jupyter）最好，否则用短的（长的多半是日志里的某个文件） */
export function betterUrl(a: string, b: string): string {
  const ta = /[?&]token=/.test(a)
  const tb = /[?&]token=/.test(b)
  if (ta !== tb) return ta ? a : b
  return b.length < a.length ? b : a
}
