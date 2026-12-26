// GitHub 网络请求与 Release 页面解析辅助：
// - 优先走 Electron net.fetch（自动跟随系统代理 / PAC），遇到超时或 Chromium TLS 连接中断时自动回退到 Node fetch
// - Electron 39 的 net.fetch 跟随重定向后 response.url 可能为空字符串 ""，因此同时从 response.url 与 HTML 正文提取版本标签
import { net } from 'electron'

const DEFAULT_TIMEOUT_MS = 15_000

export interface GitHubFetchOptions {
  headers?: Record<string, string>
  timeoutMs?: number
  signal?: AbortSignal
}

/** 带超时的单次请求，把超时错误与用户主动取消区分开 */
async function singleFetch(
  impl: typeof fetch,
  url: string,
  opts: GitHubFetchOptions
): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const ac = new AbortController()
  let timedOut = false
  const onParentAbort = (): void => ac.abort(opts.signal?.reason)
  if (opts.signal) {
    if (opts.signal.aborted) ac.abort(opts.signal.reason)
    else opts.signal.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => {
    timedOut = true
    ac.abort(new Error('REQUEST_TIMEOUT'))
  }, timeoutMs)
  try {
    return await impl(url, { headers: opts.headers, signal: ac.signal })
  } catch (e) {
    if (timedOut) throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`)
    throw e
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onParentAbort)
  }
}

/**
 * 发起 HTTPS 请求：优先 Electron net.fetch（跟随系统代理），若遭遇网络/TLS 断连或超时（非用户取消）则自动回退到 Node fetch。
 * 对非 2xx HTTP 状态码直接返回 Response，不吞掉状态信息。
 */
export async function fetchWithFallback(url: string, opts: GitHubFetchOptions = {}): Promise<Response> {
  let firstErr: unknown
  try {
    return await singleFetch((u, i) => net.fetch(u as string, i as RequestInit), url, opts)
  } catch (e) {
    if (opts.signal?.aborted) throw e
    firstErr = e
  }
  try {
    return await singleFetch(fetch, url, opts)
  } catch {
    throw firstErr
  }
}

/**
 * 从 GitHub `/releases/latest` 的重定向 URL 或 HTML 正文中提取最新 Release 标签（及仓库路径）。
 * 兼容 Electron 39 `net.fetch` 返回 `response.url === ""` 的情况。
 */
export function extractGitHubReleaseTag(
  pageUrl: string,
  html: string,
  expectedSlug?: string
): { repo: string; tag: string } | null {
  const fromUrl = /github\.com\/([^/]+\/[^/]+)\/releases\/tag\/([^/?#"'<>\\]+)/i.exec(pageUrl || '')
  if (fromUrl) {
    return { repo: fromUrl[1], tag: decodeURIComponent(fromUrl[2]) }
  }

  const slugPattern = expectedSlug
    ? expectedSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    : '[^/\\s"\'<>]+/[^/\\s"\'<>]+'

  // 1. 优先匹配 canonical / og:url 元标签，指向当前 latest 对应的唯一 tag
  const metaPatterns = [
    new RegExp(`rel=["']canonical["'][^>]*href=["'](?:https?:\\/\\/github\\.com)?\\/(${slugPattern})\\/releases\\/tag\\/([^"'?#<>\\\\&]+)`, 'i'),
    new RegExp(`href=["'](?:https?:\\/\\/github\\.com)?\\/(${slugPattern})\\/releases\\/tag\\/([^"'?#<>\\\\&]+)["'][^>]*rel=["']canonical["']`, 'i'),
    new RegExp(`property=["']og:url["'][^>]*content=["'](?:https?:\\/\\/github\\.com)?\\/(${slugPattern})\\/releases\\/tag\\/([^"'?#<>\\\\&]+)`, 'i'),
    new RegExp(`content=["'](?:https?:\\/\\/github\\.com)?\\/(${slugPattern})\\/releases\\/tag\\/([^"'?#<>\\\\&]+)["'][^>]*property=["']og:url["']`, 'i'),
    // 2. 其次匹配页面里的 expanded_assets / tag 链接
    new RegExp(`\\/(${slugPattern})\\/releases\\/expanded_assets\\/([^"'?#<>\\\\&\\s]+)`, 'i'),
    new RegExp(`\\/(${slugPattern})\\/releases\\/tag\\/([^"'?#<>\\\\&\\s]+)`, 'i')
  ]

  for (const re of metaPatterns) {
    const m = re.exec(html)
    if (m?.[1] && m?.[2]) {
      return { repo: m[1], tag: decodeURIComponent(m[2]) }
    }
  }
  return null
}
