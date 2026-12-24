import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ActiveForward, DiscoveryState, ForwardFailure, HostConfig, LocalSettings, ProbeResult, PublicConfig, SharedGroupInfo, SharedKeyChange, TransferJob, UpdateState } from '../../shared/types'
import { isRealName, needsRealName, normalizeName } from '../../shared/real-name'
import { api, errMsg, formatTime, setRealNameAsker } from './api'
import { AppCtx, type AppState, type OpenTermOptions } from './context'
import { Sidebar } from './components/Sidebar'
import { HostView } from './components/HostView'
import { HostEditor } from './components/HostEditor'
import { SettingsModal } from './components/SettingsModal'
import { TerminalView } from './components/TerminalView'
import { Welcome } from './components/Welcome'
import { TransfersModal } from './components/Transfers'
import { SyncConflictsModal } from './components/SyncConflicts'
import { UpdateModal } from './components/UpdateModal'
import { Icon, useUi } from './components/ui'
import { visibleHosts } from './hostStatus'

interface TermTab extends OpenTermOptions {
  key: string
  /** 不含会话名的标题 */
  baseTitle: string
  title: string
}

let tabSeq = 0

export function App({ initial }: { initial: { config: PublicConfig; settings: LocalSettings; forwards: ActiveForward[] } }) {
  const { toast, choose, prompt } = useUi()
  const [config, setConfig] = useState(initial.config)
  const [settings, setSettings] = useState(initial.settings)
  const [forwards, setForwards] = useState(initial.forwards)
  const [forwardFailures, setForwardFailures] = useState<ForwardFailure[]>([])
  const [probes, setProbes] = useState<Record<string, ProbeResult>>({})
  const [streamingHosts, setStreamingHosts] = useState<Record<string, boolean>>({})
  const [discovery, setDiscovery] = useState<Record<string, DiscoveryState>>({})
  const [selectedHostId, setSelectedHostId] = useState<string | null>(initial.config.hosts[0]?.id ?? null)
  const [tabs, setTabs] = useState<TermTab[]>([])
  const [active, setActive] = useState<string>('host')
  const [editor, setEditor] = useState<{ host: HostConfig | null; initialTab?: 'basic' | 'auth' | 'desktop' | 'advanced' } | null>(null)
  const [settingsTab, setSettingsTab] = useState<string | null>(null)
  const [transferMap, setTransferMap] = useState<Record<string, TransferJob>>({})
  const [showTransfers, setShowTransfers] = useState(false)
  const [showConflicts, setShowConflicts] = useState(false)
  const [updateState, setUpdateState] = useState<UpdateState | null>(null)
  const [showUpdate, setShowUpdate] = useState(false)
  const prevUpdatePhase = useRef<UpdateState['phase'] | null>(null)
  const [keyChanges, setKeyChanges] = useState<SharedKeyChange[]>([])
  const [pendingSharedMeshes, setPendingSharedMeshes] = useState<SharedGroupInfo[]>([])
  const transfers = useMemo(() => Object.values(transferMap), [transferMap])

  // 传输队列：完成或出错时提示一下（任务在后台跑，用户可能已经切到别的页面）
  const statusRef = useRef<Record<string, TransferJob['status']>>({})
  useEffect(() => {
    let alive = true
    void api.transfer.list().then((list) => {
      if (!alive) return
      for (const j of list) statusRef.current[j.id] = j.status
      setTransferMap((m) => ({ ...Object.fromEntries(list.map((j) => [j.id, j])), ...m }))
    })
    const off1 = api.transfer.onUpdate((j) => {
      const prev = statusRef.current[j.id]
      statusRef.current[j.id] = j.status
      if (prev && prev !== j.status) {
        if (j.status === 'done') toast(`${j.direction === 'up' ? '上传' : '下载'}完成：${j.name}`, 'ok')
        else if (j.status === 'failed') toast(`传输出错：${j.name}：${j.error ?? ''}`, 'error')
      }
      setTransferMap((m) => ({ ...m, [j.id]: j }))
    })
    const off2 = api.transfer.onRemoved((id) =>
      setTransferMap((m) => {
        const n = { ...m }
        delete n[id]
        return n
      })
    )
    return () => {
      alive = false
      off1()
      off2()
    }
  }, [toast])

  useEffect(() => {
    const offs = [
      api.config.onChanged(setConfig),
      api.settings.onChanged(setSettings),
      api.forward.onChanged(setForwards),
      api.forward.onFailures(setForwardFailures),
      api.forward.onAutoFailed((f) => toast(`端口转发「${f.name || '未命名'}」没能自动启动：${f.error}`, 'error')),
      api.updater.onState((st) => {
        const prev = prevUpdatePhase.current
        prevUpdatePhase.current = st.phase
        if (st.phase === 'error' && st.error && (prev === 'downloading' || prev === 'verifying' || prev === 'installing')) {
          toast(`更新失败：${st.error}`, 'error')
        }
        setUpdateState(st)
      }),
      api.sync.onStatus((m) => {
        if (/失败/.test(m)) toast(m, 'error')
        else if (/拉取|^已从|^已收到/.test(m)) toast(m, 'ok')
      })
    ]
    void api.forward.failures().then(setForwardFailures)
    void api.updater.state().then(setUpdateState)
    return () => offs.forEach((f) => f())
  }, [toast])

  // 公用机的主机指纹变了：在那台主机的页面上等用户确认，这里只提示一下
  const keyChangeCount = useRef(0)
  useEffect(() => {
    const update = (list: SharedKeyChange[]): void => {
      if (list.length > keyChangeCount.current) toast('有公用机的主机指纹变了，请到它的页面核对', 'error')
      keyChangeCount.current = list.length
      setKeyChanges(list)
    }
    const off = api.shared.onKeyChanges(update)
    void api.shared.keyChanges().then(update)
    return off
  }, [toast])

  // 后台同步到新共享组但本机 EasyTier 还没拉起对应共享网卡时，展示顶部一键拉起提示条
  const pendingMeshCount = useRef(0)
  useEffect(() => {
    const update = (list: SharedGroupInfo[]): void => {
      if (list.length > pendingMeshCount.current) {
        toast(`已同步到共享组「${list.map((g) => g.name).join('、')}」，点顶部按钮可一键拉起共享网卡`, 'ok')
      }
      pendingMeshCount.current = list.length
      setPendingSharedMeshes(list)
    }
    const off = api.shared.onPendingMeshes(update)
    void api.shared.pendingMeshes().then(update)
    return off
  }, [toast])

  // 启动时配置文件读不出来：说明用了哪份备份、坏掉的文件存在哪
  useEffect(() => {
    void api.config.notice().then(async (n) => {
      if (!n) return
      const { config: c, settings: s } = n
      const v = await choose(
        <>
          {c && (
            <p>
              配置文件 config.json 读不出来（{c.error}）。
              {c.restoredFrom
                ? `已用 ${formatTime(c.restoredFrom)} 的自动备份恢复，共 ${c.hosts} 台主机；在那之后的修改可能需要重新做一次。`
                : '也没有能用的备份，主机列表现在是空的。如果有其他电脑加入了「我的设备」，重新加入后可以同步回来。'}
            </p>
          )}
          {s && <p>这台电脑的设置文件 settings.json 也读不出来，已恢复成默认设置。</p>}
          {(c?.brokenCopy || s?.brokenCopy) && (
            <p>
              原来的文件没有删除，在数据目录里另存为 <span className="mono">{[c?.brokenCopy, s?.brokenCopy].filter(Boolean).join('、')}</span>
            </p>
          )}
        </>,
        { title: '配置文件损坏', cancelText: '知道了', choices: [{ value: 'open', label: '打开数据目录' }] }
      )
      await api.config.dismissNotice()
      if (v === 'open') await api.sys.openDataDir()
    })
  }, [choose])

  // 本机自己加入「我的设备」后也在配置里，但不需要（也不能）在这台电脑上控制自己
  const hosts = useMemo(() => visibleHosts(config.hosts, settings.deviceId), [config.hosts, settings.deviceId])

  // 选中的主机被删除时，自动换一台
  useEffect(() => {
    if (!selectedHostId || !hosts.some((h) => h.id === selectedHostId)) setSelectedHostId(hosts[0]?.id ?? null)
  }, [hosts, selectedHostId])

  const hostIds = useMemo(() => hosts.map((h) => h.id).join(','), [hosts])
  const refreshProbes = useCallback(
    (force = false) => {
      const ids = hostIds ? hostIds.split(',') : []
      if (!ids.length) return
      void api.net.probe(ids, force).then((list) => setProbes(Object.fromEntries(list.map((p) => [p.hostId, p]))))
    },
    [hostIds]
  )

  useEffect(() => {
    refreshProbes(false)
    // 前台可见时每 5 秒定点刷新实时延迟（主进程对活跃线路只读 EasyTier 本地 RPC / 单包 ping，完整 22 端口探测保持 45 秒冷却防 OpenSSH 限流）
    const t = setInterval(() => !document.hidden && refreshProbes(false), 5_000)
    const onVisible = (): void => {
      if (!document.hidden) refreshProbes(false)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refreshProbes])

  // 查找新 IP 的进度；找到后提示并立即重新检测
  const refreshRef = useRef(refreshProbes)
  refreshRef.current = refreshProbes
  // 连接时自动换了线路：重新检测，让界面显示的线路跟上
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const off = api.net.onRouteChanged(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => refreshRef.current(true), 500)
    })
    return () => {
      off()
      if (timer) clearTimeout(timer)
    }
  }, [])
  useEffect(() => {
    let alive = true
    const timers: ReturnType<typeof setTimeout>[] = []
    void api.moonlight.active().then((ids) => {
      if (!alive || !ids.length) return
      setStreamingHosts((m) => ({ ...m, ...Object.fromEntries(ids.map((id) => [id, true])) }))
    })
    const off = api.moonlight.onState((s) => {
      setStreamingHosts((m) => {
        if (s.running) return { ...m, [s.hostId]: true }
        const next = { ...m }
        delete next[s.hostId]
        return next
      })
      if (!s.running) {
        // Moonlight 退出后 1.2 秒主动刷一次状态，尽快清除桌面占用标记
        timers.push(setTimeout(() => refreshRef.current(false), 1200))
      }
    })
    return () => {
      alive = false
      off()
      for (const t of timers) clearTimeout(t)
    }
  }, [])
  useEffect(() => {
    void api.discovery.states().then((list) => setDiscovery(Object.fromEntries(list.map((s) => [s.hostId, s]))))
    return api.discovery.onState((s) => {
      setDiscovery((d) => ({ ...d, [s.hostId]: s }))
      if (s.status === 'found') {
        toast(s.message ?? `已找到新 IP：${s.foundIp}`, 'ok')
        setTimeout(() => refreshRef.current(true), 300)
      }
    })
  }, [toast])

  const tabsRef = useRef({ tabs, active })
  tabsRef.current = { tabs, active }

  // 真名：同时有几个操作要问，只弹一个窗
  const askingName = useRef<Promise<boolean> | null>(null)
  const askRealName = useCallback(
    (hostId: string): Promise<boolean> => {
      askingName.current ??= prompt(
        <>
          <p>「{config.hosts.find((h) => h.id === hostId)?.name ?? '这台机器'}」是大家共用的公用机，使用前请填写你的真名。</p>
          <p className="muted small">管理员会看到这个名字，以及你在上面启动了什么程序、占用多少。只需要填一次。</p>
        </>,
        {
          title: '填写真名',
          placeholder: '两个或三个汉字，例如：张三',
          validate: (v) => (isRealName(normalizeName(v)) ? null : '请填写两个或三个汉字的真名')
        }
      )
        .then(async (v) => {
          if (v === null) return false
          setSettings(await api.settings.update({ memberName: normalizeName(v) }))
          return true
        })
        .finally(() => {
          askingName.current = null
        })
      return askingName.current
    },
    [config.hosts, prompt]
  )
  useEffect(() => setRealNameAsker(askRealName), [askRealName])

  const ensureRealName = useCallback(
    async (hostId: string): Promise<boolean> => {
      const host = config.hosts.find((h) => h.id === hostId)
      return !host || !needsRealName(host, settings.memberName) || askRealName(hostId)
    },
    [config.hosts, settings.memberName, askRealName]
  )

  const openTerminal = useCallback(
    async (o: OpenTermOptions) => {
      // 先问好再开标签，取消时不会留下一个空标签
      if (!(await ensureRealName(o.hostId))) return
      const host = config.hosts.find((h) => h.id === o.hostId)
      const { tabs: ts } = tabsRef.current
      // 已经在某个标签里打开的 tmux 会话，直接切过去
      if (o.session) {
        const existing = ts.find((t) => t.hostId === o.hostId && t.session === o.session)
        if (existing) {
          setActive(existing.key)
          return
        }
      }
      const persistent = !o.command && (o.persistent ?? host?.tmux !== false)
      const key = `tab${++tabSeq}`
      const n = ts.filter((t) => t.hostId === o.hostId && !t.command).length + 1
      const baseTitle = o.title ?? `${host?.name ?? '终端'}${!persistent && n > 1 ? ` (${n})` : ''}`
      const title = o.session ? `${baseTitle} · ${o.session}` : baseTitle
      setTabs((t) => [...t, { ...o, persistent, key, baseTitle, title }])
      setActive(key)
    },
    [config.hosts, ensureRealName]
  )

  const withSession = (t: TermTab, session: string | undefined): TermTab => ({
    ...t,
    session,
    title: session ? `${t.baseTitle} · ${session}` : t.baseTitle
  })
  const onSession = useCallback((key: string, session: string | undefined) => {
    setTabs((ts) => ts.map((t) => (t.key === key ? withSession(t, session) : t)))
  }, [])
  const sessionRenamed = useCallback((hostId: string, from: string, to: string) => {
    setTabs((ts) => ts.map((t) => (t.hostId === hostId && t.session === from ? withSession(t, to) : t)))
  }, [])

  // 用 ref 读最新的标签状态：快捷键处理函数只注册一次
  const closeTab = (key: string): void => {
    const { tabs: ts, active: a } = tabsRef.current
    const idx = ts.findIndex((x) => x.key === key)
    const tab = ts[idx]
    if (!tab) return
    const next = ts.filter((x) => x.key !== key)
    setTabs(next)
    if (a === key) setActive(next[Math.max(0, idx - 1)]?.key ?? 'host')
    if (tab.session) toast(`tmux 会话 ${tab.session} 仍在服务器上运行，可在「终端会话」页重新连接或结束`)
  }

  // 快捷键：Ctrl/⌘+Shift+W 关闭终端标签，Ctrl+Tab 切换
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const mod = e.ctrlKey || e.metaKey
      const { tabs: ts, active: a } = tabsRef.current
      if (mod && e.shiftKey && e.key.toLowerCase() === 'w' && a !== 'host') {
        e.preventDefault()
        closeTab(a)
      } else if (e.ctrlKey && e.key === 'Tab') {
        e.preventDefault()
        const order = ['host', ...ts.map((t) => t.key)]
        const i = order.indexOf(a)
        setActive(order[(i + (e.shiftKey ? order.length - 1 : 1)) % order.length])
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const selectHost = useCallback((id: string) => {
    setSelectedHostId(id)
    setActive('host')
  }, [])

  const state: AppState = {
    config,
    settings,
    probes,
    streamingHosts,
    discovery,
    forwards,
    forwardFailures,
    transfers,
    openTransfers: () => setShowTransfers(true),
    keyChanges,
    pendingSharedMeshes,
    openConflicts: () => setShowConflicts(true),
    selectedHostId,
    selectHost,
    openTerminal: (o) => void openTerminal(o).catch((e) => toast(errMsg(e), 'error')),
    ensureRealName,
    sessionRenamed,
    editHost: (host, initialTab) => setEditor({ host, initialTab }),
    openSettings: (tab) => setSettingsTab(tab ?? 'sync'),
    updateState,
    openUpdate: () => setShowUpdate(true),
    refreshProbes
  }

  const selected = hosts.find((h) => h.id === selectedHostId) ?? null

  return (
    <AppCtx.Provider value={state}>
      <div className="app">
        <Sidebar />
        <main className={`main ${tabs.length ? 'has-tabs' : ''}`}>
          {/* 只有打开了终端标签才显示标签栏（像 Safari / Finder 只有一个标签时那样隐藏） */}
          <div className="tabbar" style={{ display: tabs.length ? undefined : 'none' }}>
            <div className={`tab ${active === 'host' ? 'active' : ''}`} onClick={() => setActive('host')}>
              <Icon name={selected ? 'server' : 'home'} size={14} /> <span className="tab-title">{selected ? selected.name : '开始'}</span>
            </div>
            {tabs.map((t) => (
              <div
                key={t.key}
                className={`tab ${active === t.key ? 'active' : ''}`}
                onClick={() => setActive(t.key)}
                onMouseDown={(e) => e.button === 1 && closeTab(t.key)}
                title={t.title}
              >
                <Icon name={t.command ? 'box' : t.session ? 'layers' : 'terminal'} size={13} />
                <span className="tab-title">{t.title}</span>
                <button
                  className="tab-close"
                  title="关闭标签（Ctrl+Shift+W）"
                  onClick={(e) => {
                    e.stopPropagation()
                    closeTab(t.key)
                  }}
                >
                  <Icon name="x" size={12} />
                </button>
              </div>
            ))}
          </div>
          <div className="tab-content">
            <div className="tab-pane" style={{ display: active === 'host' ? 'flex' : 'none' }}>
              {selected ? <HostView key={selected.id} host={selected} /> : <Welcome />}
            </div>
            {tabs.map((t) => (
              <TerminalView
                key={t.key}
                hostId={t.hostId}
                command={t.command}
                cwd={t.cwd}
                input={t.input}
                once={t.once}
                persistent={t.persistent}
                session={t.session}
                onSession={(name) => onSession(t.key, name)}
                active={active === t.key}
                fontSize={settings.terminalFontSize}
              />
            ))}
          </div>
        </main>
      </div>
      {editor && <HostEditor host={editor.host} initialTab={editor.initialTab} onClose={() => setEditor(null)} />}
      {settingsTab && <SettingsModal initialTab={settingsTab} onClose={() => setSettingsTab(null)} />}
      {showTransfers && <TransfersModal onClose={() => setShowTransfers(false)} />}
      {showConflicts && <SyncConflictsModal onClose={() => setShowConflicts(false)} />}
      {showUpdate && <UpdateModal onClose={() => setShowUpdate(false)} />}
    </AppCtx.Provider>
  )
}
