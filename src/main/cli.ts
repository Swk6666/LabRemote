#!/usr/bin/env node
// LabRemote 命令行控制工具：与运行中的 LabRemote GUI 实时共享配置、线路状态与连接池。
// 打包后经 ELECTRON_RUN_AS_NODE=1 运行，不依赖系统额外安装 Node.js。
import http from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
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
  if (process.platform === 'darwin') {
    const p = spawn('open', ['-g', '-a', 'LabRemote'], { detached: true, stdio: 'ignore' })
    p.unref()
  } else if (process.platform === 'linux') {
    const bin = existsSync('/opt/LabRemote/lab-remote') ? '/opt/LabRemote/lab-remote' : 'lab-remote'
    const p = spawn(bin, [], { detached: true, stdio: 'ignore' })
    p.unref()
  }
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
  status                       查看本机跨网状态与所有主机在线/最优线路
  hosts                        列出所有主机与当前线路
  probe [主机]                  立即重测线路并自动切换到延迟最低的线路
  route list <主机>            查看主机所有线路与延迟
  route add <主机> <地址> [--kind easytier|tailscale|ipv6|zerotier|custom] [--label 名称] [--port 22]
  route rm <主机> <地址或ID>    删除备用线路
  route learn <主机>           从服务器自动读取 IPv6 / EasyTier / Tailscale 地址
  ssh <主机> [远程命令...]      经当前最优线路直接登录 SSH 或执行远程命令
  desktop <主机> [应用名]       经当前最优线路启动 Moonlight 远程桌面（未配对时自动配对）
  pair <主机>                  自动完成本机 Moonlight 与远端 Sunshine 的配对
  relay [optimize] [--cycle]   查看 EasyTier 中继质量，或免密码自动热切到低延迟优质中继
  doctor                       检查本机 SSH / Sunshine / Tailscale / EasyTier / 代理 TUN 状态
  tailscale up | proxy         启动本机 Tailscale / 为 Linux tailscaled 配置代理
  tun fix                      一键配置 Clash Verge TUN 共存（自动备份，保留原有置顶规则）
  setup [--host|--client] [--no-sunshine] [--name 名称]
                               真正的一键全自动配置本机（Clash TUN + EasyTier + 单次授权装 SSH/tmux/Sunshine + 直连同步）
  passphrase set <口令>        在当前设备组启用个人口令（免邀请码，新电脑直接输口令接入）
  join <口令> [--host|--client] [--no-sunshine] [--name 名称]
                               新电脑凭个人口令免微信一键加入设备组并完成全部本机配置
  mesh setup [--no-sunshine]   仅配置跨网直连（Clash TUN 共存 + EasyTier + 桌面端自动装/配 Sunshine）
  sunshine install [用户 密码]  自动下载安装 Sunshine（Ubuntu/Debian & Windows）并初始化账号启动
  sunshine setup [用户 密码]    一键写入/初始化本机 Sunshine 网页账号并重启（绕开网页欢迎页）
  sync                         立即同步配置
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
        if (['json', 'launch', 'help', 'no-sunshine', 'host', 'client', 'cycle', 'local-only'].includes(k)) {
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
      const et = dev['easytier'] as { installed?: boolean; running?: boolean; ip?: string } | undefined
      const tun = dev['proxyTun'] as { detected?: boolean; compatible?: boolean; issues?: string[] } | undefined
      console.log(c.b(`本机 (${dev['hostname']})`))
      console.log(
        `  Tailscale : ${ts?.state === 'running' ? c.green(`在线 ${ts.ip ?? ''}`) : ts?.installed ? c.yellow(ts.state ?? '未启动') : c.dim('未安装')}`
      )
      if (et?.installed) {
        console.log(`  EasyTier  : ${et.running ? c.green(`在线 ${et.ip ?? ''}`) : c.yellow('未运行')}`)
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
    throw new Error('用法：labremote sunshine install [用户名 密码] | setup [用户名 密码]')
  }

  if (cmd === 'sync') {
    const r = await rpc<{ message: string }>(ctl, 'sync.now')
    if (asJson) console.log(JSON.stringify(r, null, 2))
    else console.log(c.green(r.message))
    return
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
