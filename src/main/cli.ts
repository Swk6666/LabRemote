#!/usr/bin/env node
// LabRemote 命令行控制工具：与运行中的 LabRemote GUI 实时共享配置、线路状态与连接池。
// 打包后经 ELECTRON_RUN_AS_NODE=1 运行，不依赖系统额外安装 Node.js。
import http from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { spawn } from 'node:child_process'

interface CtlInfo {
  pid: number
  port: number
  token: string
  version?: string
}

function defaultDataDir(): string {
  if (process.env['LABREMOTE_USER_DATA']) return process.env['LABREMOTE_USER_DATA']
  const home = homedir()
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'LabRemote')
  if (process.platform === 'win32') return join(process.env['APPDATA'] ?? join(home, 'AppData', 'Roaming'), 'LabRemote')
  return join(process.env['XDG_CONFIG_HOME'] ?? join(home, '.config'), 'LabRemote')
}

function readCtl(): CtlInfo | null {
  const p = join(defaultDataDir(), 'ctl.json')
  if (!existsSync(p)) return null
  try {
    const info = JSON.parse(readFileSync(p, 'utf8')) as CtlInfo
    if (!info.port || !info.token) return null
    return info
  } catch {
    return null
  }
}

function rpc<T = unknown>(ctl: CtlInfo, method: string, params: Record<string, unknown> = {}, timeoutMs = 130_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ method, params })
    const req = http.request(
      {
        host: '127.0.0.1',
        port: ctl.port,
        path: '/rpc',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${ctl.token}`
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          try {
            const r = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { ok: boolean; data?: T; error?: string }
            if (!r.ok) reject(new Error(r.error || `请求失败（HTTP ${res.statusCode}）`))
            else resolve(r.data as T)
          } catch {
            reject(new Error(`LabRemote 返回了无法解析的响应（HTTP ${res.statusCode}）`))
          }
        })
      }
    )
    req.setTimeout(timeoutMs, () => req.destroy(new Error('等待 LabRemote 响应超时')))
    req.on('error', (e) => reject(e))
    req.end(body)
  })
}

function launchGui(): void {
  // 命令行自己是带着 ELECTRON_RUN_AS_NODE=1 运行的，不能传下去：带着它启动的 LabRemote 会变成一个 Node 进程，不开窗口就退出了
  const env = { ...process.env }
  delete env['ELECTRON_RUN_AS_NODE']
  let bin = process.execPath
  let args: string[] = []
  if (process.platform === 'darwin') {
    bin = 'open'
    args = ['-g', '-a', 'LabRemote']
  } else if (!/lab-?remote/i.test(basename(bin))) {
    // 不是用安装好的 LabRemote 运行的（例如直接用 node 执行这个脚本）
    bin = existsSync('/opt/LabRemote/lab-remote') ? '/opt/LabRemote/lab-remote' : 'lab-remote'
  }
  const p = spawn(bin, args, { detached: true, stdio: 'ignore', env })
  // 找不到程序：不在这里报错，等不到它启动时会提示用户自己打开
  p.on('error', () => {})
  p.unref()
}

async function ensureCtl(autoLaunch: boolean): Promise<CtlInfo> {
  const tryConnect = async (c: CtlInfo | null): Promise<CtlInfo | null> => {
    if (!c) return null
    try {
      await rpc(c, 'app.info')
      return c
    } catch {
      return null
    }
  }
  let ctl = await tryConnect(readCtl())
  if (ctl) return ctl
  if (autoLaunch) {
    launchGui()
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 300))
      ctl = await tryConnect(readCtl())
      if (ctl) return ctl
    }
  }
  throw new Error('LabRemote 当前未运行：请先打开 LabRemote（或在命令后加 --launch 自动启动）')
}

const useColor = process.stdout.isTTY && !process.env['NO_COLOR']
const c = {
  b: (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
  green: (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
  cyan: (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s)
}

function help(): void {
  console.log(`${c.b('LabRemote CLI')} — 在终端与 GUI 同步控制远程主机、线路与远程桌面

用法：
  labremote [命令] [参数...] [--json] [--launch]

常用命令：
  status                       查看本机跨网状态（含共享组）与所有主机在线/最优线路
  hosts                        列出所有主机（按个人设备/共享分组标识）与当前线路
  probe [主机]                  立即重测线路并自动切换到延迟最低的线路
  host show|add|edit|rm|reset-key|wake
                               全命令行管理主机配置（添加、编辑任意参数、删除、清指纹、唤醒）
  key list|gen|import|deploy|rm
                               全命令行管理 SSH 密钥与一键部署公钥到服务器
  route list|add|rm|learn      管理主机多线路（EasyTier / Tailscale / IPv6 / 自定义）
  forward list|add|rm|start|stop
                               管理与启停 SSH 端口转发
  ssh <主机> [远程命令...]      经当前最优线路直接登录 SSH 或执行远程命令
  desktop <主机> [应用名]       经当前最优线路启动 Moonlight 远程桌面（未配对时自动配对）
  pair <主机>                  自动完成本机 Moonlight 与远端 Sunshine 的配对
  relay [optimize] [--cycle]   查看 EasyTier 中继质量，或免密码自动热切到低延迟优质中继
  doctor                       检查本机 SSH / Sunshine / Tailscale / EasyTier / 代理 TUN 状态
  settings [show|set|mesh-peers]
                               查看或修改全部本机设置（外观、字号、SSH 别名前缀、自动同步、悬浮球、引导节点）
  device share|unshare|authorize-key|enable-ssh|invite|join-invite
                               管理本机被控状态、SSH 授权与邀请码
  setup [--host|--client] [--no-sunshine] [--name 名称]
                               真正的一键全自动配置本机（Clash TUN + EasyTier + 单次授权装 SSH/tmux/Sunshine + 直连同步）
  passphrase set <口令>        在当前设备组启用个人口令（免邀请码，新电脑直接输口令接入）
  join <口令> [--host|--client] [--no-sunshine] [--name 名称]
                               新电脑凭个人口令免微信一键加入设备组并完成全部本机配置
  shared list | scan           查看已加入的共享组与公用服务器状态，或扫描在线公用机名片
  shared join <口令> [--name 组名]
                               作为访客加入实验室共享组（独立共享网，不暴露个人设备与密钥）
  shared adopt <公用机> --user <用户> [--port 22] [--name 名称] [--key 密钥] [--password 密码]
                               一键接入在线公用机（或上面的专属容器端口），支持自动部署本人公钥
  shared leave <组ID> [--remove-hosts]
                               退出指定共享组
  shared server on <口令> [--group 组名] [--name 显示名] [--user 默认用户] [--no-desktop]
                               将本机设为实验室公用共享服务器（单向只读广播，不同步任何个人配置）
  shared server off            关闭本机公用共享服务器模式
  tailscale up | proxy         启动本机 Tailscale / 为 Linux tailscaled 配置代理
  tun fix                      一键配置 Clash Verge TUN 共存（自动备份，保留原有置顶规则）
  mesh setup [--no-sunshine]   仅配置跨网直连（Clash TUN 共存 + EasyTier + 桌面端自动装/配 Sunshine）
  sunshine install|setup|restart|apps
                               安装/初始化本机 Sunshine，或重启/查询远端主机 Sunshine 应用
  sync [now|status|setup|disable|export|import]
                               立即同步、配置网盘同步目录或导入导出加密配置
  snippet list|add|rm          管理全局快捷命令
  update [check|install]       检查 LabRemote 新版本或一键下载覆盖更新并重启
  ssh-config                   刷新 ~/.ssh/config
  open                         唤起 LabRemote 图形界面`)
}

interface ParsedArgs {
  positional: string[]
  flags: Record<string, string | boolean>
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') {
      positional.push(...argv.slice(i + 1))
      break
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1)
      } else {
        const k = a.slice(2)
        if (
          [
            'json',
            'launch',
            'help',
            'no-sunshine',
            'no-desktop',
            'no-moonlight',
            'no-tmux',
            'host',
            'client',
            'cycle',
            'local-only',
            'remove-hosts',
            'shared',
            'auto',
            'version'
          ].includes(k)
        ) {
          flags[k] = true
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
          flags[k] = argv[++i]
        } else {
          flags[k] = true
        }
      }
    } else if (a === '-h') {
      flags['help'] = true
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

interface RouteView {
  id: string
  kind: string
  label: string
  address: string
  port: number
  latency: number | null
  identity?: string
  auto?: boolean
}

function printRoutes(active: RouteView | null | undefined, routes: RouteView[]): void {
  for (const r of routes) {
    const isAct = active && active.id === r.id && active.address === r.address
    const mark = isAct ? c.green('●') : r.latency != null ? c.dim('○') : c.red('×')
    const lat = r.identity === 'mismatch' ? c.red('指纹不符') : r.latency != null ? c.green(`${r.latency} ms`) : c.dim('不通')
    const tag = isAct ? c.cyan(' [使用中]') : r.auto ? c.dim(' [自动]') : ''
    console.log(`  ${mark} ${r.label.padEnd(10)} ${`${r.address}:${r.port}`.padEnd(40)} ${lat}${tag}`)
  }
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const cmd = positional[0] || 'status'
  const asJson = !!flags['json']
  const autoLaunch = !!flags['launch'] || cmd === 'open'

  if (flags['help'] || cmd === 'help') {
    help()
    return
  }

  const ctl = await ensureCtl(autoLaunch)

  if (flags['version'] || cmd === 'version') {
    const info = await rpc<{ version: string; platform: string; dataDir: string; pid: number }>(ctl, 'app.info')
    if (asJson) console.log(JSON.stringify(info, null, 2))
    else console.log(`LabRemote v${info.version} (${info.platform}, PID ${info.pid})`)
    return
  }

  if (cmd === 'open') {
    await rpc(ctl, 'window.show')
    if (asJson) console.log(JSON.stringify({ ok: true }))
    else console.log('已唤起 LabRemote 窗口')
    return
  }

  if (cmd === 'status' || cmd === 'hosts' || cmd === 'ls') {
    const [dev, probed] = await Promise.all([
      cmd === 'status' ? rpc<Record<string, unknown>>(ctl, 'device.info') : Promise.resolve(null),
      cmd === 'status' ? rpc<Array<Record<string, unknown>>>(ctl, 'net.probe', {}) : rpc<Array<Record<string, unknown>>>(ctl, 'hosts.list')
    ])
    if (asJson) {
      console.log(JSON.stringify(cmd === 'status' ? { device: dev, hosts: probed } : probed, null, 2))
      return
    }
    if (dev) {
      const ts = dev['tailscale'] as { installed?: boolean; state?: string; ip?: string } | undefined
      const et = dev['easytier'] as
        | {
            installed?: boolean
            running?: boolean
            ip?: string
            sharedMeshes?: { groupId: string; ip?: string; running: boolean }[]
          }
        | undefined
      const srv = dev['sharedServer'] as { groupName: string; displayName: string; sharedIp?: string; running?: boolean } | undefined
      const tun = dev['proxyTun'] as { detected?: boolean; compatible?: boolean; issues?: string[] } | undefined
      console.log(c.b(`本机 (${dev['hostname']})`))
      console.log(
        `  Tailscale : ${ts?.state === 'running' ? c.green(`在线 ${ts.ip ?? ''}`) : ts?.installed ? c.yellow(ts.state ?? '未启动') : c.dim('未安装')}`
      )
      if (et?.installed) {
        const sharedTxt = et.sharedMeshes?.length
          ? ` | 共享网: ${et.sharedMeshes.map((m) => `${m.groupId.slice(0, 6)}=${m.ip ?? '未上线'}`).join(', ')}`
          : ''
        console.log(`  EasyTier  : ${et.running ? c.green(`在线 ${et.ip ?? ''}${sharedTxt}`) : c.yellow('未运行')}`)
      }
      if (srv) {
        console.log(`  公用服务  : ${srv.running ? c.green(`${srv.displayName} (${srv.groupName} · ${srv.sharedIp ?? ''})`) : c.yellow(`${srv.displayName} (启动中)`)}`)
      }
      if (tun?.detected) {
        console.log(`  代理 TUN  : ${tun.compatible ? c.green('兼容正常') : c.yellow(`存在冲突（运行 labremote tun fix 修复）`)}`)
      }
      console.log('')
    }
    console.log(c.b('主机列表'))
    if (!probed.length) {
      console.log(c.dim('  （暂无主机）'))
      return
    }
    for (const h of probed) {
      const act = h['activeRoute'] as RouteView | null | undefined
      const name = String(h['name'] ?? '')
      const alias = String(h['alias'] ?? '')
      const state = act && act.latency != null ? c.green(`在线 · ${act.label} (${act.address}) · ${act.latency} ms`) : c.red('离线')
      console.log(`  ${c.b(name)} ${c.dim(`[${alias}]`)}  ${state}`)
    }
    return
  }

  if (cmd === 'probe') {
    const target = positional[1]
    const list = await rpc<Array<{ name: string; alias: string; activeRoute: RouteView | null; routes?: RouteView[] }>>(ctl, 'net.probe', target ? { target } : {})
    if (asJson) {
      console.log(JSON.stringify(list, null, 2))
      return
    }
    for (const item of list) {
      console.log(c.b(`${item.name} [${item.alias}]`))
      printRoutes(item.activeRoute, item.routes ?? [])
    }
    return
  }

  if (cmd === 'route') {
    const sub = positional[1]
    if (sub === 'list' || sub === 'ls') {
      const r = await rpc<{ host: string; alias: string; active: RouteView | null; routes: RouteView[] }>(ctl, 'route.list', { target: positional[2] ?? '' })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else {
        console.log(c.b(`${r.host} [${r.alias}] 连接线路`))
        printRoutes(r.active, r.routes)
      }
      return
    }
    if (sub === 'add') {
      const target = positional[2]
      const address = positional[3]
      if (!target || !address) throw new Error('用法：labremote route add <主机> <地址> [--kind easytier|tailscale|ipv6|zerotier|custom] [--label 名称] [--port 22]')
      const r = await rpc<{ host: string; active: RouteView | null; routes: RouteView[] }>(ctl, 'route.add', {
        target,
        address,
        kind: typeof flags['kind'] === 'string' ? flags['kind'] : 'custom',
        label: typeof flags['label'] === 'string' ? flags['label'] : undefined,
        port: typeof flags['port'] === 'string' ? Number(flags['port']) : undefined
      })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else {
        console.log(c.green(`已添加线路 ${address} 到 ${r.host}`))
        printRoutes(r.active, r.routes)
      }
      return
    }
    if (sub === 'rm' || sub === 'remove' || sub === 'del') {
      const target = positional[2]
      const route = positional[3]
      if (!target || !route) throw new Error('用法：labremote route rm <主机> <地址或ID>')
      const r = await rpc<{ host: string; active: RouteView | null; routes: RouteView[] }>(ctl, 'route.remove', { target, route })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else {
        console.log(c.green(`已从 ${r.host} 移除线路 ${route}`))
        printRoutes(r.active, r.routes)
      }
      return
    }
    if (sub === 'learn') {
      const r = await rpc<{ host: string; message: string; active: RouteView | null; routes: RouteView[] }>(ctl, 'route.learn', { target: positional[2] ?? '' })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else {
        console.log(c.green(r.message))
        printRoutes(r.active, r.routes)
      }
      return
    }
    throw new Error('用法：labremote route <list|add|rm|learn> ...')
  }

  if (cmd === 'ssh') {
    const target = positional[1]
    const cmdParts = positional.slice(2)
    if (cmdParts.length > 0) {
      const r = await rpc<{ stdout: string; stderr: string; code: number | null }>(ctl, 'ssh.exec', { target: target ?? '', command: cmdParts.join(' ') })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else {
        if (r.stdout) process.stdout.write(r.stdout)
        if (r.stderr) process.stderr.write(r.stderr)
      }
      process.exit(r.code ?? 0)
    }
    const t = await rpc<{
      name: string
      alias: string
      address: string
      port: number
      username: string
      identityFile?: string
      knownHosts: string
      setEnv?: string
      routeLabel: string
      latency: number | null
    }>(ctl, 'ssh.target', { target: target ?? '' })
    if (asJson) {
      console.log(JSON.stringify(t, null, 2))
      return
    }
    console.error(c.dim(`连接 ${t.name}（${t.routeLabel} · ${t.address}:${t.port}${t.latency != null ? ` · ${t.latency} ms` : ''}）...`))
    const args = ['-p', String(t.port), '-o', `UserKnownHostsFile=${t.knownHosts}`, '-o', 'ServerAliveInterval=30']
    if (t.identityFile) args.push('-i', t.identityFile, '-o', 'IdentitiesOnly=yes')
    if (t.setEnv) args.push('-o', `SetEnv=${t.setEnv}`)
    args.push(t.username ? `${t.username}@${t.address}` : t.address)
    const child = spawn('ssh', args, { stdio: 'inherit' })
    child.on('exit', (code) => process.exit(code ?? 0))
    return
  }

  if (cmd === 'desktop' || cmd === 'rdp' || cmd === 'stream') {
    const r = await rpc<{ host: string; message: string; active: RouteView | null }>(ctl, 'desktop.start', {
      target: positional[1] ?? '',
      app: positional[2]
    })
    if (asJson) console.log(JSON.stringify(r, null, 2))
    else {
      const via = r.active ? `（${r.active.label} · ${r.active.address}${r.active.latency != null ? ` · ${r.active.latency} ms` : ''}）` : ''
      console.log(c.green(`${r.message}${via}`))
    }
    return
  }

  if (cmd === 'pair') {
    const target = positional[1]
    if (!target) throw new Error('用法：labremote pair <主机>')
    if (!asJson) console.error(c.dim(`正在经 SSH 隧道自动配对 ${target}...`))
    const r = await rpc<{ host: string; ok: boolean; manualPin?: string; message: string }>(ctl, 'desktop.pair', { target })
    if (asJson) console.log(JSON.stringify(r, null, 2))
    else console.log(r.ok ? c.green(`${r.host}：${r.message}`) : c.yellow(`${r.host}：${r.message}`))
    if (!r.ok && !r.manualPin) process.exit(1)
    return
  }

  if (cmd === 'relay') {
    const sub = (positional[1] ?? 'status').toLowerCase()
    if (sub === 'optimize' || sub === 'fix' || sub === 'opt') {
      const cycle = !!flags['cycle']
      if (!asJson) console.error(c.dim('正在测速并免密码热优化 EasyTier 中继节点...'))
      const r = await rpc<{
        ok: boolean
        added: string[]
        removed: string[]
        relays: { uri: string; status: number }[]
        publicPeers: { hostname: string; latMs?: number; lossPct?: number }[]
        devicePeers: { ipv4: string; hostname: string; cost: string; latMs?: number; lossPct?: number }[]
        message: string
      }>(ctl, 'relay.optimize', { cycle, syncRemote: !flags['local-only'] })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else {
        console.log(r.ok ? c.green(r.message) : c.yellow(r.message))
        for (const p of r.publicPeers) {
          console.log(`  中继 ${p.hostname.padEnd(32)}  ${p.latMs != null ? `${p.latMs} ms` : '-'}  丢包 ${p.lossPct != null ? `${p.lossPct}%` : '-'}`)
        }
        for (const d of r.devicePeers) {
          console.log(`  设备 ${d.hostname.padEnd(28)} (${d.ipv4})  ${d.cost}  ${d.latMs != null ? `${d.latMs} ms` : '-'}  丢包 ${d.lossPct != null ? `${d.lossPct}%` : '-'}`)
        }
      }
      if (!r.ok) process.exit(1)
      return
    }
    const r = await rpc<{
      running: boolean
      relays: { uri: string; status: number }[]
      publicPeers: { hostname: string; latMs?: number; lossPct?: number }[]
      devicePeers: { ipv4: string; hostname: string; cost: string; latMs?: number; lossPct?: number }[]
    }>(ctl, 'relay.status')
    if (asJson) console.log(JSON.stringify(r, null, 2))
    else if (!r.running) console.log(c.yellow('EasyTier 当前未运行'))
    else {
      console.log(c.b('EasyTier 中继与设备质量'))
      for (const rel of r.relays) console.log(`  连接器 ${rel.uri}  ${rel.status === 0 ? c.green('已连接') : c.yellow(`状态 ${rel.status}`)}`)
      for (const p of r.publicPeers) console.log(`  中继   ${p.hostname.padEnd(32)}  ${p.latMs != null ? `${p.latMs} ms` : '-'}  丢包 ${p.lossPct != null ? `${p.lossPct}%` : '-'}`)
      for (const d of r.devicePeers) console.log(`  设备   ${d.hostname.padEnd(28)} (${d.ipv4})  ${d.cost}  ${d.latMs != null ? `${d.latMs} ms` : '-'}  丢包 ${d.lossPct != null ? `${d.lossPct}%` : '-'}`)
    }
    return
  }

  if (cmd === 'doctor') {
    const d = await rpc<Record<string, unknown>>(ctl, 'device.info')
    if (asJson) {
      console.log(JSON.stringify(d, null, 2))
      return
    }
    const sshInfo = d['ssh'] as { running: boolean; port: number; keyAuthorized: boolean }
    const sunInfo = d['sunshine'] as { running: boolean; installed: boolean; hasAccount: boolean }
    const ts = d['tailscale'] as { installed: boolean; state: string; ip?: string; tailnet?: string; localProxyUrl?: string; hasProxyConfig?: boolean } | undefined
    const et = d['easytier'] as { installed: boolean; running: boolean; ip?: string; peers?: Array<{ hostname: string; cost: string; latencyMs?: number }> } | undefined
    const tun = d['proxyTun'] as { detected: boolean; app?: string; compatible: boolean; issues: string[] } | undefined
    const ok = (v: boolean) => (v ? c.green('[OK]') : c.yellow('[注意]'))
    console.log(c.b(`LabRemote 本机诊断 (${d['hostname']} · ${d['os']})`))
    console.log(`  ${ok(sshInfo.running)} SSH 服务      : ${sshInfo.running ? `运行中 (:${sshInfo.port})` : '未运行'}${sshInfo.keyAuthorized ? ' · 密钥已授权' : ''}`)
    console.log(`  ${ok(sunInfo.running)} Sunshine      : ${sunInfo.running ? '运行中' : sunInfo.installed ? '已安装未运行' : '未安装'}`)
    console.log(
      `  ${ok(ts?.state === 'running')} Tailscale     : ${ts?.state === 'running' ? `在线 ${ts.ip ?? ''} (${ts.tailnet ?? ''})` : ts?.installed ? `${ts.state}（可运行 labremote tailscale up）` : '未安装'}`
    )
    if (et?.installed) {
      const peerStr = et.peers?.map((x) => `${x.hostname}(${x.cost}${x.latencyMs != null ? ` ${x.latencyMs}ms` : ''})`).join('、')
      console.log(`  ${ok(et.running)} EasyTier      : ${et.running ? `在线 ${et.ip ?? ''}${peerStr ? ` · ${peerStr}` : ''}` : '已安装未运行'}`)
    }
    if (tun?.detected) {
      console.log(`  ${ok(tun.compatible)} 代理 TUN 兼容 : ${tun.compatible ? '正常' : tun.issues.join('；')}`)
      if (!tun.compatible && tun.app === 'clash-verge') console.log(c.cyan('                  → 运行 labremote tun fix 一键安全修复'))
    }
    return
  }

  if (cmd === 'tailscale' || cmd === 'ts') {
    const sub = positional[1] || 'up'
    if (sub === 'up' || sub === 'start') {
      const r = await rpc<{ message: string; status: unknown }>(ctl, 'device.startTailscale')
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'proxy') {
      const r = await rpc<{ message: string; status: unknown }>(ctl, 'device.configureTailscaleProxy')
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    throw new Error('用法：labremote tailscale <up|proxy>')
  }

  if (cmd === 'tun') {
    const sub = positional[1] || 'fix'
    if (sub === 'fix') {
      const r = await rpc<{ message: string; status: unknown }>(ctl, 'device.fixClashVergeTun')
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    throw new Error('用法：labremote tun fix')
  }

  if (cmd === 'passphrase') {
    const sub = positional[1]
    const pw = positional[2]
    if (sub === 'set' && pw) {
      const mode = flags['client'] ? 'client' : flags['host'] ? 'host' : undefined
      if (!asJson) console.error(c.dim('正在启用个人设备组口令并切换加密跨网直连...'))
      const r = await rpc<{ message: string; device: unknown }>(ctl, 'device.setPassphrase', { passphrase: pw, mode }, 600_000)
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    throw new Error('用法：labremote passphrase set <至少10位强口令> [--host|--client]')
  }

  if (cmd === 'join') {
    const pw = positional[1]
    if (!pw) throw new Error('用法：labremote join <设备组口令> [--host|--client] [--no-sunshine] [--name 名称]')
    const mode = flags['client'] ? 'client' : flags['host'] ? 'host' : undefined
    const noSunshine = !!flags['no-sunshine']
    const name = typeof flags['name'] === 'string' ? flags['name'] : undefined
    if (!asJson) console.error(c.dim('正在凭个人口令一键加入设备组并完成全部本机配置...'))
    const r = await rpc<{ message: string; device: unknown; pulledFromPeer?: boolean }>(
      ctl,
      'device.joinPassphrase',
      { passphrase: pw, mode, name, installSunshine: !noSunshine },
      600_000
    )
    if (asJson) console.log(JSON.stringify(r, null, 2))
    else console.log(c.green(r.message))
    return
  }

  if (cmd === 'setup') {
    const mode = flags['client'] ? 'client' : flags['host'] ? 'host' : undefined
    const noSunshine = !!flags['no-sunshine']
    const name = typeof flags['name'] === 'string' ? flags['name'] : undefined
    if (!asJson) {
      console.error(
        c.dim(
          mode === 'client'
            ? '正在一键配置本机（控制端：Clash TUN 共存 + EasyTier 加密组网 + 直连同步）...'
            : '正在一键全自动配置本机（Clash TUN 共存 + EasyTier + 单次授权装 SSH/tmux/Sunshine + 自动同步）...'
        )
      )
    }
    const r = await rpc<{ message: string; device: unknown; status: unknown }>(
      ctl,
      'device.setupAll',
      { mode, name, installSunshine: !noSunshine },
      600_000
    )
    if (asJson) console.log(JSON.stringify(r, null, 2))
    else console.log(c.green(r.message))
    return
  }

  if (cmd === 'mesh') {
    const sub = positional[1] || 'setup'
    if (sub === 'setup') {
      const noSunshine = !!flags['no-sunshine']
      if (!asJson) {
        console.error(
          c.dim(
            noSunshine
              ? '正在一键配置跨网直连（Clash Verge TUN 共存 + EasyTier 下载/加密组网/启动服务）...'
              : '正在一键配置跨网直连（Clash Verge TUN 共存 + EasyTier 下载/加密组网/启动服务 + Sunshine 安装/初始化）...'
          )
        )
      }
      const r = await rpc<{ message: string; status: unknown; clashFixed: boolean }>(
        ctl,
        'mesh.setup',
        { installSunshine: !noSunshine },
        420_000
      )
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    throw new Error('用法：labremote mesh setup [--no-sunshine]')
  }

  if (cmd === 'sunshine') {
    const sub = positional[1] || 'setup'
    if (sub === 'install') {
      if (!asJson) console.error(c.dim('正在自动下载安装 Sunshine 并初始化账号（可能需要管理员授权）...'))
      const r = await rpc<{ username: string; installed: boolean; message: string }>(
        ctl,
        'device.installSunshine',
        {
          username: positional[2],
          password: positional[3]
        },
        420_000
      )
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'setup') {
      const r = await rpc<{ username: string; message: string }>(ctl, 'device.setupSunshine', {
        username: positional[2],
        password: positional[3]
      })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'restart') {
      const r = await rpc<{ host: string; message: string }>(ctl, 'sunshine.restart', { target: positional[2] ?? '' })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'apps') {
      const r = await rpc<{ host: string; apps: string[] }>(ctl, 'sunshine.apps', { target: positional[2] ?? '' })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(`${c.b(r.host)} Sunshine 应用：${r.apps.join('、') || '无'}`)
      return
    }
    throw new Error('用法：labremote sunshine install [用户 密码] | setup [用户 密码] | restart <主机> | apps <主机>')
  }

  if (cmd === 'settings') {
    const sub = positional[1] || 'show'
    if (sub === 'show' || sub === 'get') {
      const r = await rpc<{
        settings: Record<string, unknown>
        meshPeers: string[]
        inDeviceGroup: boolean
        passphraseEnabled: boolean
        sharedGroups: { id: string; name: string; subnet: number }[]
      }>(ctl, 'settings.get')
      if (asJson) {
        console.log(JSON.stringify(r, null, 2))
        return
      }
      const s = r.settings
      console.log(c.b('本机设置：'))
      console.log(`  appearance       : ${s.appearance ?? 'system'}`)
      console.log(`  terminalFontSize : ${s.terminalFontSize ?? 14}`)
      console.log(`  sshAliasPrefix   : ${s.sshAliasPrefix || '(空)'}`)
      console.log(`  autoSync         : ${s.autoSync}`)
      console.log(`  streamBall       : ${s.streamBall !== false}`)
      console.log(`  moonlightPath    : ${s.moonlightPath || '(自动检测)'}`)
      console.log(`  meshPeers        : ${r.meshPeers.length ? r.meshPeers.join(', ') : '(内置国内节点)'}`)
      console.log(`  inDeviceGroup    : ${r.inDeviceGroup} (passphrase=${r.passphraseEnabled})`)
      return
    }
    if (sub === 'set') {
      const key = positional[2]
      const val = positional[3]
      if (!key || val === undefined) {
        throw new Error('用法：labremote settings set <appearance|terminalFontSize|sshAliasPrefix|autoSync|streamBall|moonlightPath|realName> <值>')
      }
      const patch: Record<string, unknown> = {}
      const boolVal = (v: string): boolean => ['true', '1', 'on', 'yes'].includes(v.toLowerCase())
      if (key === 'appearance') patch.appearance = val
      else if (key === 'terminalFontSize' || key === 'font-size') patch.terminalFontSize = Number(val)
      else if (key === 'sshAliasPrefix' || key === 'ssh-prefix') patch.sshAliasPrefix = val === 'none' ? '' : val
      else if (key === 'autoSync' || key === 'auto-sync') patch.autoSync = boolVal(val)
      else if (key === 'streamBall' || key === 'stream-ball') patch.streamBall = boolVal(val)
      else if (key === 'moonlightPath' || key === 'moonlight-path') patch.moonlightPath = val === 'auto' || val === 'none' ? '' : val
      else if (key === 'realName' || key === 'real-name') patch.memberName = val
      else throw new Error(`未知设置项：${key}`)
      const r = await rpc(ctl, 'settings.update', patch)
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已更新设置 ${key} = ${val}`))
      return
    }
    if (sub === 'mesh-peers') {
      const rest = positional.slice(2)
      const peers = rest.length === 1 && (rest[0] === 'reset' || rest[0] === 'default') ? [] : rest
      const r = await rpc(ctl, 'settings.update', { meshPeers: peers })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(peers.length ? `已保存 ${peers.length} 个引导节点（运行 labremote setup 或 mesh setup 生效）` : '已恢复内置国内公共节点'))
      return
    }
    throw new Error('用法：labremote settings [show | set <键> <值> | mesh-peers <节点...|reset>]')
  }

  if (cmd === 'host') {
    const sub = positional[1] || 'show'
    const parseBoolOpt = (v: string | boolean | undefined): boolean | undefined => {
      if (v === undefined) return undefined
      if (typeof v === 'boolean') return v
      return ['true', '1', 'on', 'yes'].includes(v.toLowerCase())
    }
    if (sub === 'show') {
      const r = await rpc<{ host: Record<string, unknown>; alias: string; activeRoute: RouteView | null; routes: RouteView[] }>(ctl, 'host.show', {
        target: positional[2] ?? ''
      })
      if (asJson) {
        console.log(JSON.stringify(r, null, 2))
        return
      }
      const h = r.host
      console.log(`${c.b(String(h.name))}  ${c.dim(`[${r.alias}]`)}  id=${h.id}`)
      console.log(`  地址      : ${h.username}@${h.host}:${h.port}  auth=${h.auth}${h.keyId ? ` key=${h.keyId}` : ''}`)
      console.log(`  属性      : os=${h.os ?? 'linux'}  tmux=${h.tmux !== false}  web=${h.webPages ?? 'ask'}  docker=${h.dockerCmd}  shared=${!!(h.isSharedHost || h.sharedGroupId)}`)
      console.log(`  线路      :`)
      printRoutes(r.activeRoute, r.routes)
      return
    }
    if (sub === 'add') {
      const r = await rpc<{ id: string; name: string; host: string; port: number }>(ctl, 'host.add', {
        name: flags['name'],
        host: flags['host'],
        port: flags['port'] !== undefined ? Number(flags['port']) : undefined,
        username: flags['user'] ?? flags['username'],
        auth: flags['auth'],
        key: flags['key'],
        password: flags['password'],
        dockerCmd: flags['docker'],
        tmux: flags['no-tmux'] ? false : parseBoolOpt(flags['tmux']),
        webPages: flags['web'],
        alias: flags['alias'],
        notes: flags['notes'],
        mac: flags['mac'],
        sharedGroupId: flags['group'],
        isSharedHost: flags['shared'] ? true : undefined,
        moonlightEnabled: flags['no-moonlight'] ? false : parseBoolOpt(flags['moonlight']),
        sunshineUser: flags['sunshine-user'],
        sunshinePassword: flags['sunshine-password'],
        sunshinePort: flags['sunshine-port'] !== undefined ? Number(flags['sunshine-port']) : undefined,
        jump: flags['jump']
      })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已添加主机「${r.name}」（${r.host}:${r.port}，id=${r.id}）`))
      return
    }
    if (sub === 'edit') {
      const target = positional[2]
      if (!target) throw new Error('用法：labremote host edit <主机> [--name ...] [--host ...] [--port ...] [--user ...] ...')
      const r = await rpc<{ id: string; name: string }>(ctl, 'host.edit', {
        target,
        name: flags['name'],
        host: flags['host'],
        port: flags['port'] !== undefined ? Number(flags['port']) : undefined,
        username: flags['user'] ?? flags['username'],
        auth: flags['auth'],
        key: flags['key'],
        password: flags['password'] === 'none' ? null : flags['password'],
        dockerCmd: flags['docker'],
        tmux: flags['no-tmux'] ? false : parseBoolOpt(flags['tmux']),
        webPages: flags['web'],
        alias: flags['alias'],
        notes: flags['notes'],
        mac: flags['mac'],
        autoRoutes: parseBoolOpt(flags['auto-routes']),
        autoDiscover: parseBoolOpt(flags['auto-discover']),
        sharedGroupId: flags['group'],
        isSharedHost: parseBoolOpt(flags['shared']),
        isAdmin: parseBoolOpt(flags['admin']),
        moonlightEnabled: flags['no-moonlight'] ? false : parseBoolOpt(flags['moonlight']),
        moonlightApp: flags['app'],
        resolution: flags['resolution'],
        fps: flags['fps'] !== undefined ? Number(flags['fps']) : undefined,
        bitrate: flags['bitrate'] !== undefined ? Number(flags['bitrate']) : undefined,
        displayMode: flags['display-mode'],
        sunshineUser: flags['sunshine-user'],
        sunshinePassword: flags['sunshine-password'] === 'none' ? null : flags['sunshine-password'],
        sunshinePort: flags['sunshine-port'] !== undefined ? Number(flags['sunshine-port']) : undefined,
        jump: flags['jump']
      })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已更新主机「${r.name}」`))
      return
    }
    if (sub === 'rm' || sub === 'delete') {
      const target = positional[2]
      if (!target) throw new Error('用法：labremote host rm <主机>')
      const r = await rpc<{ deleted: string }>(ctl, 'host.delete', { target })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已删除主机「${r.deleted}」`))
      return
    }
    if (sub === 'reset-key') {
      const target = positional[2]
      if (!target) throw new Error('用法：labremote host reset-key <主机>')
      const r = await rpc<{ message: string }>(ctl, 'host.resetKey', { target })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'wake') {
      const target = positional[2]
      if (!target) throw new Error('用法：labremote host wake <主机>')
      const r = await rpc<{ message: string }>(ctl, 'host.wake', { target })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    throw new Error('用法：labremote host <show|add|edit|rm|reset-key|wake>')
  }

  if (cmd === 'key') {
    const sub = positional[1] || 'list'
    if (sub === 'list' || sub === 'ls') {
      const list = await rpc<{ id: string; name: string; type: string; publicKey: string }[]>(ctl, 'keys.list')
      if (asJson) {
        console.log(JSON.stringify(list, null, 2))
        return
      }
      if (!list.length) console.log(c.dim('当前没有 SSH 密钥，运行 labremote key gen <名称> 生成'))
      for (const k of list) console.log(`  • ${c.b(k.name)}  id=${k.id}  type=${k.type}\n    ${c.dim(k.publicKey)}`)
      return
    }
    if (sub === 'gen' || sub === 'generate') {
      const r = await rpc<{ id: string; name: string; publicKey: string }>(ctl, 'keys.generate', { name: positional[2] || 'LabRemote 密钥' })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已生成密钥「${r.name}」（id=${r.id}）\n${r.publicKey}`))
      return
    }
    if (sub === 'import') {
      const filePath = positional[2]
      if (!filePath) throw new Error('用法：labremote key import <私钥文件路径> [--passphrase 密码]')
      const r = await rpc<{ id: string; name: string }>(ctl, 'keys.importFile', { path: filePath, passphrase: flags['passphrase'] })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已导入密钥「${r.name}」（id=${r.id}）`))
      return
    }
    if (sub === 'deploy') {
      const target = positional[2]
      const key = positional[3]
      if (!target) throw new Error('用法：labremote key deploy <主机> [密钥ID或名称] --password <登录密码>')
      const r = await rpc<{ message: string }>(ctl, 'keys.deploy', { target, key, password: flags['password'] })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'rm' || sub === 'delete') {
      const key = positional[2]
      if (!key) throw new Error('用法：labremote key rm <密钥ID或名称>')
      const r = await rpc<{ deleted: string }>(ctl, 'keys.delete', { key })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已删除密钥「${r.deleted}」`))
      return
    }
    throw new Error('用法：labremote key <list|gen|import|deploy|rm>')
  }

  if (cmd === 'device') {
    const sub = positional[1]
    if (sub === 'share') {
      const r = await rpc(ctl, 'device.share', {
        name: flags['name'],
        sunshineUser: flags['sunshine-user'],
        sunshinePassword: flags['sunshine-password']
      })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green('已将本机加入「我的设备」并开启被控'))
      return
    }
    if (sub === 'unshare') {
      const r = await rpc(ctl, 'device.unshare')
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green('已从「我的设备」移除本机被控'))
      return
    }
    if (sub === 'authorize-key') {
      const r = await rpc(ctl, 'device.authorizeKey')
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green('已将设备组公钥写入本机 authorized_keys'))
      return
    }
    if (sub === 'enable-ssh') {
      const r = await rpc<{ message: string }>(ctl, 'device.enableSsh')
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'invite') {
      const r = await rpc<{ code: string; pin: string }>(ctl, 'device.createInvite')
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(`配对码：${c.b(r.pin)}\n邀请码：\n${r.code}`)
      return
    }
    if (sub === 'join-invite') {
      const code = positional[2]
      const pin = positional[3]
      if (!code || !pin) throw new Error('用法：labremote device join-invite <邀请码> <8位配对码>')
      const r = await rpc<{ hosts: number; kept: number; upToDate: boolean }>(ctl, 'device.joinInvite', { code, pin })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已加入设备组（共 ${r.hosts} 台主机）`))
      return
    }
    throw new Error('用法：labremote device <share|unshare|authorize-key|enable-ssh|invite|join-invite>')
  }

  if (cmd === 'forward') {
    const sub = positional[1] || 'list'
    const target = positional[2]
    if (!target) throw new Error('用法：labremote forward <list|add|rm|start|stop> <主机> ...')
    if (sub === 'list' || sub === 'ls') {
      const r = await rpc<{ host: string; forwards: { id: string; name: string; localPort: number; remoteHost: string; remotePort: number; active: boolean }[] }>(
        ctl,
        'forward.list',
        { target }
      )
      if (asJson) {
        console.log(JSON.stringify(r, null, 2))
        return
      }
      console.log(c.b(`${r.host} 端口转发：`))
      if (!r.forwards.length) console.log(c.dim('  (无)'))
      for (const f of r.forwards) {
        console.log(`  ${f.active ? c.green('● 运行中') : c.dim('○ 停止')}  ${f.name}  127.0.0.1:${f.localPort} -> ${f.remoteHost}:${f.remotePort}  id=${f.id}`)
      }
      return
    }
    if (sub === 'add') {
      const r = await rpc<{ id: string; name: string; localPort: number; remotePort: number }>(ctl, 'forward.add', {
        target,
        name: flags['name'],
        localPort: Number(flags['local'] ?? 0),
        remotePort: Number(flags['remote']),
        remoteHost: flags['remote-host'] ?? '127.0.0.1',
        scheme: flags['scheme'] ?? 'http',
        autoStart: !!flags['auto']
      })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已添加转发「${r.name}」（:${r.localPort} -> :${r.remotePort}，id=${r.id}）`))
      return
    }
    if (sub === 'rm' || sub === 'delete') {
      const r = await rpc<{ removed: string }>(ctl, 'forward.remove', { target, forward: positional[3] ?? '' })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已删除转发「${r.removed}」`))
      return
    }
    if (sub === 'start') {
      const r = await rpc<{ localPort: number; remoteHost: string; remotePort: number }>(ctl, 'forward.start', { target, forward: positional[3] ?? '' })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`转发已启动：127.0.0.1:${r.localPort} -> ${r.remoteHost}:${r.remotePort}`))
      return
    }
    if (sub === 'stop') {
      const r = await rpc<{ stopped: string }>(ctl, 'forward.stop', { target, forward: positional[3] ?? '' })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`转发「${r.stopped}」已停止`))
      return
    }
    throw new Error('用法：labremote forward <list|add|rm|start|stop> <主机> ...')
  }

  if (cmd === 'snippet') {
    const sub = positional[1] || 'list'
    if (sub === 'list' || sub === 'ls') {
      const list = await rpc<{ id: string; name: string; command: string }[]>(ctl, 'snippets.list')
      if (asJson) console.log(JSON.stringify(list, null, 2))
      else if (!list.length) console.log(c.dim('当前没有全局快捷命令'))
      else for (const s of list) console.log(`  • ${c.b(s.name)} [${s.id}]: ${s.command}`)
      return
    }
    if (sub === 'add') {
      const r = await rpc<{ id: string; name: string }>(ctl, 'snippets.add', { name: positional[2], command: positional.slice(3).join(' ') })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已添加全局快捷命令「${r.name}」（id=${r.id}）`))
      return
    }
    if (sub === 'rm' || sub === 'delete') {
      const r = await rpc<{ removed: string }>(ctl, 'snippets.remove', { target: positional[2] ?? '' })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已删除快捷命令「${r.removed}」`))
      return
    }
    throw new Error('用法：labremote snippet <list|add <名称> <命令...>|rm <名称或ID>>')
  }

  if (cmd === 'shared') {
    const sub = positional[1] || 'list'
    if (sub === 'list') {
      const r = await rpc<{ groups: { id: string; name: string; subnet: number }[]; server: { groupName: string; displayName: string; sharedIp?: string; running?: boolean } | null }>(
        ctl,
        'shared.list'
      )
      if (asJson) {
        console.log(JSON.stringify(r, null, 2))
        return
      }
      if (r.server) {
        console.log(c.b('本机公用服务器：'), `${r.server.displayName}（组：${r.server.groupName}，${r.server.running && r.server.sharedIp ? c.green(r.server.sharedIp) : c.yellow('未上线')}）`)
      }
      if (!r.groups.length) {
        console.log(c.dim('当前未加入任何共享组。用 labremote shared join <共享口令> --name 实验室公用机 接入。'))
      } else {
        console.log(c.b('已加入的共享组：'))
        for (const g of r.groups) console.log(`  • ${g.name}  id=${g.id}  网段=10.126.${g.subnet}.0/24`)
      }
      return
    }
    if (sub === 'join') {
      const pw = positional[2]
      if (!pw) throw new Error('用法：labremote shared join <共享口令> [--name 组名]')
      const name = typeof flags['name'] === 'string' ? flags['name'] : undefined
      if (!asJson) console.error(c.dim('正在加入共享组并扫描在线公用服务器...'))
      const r = await rpc<{ message: string; group: unknown; cards: unknown[] }>(ctl, 'shared.join', { passphrase: pw, name }, 300_000)
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'leave') {
      const gid = positional[2]
      if (!gid) throw new Error('用法：labremote shared leave <组ID> [--remove-hosts]')
      const r = await rpc<{ message: string }>(ctl, 'shared.leave', { groupId: gid, removeHosts: !!flags['remove-hosts'] }, 180_000)
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'apply') {
      if (!asJson) console.error(c.dim('正在拉起所有已同步的共享组 EasyTier 网卡...'))
      const r = await rpc<{ message: string; cards: unknown[] }>(ctl, 'shared.applyMeshes', {}, 240_000)
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'scan') {
      const gid = positional[2]
      const r = await rpc<{ cards: { name: string; groupName: string; sharedIp: string; lanIp?: string; sshPort: number; sunshineBusy: boolean; alreadyAdopted?: boolean }[] }>(
        ctl,
        'shared.scan',
        { groupId: gid }
      )
      if (asJson) {
        console.log(JSON.stringify(r, null, 2))
        return
      }
      if (!r.cards.length) {
        console.log(c.dim('暂未扫描到在线的公用服务器'))
      } else {
        for (const card of r.cards) {
          const busy = card.sunshineBusy ? c.yellow(' [桌面正被占用]') : ''
          const tag = card.alreadyAdopted ? c.green(' [已接入]') : ''
          console.log(`  • ${c.b(card.name)} (${card.groupName})  共享网=${card.sharedIp}  校园网=${card.lanIp ?? '-'}  SSH=${card.sshPort}${busy}${tag}`)
        }
      }
      return
    }
    if (sub === 'adopt') {
      const target = positional[2]
      if (!target) throw new Error('用法：labremote shared adopt <公用机名或IP> --user <用户名> [--port 22] [--name 显示名] [--key 密钥] [--password 一次性密码]')
      const r = await rpc<{ host: { id: string; name: string }; keyDeployed: boolean; message: string }>(
        ctl,
        'shared.adopt',
        {
          target,
          username: flags['user'] ?? flags['username'],
          port: flags['port'] !== undefined ? Number(flags['port']) : undefined,
          name: flags['name'],
          key: flags['key'],
          password: flags['password'],
          groupId: flags['group']
        },
        60_000
      )
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'server') {
      const act = positional[2]
      if (act === 'on') {
        const pw = positional[3]
        if (!pw) throw new Error('用法：labremote shared server on <共享口令> [--group 组名] [--name 显示名] [--user 默认用户] [--admin-passphrase 管理员口令] [--no-desktop]')
        if (!asJson) console.error(c.dim('正在一键配置本机为公用共享服务器...'))
        const r = await rpc<{ message: string; server: unknown }>(
          ctl,
          'shared.serverEnable',
          {
            passphrase: pw,
            groupName: typeof flags['group'] === 'string' ? flags['group'] : undefined,
            displayName: typeof flags['name'] === 'string' ? flags['name'] : undefined,
            defaultUsername: typeof flags['user'] === 'string' ? flags['user'] : undefined,
            adminPassphrase: typeof flags['admin-passphrase'] === 'string' ? flags['admin-passphrase'] : undefined,
            shareDesktop: !flags['no-desktop'],
            installSunshine: !flags['no-sunshine']
          },
          420_000
        )
        if (asJson) console.log(JSON.stringify(r, null, 2))
        else console.log(c.green(r.message))
        return
      }
      if (act === 'admin') {
        const arg = positional[3]
        if (!arg) throw new Error('用法：labremote shared server admin <管理员个人口令> | clear')
        const clear = arg === 'clear' || arg === 'off' || arg === 'none'
        if (!asJson) console.error(c.dim(clear ? '正在解除管理员锚点绑定...' : '正在绑定管理员零知识同步锚点...'))
        const r = await rpc<{ message: string }>(
          ctl,
          'shared.serverAdmin',
          { adminPassphrase: clear ? null : arg },
          240_000
        )
        if (asJson) console.log(JSON.stringify(r, null, 2))
        else console.log(c.green(r.message))
        return
      }
      if (act === 'off') {
        const r = await rpc<{ message: string }>(ctl, 'shared.serverDisable', {}, 180_000)
        if (asJson) console.log(JSON.stringify(r, null, 2))
        else console.log(c.green(r.message))
        return
      }
      throw new Error('用法：labremote shared server on <共享口令> [...] | admin <管理员口令|clear> | off')
    }
    throw new Error('用法：labremote shared <list|join|leave|scan|apply|adopt|server>')
  }

  if (cmd === 'sync') {
    const sub = positional[1] || 'now'
    if (sub === 'now') {
      const r = await rpc<{ message: string }>(ctl, 'sync.now')
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'status') {
      const r = await rpc<Record<string, unknown>>(ctl, 'sync.status')
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else {
        console.log(c.b('同步状态：'))
        console.log(`  设备组直连 : ${r.inDeviceGroup ? c.green('已加入') : c.dim('未加入')}（口令=${r.passphraseEnabled ? '已启用' : '未启用'}）`)
        if (r.peerSyncMessage) console.log(`  最近直连   : ${r.peerSyncMessage}`)
        console.log(`  目录同步   : ${r.syncDir ?? '(未开启)'}（自动=${r.autoSync}）`)
        if (r.lastSyncMessage) console.log(`  最近目录   : ${r.lastSyncMessage}`)
      }
      return
    }
    if (sub === 'setup') {
      const dir = positional[2]
      const pw = positional[3]
      if (!dir || !pw) throw new Error('用法：labremote sync setup <同步目录> <加密密码>')
      const r = await rpc<{ message: string }>(ctl, 'sync.setup', { dir, password: pw })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'disable') {
      const r = await rpc<{ message: string }>(ctl, 'sync.disable')
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(r.message))
      return
    }
    if (sub === 'export') {
      const pw = positional[2]
      if (!pw) throw new Error('用法：labremote sync export <加密密码> [--out 文件路径]')
      const r = await rpc<{ path?: string; text?: string; message?: string }>(ctl, 'sync.export', { password: pw, out: flags['out'] })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(r.message ? c.green(r.message) : r.text ?? '')
      return
    }
    if (sub === 'import') {
      const src = positional[2]
      const pw = positional[3]
      if (!src || !pw) throw new Error('用法：labremote sync import <配置码或文件路径> <密码>')
      const r = await rpc<{ hosts: number }>(ctl, 'sync.import', { source: src, password: pw })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else console.log(c.green(`已导入配置（共 ${r.hosts} 台主机）`))
      return
    }
    throw new Error('用法：labremote sync [now|status|setup|disable|export|import]')
  }

  if (cmd === 'backup') {
    const sub = positional[1] || 'list'
    if (sub === 'list') {
      const r = await rpc<{ backups: { file: string; mtimeMs: number; hosts: { id: string; name: string; host: string; os?: string }[]; keys: { id: string; name: string }[] }[] }>(
        ctl,
        'backup.list'
      )
      if (asJson) {
        console.log(JSON.stringify(r, null, 2))
        return
      }
      if (!r.backups.length) {
        console.log(c.dim('没有找到可读的本地备份'))
        return
      }
      for (const b of r.backups) {
        const hs = b.hosts.map((h) => `${h.name}(${h.host})`).join('、') || '空'
        console.log(`  • ${c.b(b.file)}  ${c.dim(new Date(b.mtimeMs).toLocaleString())}  主机: ${hs}`)
      }
      return
    }
    if (sub === 'restore') {
      const file = positional[2]
      if (!file) throw new Error('用法：labremote backup restore <备份文件名> [主机名...]')
      const hosts = positional.slice(3)
      const r = await rpc<{ addedHosts: string[]; addedKeys: string[] }>(ctl, 'backup.restore', { file, hosts: hosts.length ? hosts : undefined })
      if (asJson) console.log(JSON.stringify(r, null, 2))
      else if (r.addedHosts.length) console.log(c.green(`已从备份找回主机：${r.addedHosts.join('、')}${r.addedKeys.length ? `（含密钥：${r.addedKeys.join('、')}）` : ''}`))
      else console.log(c.dim('没有需要找回的新主机（可能已存在于当前列表）'))
      return
    }
    throw new Error('用法：labremote backup <list|restore>')
  }

  if (cmd === 'update') {
    const sub = positional[1] || 'check'
    if (sub === 'check' || sub === 'status') {
      const st = await rpc<{
        phase: string
        currentVersion: string
        installMode: string
        release?: { version: string; assetName?: string; canAutoInstall: boolean; manualReason?: string; releaseUrl: string }
        error?: string
      }>(ctl, sub === 'status' ? 'updater.state' : 'updater.check', {}, 60_000)
      if (asJson) {
        console.log(JSON.stringify(st, null, 2))
        return
      }
      if (st.phase === 'error') throw new Error(st.error || '检查更新失败')
      if (st.release && st.phase !== 'up-to-date') {
        console.log(c.green(`发现新版本：v${st.currentVersion} → v${st.release.version}`))
        if (st.release.assetName) console.log(`  安装包：${st.release.assetName}`)
        console.log(`  发布页：${st.release.releaseUrl}`)
        if (st.release.canAutoInstall) console.log(c.dim('运行 labremote update install 可下载并自动覆盖重启'))
        else if (st.release.manualReason) console.log(c.yellow(st.release.manualReason))
      } else {
        console.log(c.green(`当前已是最新版本（v${st.currentVersion}）`))
      }
      return
    }
    if (sub === 'install') {
      const st = await rpc<{ phase: string; currentVersion: string; release?: { version: string }; message?: string; error?: string }>(
        ctl,
        'updater.install',
        {},
        600_000
      )
      if (asJson) {
        console.log(JSON.stringify(st, null, 2))
        return
      }
      if (st.phase === 'error') throw new Error(st.error || '更新安装失败')
      console.log(c.green(st.message || `已开始更新到 v${st.release?.version ?? ''}，LabRemote 即将自动重启`))
      return
    }
    throw new Error('用法：labremote update [check|status|install]')
  }

  if (cmd === 'ssh-config') {
    const r = await rpc<{ path: string }>(ctl, 'sys.writeSshConfig')
    if (asJson) console.log(JSON.stringify(r, null, 2))
    else console.log(c.green(`已更新 ${r.path}`))
    return
  }

  throw new Error(`未知命令：${cmd}（运行 labremote --help 查看帮助）`)
}

main().catch((e) => {
  console.error(c.red(`错误：${e instanceof Error ? e.message : String(e)}`))
  process.exit(1)
})
