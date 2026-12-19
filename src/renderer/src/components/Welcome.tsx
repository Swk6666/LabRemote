import { useState } from 'react'
import { useApp } from '../context'
import { AppIcon, Tile } from './ui'
import { ImportPanel, SyncDirSetup } from './SyncPanels'

export function Welcome() {
  const { editHost, config } = useApp()
  const [mode, setMode] = useState<'choose' | 'sync' | 'import'>('choose')
  return (
    <div className="welcome scroll">
      <div className="welcome-inner">
        <div className="welcome-hero">
          <AppIcon size={84} />
          <h1>LabRemote</h1>
          <p className="muted">实验室服务器的一站式入口：SSH 终端、Moonlight 远程桌面、Docker 容器、文件传输、端口转发。</p>
          {config.hosts.length > 0 && <p>从左侧选择一台主机开始。</p>}
        </div>
        {mode === 'choose' && (
          <div className="welcome-cards">
            <button className="welcome-card" onClick={() => editHost(null)}>
              <Tile icon="plus" color="blue" large />
              <b>添加实验室服务器</b>
              <span className="muted small">第一台电脑：填写 IP 和用户名，生成并部署密钥</span>
            </button>
            <button className="welcome-card" onClick={() => setMode('sync')}>
              <Tile icon="sync" color="green" large />
              <b>从同步目录加载</b>
              <span className="muted small">其他电脑已经开启了网盘同步：选同一个文件夹，输入同步密码</span>
            </button>
            <button className="welcome-card" onClick={() => setMode('import')}>
              <Tile icon="download" color="orange" large />
              <b>粘贴配置码 / 导入文件</b>
              <span className="muted small">没有网盘也行：在已配置好的电脑上导出，发过来导入</span>
            </button>
          </div>
        )}
        {mode !== 'choose' && (
          <div className="card welcome-form">
            <button className="btn ghost small" onClick={() => setMode('choose')}>
              ← 返回
            </button>
            {mode === 'sync' ? <SyncDirSetup /> : <ImportPanel />}
          </div>
        )}
        <div className="welcome-tips muted small">
          <b>服务器端准备（只需做一次）</b>
          <ol>
            <li>
              安装并启动 SSH：<code>sudo apt install openssh-server</code>
            </li>
            <li>
              Docker 免 sudo：<code>sudo usermod -aG docker $USER</code>（重新登录生效）
            </li>
            <li>Sunshine 设置好 Web 账号密码；建议开启自动登录桌面，否则锁屏/登录界面可能无法串流</li>
            <li>
              查看服务器 IP 和 MAC：<code>ip -brief addr</code>、<code>ip -brief link</code>
            </li>
          </ol>
        </div>
      </div>
    </div>
  )
}
