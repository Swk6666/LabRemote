import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'

// ---------------- 图标（简单线条图标） ----------------
const ICONS: Record<string, ReactNode> = {
  terminal: (
    <>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </>
  ),
  monitor: (
    <>
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <line x1="8" y1="21" x2="16" y2="21" />
      <line x1="12" y1="17" x2="12" y2="21" />
    </>
  ),
  box: (
    <>
      <path d="M21 8 12 3 3 8v8l9 5 9-5z" />
      <path d="M3 8l9 5 9-5" />
      <line x1="12" y1="13" x2="12" y2="21" />
    </>
  ),
  folder: <path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  file: (
    <>
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" />
      <polyline points="14 3 14 9 20 9" />
    </>
  ),
  plug: (
    <>
      <path d="M7 7h10v5a5 5 0 0 1-10 0z" />
      <line x1="9" y1="3" x2="9" y2="7" />
      <line x1="15" y1="3" x2="15" y2="7" />
      <line x1="12" y1="17" x2="12" y2="21" />
    </>
  ),
  code: (
    <>
      <polyline points="16 18 22 12 16 6" />
      <polyline points="8 6 2 12 8 18" />
    </>
  ),
  power: (
    <>
      <path d="M18.4 6.6a9 9 0 1 1-12.8 0" />
      <line x1="12" y1="2" x2="12" y2="12" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </>
  ),
  plus: (
    <>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </>
  ),
  refresh: (
    <>
      <polyline points="23 4 23 10 17 10" />
      <path d="M20.5 15a9 9 0 1 1-2.1-9.4L23 10" />
    </>
  ),
  play: <polygon points="6 4 20 12 6 20 6 4" />,
  stop: <rect x="5" y="5" width="14" height="14" rx="1" />,
  pause: (
    <>
      <rect x="6" y="4" width="4" height="16" />
      <rect x="14" y="4" width="4" height="16" />
    </>
  ),
  trash: (
    <>
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6M14 11v6M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
    </>
  ),
  download: (
    <>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </>
  ),
  upload: (
    <>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </>
  ),
  edit: (
    <>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </>
  ),
  link: (
    <>
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <polyline points="15 3 21 3 21 9" />
      <line x1="10" y1="14" x2="21" y2="3" />
    </>
  ),
  x: (
    <>
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </>
  ),
  up: <polyline points="18 15 12 9 6 15" />,
  home: (
    <>
      <path d="M3 10l9-7 9 7v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      <polyline points="9 22 9 12 15 12 15 22" />
    </>
  ),
  sync: (
    <>
      <path d="M21 12a9 9 0 0 1-15.5 6.3L3 16" />
      <path d="M3 12a9 9 0 0 1 15.5-6.3L21 8" />
      <polyline points="21 3 21 8 16 8" />
      <polyline points="3 21 3 16 8 16" />
    </>
  ),
  key: (
    <>
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="M10.7 12.3 21 2M16 7l3 3M19 4l2 2" />
    </>
  ),
  zap: <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />,
  logs: (
    <>
      <line x1="8" y1="6" x2="21" y2="6" />
      <line x1="8" y1="12" x2="21" y2="12" />
      <line x1="8" y1="18" x2="21" y2="18" />
      <line x1="3" y1="6" x2="3.01" y2="6" />
      <line x1="3" y1="12" x2="3.01" y2="12" />
      <line x1="3" y1="18" x2="3.01" y2="18" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="16" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12.01" y2="8" />
    </>
  ),
  activity: <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />,
  layers: (
    <>
      <polygon points="12 2 2 7 12 12 22 7 12 2" />
      <polyline points="2 17 12 22 22 17" />
      <polyline points="2 12 12 17 22 12" />
    </>
  ),
  eye: (
    <>
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
    </>
  ),
  check: <polyline points="20 6 9 17 4 12" />,
  alert: (
    <>
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </>
  ),
  server: (
    <>
      <rect x="3" y="3" width="18" height="8" rx="2" />
      <rect x="3" y="13" width="18" height="8" rx="2" />
      <line x1="7" y1="7" x2="7.01" y2="7" />
      <line x1="7" y1="17" x2="7.01" y2="17" />
    </>
  ),
  cpu: (
    <>
      <rect x="5" y="5" width="14" height="14" rx="2" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
      <path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" />
    </>
  ),
  disk: (
    <>
      <path d="M22 12H2" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
      <line x1="6" y1="16" x2="6.01" y2="16" />
      <line x1="10" y1="16" x2="10.01" y2="16" />
    </>
  ),
  'i-mark': (
    <>
      <line x1="12" y1="11" x2="12" y2="18" />
      <line x1="12" y1="6.5" x2="12.01" y2="6.5" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
    </>
  ),
  mesh: (
    <>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="18" cy="6" r="2.5" />
      <circle cx="12" cy="18" r="2.5" />
      <path d="M8.5 6h7M7.2 8.2l3.6 7.6M16.8 8.2l-3.6 7.6" />
    </>
  ),
  route: (
    <>
      <circle cx="6" cy="19" r="2.5" />
      <circle cx="18" cy="5" r="2.5" />
      <path d="M8.5 19H16a3.5 3.5 0 0 0 0-7H8a3.5 3.5 0 0 1 0-7h7.5" />
    </>
  )
}

export function Icon({ name, size = 16, className }: { name: keyof typeof ICONS | string; size?: number; className?: string }) {
  return (
    <svg
      className={className ? `icon ${className}` : 'icon'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {ICONS[name] ?? null}
    </svg>
  )
}

/** 系统设置风格的彩色图标底块 */
export function Tile({ icon, color = 'blue', size = 14, large }: { icon: string; color?: string; size?: number; large?: boolean }) {
  return (
    <span className={`tile ${color}${large ? ' lg' : ''}`}>
      <Icon name={icon} size={large ? 20 : size} />
    </span>
  )
}

/** 应用图标：蓝紫渐变的圆角方块 + 终端提示符 */
export function AppIcon({ size = 24 }: { size?: number }) {
  return (
    <svg className="app-icon" width={size} height={size} viewBox="0 0 64 64" aria-hidden>
      <defs>
        <linearGradient id="appicon-bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#38a1ff" />
          <stop offset="1" stopColor="#5b4fe9" />
        </linearGradient>
        <linearGradient id="appicon-shine" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.28" />
          <stop offset="0.5" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="14" fill="url(#appicon-bg)" />
      <rect x="2" y="2" width="60" height="60" rx="14" fill="url(#appicon-shine)" />
      <rect x="13" y="17" width="38" height="30" rx="6" fill="none" stroke="#fff" strokeWidth="3.2" strokeOpacity="0.95" />
      <polyline points="21 27 26.5 32 21 37" fill="none" stroke="#fff" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />
      <line x1="30" y1="37.5" x2="41" y2="37.5" stroke="#fff" strokeWidth="3.4" strokeLinecap="round" />
    </svg>
  )
}

/** 环形进度（活动监视器 / 小组件风格） */
export function Ring({
  value,
  max = 100,
  size = 52,
  stroke = 6,
  warn = 70,
  danger = 90,
  tone
}: {
  value: number
  max?: number
  size?: number
  stroke?: number
  warn?: number
  danger?: number
  /** 不按阈值变色时用的固定颜色 */
  tone?: 'indigo' | 'green'
}) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const cls = pct >= danger ? 'danger' : pct >= warn ? 'warn' : (tone ?? '')
  return (
    <svg className="ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
      <circle className="ring-track" cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} />
      <circle
        className={`ring-fill ${cls}`}
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - pct / 100)}
        opacity={pct > 0 ? 1 : 0}
      />
    </svg>
  )
}

// ---------------- 弹窗 ----------------
/** 当前打开的弹窗，后打开的在最上面；Esc 只关最上面那个 */
const openModals: { current: () => void }[] = []

function onEscape(e: KeyboardEvent): void {
  // 正在用输入法选字时，Esc 是取消选字
  if (e.key !== 'Escape' || e.isComposing) return
  openModals[openModals.length - 1]?.current()
}

/** 有未保存的修改时，关闭前先问一句 */
export function useGuardedClose(dirty: boolean, onClose: () => void): () => void {
  const { choose } = useUi()
  return () => {
    if (!dirty) return onClose()
    void choose('有未保存的修改，关闭后会丢失。', {
      title: '放弃修改？',
      cancelText: '继续编辑',
      choices: [{ value: 'discard', label: '放弃修改', className: 'danger' }]
    }).then((v) => v && onClose())
  }
}

export function Modal(props: {
  title: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  width?: number
}) {
  const closeRef = useRef(props.onClose)
  closeRef.current = props.onClose
  useEffect(() => {
    if (!openModals.length) window.addEventListener('keydown', onEscape)
    openModals.push(closeRef)
    return () => {
      openModals.splice(openModals.indexOf(closeRef), 1)
      if (!openModals.length) window.removeEventListener('keydown', onEscape)
    }
  }, [])
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className="modal" style={{ width: props.width ?? 560 }}>
        <div className="modal-head">
          <div className="modal-title">{props.title}</div>
          <button className="btn modal-close" onClick={props.onClose} title="关闭">
            <Icon name="x" size={14} />
          </button>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer && <div className="modal-foot">{props.footer}</div>}
      </div>
    </div>
  )
}

// ---------------- 提示 & 确认框 ----------------
interface Toast {
  id: number
  text: string
  kind: 'info' | 'ok' | 'error'
}

export interface Choice {
  value: string
  label: string
  className?: string
}

interface DialogState {
  kind: 'confirm' | 'prompt' | 'choose'
  message: ReactNode
  title?: string
  danger?: boolean
  password?: boolean
  defaultValue?: string
  placeholder?: string
  /** 返回错误说明就不让确定，null 表示没问题 */
  validate?: (v: string) => string | null
  okText?: string
  cancelText?: string
  choices?: Choice[]
  resolve: (v: string | boolean | null) => void
}

interface UiApi {
  toast: (text: string, kind?: Toast['kind']) => void
  confirm: (message: ReactNode, opts?: { title?: string; danger?: boolean; okText?: string }) => Promise<boolean>
  prompt: (message: ReactNode, opts?: { title?: string; defaultValue?: string; placeholder?: string; validate?: (v: string) => string | null; password?: boolean; okText?: string }) => Promise<string | null>
  /** 几个选项里选一个；取消返回 null */
  choose: (message: ReactNode, opts: { title?: string; choices: Choice[]; cancelText?: string }) => Promise<string | null>
}

const UiCtx = createContext<UiApi | null>(null)

export function useUi(): UiApi {
  const v = useContext(UiCtx)
  if (!v) throw new Error('UiProvider 缺失')
  return v
}

let toastSeq = 0

export function UiProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [value, setValue] = useState('')
  /** 点过确定但没通过检查：开始在输入框下面显示原因 */
  const [tried, setTried] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const toast = useCallback((text: string, kind: Toast['kind'] = 'info') => {
    const id = ++toastSeq
    setToasts((t) => [...t, { id, text, kind }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 9000 : 3500)
  }, [])

  const confirm = useCallback<UiApi['confirm']>(
    (message, opts = {}) =>
      new Promise((resolve) => setDialog({ kind: 'confirm', message, ...opts, resolve: (v) => resolve(!!v) })),
    []
  )
  const prompt = useCallback<UiApi['prompt']>(
    (message, opts = {}) =>
      new Promise((resolve) => {
        setValue(opts.defaultValue ?? '')
        setTried(false)
        setDialog({ kind: 'prompt', message, ...opts, resolve: (v) => resolve(typeof v === 'string' ? v : null) })
      }),
    []
  )

  const choose = useCallback<UiApi['choose']>(
    (message, opts) =>
      new Promise((resolve) => setDialog({ kind: 'choose', message, ...opts, resolve: (v) => resolve(typeof v === 'string' ? v : null) })),
    []
  )

  useEffect(() => {
    if (dialog?.kind === 'prompt') setTimeout(() => inputRef.current?.select(), 30)
  }, [dialog])

  const close = (v: string | boolean | null): void => {
    dialog?.resolve(v)
    setDialog(null)
  }
  const problem = dialog?.kind === 'prompt' ? (dialog.validate?.(value) ?? null) : null
  const submit = (): void => {
    if (problem) {
      setTried(true)
      inputRef.current?.focus()
    } else close(dialog?.kind === 'confirm' ? true : value)
  }

  return (
    <UiCtx.Provider value={{ toast, confirm, prompt, choose }}>
      {children}
      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`} onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}>
            <span className="toast-icon">
              <Icon name={t.kind === 'ok' ? 'check' : t.kind === 'error' ? 'x' : 'i-mark'} size={12} />
            </span>
            <span>{t.text}</span>
          </div>
        ))}
      </div>
      {dialog && (
        <Modal
          title={dialog.title ?? (dialog.kind === 'prompt' ? '请输入' : '确认')}
          onClose={() => close(dialog.kind === 'confirm' ? false : null)}
          width={dialog.kind === 'choose' ? 500 : 440}
          footer={
            <>
              <button className="btn" autoFocus={dialog.kind === 'choose'} onClick={() => close(dialog.kind === 'confirm' ? false : null)}>
                {dialog.cancelText ?? '取消'}
              </button>
              {dialog.choices?.map((c) => (
                <button key={c.value} className={`btn ${c.className ?? ''}`} onClick={() => close(c.value)}>
                  {c.label}
                </button>
              ))}
              {dialog.kind !== 'choose' && (
                <button
                  className={`btn ${dialog.danger ? 'danger' : 'primary'}`}
                  autoFocus={dialog.kind === 'confirm'}
                  onClick={submit}
                >
                  {dialog.okText ?? '确定'}
                </button>
              )}
            </>
          }
        >
          <div className="dialog-msg">{dialog.message}</div>
          {dialog.kind === 'prompt' && (
            <>
              <input
                ref={inputRef}
                className={`input ${tried && problem ? 'invalid' : ''}`}
                type={dialog.password ? 'password' : 'text'}
                value={value}
                placeholder={dialog.placeholder}
                onChange={(e) => setValue(e.target.value)}
                // 用输入法打字时，回车是选字，不是确定
                onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && submit()}
              />
              {tried && problem && <div className="dialog-problem">{problem}</div>}
            </>
          )}
        </Modal>
      )}
    </UiCtx.Provider>
  )
}

// ---------------- 表单 ----------------
export function Field(props: { label: ReactNode; hint?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <label className={`field ${props.wide ? 'wide' : ''}`}>
      <span className="field-label">{props.label}</span>
      {props.children}
      {props.hint && <span className="field-hint">{props.hint}</span>}
    </label>
  )
}

/** 端口号的范围 */
export const isPort = (n: number | undefined): n is number => Number.isInteger(n) && n! >= 1 && n! <= 65535

/**
 * 数字输入框：打字时原样显示，不会边打边改（清空后重新输入、先打出 1 再打 8 都正常）。
 * onChange 收到打出来的数字，不是整数时收到 NaN，由用的地方决定要不要接受；超出范围时标红。
 * 离开输入框时，clamp 打开的话改成范围内最接近的值，没填数字的话恢复原来的
 */
export function NumberInput(props: { value: number; min?: number; max?: number; clamp?: boolean; onChange: (n: number) => void }) {
  const { value, min = -Infinity, max = Infinity, clamp } = props
  const [text, setText] = useState(Number.isNaN(value) ? '' : String(value))
  const parse = (s: string): number => (/^\s*-?\d+\s*$/.test(s) ? Number(s) : NaN)
  const n = parse(text)
  const valid = n >= min && n <= max
  // 值在别处变了（例如另一处也能改）：跟着更新；自己打字引起的不用管
  const last = useRef(value)
  useEffect(() => {
    if (Object.is(last.current, value)) return
    last.current = value
    setText((t) => (Object.is(parse(t), value) || Number.isNaN(value) ? t : String(value)))
  }, [value])
  return (
    <input
      className={`input ${valid ? '' : 'invalid'}`}
      type="text"
      inputMode="numeric"
      aria-invalid={!valid}
      value={text}
      onChange={(e) => {
        setText(e.target.value)
        const v = parse(e.target.value)
        // 打到一半的数字（例如想输入 18，先打出了 1）不在范围里：边打边生效的设置先不改
        if (clamp && !(v >= min && v <= max)) return
        last.current = v
        props.onChange(v)
      }}
      onBlur={() => {
        if (!clamp || valid) return
        const v = Number.isNaN(n) ? value : Math.max(min, Math.min(max, n))
        setText(String(v))
        if (v !== value) props.onChange(v)
      }}
    />
  )
}

export function Bar({ value, max = 100, warn = 70, danger = 90 }: { value: number; max?: number; warn?: number; danger?: number }) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0
  const cls = pct >= danger ? 'danger' : pct >= warn ? 'warn' : ''
  return (
    <div className="bar">
      <div className={`bar-fill ${cls}`} style={{ width: `${pct}%` }} />
    </div>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>
}

export function Spinner() {
  return <span className="spinner" />
}

/** 带 loading 状态的异步按钮 */
export function AsyncButton(props: {
  onClick: () => Promise<unknown>
  children: ReactNode
  className?: string
  title?: string
  disabled?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const { toast } = useUi()
  return (
    <button
      className={`btn ${props.className ?? ''}`}
      title={props.title}
      disabled={busy || props.disabled}
      onClick={async () => {
        setBusy(true)
        try {
          await props.onClick()
        } catch (e) {
          toast(e instanceof Error ? e.message : String(e), 'error')
        } finally {
          setBusy(false)
        }
      }}
    >
      {busy && <Spinner />}
      {props.children}
    </button>
  )
}
