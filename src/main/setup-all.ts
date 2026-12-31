// 真正的一键全自动配置本机：
// 把「Clash Verge TUN 共存 → 下载 EasyTier 与 Sunshine → 单次管理员密码弹窗（一次性装好 SSH/tmux + Sunshine + EasyTier 自启）
// → 授权公钥 → sunshine --creds 写账号并启用自启 → 注册本机进我的设备 → EasyTier 加密直连同步给其他电脑」合并为一个动作。
import { execFile } from 'node:child_process'
import { promises as fs, existsSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import type { LocalDevice, LocalEasyTierStatus } from '../shared/types'
import { store } from './store'
import { tcpProbe } from './tcp'
import { clearEasyTierCache, fixClashVergeTun, getEasyTierStatus, getProxyTunStatus } from './network-helper'
import {
  authorizeKey,
  canAutoInstallSunshine,
  deviceId,
  dirNeedsOwnershipFix,
  downloadSunshinePackage,
  enableSsh,
  ensureSunshineRunningIfInstalled,
  findSunshineConfigDir,
  generateSunshinePassword,
  hasGraphicalDesktop,
  info as deviceInfo,
  localOs,
  ownHost,
  refresh as refreshDevice,
  runElevatedPowerShell,
  setupSunshineCreds,
  share,
  sshPort,
  sunshineHasLocalCreds,
  sunshineInstalled,
  verifySunshine,
  windowsSshAndKeySnippet,
  windowsSunshineCredsSnippet
} from './device'
import {
  applyEasyTierNetworks,
  deriveEasyTierCredentials,
  deriveGroupKeyFromPassphrase,
  easyTierConfigPath,
  emitSetupProgress,
  installAndStartService,
  isLocalEasyTierGroupMatched,
  linuxEasyTierBypassScript,
  personalConfigPath,
  prepareEasyTier,
  syncEasyTierNetworks,
  windowsEasyTierServiceSnippet,
  writeLinuxEasyTierUnit
} from './mesh-setup'
import { ensureMeshSyncServer, syncMeshPeers } from './mesh-sync'
import { syncAll as peerSyncAll } from './peersync'
import { scanSharedGroups } from './shared-mesh'

export interface OneClickSetupOptions {
  /** 'host'：被控电脑（跨网直连 + 开启 SSH + 安装/初始化 Sunshine + 加入我的设备）；'client'：仅控制端（Clash TUN + EasyTier 跨网直连） */
  mode?: 'host' | 'client'
  /** 可选：设备在列表里的显示名称 */
  name?: string
  /** 是否覆盖旧的独立 EasyTier 配置（默认 true） */
  forceReconfigure?: boolean
  /** 被控端是否自动安装/初始化 Sunshine（默认：检测到图形桌面且支持时为 true） */
  installSunshine?: boolean
  sunshineUser?: string
  sunshinePassword?: string
  peers?: string[]
  /** 内部使用：新电脑用口令加入时，先经 EasyTier 从在线老电脑拉取配置与密钥，再执行授权与共享 */
  joinFromPeerFirst?: boolean
}

export interface JoinPassphraseOptions extends Omit<OneClickSetupOptions, 'joinFromPeerFirst'> {
  passphrase: string
}

export interface OneClickSetupResult {
  device: LocalDevice
  status: LocalEasyTierStatus
  clashFixed: boolean
  macNeedsManualSsh?: boolean
  /** 用口令加入时，是否已从在线的老电脑或管理员锚点成功拉取到设备组配置 */
  pulledFromPeer?: boolean
  /** 该口令下是否已有历史电脑或已接入的共享机（false 表示全新口令，界面可直接引导接入实验室公用机） */
  foundExisting?: boolean
  syncedHosts?: number
  syncedSharedGroups?: number
  isAdminDetected?: boolean
  message: string
}

const shQ = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`
const psQ = (s: string): string => `'${s.replace(/'/g, "''")}'`

function runCmd(cmd: string, args: string[], timeoutMs = 600_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const raw: unknown = err ? (err as { code?: unknown }).code : 0
      resolve({ code: typeof raw === 'number' ? raw : err ? 1 : 0, out: `${stdout}\n${stderr}` })
    })
  })
}

let runningAll: Promise<OneClickSetupResult> | null = null

/** 一键全自动配置本机（并发调用时复用同一任务，避免重复弹窗） */
export function setupThisDevice(opts: OneClickSetupOptions = {}): Promise<OneClickSetupResult> {
  if (!runningAll) {
    runningAll = doSetupAll(opts).finally(() => {
      runningAll = null
    })
  }
  return runningAll
}

async function readOptFile(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8')
  } catch {
    return null
  }
}

async function restoreOptFile(p: string, content: string | null): Promise<void> {
  if (content === null) await fs.unlink(p).catch(() => {})
  else await fs.writeFile(p, content, { mode: 0o600 }).catch(() => {})
}

/** 切换或加入个人口令时，若在 EasyTier 重启生效前失败（如取消系统密码框），自动回滚 config.json 与磁盘 .toml 防止与运行中的进程失配 */
async function withGroupKeyRollback<T>(
  newKey: string,
  applyNewKey: () => void,
  changed: boolean,
  fn: () => Promise<T>
): Promise<T> {
  const cur = store.getFull()
  const prev = { groupKey: cur.groupKey, passphraseEnabled: cur.passphraseEnabled, updatedAt: cur.updatedAt }
  const [prevPersonal, prevLegacy] = changed
    ? await Promise.all([readOptFile(personalConfigPath()), readOptFile(easyTierConfigPath())])
    : [null, null]
  if (changed) applyNewKey()
  try {
    return await fn()
  } catch (err) {
    if (changed) {
      const expectedNet = deriveEasyTierCredentials(newKey).networkName
      const live = await getEasyTierStatus(true).catch(() => null)
      if (live?.networkName !== expectedNet) {
        store.restoreGroupKey(prev)
        await Promise.all([restoreOptFile(personalConfigPath(), prevPersonal), restoreOptFile(easyTierConfigPath(), prevLegacy)])
      }
    }
    throw err
  }
}

/** 在现有老电脑上设置/更换个人设备组口令，并自动把 EasyTier 切换到口令派生的加密网络 */
export async function setGroupPassphrase(opts: { passphrase: string; mode?: 'host' | 'client' }): Promise<OneClickSetupResult> {
  const newKey = deriveGroupKeyFromPassphrase(opts.passphrase)
  const os = localOs()
  const mode = opts.mode ?? (ownHost() ? 'host' : os === 'macos' ? 'client' : 'host')
  const changed = store.getFull().groupKey !== newKey || !store.getFull().passphraseEnabled
  const res = await withGroupKeyRollback(
    newKey,
    () => store.setGroupKey(newKey, { bump: true, passphraseEnabled: true }),
    changed,
    () => setupThisDevice({ mode, forceReconfigure: true })
  )
  return {
    ...res,
    message: `已启用设备组口令，${res.message}。以后新电脑只需输入同一口令即可免邀请码一键加入`
  }
}

/** 新电脑凭个人设备组口令一键加入并配好（免微信传邀请码、最多 1 次系统密码弹窗、且绝不覆盖老配置） */
export async function joinByPassphrase(opts: JoinPassphraseOptions): Promise<OneClickSetupResult> {
  const newKey = deriveGroupKeyFromPassphrase(opts.passphrase)
  const sameGroup = store.getFull().groupKey === newKey
  return withGroupKeyRollback(
    newKey,
    // 若是全新电脑（hosts/keys 为空），updatedAt 保持 0，确保只拉取老电脑配置、绝不反向覆盖老配置
    () => store.setGroupKey(newKey, { bump: false, passphraseEnabled: true }),
    !sameGroup,
    () =>
      setupThisDevice({
        ...opts,
        forceReconfigure: true,
        joinFromPeerFirst: !sameGroup
      })
  )
}

async function doSetupAll(opts: OneClickSetupOptions): Promise<OneClickSetupResult> {
  let sunPkg: { pkgPath: string; ext: '.deb' | '.msi' | '.exe'; assetName: string } | null = null
  try {
    const os = localOs()
    const mode = opts.mode ?? (os === 'macos' ? 'client' : 'host')
    const wantHost = mode === 'host'
    const port = sshPort()
    store.ensureGroupKey()

    let clashFixed = false
    let sunshineInstalledNow = false
    let sunshineConfigured = false
    let sunshineNote = ''
    let macNeedsManualSsh = false

    // 1. Clash Verge TUN 共存（无需密码）
    const tun = await getProxyTunStatus().catch(() => null)
    if (tun?.detected && tun.canAutoFix && !tun.compatible) {
      emitSetupProgress({ phase: 'clash', message: '正在安全配置 Clash Verge TUN 共存（保留原有置顶规则）…' })
      await fixClashVergeTun()
      clashFixed = true
    }

    // 2. 提前完成全部下载与配置生成（无需密码）
    const etPrep = await prepareEasyTier({ peers: opts.peers, forceReconfigure: opts.forceReconfigure })

    const sshUpBefore = wantHost ? (await tcpProbe('127.0.0.1', port, 1200)) !== null : true
    const hasTmux = os !== 'linux' || existsSync('/usr/bin/tmux') || existsSync('/usr/local/bin/tmux')
    const sunAlready = wantHost ? await sunshineInstalled() : false
    const wantSunInstall = wantHost && !sunAlready && opts.installSunshine !== false && canAutoInstallSunshine() && hasGraphicalDesktop()

    if (wantSunInstall) {
      try {
        sunPkg = await downloadSunshinePackage((p) =>
          emitSetupProgress({ phase: 'sunshine', received: p.received, total: p.total, message: p.message })
        )
      } catch (e) {
        sunshineNote = `；Sunshine 下载未完成（${e instanceof Error ? e.message : String(e)}），稍后可在下方单独点「一键安装并初始化」`
      }
    }

    // 3. 合并所有需要管理员权限的步骤为【单次系统授权弹窗】
    const own = ownHost()
    let winSunCredsToVerify: { username: string; password: string } | null = null
    let winAdminKeyId: string | undefined

    if (os === 'linux') {
      const sunCfgDir = sunAlready ? await findSunshineConfigDir() : null
      const needSunChown = !!(wantHost && sunCfgDir && dirNeedsOwnershipFix(sunCfgDir))
      const needSsh = wantHost && !sshUpBefore
      const needTmux = wantHost && !hasTmux
      const needApt = needSsh || needTmux || !!sunPkg
      const needRoot = etPrep.needServiceStart || needApt || needSunChown

      if (needRoot) {
        const actions: string[] = []
        if (etPrep.needServiceStart) actions.push('启动 EasyTier 自启服务')
        if (needSsh) actions.push('安装并开启 SSH')
        if (sunPkg) actions.push('安装 Sunshine')
        if (needSunChown) actions.push('修复 Sunshine 权限')
        emitSetupProgress({
          phase: 'service',
          message: `正在一次性完成系统配置（${actions.join(' + ')}），请在弹窗中输入一次系统密码…`
        })

        const unitLocal = etPrep.needServiceStart ? await writeLinuxEasyTierUnit(etPrep.core, etPrep.cfgPath, etPrep.useConfigDir) : ''
        const sunErrFlag = join(tmpdir(), `labremote-sun-err-${process.pid}`)
        const scriptPath = join(tmpdir(), `labremote-setup-${process.pid}.sh`)
        const targetUser = userInfo().username

        const lines: string[] = ['#!/usr/bin/env bash', 'set -e', `rm -f ${shQ(sunErrFlag)}`]
        if (needApt) {
          lines.push('export DEBIAN_FRONTEND=noninteractive')
          lines.push('apt-get update -qq || true')
        }
        if (needSsh || needTmux) {
          const pkgs = [needSsh ? 'openssh-server' : '', needTmux ? 'tmux' : ''].filter(Boolean).join(' ')
          lines.push(`apt-get install -y -qq ${pkgs}`)
          if (needSsh) {
            lines.push('systemctl enable --now ssh 2>/dev/null || systemctl enable --now sshd 2>/dev/null || true')
          }
        }
        if (sunPkg) {
          // Sunshine 单独容错：即使某个桌面依赖缺失，也不影响 EasyTier 和 SSH 正常生效
          lines.push(
            `if ! (apt-get install -y ${shQ(sunPkg.pkgPath)} || (dpkg -i ${shQ(sunPkg.pkgPath)} && apt-get install -f -y)); then`,
            `  echo "failed" > ${shQ(sunErrFlag)}`,
            'fi'
          )
        }
        if (needSunChown && sunCfgDir) {
          lines.push(`chown -R ${shQ(`${targetUser}:${targetUser}`)} ${shQ(sunCfgDir)}`)
        }
        if (etPrep.needServiceStart && unitLocal) {
          lines.push(
            `cp ${shQ(unitLocal)} /etc/systemd/system/easytier.service`,
            'chmod 644 /etc/systemd/system/easytier.service',
            linuxEasyTierBypassScript(etPrep.core, etPrep.cfgPath),
            'systemctl daemon-reload',
            'systemctl enable easytier',
            'systemctl restart easytier'
          )
        }
        // UFW 开启时自动放行 EasyTier 虚拟网段内部的加密同步端口（47995 仅限个人私网 10.126.126.0/24；47996 为共享只读名片端口）
        lines.push(
          'if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then',
          '  ufw allow from 10.126.126.0/24 to any port 47995 proto tcp >/dev/null 2>&1 || true',
          '  ufw allow from 10.126.0.0/16 to any port 47996 proto tcp >/dev/null 2>&1 || true',
          ...(wantHost
            ? [
                '  ufw allow from 10.126.0.0/16 to any port 22 proto tcp >/dev/null 2>&1 || true',
                '  ufw allow from 10.126.0.0/16 to any port 47984:48010 proto tcp >/dev/null 2>&1 || true',
                '  ufw allow from 10.126.0.0/16 to any port 47998:48010 proto udp >/dev/null 2>&1 || true'
              ]
            : []),
          'fi'
        )

        await fs.writeFile(scriptPath, lines.join('\n') + '\n', { mode: 0o700 })
        try {
          const r = await runCmd('pkexec', ['bash', scriptPath], 600_000)
          if (r.code === 126 || r.code === 127) {
            throw new Error('已取消系统管理员授权，或本机未安装 pkexec')
          }
          if (r.code !== 0) {
            throw new Error(`系统配置执行失败：${r.out.trim().slice(-300)}`)
          }
          if (sunPkg) {
            if (existsSync(sunErrFlag)) {
              sunshineNote = '；Sunshine 安装包依赖未完全满足，稍后可在下方点「一键安装并初始化」查看详细报错'
            } else {
              sunshineInstalledNow = true
            }
          }
        } finally {
          await fs.unlink(scriptPath).catch(() => {})
          await fs.unlink(sunErrFlag).catch(() => {})
        }
      }
    } else if (os === 'windows') {
      const blocks: string[] = []
      const actions: string[] = []
      if (etPrep.needServiceStart) {
        blocks.push(windowsEasyTierServiceSnippet(etPrep.core, etPrep.cfgPath, etPrep.useConfigDir))
        actions.push('启动 EasyTier 自启服务')
      }
      if (wantHost && !sshUpBefore) {
        const sshPart = await windowsSshAndKeySnippet()
        blocks.push(sshPart.snippet)
        winAdminKeyId = sshPart.adminKeyId
        actions.push('安装并开启 OpenSSH')
      }
      if (sunPkg) {
        if (sunPkg.ext === '.msi') {
          blocks.push(
            `  $sp = Start-Process msiexec.exe -ArgumentList '/i', ${psQ(sunPkg.pkgPath)}, '/qn', '/norestart' -Wait -PassThru\n  if ($sp.ExitCode -ne 0 -and $sp.ExitCode -ne 3010) { throw "Sunshine msiexec exited with $($sp.ExitCode)" }`
          )
        } else {
          blocks.push(
            `  $sp = Start-Process -FilePath ${psQ(sunPkg.pkgPath)} -ArgumentList '/S' -Wait -PassThru\n  if ($sp.ExitCode -ne 0) { throw "Sunshine installer exited with $($sp.ExitCode)" }`
          )
        }
        actions.push('安装 Sunshine')
      }
      if (wantHost && (sunAlready || sunPkg)) {
        const hasExplicit = !!(opts.sunshineUser?.trim() && opts.sunshinePassword)
        const hasSaved = !!(own?.sunshine.username && own.sunshine.password) || !!store.getLocalSunshineCreds()
        const needInitSun = hasExplicit || (!hasSaved && (!sunAlready || !(await sunshineHasLocalCreds().catch(() => true))))
        if (needInitSun) {
          const u = opts.sunshineUser?.trim() || 'labremote'
          const pw = opts.sunshinePassword || generateSunshinePassword(16)
          blocks.push(windowsSunshineCredsSnippet(u, pw))
          winSunCredsToVerify = { username: u, password: pw }
          actions.push('初始化 Sunshine 账号')
        }
      }
      if (blocks.length) {
        emitSetupProgress({
          phase: 'service',
          message: `正在一次性完成系统配置（${actions.join(' + ')}），请在 UAC 弹窗里点一次「是」…`
        })
        await runElevatedPowerShell(blocks.join('\n'))
        if (winAdminKeyId) store.updateSettings({ deviceKeyAuthorized: winAdminKeyId })
        if (sunPkg) sunshineInstalledNow = true
      }
    } else {
      // macOS
      if (etPrep.needServiceStart) {
        emitSetupProgress({
          phase: 'service',
          message: '正在启动 EasyTier 开机自启服务（请在弹窗里确认一次管理员密码）…'
        })
        await installAndStartService(etPrep.core, etPrep.cfgPath, etPrep.useConfigDir)
      }
      if (wantHost && !sshUpBefore) {
        await enableSsh().catch(() => {})
        macNeedsManualSsh = true
      }
    }

    // 4. 等待 EasyTier 虚拟网卡上线并立刻开启 EasyTier 内网加密同步监听
    emitSetupProgress({ phase: 'sync', message: '等待跨网虚拟网卡上线…' })
    clearEasyTierCache()
    let status: LocalEasyTierStatus = { installed: true, running: false }
    for (let i = 0; i < 20; i++) {
      status = await getEasyTierStatus(true)
      if (status.running && status.ip) break
      await new Promise((r) => setTimeout(r, 500))
    }
    status.groupMatched = isLocalEasyTierGroupMatched(status.networkName)
    await ensureMeshSyncServer().catch(() => null)

    // 4.5 口令加入模式：优先从在线老电脑或 24h 管理员密文锚点自动拉取配置（拿到原有 SSH 密钥、主机列表和已加共享组）
    let pulledFromPeer = false
    if (opts.joinFromPeerFirst) {
      emitSetupProgress({ phase: 'sync', message: '已接入跨网网络，正在检查该口令下已配置过的电脑…' })
      for (let i = 0; i < 10; i++) {
        const mr = await syncMeshPeers().catch(() => ({ reached: 0, pulled: 0, pushed: 0, foreign: 0, foreignPeers: [] as string[] }))
        if (mr.pulled > 0 || store.getFull().keys.length > 0 || store.getSharedGroups().length > 0) {
          pulledFromPeer = true
          break
        }
        // 连续等待约 7.5 秒仍无任何同网对端时提前结束（新同学首次自设口令不用久等）
        if (i >= 5 && mr.reached === 0) {
          const curEt = await getEasyTierStatus(true).catch(() => null)
          if (!curEt?.peers?.some((p) => p.ipv4 && p.ipv4 !== curEt.ip)) break
        }
        await new Promise((r) => setTimeout(r, 1200))
      }
    }

    // 4.6 若拉回的配置里包含已加入的共享组（例如实验室公用机 BIT），自动拉起对应共享组 EasyTier 网络并刷新名片
    let syncedSharedReady = false
    if (store.getSharedGroups().length > 0) {
      const syncedNet = await syncEasyTierNetworks({ includePersonal: true, forceReconfigure: false }).catch(() => null)
      if (syncedNet?.needServiceStart) {
        emitSetupProgress({ phase: 'service', message: '检测到已加入的共享组，正在自动接入共享网络…' })
        status = await applyEasyTierNetworks({ includePersonal: true, forceReconfigure: false }).catch(() => status)
      }
      await scanSharedGroups().catch(() => [])
      syncedSharedReady = true
    }

    // 5. 配置 Sunshine 账号并启用自启（Linux / macOS 均无需 root）
    let finalSunUser = opts.sunshineUser?.trim()
    let finalSunPass = opts.sunshinePassword
    if (wantHost) {
      if (os === 'windows' && winSunCredsToVerify) {
        emitSetupProgress({ phase: 'sunshine', message: '正在验证 Sunshine 账号与服务状态…' })
        for (let i = 0; i < 24; i++) {
          if (await verifySunshine(winSunCredsToVerify.username, winSunCredsToVerify.password).catch(() => false)) {
            sunshineConfigured = true
            store.setLocalSunshineCreds(winSunCredsToVerify)
            finalSunUser = winSunCredsToVerify.username
            finalSunPass = winSunCredsToVerify.password
            break
          }
          await new Promise((r) => setTimeout(r, 500))
        }
      } else if (await sunshineInstalled()) {
        if (finalSunUser && finalSunPass) {
          emitSetupProgress({ phase: 'sunshine', message: '正在写入 Sunshine 网页账号并启动服务…' })
          await setupSunshineCreds({ username: finalSunUser, password: finalSunPass })
          sunshineConfigured = true
        } else if (!(own?.sunshine.username && own.sunshine.password) && !store.getLocalSunshineCreds()) {
          const hasCreds = await sunshineHasLocalCreds().catch(() => true)
          if (!hasCreds) {
            emitSetupProgress({ phase: 'sunshine', message: '正在自动初始化 Sunshine 账号并启用自启服务…' })
            const res = await setupSunshineCreds().catch((e) => {
              sunshineNote = `；Sunshine 初始化未完成（${e instanceof Error ? e.message : String(e)}），稍后可在下方点「一键初始化账号」重试`
              return null
            })
            if (res) {
              sunshineConfigured = true
              finalSunUser = res.username
              finalSunPass = res.password
            }
          } else {
            await ensureSunshineRunningIfInstalled().catch(() => false)
          }
        } else {
          await ensureSunshineRunningIfInstalled().catch(() => false)
        }
      }
    }

    // 6. 被控模式：等待 SSH 就绪 → 自动授权密钥 → 加入「我的设备」
    // 注意：口令加入时如果还没从任何老电脑拉到密钥，先记录 pendingAutoShare 等老电脑上线后自动完成，避免生成新密钥反向覆盖老配置！
    let sharedNow = false
    let waitingPeerForShare = false
    if (wantHost && !macNeedsManualSsh) {
      if (opts.joinFromPeerFirst && !pulledFromPeer && store.getFull().keys.length === 0) {
        waitingPeerForShare = true
        store.updateSettings({ pendingAutoShare: true })
      } else {
        store.updateSettings({ pendingAutoShare: false })
        emitSetupProgress({ phase: 'sync', message: '正在授权密钥并把本机加入「我的设备」…' })
        let sshReady = false
        for (let i = 0; i < 20; i++) {
          if ((await tcpProbe('127.0.0.1', port, 1000)) !== null) {
            sshReady = true
            break
          }
          await new Promise((r) => setTimeout(r, 500))
        }
        if (!sshReady) throw new Error('SSH 服务还没有启动起来，请稍等几秒再点一次')
        await authorizeKey()
        await share({
          name: opts.name,
          sunshineUser: finalSunUser,
          sunshinePassword: finalSunPass
        })
        sharedNow = true
      }
    } else {
      await refreshDevice().catch(() => {})
    }

    // 7. 等待 EasyTier 发现其他节点（最多等 5 秒），立即双向同步给 Mac 等其他设备
    emitSetupProgress({ phase: 'sync', message: '正在通过跨网直连同步设备列表…' })
    if (!opts.joinFromPeerFirst) {
      for (let i = 0; i < 6; i++) {
        const et = await getEasyTierStatus(true).catch(() => null)
        if (et?.peers?.some((p) => p.ipv4 && p.ipv4 !== et.ip)) break
        await new Promise((r) => setTimeout(r, 800))
      }
    }
    await ensureMeshSyncServer().catch(() => null)
    const syncMsg = await peerSyncAll().catch(() => '')

    const device = await deviceInfo()
    const selfId = deviceId()
    const visibleHostCount = store
      .getFull()
      .hosts.filter((h) => !h.deviceId || h.deviceId !== selfId || !!h.isSharedHost || !!h.sharedGroupId).length
    const sharedGroupCount = store.getSharedGroups().length
    const foundExisting = pulledFromPeer || visibleHostCount > 0 || sharedGroupCount > 0
    const isAdminDetected = store.getFull().hosts.some((h) => !!h.isAdmin)

    const parts: string[] = []
    if (clashFixed) parts.push('已配置 Clash TUN 共存')
    if (status.running && status.ip) parts.push(`跨网直连已就绪（${status.ip}）`)
    if (pulledFromPeer) {
      const extra = sharedGroupCount ? `及 ${sharedGroupCount} 个共享组` : ''
      parts.push(`已自动同步 ${visibleHostCount} 台设备${extra}${isAdminDetected ? '（已识别管理员权限）' : ''}`)
    } else if (syncedSharedReady && sharedGroupCount) {
      parts.push(`已自动接入 ${sharedGroupCount} 个共享组`)
    }
    if (sunshineInstalledNow) parts.push('已自动安装并初始化 Sunshine')
    else if (sunshineConfigured) parts.push('已自动初始化 Sunshine')
    if (sharedNow) parts.push('已开启 SSH 被控并加入我的设备')
    if (opts.joinFromPeerFirst && !foundExisting) {
      parts.push('该口令下暂未发现已配置的在线电脑，已为你建好个人分组；现在可输入实验室公用口令连接公用服务器')
    } else if (waitingPeerForShare) {
      parts.push('暂未找到在线老电脑，连上后将自动拉取密钥并完成本机授权')
    } else if (macNeedsManualSsh) {
      parts.push('请在刚打开的系统设置里开启「远程登录」后再点一次完成被控')
    } else if (syncMsg && /同步|发到|最新/.test(syncMsg)) {
      parts.push(syncMsg)
    }

    const message = (parts.join('，') || '本机配置完成') + sunshineNote
    emitSetupProgress({ phase: 'done', message })
    return {
      device,
      status,
      clashFixed,
      macNeedsManualSsh,
      pulledFromPeer,
      foundExisting,
      syncedHosts: visibleHostCount,
      syncedSharedGroups: sharedGroupCount,
      isAdminDetected,
      message
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    emitSetupProgress({ phase: 'error', message: msg })
    throw e
  } finally {
    if (sunPkg) await fs.unlink(sunPkg.pkgPath).catch(() => {})
  }
}
