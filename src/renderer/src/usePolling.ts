import { useEffect, useRef } from 'react'

/** 定时执行；窗口看不见时跳过，上一次没做完不会叠加 */
export function usePolling(fn: () => Promise<void>, ms: number, enabled: boolean): void {
  const fnRef = useRef(fn)
  fnRef.current = fn
  useEffect(() => {
    if (!enabled) return
    let stop = false
    let timer: ReturnType<typeof setTimeout>
    const tick = async (): Promise<void> => {
      if (!document.hidden) await fnRef.current().catch(() => {})
      if (!stop) timer = setTimeout(tick, ms)
    }
    void tick()
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [ms, enabled])
}
