// 应用自动更新（方案 A：无签名跨平台检查更新 + 下载校验 + 覆盖安装并重启）
// - 更新源：公开 GitHub Releases（Swk6666/LabRemote），API 限流时自动回退抓取 Releases HTML 页面
// - 网络走 Electron net.fetch，自动跟随系统代理
// - macOS：先挂载校验 dmg 并解出 .app 到暂存目录，确认完整后再退出旧进程、原子替换并清除隔离属性后重启
// - Windows：NSIS 安装版静默覆盖安装到原目录（失败时回退交互式向导）；便携版退出后替换自身并重启
// - Linux：.deb 通过 pkexec apt-get install 覆盖后重启；AppImage 退出后原子替换并重启
import { app, shell } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { promises as fs, constants as fsc, existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { UpdateInstallMode, UpdateReleaseInfo, UpdateState } from '../shared/types'
import { extractGitHubReleaseTag, fetchWithFallback } from './github'
import { store } from './store'

export const updaterEvents = new EventEmitter()

const DEFAULT_REPO = 'Swk6666/LabRemote'
const CHECK_TIMEOUT_MS = 15_000
const IDLE_TIMEOUT_MS = 60_000
const STARTUP_CHECK_DELAY_MS = 8_000
const PERIODIC_CHECK_MS = 6 * 60 * 60 * 1000
const TEMP_PREFIX = 'labremote-update-'

interface RawReleaseAsset {
  name: string
  size: number
  browser_download_url: string
  digest?: string | null
}

interface RawRelease {
  tag_name: string
  name?: string
  body?: string
  html_url?: string
  published_at?: string
  draft?: boolean
  prerelease?: boolean
  assets?: RawReleaseAsset[]
}

function repoSlug(): string {
  return (process.env['LABREMOTE_UPDATE_REPO'] || DEFAULT_REPO).trim().replace(/^\/+|\/+$/g, '')
}

function releaseApiUrl(): string {
  return process.env['LABREMOTE_UPDATE_API'] || `https://api.github.com/repos/${repoSlug()}/releases/latest`
}

export function releasePageUrl(): string {
  return `https://github.com/${repoSlug()}/releases/latest`
}

function isAllowedDownloadUrl(url: string): boolean {
  if (/^https:\/\//i.test(url)) return true
  if (process.env['LABREMOTE_UPDATE_API'] && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(url)) return true
  return false
}

// ---------- 版本号比较 ----------

interface ParsedVersion {
  nums: [number, number, number]
  pre: string[]
}

export function parseVersion(raw: string): ParsedVersion | null {
  const s = raw.trim().replace(/^v/i, '')
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(s)
  if (!m) return null
  return {
    nums: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split('.') : []
  }
}

/** a > b 返回正数，a < b 返回负数，相等返回 0 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i]
  }
  if (!pa.pre.length && !pb.pre.length) return 0
  if (!pa.pre.length) return 1
  if (!pb.pre.length) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i++) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) return Number(x) - Number(y)
    if (nx) return -1
    if (ny) return 1
    return x < y ? -1 : 1
  }
  return 0
}

export function normalizeVersion(tagOrVersion: string): string {
  return tagOrVersion.trim().replace(/^v/i, '')
}

// ---------- 安装方式识别与安装包匹配 ----------

function runCmd(cmd: string, args: string[], timeoutMs = 120_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveDone) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const raw: unknown = err ? (err as { code?: unknown }).code : 0
      resolveDone({ code: typeof raw === 'number' ? raw : err ? 1 : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

async function isWritable(p: string): Promise<boolean> {
  try {
    await fs.access(p, fsc.W_OK)
    return true
  } catch {
    return false
  }
}

let cachedMode: UpdateInstallMode | null = null

export async function detectInstallMode(): Promise<UpdateInstallMode> {
  if (cachedMode) return cachedMode
  if (!app.isPackaged && process.env['LABREMOTE_UPDATE_ALLOW_DEV'] !== '1') {
    cachedMode = 'dev'
    return cachedMode
  }
  if (process.platform === 'darwin') {
    cachedMode = 'mac-dmg'
    return cachedMode
  }
  if (process.platform === 'win32') {
    cachedMode = process.env['PORTABLE_EXECUTABLE_FILE'] ? 'win-portable' : 'win-nsis'
    return cachedMode
  }
  if (process.platform === 'linux') {
    if (process.env['APPIMAGE']) {
      cachedMode = 'linux-appimage'
      return cachedMode
    }
    const r = await runCmd('dpkg-query', ['-W', '-f=${Status}', 'lab-remote'], 5_000)
    if (r.code === 0 && r.stdout.includes('install ok installed') && (process.execPath.startsWith('/opt/') || process.execPath.startsWith('/usr/'))) {
      cachedMode = 'linux-deb'
      return cachedMode
    }
    cachedMode = 'unsupported'
    return cachedMode
  }
  cachedMode = 'unsupported'
  return cachedMode
}

function effectiveArch(): string {
  if (process.platform === 'darwin' && (process.arch === 'arm64' || app.runningUnderARM64Translation)) return 'arm64'
  return process.arch
}

export function pickUpdateAsset(assets: RawReleaseAsset[], mode: UpdateInstallMode, arch = effectiveArch()): RawReleaseAsset | null {
  const arm = /arm64|aarch64/i
  const x64 = /x64|amd64|x86_64/i
  const isArm = arch === 'arm64'
  const matchesArch = (name: string): boolean => (isArm ? arm.test(name) : x64.test(name) || (!arm.test(name) && !/i386|ia32|armv7|armhf/i.test(name)))

  if (mode === 'mac-dmg' || (mode === 'dev' && process.platform === 'darwin')) {
    const dmgs = assets.filter((a) => /\.dmg$/i.test(a.name))
    if (isArm) return dmgs.find((a) => arm.test(a.name)) ?? null
    return dmgs.find((a) => !arm.test(a.name)) ?? null
  }
  if (mode === 'win-nsis' || (mode === 'dev' && process.platform === 'win32')) {
    const setups = assets.filter((a) => /setup.*\.exe$/i.test(a.name))
    return setups.find((a) => matchesArch(a.name)) ?? setups[0] ?? null
  }
  if (mode === 'win-portable') {
    const portables = assets.filter((a) => /\.exe$/i.test(a.name) && !/setup|uninst/i.test(a.name))
    return portables.find((a) => matchesArch(a.name)) ?? portables[0] ?? null
  }
  if (mode === 'linux-deb' || (mode === 'dev' && process.platform === 'linux')) {
    const debs = assets.filter((a) => /\.deb$/i.test(a.name))
    return debs.find((a) => matchesArch(a.name)) ?? null
  }
  if (mode === 'linux-appimage') {
    const imgs = assets.filter((a) => /\.AppImage$/i.test(a.name))
    return imgs.find((a) => matchesArch(a.name)) ?? null
  }
  return null
}

// ---------- GitHub Release 拉取（含限流与网络故障 HTML 回退） ----------

async function fetchLatestRelease(): Promise<RawRelease> {
  const api = releaseApiUrl()
  const ua = `LabRemote/${app.getVersion()}`
  let apiErr: Error | null = null
  try {
    const res = await fetchWithFallback(api, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': ua },
      timeoutMs: CHECK_TIMEOUT_MS
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const rel = (await res.json()) as RawRelease
    if (!rel?.tag_name) throw new Error('发布信息缺少版本号')
    return rel
  } catch (e) {
    apiErr = e instanceof Error ? e : new Error(String(e))
    if (process.env['LABREMOTE_UPDATE_API']) throw new Error(`检查更新失败：${apiErr.message}`)
  }
  try {
    return await fetchReleaseFromHtml()
  } catch (htmlErr) {
    const detail = htmlErr instanceof Error ? htmlErr.message : String(htmlErr)
    const msg = apiErr?.message && apiErr.message !== detail ? `${apiErr.message}；页面回退也失败（${detail}）` : apiErr?.message || detail
    throw new Error(`检查更新失败：${msg}`)
  }
}

async function fetchReleaseFromHtml(): Promise<RawRelease> {
  const slug = repoSlug()
  const ua = `LabRemote/${app.getVersion()}`
  const page = await fetchWithFallback(`https://github.com/${slug}/releases/latest`, {
    headers: { 'User-Agent': ua, Accept: 'text/html,application/xhtml+xml' },
    timeoutMs: CHECK_TIMEOUT_MS
  })
  if (!page.ok) throw new Error(`HTTP ${page.status}`)
  const pageHtml = await page.text()
  const parsed = extractGitHubReleaseTag(page.url, pageHtml, slug)
  if (!parsed?.tag) throw new Error('未能解析最新版本标签')
  const tag = parsed.tag

  const expanded = await fetchWithFallback(`https://github.com/${slug}/releases/expanded_assets/${encodeURIComponent(tag)}`, {
    headers: { 'User-Agent': ua, Accept: 'text/html' },
    timeoutMs: CHECK_TIMEOUT_MS
  })
  if (!expanded.ok) throw new Error(`HTTP ${expanded.status}`)
  const html = await expanded.text()
  const escapedSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`href="(/${escapedSlug}/releases/download/[^"]+)"`, 'gi')
  const seen = new Set<string>()
  const assets: RawReleaseAsset[] = []
  for (const m of html.matchAll(re)) {
    const href = m[1]
    if (seen.has(href)) continue
    seen.add(href)
    const name = decodeURIComponent(href.split('/').pop() ?? '')
    if (name) assets.push({ name, size: 0, browser_download_url: `https://github.com${href}` })
  }
  return {
    tag_name: tag,
    name: `LabRemote ${tag}`,
    html_url: `https://github.com/${slug}/releases/tag/${encodeURIComponent(tag)}`,
    assets
  }
}

// ---------- 状态管理 ----------

let state: UpdateState = {
  phase: 'idle',
  currentVersion: app.getVersion(),
  installMode: 'unsupported'
}
let latestAssetDigest: string | undefined
let checkPromise: Promise<UpdateState> | null = null
let checkIsSilent = false
let activeAbort: AbortController | null = null
let activeWorkDir: string | null = null
let restartingForUpdate = false
let startupTimer: ReturnType<typeof setTimeout> | null = null
let periodicTimer: ReturnType<typeof setInterval> | null = null

function emitState(next: UpdateState): UpdateState {
  state = next
  updaterEvents.emit('state', state)
  return state
}

function patchState(patch: Partial<UpdateState>): UpdateState {
  return emitState({ ...state, ...patch })
}

export function getUpdateState(): UpdateState {
  return state
}

function manualReasonFor(mode: UpdateInstallMode, hasAsset: boolean): string | undefined {
  if (mode === 'dev') return '当前为开发模式（未打包），不支持自动覆盖安装，请前往 Releases 页面下载安装包'
  if (mode === 'unsupported') return '当前安装方式不支持自动覆盖，请前往 Releases 页面下载对应安装包手动更新'
  if (!hasAsset) return '最新版本里还没有找到适配当前系统的安装包，请稍后再试或前往 Releases 页面查看'
  return undefined
}

/** 清理 24 小时前遗留的更新临时目录 */
async function cleanupStaleTempDirs(): Promise<void> {
  try {
    const base = tmpdir()
    const entries = await fs.readdir(base)
    const cutoff = Date.now() - 24 * 60 * 60 * 1000
    for (const name of entries) {
      if (!name.startsWith(TEMP_PREFIX)) continue
      const p = join(base, name)
      const st = await fs.stat(p).catch(() => null)
      if (st && st.mtimeMs < cutoff) await fs.rm(p, { recursive: true, force: true }).catch(() => {})
    }
  } catch {
    /* ignore */
  }
}

export function initUpdater(): void {
  void cleanupStaleTempDirs()
  void detectInstallMode().then((mode) => {
    if (state.phase === 'idle') patchState({ currentVersion: app.getVersion(), installMode: mode })
  })
  const runAuto = (): void => {
    if (store.getSettings().autoCheckUpdates === false) return
    void checkForUpdates({ silent: true })
  }
  startupTimer = setTimeout(runAuto, STARTUP_CHECK_DELAY_MS)
  startupTimer.unref()
  periodicTimer = setInterval(runAuto, PERIODIC_CHECK_MS)
  periodicTimer.unref()
}

export function stopUpdater(): void {
  if (startupTimer) {
    clearTimeout(startupTimer)
    startupTimer = null
  }
  if (periodicTimer) {
    clearInterval(periodicTimer)
    periodicTimer = null
  }
  if (!restartingForUpdate && activeAbort) {
    activeAbort.abort()
    activeAbort = null
  }
  if (!restartingForUpdate && activeWorkDir) {
    const dir = activeWorkDir
    activeWorkDir = null
    void fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** 检查更新；silent=true 时（自动检查）遇到网络错误不打扰用户；静默检查进行中若用户手动点击则立即升级为前台检查 */
export function checkForUpdates(opts: { silent?: boolean } = {}): Promise<UpdateState> {
  if (state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'installing' || state.phase === 'restarting') {
    return Promise.resolve(state)
  }
  const silent = !!opts.silent
  if (checkPromise) {
    if (!silent && checkIsSilent) {
      checkIsSilent = false
      emitState({
        phase: 'checking',
        currentVersion: app.getVersion(),
        installMode: state.installMode,
        release: state.release,
        checkedAt: state.checkedAt,
        message: '正在检查最新版本…'
      })
    }
    return checkPromise
  }
  checkIsSilent = silent
  checkPromise = doCheck().finally(() => {
    checkPromise = null
    checkIsSilent = false
  })
  return checkPromise
}

async function doCheck(): Promise<UpdateState> {
  const mode = await detectInstallMode()
  const currentVersion = app.getVersion()
  const prevState = state
  if (!checkIsSilent) {
    emitState({
      phase: 'checking',
      currentVersion,
      installMode: mode,
      release: prevState.release,
      checkedAt: prevState.checkedAt,
      message: '正在检查最新版本…'
    })
  }
  try {
    const rel = await fetchLatestRelease()
    const version = normalizeVersion(rel.tag_name)
    const checkedAt = Date.now()
    if (compareVersions(version, currentVersion) <= 0) {
      latestAssetDigest = undefined
      return emitState({
        phase: 'up-to-date',
        currentVersion,
        installMode: mode,
        checkedAt,
        message: `当前已是最新版本（v${currentVersion}）`
      })
    }
    const assets = rel.assets ?? []
    const picked = pickUpdateAsset(assets, mode)
    latestAssetDigest = picked?.digest ?? undefined
    const manualReason = manualReasonFor(mode, !!picked)
    const release: UpdateReleaseInfo = {
      version,
      tag: rel.tag_name,
      name: rel.name || `LabRemote ${rel.tag_name}`,
      notes: rel.body?.trim() || undefined,
      publishedAt: rel.published_at || undefined,
      releaseUrl: rel.html_url || releasePageUrl(),
      assetName: picked?.name,
      assetSize: picked?.size || undefined,
      assetUrl: picked?.browser_download_url,
      canAutoInstall: !manualReason && !!picked,
      manualReason
    }
    return emitState({
      phase: 'available',
      currentVersion,
      installMode: mode,
      release,
      checkedAt,
      message: `发现新版本 v${version}`
    })
  } catch (e) {
    if (checkIsSilent) {
      // 自动检查失败时静默保持原状态（若之前尚未检查过，保持 idle）
      return prevState.phase === 'idle' ? patchState({ currentVersion, installMode: mode }) : prevState
    }
    return emitState({
      phase: 'error',
      currentVersion,
      installMode: mode,
      release: prevState.release,
      checkedAt: prevState.checkedAt,
      error: e instanceof Error ? e.message : String(e)
    })
  }
}

// ---------- 下载、完整性校验与跨平台覆盖安装 ----------

async function downloadFile(url: string, dest: string, expectedSize: number, ac: AbortController): Promise<{ received: number; sha256: string }> {
  if (!isAllowedDownloadUrl(url)) throw new Error(`不安全的下载地址：${url}`)
  let idle = setTimeout(() => ac.abort(new Error('IDLE_TIMEOUT')), IDLE_TIMEOUT_MS)
  const fh = await fs.open(dest, 'w')
  const hash = createHash('sha256')
  let received = 0
  let total = expectedSize || 0
  let lastReportAt = Date.now()
  let lastReportBytes = 0
  try {
    const res = await fetchWithFallback(url, {
      headers: { 'User-Agent': `LabRemote/${app.getVersion()}` },
      signal: ac.signal,
      timeoutMs: IDLE_TIMEOUT_MS
    })
    if (!res.ok || !res.body) throw new Error(`下载失败（HTTP ${res.status}）`)
    if (res.url && !isAllowedDownloadUrl(res.url)) throw new Error(`不安全的重定向地址：${res.url}`)
    total = Number(res.headers.get('content-length')) || total
    patchState({ phase: 'downloading', received: 0, total, speed: 0, error: undefined, message: '正在下载安装包…' })
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      clearTimeout(idle)
      idle = setTimeout(() => ac.abort(new Error('IDLE_TIMEOUT')), IDLE_TIMEOUT_MS)
      hash.update(value)
      await fh.write(value)
      received += value.length
      const now = Date.now()
      const dt = now - lastReportAt
      if (dt >= 250) {
        const speed = Math.round(((received - lastReportBytes) * 1000) / dt)
        lastReportAt = now
        lastReportBytes = received
        patchState({ phase: 'downloading', received, total, speed, message: '正在下载安装包…' })
      }
    }
  } catch (e) {
    if (ac.signal.aborted) {
      const reason = ac.signal.reason
      if (reason instanceof Error && reason.message === 'IDLE_TIMEOUT') {
        throw new Error('下载超时（一分钟内没有收到数据），请检查网络或代理后重试')
      }
      throw new Error('CANCELLED')
    }
    throw e
  } finally {
    clearTimeout(idle)
    await fh.close()
  }
  if (total && received < total) throw new Error('下载不完整，连接可能已中断')
  if (received <= 0) throw new Error('下载到的安装包为空')
  patchState({ phase: 'downloading', received, total: total || received, speed: 0 })
  return { received, sha256: hash.digest('hex') }
}

async function verifyMagicHeader(filePath: string, mode: UpdateInstallMode): Promise<void> {
  const fh = await fs.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(16)
    const { bytesRead } = await fh.read(buf, 0, 16, 0)
    if (bytesRead < 4) throw new Error('安装包文件过小，可能已损坏')
    if (mode === 'win-nsis' || mode === 'win-portable') {
      if (buf[0] !== 0x4d || buf[1] !== 0x5a) throw new Error('下载的文件不是有效的 Windows 安装程序（可能被网络劫持或返回了错误页面）')
    } else if (mode === 'linux-deb') {
      if (buf.subarray(0, 8).toString('ascii') !== '!<arch>\n') throw new Error('下载的文件不是有效的 .deb 安装包')
    } else if (mode === 'linux-appimage') {
      if (buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) throw new Error('下载的文件不是有效的 AppImage 可执行文件')
    }
  } finally {
    await fh.close()
  }
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`
}

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`
}

/** 识别当前 macOS .app 包位置；如果从只读 dmg 或 App Translocation 运行，则安装到「应用程序」 */
async function resolveMacTargetApp(): Promise<string> {
  const candidate = resolve(process.execPath, '../../..')
  if (/\.app$/i.test(candidate) && !candidate.startsWith('/Volumes/') && !candidate.includes('/AppTranslocation/')) {
    return candidate
  }
  if (await isWritable('/Applications')) return '/Applications/LabRemote.app'
  return join(homedir(), 'Applications', 'LabRemote.app')
}

async function applyMacUpdate(dmgPath: string, workDir: string): Promise<void> {
  const mountDir = join(workDir, 'mnt')
  const stagedApp = join(workDir, 'LabRemote.app')
  await fs.mkdir(mountDir, { recursive: true })
  patchState({ phase: 'installing', message: '正在挂载并校验安装包…' })
  const attach = await runCmd('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mountDir, dmgPath], 120_000)
  if (attach.code !== 0) throw new Error(`打开 dmg 失败（文件可能损坏）：${attach.stderr.trim().slice(-240)}`)
  try {
    const items = await fs.readdir(mountDir)
    const appName = items.find((n) => /\.app$/i.test(n) && /labremote/i.test(n)) ?? items.find((n) => /\.app$/i.test(n))
    if (!appName) throw new Error('dmg 中没有找到 LabRemote.app')
    patchState({ phase: 'installing', message: '正在解压新版本…' })
    const copy = await runCmd('ditto', [join(mountDir, appName), stagedApp], 180_000)
    if (copy.code !== 0) throw new Error(`解压新版本失败：${copy.stderr.trim().slice(-240)}`)
    await runCmd('xattr', ['-dr', 'com.apple.quarantine', stagedApp], 30_000)
  } finally {
    await runCmd('hdiutil', ['detach', mountDir, '-force'], 30_000)
    await fs.rm(mountDir, { recursive: true, force: true }).catch(() => {})
    await fs.rm(dmgPath, { force: true }).catch(() => {})
  }

  const targetApp = await resolveMacTargetApp()
  const targetDir = dirname(targetApp)
  await fs.mkdir(targetDir, { recursive: true }).catch(() => {})
  const canWriteDirect = (await isWritable(targetDir)) && (!existsSync(targetApp) || (await isWritable(targetApp)))

  if (!canWriteDirect) {
    // 非管理员目录（如普通用户覆盖 /Applications）：退出前请求管理员授权，取消则保持原应用继续运行
    patchState({ phase: 'installing', message: '等待系统管理员授权替换应用程序…' })
    const privScript = join(workDir, 'elevated-install.sh')
    const backupApp = join(workDir, 'old.app')
    const scriptBody = `#!/bin/sh
set -e
TARGET=${shQuote(targetApp)}
STAGED=${shQuote(stagedApp)}
BACKUP=${shQuote(backupApp)}
mkdir -p "$(dirname "$TARGET")"
if [ -e "$TARGET" ]; then
  rm -rf "$BACKUP"
  mv "$TARGET" "$BACKUP"
fi
if ! ditto "$STAGED" "$TARGET"; then
  if [ -e "$BACKUP" ] && [ ! -e "$TARGET" ]; then
    mv "$BACKUP" "$TARGET"
  fi
  exit 1
fi
xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true
rm -rf "$BACKUP"
`
    await fs.writeFile(privScript, scriptBody, { mode: 0o755 })
    const auth = await runCmd(
      'osascript',
      ['-e', 'on run argv', '-e', 'do shell script (quoted form of item 1 of argv) with administrator privileges', '-e', 'end run', '--', privScript],
      180_000
    )
    if (auth.code !== 0) {
      if (/User canceled|-128/i.test(auth.stderr)) throw new Error('已取消管理员授权，未安装更新')
      throw new Error(`替换应用程序失败：${auth.stderr.trim().slice(-240)}`)
    }
    const relaunchScript = join(workDir, 'relaunch.sh')
    await fs.writeFile(
      relaunchScript,
      `#!/bin/sh
PID=${process.pid}
TARGET=${shQuote(targetApp)}
WORK=${shQuote(workDir)}
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -ge 150 ] && break
  sleep 0.2
done
sleep 0.3
open "$TARGET" >/dev/null 2>&1 || true
rm -rf "$WORK"
`,
      { mode: 0o755 }
    )
    restartingForUpdate = true
    patchState({ phase: 'restarting', message: '更新已安装，正在重新启动 LabRemote…' })
    const child = spawn('/bin/sh', [relaunchScript], { detached: true, stdio: 'ignore' })
    child.unref()
    setTimeout(() => app.quit(), 250)
    return
  }

  // 可直接写入：退出旧进程后原子替换并重新打开
  const applyScript = join(workDir, 'apply.sh')
  const backupApp = join(workDir, 'old.app')
  await fs.writeFile(
    applyScript,
    `#!/bin/sh
PID=${process.pid}
TARGET=${shQuote(targetApp)}
STAGED=${shQuote(stagedApp)}
BACKUP=${shQuote(backupApp)}
WORK=${shQuote(workDir)}
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -ge 150 ] && break
  sleep 0.2
done
sleep 0.3
mkdir -p "$(dirname "$TARGET")"
if [ -e "$TARGET" ]; then
  if ! mv "$TARGET" "$BACKUP"; then
    open "$TARGET" >/dev/null 2>&1 || true
    rm -rf "$WORK"
    exit 1
  fi
fi
if ! mv "$STAGED" "$TARGET"; then
  if [ -e "$BACKUP" ] && [ ! -e "$TARGET" ]; then
    mv "$BACKUP" "$TARGET"
  fi
  open "$TARGET" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit 1
fi
xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true
open "$TARGET" >/dev/null 2>&1 || true
rm -rf "$WORK"
`,
    { mode: 0o755 }
  )
  restartingForUpdate = true
  patchState({ phase: 'restarting', message: '正在关闭旧版本并完成覆盖安装…' })
  const child = spawn('/bin/sh', [applyScript], { detached: true, stdio: 'ignore' })
  child.unref()
  setTimeout(() => app.quit(), 250)
}

async function applyWindowsUpdate(exePath: string, workDir: string, mode: 'win-nsis' | 'win-portable', assetName: string): Promise<void> {
  const psExe = process.env['SystemRoot'] ? join(process.env['SystemRoot'], 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe'
  const psScript = join(workDir, 'apply.ps1')

  if (mode === 'win-nsis') {
    const installDir = dirname(process.execPath)
    const appExe = process.execPath
    // 注意：NSIS 要求 /D=... 必须放在命令行最后且路径不能加引号（即使包含空格）
    const body = `\uFEFF$ErrorActionPreference = 'Stop'
$ParentPid = ${process.pid}
$Installer = ${psQuote(exePath)}
$InstallDir = ${psQuote(installDir)}
$AppExe = ${psQuote(appExe)}
$WorkDir = ${psQuote(workDir)}
for ($i = 0; $i -lt 150; $i++) {
  if (-not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 200
}
Start-Sleep -Milliseconds 800
try {
  $p = Start-Process -FilePath $Installer -ArgumentList ("/S /D=" + $InstallDir) -Wait -PassThru
  if ($p.ExitCode -eq 0) {
    Start-Sleep -Milliseconds 500
    if (Test-Path -LiteralPath $AppExe) {
      Start-Process -FilePath $AppExe
    }
    Start-Sleep -Milliseconds 500
    Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
  } else {
    Start-Process -FilePath $Installer
  }
} catch {
  if (Test-Path -LiteralPath $AppExe) {
    Start-Process -FilePath $AppExe
  }
  Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
}
`
    await fs.writeFile(psScript, body, 'utf8')
  } else {
    const oldPortable = process.env['PORTABLE_EXECUTABLE_FILE']!
    const oldDir = dirname(oldPortable)
    const oldBase = basename(oldPortable)
    // 原文件名带版本号时（如 LabRemote.0.3.10.exe）替换为新版本号并删除旧文件；自定义名字（如 LabRemote.exe）则原地覆盖
    const hasVer = /\d+\.\d+\.\d+/.test(oldBase)
    const destPortable = hasVer ? join(oldDir, assetName) : oldPortable
    const backupPortable = join(workDir, 'old-portable.exe')
    const body = `\uFEFF$ErrorActionPreference = 'Stop'
$ParentPid = ${process.pid}
$Downloaded = ${psQuote(exePath)}
$OldPath = ${psQuote(oldPortable)}
$DestPath = ${psQuote(destPortable)}
$BackupPath = ${psQuote(backupPortable)}
$WorkDir = ${psQuote(workDir)}
for ($i = 0; $i -lt 150; $i++) {
  if (-not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 200
}
Start-Sleep -Milliseconds 800
$copied = $false
for ($try = 0; $try -lt 12; $try++) {
  try {
    if (($DestPath -ieq $OldPath) -and (Test-Path -LiteralPath $OldPath)) {
      Copy-Item -LiteralPath $OldPath -Destination $BackupPath -Force
    }
    Copy-Item -LiteralPath $Downloaded -Destination $DestPath -Force
    $copied = $true
    break
  } catch {
    Start-Sleep -Milliseconds 500
  }
}
if ($copied) {
  if (($DestPath -ine $OldPath) -and (Test-Path -LiteralPath $OldPath)) {
    Remove-Item -LiteralPath $OldPath -Force -ErrorAction SilentlyContinue
  }
  Remove-Item Env:PORTABLE_EXECUTABLE_FILE, Env:PORTABLE_EXECUTABLE_DIR, Env:PORTABLE_EXECUTABLE_APP_FILENAME -ErrorAction SilentlyContinue
  Start-Process -FilePath $DestPath
} elseif (Test-Path -LiteralPath $BackupPath) {
  Copy-Item -LiteralPath $BackupPath -Destination $OldPath -Force -ErrorAction SilentlyContinue
  Remove-Item Env:PORTABLE_EXECUTABLE_FILE, Env:PORTABLE_EXECUTABLE_DIR, Env:PORTABLE_EXECUTABLE_APP_FILENAME -ErrorAction SilentlyContinue
  Start-Process -FilePath $OldPath
}
Start-Sleep -Milliseconds 500
Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
`
    await fs.writeFile(psScript, body, 'utf8')
  }

  restartingForUpdate = true
  patchState({ phase: 'restarting', message: '正在关闭旧版本并启动更新程序…' })
  const child = spawn(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', psScript], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
  child.unref()
  setTimeout(() => app.quit(), 250)
}

async function applyLinuxDebUpdate(debPath: string, workDir: string): Promise<void> {
  // apt 的沙盒用户 _apt 需要能读取临时目录及 .deb 文件
  await fs.chmod(workDir, 0o755)
  await fs.chmod(debPath, 0o644)

  const hasPkexec = (await runCmd('which', ['pkexec'], 5_000)).code === 0
  if (!hasPkexec) {
    // 保留下载好的 .deb，提示用户手动运行一条命令即可
    activeWorkDir = null
    throw new Error(`未检测到图形授权工具 pkexec，已将安装包下载到 ${debPath}，请运行：sudo apt install ${debPath}`)
  }

  patchState({ phase: 'installing', message: '请在弹出的系统密码框中授权覆盖安装…' })
  const hasApt = (await runCmd('which', ['apt-get'], 5_000)).code === 0
  const res = hasApt
    ? await runCmd('pkexec', ['env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get', 'install', '-y', debPath], 300_000)
    : await runCmd('pkexec', ['dpkg', '-i', debPath], 300_000)
  if (res.code !== 0) {
    if (res.code === 126 || res.code === 127 || /dismissed|canceled|Not authorized/i.test(res.stderr)) {
      throw new Error('已取消管理员授权，未安装更新')
    }
    throw new Error(`安装 .deb 失败：${(res.stderr || res.stdout).trim().slice(-280)}`)
  }

  const relaunchScript = join(workDir, 'relaunch.sh')
  await fs.writeFile(
    relaunchScript,
    `#!/bin/sh
PID=${process.pid}
EXEC=${shQuote(process.execPath)}
WORK=${shQuote(workDir)}
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -ge 150 ] && break
  sleep 0.2
done
sleep 0.4
rm -rf "$WORK"
if [ -x "$EXEC" ]; then
  nohup "$EXEC" >/dev/null 2>&1 &
elif command -v lab-remote >/dev/null 2>&1; then
  nohup lab-remote >/dev/null 2>&1 &
fi
`,
    { mode: 0o755 }
  )
  restartingForUpdate = true
  patchState({ phase: 'restarting', message: '新版本已安装，正在重新启动 LabRemote…' })
  const child = spawn('/bin/sh', [relaunchScript], { detached: true, stdio: 'ignore' })
  child.unref()
  setTimeout(() => app.quit(), 250)
}

async function applyLinuxAppImageUpdate(imgPath: string, workDir: string, assetName: string): Promise<void> {
  const oldImg = process.env['APPIMAGE']!
  const targetDir = dirname(oldImg)
  if (!(await isWritable(targetDir))) {
    throw new Error(`没有权限写入 ${targetDir}，请手动替换 ${oldImg}`)
  }
  await fs.chmod(imgPath, 0o755)
  const oldBase = basename(oldImg)
  const hasVer = /\d+\.\d+\.\d+/.test(oldBase)
  const destImg = hasVer ? join(targetDir, assetName) : oldImg
  const applyScript = join(workDir, 'apply.sh')
  await fs.writeFile(
    applyScript,
    `#!/bin/sh
PID=${process.pid}
DOWNLOADED=${shQuote(imgPath)}
OLD=${shQuote(oldImg)}
DEST=${shQuote(destImg)}
WORK=${shQuote(workDir)}
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -ge 150 ] && break
  sleep 0.2
done
sleep 0.4
TMP_DEST="$DEST.new.$$"
if cp -f "$DOWNLOADED" "$TMP_DEST" && chmod 755 "$TMP_DEST" && mv -f "$TMP_DEST" "$DEST"; then
  if [ "$DEST" != "$OLD" ] && [ -f "$OLD" ]; then
    rm -f "$OLD"
  fi
  rm -rf "$WORK"
  unset APPIMAGE APPDIR ARGV0 OWD
  nohup "$DEST" >/dev/null 2>&1 &
else
  rm -f "$TMP_DEST"
  rm -rf "$WORK"
fi
`,
    { mode: 0o755 }
  )
  restartingForUpdate = true
  patchState({ phase: 'restarting', message: '正在关闭旧版本并替换 AppImage…' })
  const child = spawn('/bin/sh', [applyScript], { detached: true, stdio: 'ignore' })
  child.unref()
  setTimeout(() => app.quit(), 250)
}

/** 下载并覆盖安装当前发现的新版本 */
export async function downloadAndInstall(): Promise<UpdateState> {
  if (state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'installing' || state.phase === 'restarting') {
    return state
  }
  if (!state.release || (state.phase !== 'available' && state.phase !== 'error')) {
    await checkForUpdates({ silent: false })
  }
  const rel = state.release
  if (!rel) throw new Error('当前没有可安装的新版本')
  if (!rel.canAutoInstall || !rel.assetUrl || !rel.assetName) {
    throw new Error(rel.manualReason ?? '当前系统不支持自动覆盖安装，请前往 Releases 页面手动下载')
  }

  const mode = state.installMode
  const workDir = await fs.mkdtemp(join(tmpdir(), TEMP_PREFIX))
  activeWorkDir = workDir
  const ac = new AbortController()
  activeAbort = ac
  const filePath = join(workDir, rel.assetName)

  try {
    patchState({ phase: 'downloading', received: 0, total: rel.assetSize ?? 0, speed: 0, error: undefined, message: '正在连接下载源…' })
    const { sha256 } = await downloadFile(rel.assetUrl, filePath, rel.assetSize ?? 0, ac)
    activeAbort = null

    patchState({ phase: 'verifying', speed: 0, message: '正在校验安装包完整性…' })
    if (latestAssetDigest && /^sha256:/i.test(latestAssetDigest)) {
      const expected = latestAssetDigest.slice('sha256:'.length).trim().toLowerCase()
      if (expected && sha256 !== expected) {
        throw new Error('安装包 SHA-256 校验不匹配，下载文件可能已损坏，请重试')
      }
    }
    await verifyMagicHeader(filePath, mode)

    if (mode === 'mac-dmg') await applyMacUpdate(filePath, workDir)
    else if (mode === 'win-nsis' || mode === 'win-portable') await applyWindowsUpdate(filePath, workDir, mode, rel.assetName)
    else if (mode === 'linux-deb') await applyLinuxDebUpdate(filePath, workDir)
    else if (mode === 'linux-appimage') await applyLinuxAppImageUpdate(filePath, workDir, rel.assetName)
    else throw new Error('不支持的安装方式')

    return state
  } catch (e) {
    activeAbort = null
    if (activeWorkDir === workDir) {
      activeWorkDir = null
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
    const msg = e instanceof Error ? e.message : String(e)
    if (msg === 'CANCELLED') {
      return patchState({
        phase: 'available',
        received: undefined,
        total: undefined,
        speed: undefined,
        error: undefined,
        message: '已取消下载'
      })
    }
    return patchState({
      phase: 'error',
      speed: undefined,
      error: msg,
      message: undefined
    })
  }
}

export function cancelUpdate(): void {
  if (activeAbort) {
    activeAbort.abort(new Error('CANCELLED'))
  }
}

export async function openReleasePage(): Promise<void> {
  const url = state.release?.releaseUrl || releasePageUrl()
  if (!/^https:\/\//i.test(url)) throw new Error('无效的发布页链接')
  await shell.openExternal(url)
}
