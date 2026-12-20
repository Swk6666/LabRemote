// 服务器状态：CPU / 内存 / 磁盘 / GPU（以及谁、哪个容器在占用 GPU）
import type { DiskInfo, GpuInfo, GpuProcess, SystemStats } from '../shared/types'
import { execScript } from './ssh'
import { store } from './store'

const lastCpu = new Map<string, { total: number; idle: number }>()

function script(dockerCmd: string): string {
  return `
echo '##HOST'; hostname
echo '##OS'; (. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME") || uname -s; uname -r
echo '##UPTIME'; cat /proc/uptime
echo '##LOAD'; cat /proc/loadavg
echo '##CPU'; head -1 /proc/stat; nproc
echo '##MEM'; grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo
echo '##DISK'; df -PB1 -x tmpfs -x devtmpfs -x squashfs -x overlay -x efivarfs 2>/dev/null | tail -n +2
echo '##USERS'; who 2>/dev/null | wc -l
echo '##SUNSHINE'; if pgrep -x sunshine >/dev/null 2>&1; then echo running; else echo stopped; fi
if command -v nvidia-smi >/dev/null 2>&1; then
  echo '##GPU'
  nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits 2>/dev/null
  echo '##GPUPROC'
  nvidia-smi --query-compute-apps=pid,used_memory,gpu_uuid --format=csv,noheader,nounits 2>/dev/null | while IFS=', ' read -r pid mem uuid; do
    [ -z "$pid" ] && continue
    u=$(ps -o user= -p "$pid" 2>/dev/null | tr -d ' ')
    c=$(grep -oE '[0-9a-f]{64}' "/proc/$pid/cgroup" 2>/dev/null | head -1 | cut -c1-12)
    cmd=$(ps -o args= -p "$pid" 2>/dev/null | cut -c1-160)
    echo "$pid|$mem|$uuid|$u|$c|$cmd"
  done
  echo '##DOCKER'
  timeout 5 ${dockerCmd} ps --no-trunc --format '{{.ID}} {{.Names}}' 2>/dev/null
fi
echo '##END'
`
}

function sections(text: string): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  let cur = ''
  for (const line of text.split('\n')) {
    const m = /^##(\w+)$/.exec(line.trim())
    if (m) {
      cur = m[1]
      out[cur] = []
    } else if (cur && line.trim()) out[cur].push(line)
  }
  return out
}

const num = (s: string | undefined): number => {
  const n = Number(String(s ?? '').trim())
  return Number.isFinite(n) ? n : 0
}

export async function getStats(hostId: string): Promise<SystemStats> {
  const os = store.getHost(hostId).os
  if (os && os !== 'linux') throw new Error('资源占用暂时只支持 Linux 主机')
  const host = store.getHost(hostId)
  const r = await execScript(hostId, script(host.dockerCmd || 'docker'), { timeoutMs: 20000 })
  const s = sections(r.stdout)
  if (!s.END) throw new Error(`读取状态失败：${r.stderr || '输出不完整'}`)

  // CPU 使用率需要两次采样之差
  const cpuLine = (s.CPU?.[0] ?? '').trim().split(/\s+/).slice(1).map(Number)
  const idle = (cpuLine[3] ?? 0) + (cpuLine[4] ?? 0)
  const total = cpuLine.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0)
  let cpuPercent: number | null = null
  const prev = lastCpu.get(hostId)
  if (prev && total > prev.total) cpuPercent = Math.max(0, Math.min(100, (1 - (idle - prev.idle) / (total - prev.total)) * 100))
  lastCpu.set(hostId, { total, idle })

  const mem: Record<string, number> = {}
  for (const l of s.MEM ?? []) {
    const m = /^(\w+):\s+(\d+)/.exec(l)
    if (m) mem[m[1]] = Number(m[2]) * 1024
  }

  const disks: DiskInfo[] = (s.DISK ?? [])
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 6)
    .map((p) => ({ fs: p[0], size: num(p[1]), used: num(p[2]), mount: p.slice(5).join(' ') }))
    .filter((d) => d.size > 1 << 30 && !d.mount.startsWith('/snap') && !d.mount.startsWith('/boot'))

  const gpus: GpuInfo[] = (s.GPU ?? []).map((l) => {
    const p = l.split(',').map((x) => x.trim())
    return {
      index: num(p[0]),
      uuid: p[1],
      name: p[2],
      util: num(p[3]),
      memUsed: num(p[4]),
      memTotal: num(p[5]),
      temp: num(p[6]),
      power: /^[\d.]+$/.test(p[7] ?? '') ? num(p[7]) : null
    }
  })
  const uuidToIndex = new Map(gpus.map((g) => [g.uuid, g.index]))
  const containers = new Map<string, string>()
  for (const l of s.DOCKER ?? []) {
    const [id, name] = l.trim().split(/\s+/)
    if (id && name) containers.set(id.slice(0, 12), name)
  }
  const gpuProcs: GpuProcess[] = (s.GPUPROC ?? []).map((l) => {
    const [pid, mem, uuid, user, container, ...cmd] = l.split('|')
    return {
      pid: num(pid),
      memUsed: num(mem),
      gpuIndex: uuidToIndex.get(uuid?.trim()) ?? null,
      user: user || '?',
      container: container || '',
      containerName: container ? containers.get(container) : undefined,
      command: cmd.join('|')
    }
  })

  const load = (s.LOAD?.[0] ?? '0 0 0').split(/\s+/).slice(0, 3).map(Number) as [number, number, number]
  return {
    hostname: s.HOST?.[0]?.trim() ?? '',
    os: s.OS?.[0]?.trim() ?? '',
    kernel: s.OS?.[1]?.trim() ?? '',
    uptimeSec: num((s.UPTIME?.[0] ?? '0').split(' ')[0]),
    load,
    cpuCount: num(s.CPU?.[1]),
    cpuPercent,
    memTotal: mem.MemTotal ?? 0,
    memAvailable: mem.MemAvailable ?? 0,
    swapTotal: mem.SwapTotal ?? 0,
    swapFree: mem.SwapFree ?? 0,
    disks,
    gpus,
    gpuProcs,
    loggedInUsers: num(s.USERS?.[0]),
    sunshineActive: s.SUNSHINE?.[0]?.trim() ?? 'unknown'
  }
}
