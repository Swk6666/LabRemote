import { createRoot } from 'react-dom/client'
import { Overlay } from './Overlay'
import './overlay.css'

// 远程桌面悬浮球窗口：只用到 window.api.overlay，不加载主界面那一套
createRoot(document.getElementById('root')!).render(<Overlay />)
