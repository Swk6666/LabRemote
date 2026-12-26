// 一键安装 Moonlight（控制端）：从 GitHub 下载最新版，装到不需要管理员权限的位置。
// macOS：dmg 里的 Moonlight.app 拷到「应用程序」；Windows：免安装版解压到 %LOCALAPPDATA%\Programs；
// Linux：AppImage 解开放到 ~/.local/share（不依赖 FUSE）。下载走 Electron 的网络栈，跟随系统代理。
import { execFile } from 'node:child_process'
import { promises as fs, constants as fsc } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { EventEmitter } from 'node:events'
import { net, shell } from 'electron'
import type { MoonlightInstallProgress } from '../shared/types'
import { extractGitHubReleaseTag, fetchWithFallback } from './github'
import { store } from './store'
import { findMoonlight } from './moonlight'

export const installEvents = new EventEmitter()

const RELEASE_API = 'https://api.github.com/repos/moonlight-stream/moonlight-qt/releases/latest'
export const RELEASE_PAGE = 'https://github.com/moonlight-stream/moonlight-qt/releases/latest'
/** 下载时这么久没收到数据就算断了 */
const IDLE_TIMEOUT_MS = 60_000

export interface ReleaseAsset {
  name: string
  size: number
  browser_download_url: string
}

export type AssetKind = 'dmg' | 'portable' | 'setup' | 'appimage'

/** 从发布的文件里挑出这台电脑能用的那个 */
export function pickAsset(assets: ReleaseAsset[], platform: NodeJS.Platform, arch: string): { asset: ReleaseAsset; kind: AssetKind } | null {
  const arm = /arm64|aarch64/i
  const x64 = /x64|amd64|x86_64/i
  // 64 位 Intel / AMD：名字里写明 x64 的优先，其次是没写 arm 的（不挑 32 位的 x86）
  const fits = (a: ReleaseAsset): boolean => (arch === 'arm64' ? arm.test(a.name) : x64.test(a.name) || (!arm.test(a.name) && !/x86(?!_64)/i.test(a.name)))
  const named = (re: RegExp): ReleaseAsset[] =>
    assets.filter((a) => re.test(a.name)).sort((a, b) => Number(x64.test(b.name)) - Number(x64.test(a.name)))
  if (platform === 'darwin') {
    // macOS 的 dmg 是通用版（Intel 和 Apple 芯片都能用）
    const a = named(/\.dmg$/i)[0]
    return a ? { asset: a, kind: 'dmg' } : null
  }
  if (platform === 'win32') {
    const portable = named(/portable.*\.zip$/i)
    const p = portable.find(fits) ?? portable.find((a) => !arm.test(a.name))
    if (p) return { asset: p, kind: 'portable' }
    const setup = named(/\.exe$/i)
    const s = setup.find(fits) ?? setup[0]
    return s ? { asset: s, kind: 'setup' } : null
  }
  const a = named(/\.AppImage$/i).find(fits)
  return a ? { asset: a, kind: 'appimage' } : null
}

function run(cmd: string, args: string[], timeoutMs = 120_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const raw: unknown = err ? (err as { code?: unknown }).code : 0
      resolve({ code: typeof raw === 'number' ? raw : err ? 1 : 0, out: `${stdout}\n${stderr}` })
    })
  })
}

async function runOk(cmd: string, args: string[], what: string, timeoutMs = 120_000): Promise<void> {
  const r = await run(cmd, args, timeoutMs)
  if (r.code !== 0) throw new Error(`${what}失败：${r.out.trim().slice(-300)}`)
}

function progress(p: MoonlightInstallProgress): void {
  installEvents.emit('progress', p)
}

async function latestAssets(): Promise<ReleaseAsset[]> {
  const api = process.env.LABREMOTE_MOONLIGHT_RELEASE_API || RELEASE_API
  try {
    const res = await fetchWithFallback(api, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'LabRemote' } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const rel = (await res.json()) as { assets?: ReleaseAsset[] }
    if (rel.assets?.length) return rel.assets
    throw new Error('没有安装包')
  } catch (e) {
    if (process.env.LABREMOTE_MOONLIGHT_RELEASE_API) throw new Error(`读取 Moonlight 最新版本失败：${(e as Error).message}`)
    // GitHub 接口限制了次数（校园网很多人共用出口时常见）：改从发布页面读文件列表
    try {
      return await assetsFromPage()
    } catch {
      throw new Error(`读取 Moonlight 最新版本失败：${(e as Error).message}`)
    }
  }
}

async function assetsFromPage(): Promise<ReleaseAsset[]> {
  const page = await fetchWithFallback(RELEASE_PAGE, { headers: { 'User-Agent': 'LabRemote' } })
  if (!page.ok) throw new Error(`HTTP ${page.status}`)
  const parsed = extractGitHubReleaseTag(page.url, await page.text(), 'moonlight-stream/moonlight-qt')
  const tag = parsed?.tag ?? ''
  if (!tag) throw new Error('找不到最新版本')
  const res = await fetchWithFallback(`https://github.com/moonlight-stream/moonlight-qt/releases/expanded_assets/${encodeURIComponent(tag)}`, {
    headers: { 'User-Agent': 'LabRemote' }
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const html = await res.text()
  const seen = new Set<string>()
  const out: ReleaseAsset[] = []
  for (const m of html.matchAll(/href="(\/moonlight-stream\/moonlight-qt\/releases\/download\/[^"]+)"/g)) {
    if (seen.has(m[1])) continue
    seen.add(m[1])
    out.push({ name: decodeURIComponent(m[1].split('/').pop() ?? ''), size: 0, browser_download_url: `https://github.com${m[1]}` })
  }
  return out
}

async function download(asset: ReleaseAsset, dest: string): Promise<void> {
  const ac = new AbortController()
  let idle = setTimeout(() => ac.abort(), IDLE_TIMEOUT_MS)
  const fh = await fs.open(dest, 'w')
  let received = 0
  let total = asset.size || 0
  try {
    const res = await net.fetch(asset.browser_download_url, { headers: { 'User-Agent': 'LabRemote' }, signal: ac.signal })
    if (!res.ok || !res.body) throw new Error(`下载失败（HTTP ${res.status}）`)
    total = Number(res.headers.get('content-length')) || total
    let lastReport = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      clearTimeout(idle)
      idle = setTimeout(() => ac.abort(), IDLE_TIMEOUT_MS)
      await fh.write(value)
      received += value.length
      if (Date.now() - lastReport > 300) {
        lastReport = Date.now()
        progress({ phase: 'download', received, total })
      }
    }
  } catch (e) {
    if (ac.signal.aborted) throw new Error('下载太慢，一分钟没有收到数据：检查网络（能否打开 github.com）后再试')
    throw e
  } finally {
    clearTimeout(idle)
    await fh.close()
  }
  if (total && received < total) throw new Error('下载不完整，网络可能断了')
  progress({ phase: 'download', received, total: total || received })
}

async function writable(dir: string): Promise<boolean> {
  try {
    await fs.access(dir, fsc.W_OK)
    return true
  } catch {
    return false
  }
}

async function findFile(dir: string, name: string, depth = 3): Promise<string | null> {
  const items = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const it of items) if (it.isFile() && it.name.toLowerCase() === name.toLowerCase()) return join(dir, it.name)
  if (depth > 0) {
    for (const it of items) {
      if (!it.isDirectory()) continue
      const f = await findFile(join(dir, it.name), name, depth - 1)
      if (f) return f
    }
  }
  return null
}

async function installDmg(dmg: string): Promise<string> {
  const mount = await fs.mkdtemp(join(tmpdir(), 'labremote-moonlight-mnt-'))
  await runOk('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, dmg], '打开 dmg ')
  try {
    const app = (await fs.readdir(mount)).find((n) => /\.app$/i.test(n) && /moonlight/i.test(n))
    if (!app) throw new Error('dmg 里没有找到 Moonlight.app')
    // 管理员账户可以直接写「应用程序」；不行（或者里面的旧版本删不掉）就装到自己的 ~/Applications
    const dirs = (await writable('/Applications')) ? ['/Applications', join(homedir(), 'Applications')] : [join(homedir(), 'Applications')]
    let lastErr: Error | null = null
    for (const destDir of dirs) {
      const target = join(destDir, 'Moonlight.app')
      try {
        await fs.mkdir(destDir, { recursive: true })
        await fs.rm(target, { recursive: true, force: true })
        await runOk('ditto', [join(mount, app), target], '复制 Moonlight.app ')
        await run('xattr', ['-dr', 'com.apple.quarantine', target])
        return target
      } catch (e) {
        lastErr = e as Error
      }
    }
    throw lastErr ?? new Error('复制 Moonlight.app 失败')
  } finally {
    await run('hdiutil', ['detach', mount, '-force'])
    await fs.rm(mount, { recursive: true, force: true }).catch(() => {})
  }
}

async function installPortable(zip: string): Promise<string> {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
  const dest = join(local, 'Programs', 'Moonlight Game Streaming')
  await fs.mkdir(dest, { recursive: true })
  const q = (s: string): string => `'${s.replace(/'/g, "''")}'`
  await runOk('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath ${q(zip)} -DestinationPath ${q(dest)} -Force`], '解压 ', 600_000)
  const exe = await findFile(dest, 'Moonlight.exe')
  if (!exe) throw new Error('解压后没有找到 Moonlight.exe')
  // 自动查找只看固定位置；压缩包里多一层目录时记下实际路径
  if (exe !== join(dest, 'Moonlight.exe')) store.updateSettings({ moonlightPath: exe })
  return exe
}

/**
 * Linux：把 AppImage 解开放到 ~/.local/share/moonlight-labremote，用里面的 AppRun 启动。
 * 直接运行 AppImage 要 FUSE 2，新版 Ubuntu 默认没装；解开后就不需要了，启动也更快
 */
async function installAppImage(file: string): Promise<string> {
  await fs.chmod(file, 0o755)
  const work = dirname(file)
  const r = await new Promise<{ code: number; out: string }>((resolve) => {
    execFile(file, ['--appimage-extract'], { cwd: work, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const raw: unknown = err ? (err as { code?: unknown }).code : 0
      resolve({ code: typeof raw === 'number' ? raw : err ? 1 : 0, out: `${stderr}`.slice(-300) })
    })
  })
  const extracted = join(work, 'squashfs-root')
  const appRun = join(extracted, 'AppRun')
  if (r.code !== 0 || !(await fs.stat(appRun).catch(() => null))) throw new Error(`解开 AppImage 失败：${r.out.trim() || `返回 ${r.code}`}`)
  const dest = join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'moonlight-labremote')
  await fs.rm(dest, { recursive: true, force: true })
  await fs.mkdir(dirname(dest), { recursive: true })
  try {
    await fs.rename(extracted, dest)
  } catch {
    // 临时目录和主目录不在同一个分区
    await fs.cp(extracted, dest, { recursive: true, verbatimSymlinks: true })
  }
  const exe = join(dest, 'AppRun')
  store.updateSettings({ moonlightPath: exe })
  return exe
}

let installing: Promise<string> | null = null

/** 下载并安装 Moonlight；返回给界面看的一句话。装好后直接能用来串流 */
export function installMoonlight(): Promise<string> {
  if (!installing) {
    installing = doInstall().finally(() => {
      installing = null
    })
  }
  return installing
}

async function doInstall(): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'labremote-moonlight-'))
  try {
    progress({ phase: 'download', received: 0, total: 0, message: '正在查找最新版本' })
    const picked = pickAsset(await latestAssets(), process.platform, process.arch)
    if (!picked) throw new Error('Moonlight 最新版本里没有适合这台电脑的安装包')
    const file = join(dir, picked.asset.name)
    await download(picked.asset, file)
    progress({ phase: 'install', message: '正在安装' })
    let where: string
    if (picked.kind === 'dmg') where = await installDmg(file)
    else if (picked.kind === 'portable') where = await installPortable(file)
    else if (picked.kind === 'appimage') where = await installAppImage(file)
    else {
      // 只有安装程序：打开它，让用户按提示装完（需要管理员确认）
      const keep = join(tmpdir(), picked.asset.name)
      await fs.copyFile(file, keep)
      await shell.openPath(keep)
      progress({ phase: 'done', message: '已打开 Moonlight 安装程序' })
      return '已打开 Moonlight 安装程序：按提示装完后，再点一次「远程桌面」'
    }
    if (!(await findMoonlight())) throw new Error(`已安装到 ${where}，但还是找不到 Moonlight`)
    progress({ phase: 'done', message: '已安装 Moonlight' })
    return '已安装 Moonlight'
  } catch (e) {
    progress({ phase: 'error', message: (e as Error).message })
    throw e
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
