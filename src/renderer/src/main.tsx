import { createRoot } from 'react-dom/client'
import { api } from './api'
import { App } from './App'
import { UiProvider } from './components/ui'
import './styles.css'

async function boot(): Promise<void> {
  const [config, settings, forwards] = await Promise.all([api.config.get(), api.settings.get(), api.forward.list()])
  document.body.classList.add(`platform-${api.platform}`)
  // 不使用 StrictMode：开发模式下它会让终端组件挂载两次，建立两条 SSH 连接
  createRoot(document.getElementById('root')!).render(
    <UiProvider>
      <App initial={{ config, settings, forwards }} />
    </UiProvider>
  )
}

void boot()
