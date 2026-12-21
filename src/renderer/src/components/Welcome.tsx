import { useState } from 'react'
import { api } from '../api'
import { useApp } from '../context'
import { AppIcon, Tile, useUi } from './ui'
import { ImportPanel, JoinPanel, SyncDirSetup } from './SyncPanels'

const isMac = api.platform === 'darwin'

export function Welcome() {
  const { editHost, config, openSettings } = useApp()
  const { confirm } = useUi()
  const [mode, setMode] = useState<'choose' | 'join' | 'sync' | 'import'>('choose')
  return (
    <div className="welcome scroll">
      <div className="welcome-inner">
        <div className="welcome-hero">
          <AppIcon size={84} />
          <h1>LabRemote</h1>
          <p className="muted">在自己的几台电脑之间远程桌面、开终端、传文件；实验室服务器的 Docker 容器、端口转发也在这里管理。</p>
          {config.hosts.length > 0 && <p>从左侧选择一台电脑开始。</p>}
        </div>
        {mode === 'choose' && (
          <>
            <div className="welcome-cards">
              <button className="welcome-card" onClick={() => setMode('join')}>
                <Tile icon="link" color="blue" large />
                <b>加入我的设备</b>
                <span className="muted small">已经有电脑在用 LabRemote：在那台电脑上点「添加电脑」，把邀请码和配对码填过来</span>
              </button>
              <button className="welcome-card" onClick={() => openSettings('device')}>
                <Tile icon="monitor" color="green" large />
                <b>让其他电脑控制这台</b>
                <span className="muted small">这是要被控制的电脑（比如实验室的电脑）：一键开启，再用「添加电脑」把其他电脑加进来</span>
              </button>
              <button className="welcome-card" onClick={() => editHost(null)}>
                <Tile icon="plus" color="orange" large />
                <b>添加服务器</b>
                <span className="muted small">没装 LabRemote 的 Linux 服务器：填写 IP 和用户名，生成并部署密钥</span>
              </button>
            </div>
            <div className="welcome-more muted small">
              其他方式：
              <button className="btn ghost small" onClick={() => setMode('sync')}>
                从网盘同步目录加载
              </button>
              <button className="btn ghost small" onClick={() => setMode('import')}>
                导入配置文件
              </button>
            </div>
          </>
        )}
        {mode !== 'choose' && (
          <div className="card welcome-form">
            <button className="btn ghost small" onClick={() => setMode('choose')}>
              ← 返回
            </button>
            {mode === 'join' ? (
              <JoinPanel
                onDone={async (r, autoSetupStarted) => {
                  // 已启动自动一键配置或本机是 Mac 时，不再弹出二次询问
                  if (autoSetupStarted || isMac || r.upToDate) return
                  if (
                    await confirm('左侧列表里就是你的其他电脑。要让它们也能控制这台电脑吗？以后也可以在左下角「本机」里一键配置。', {
                      title: '已加入我的设备',
                      okText: '去配置'
                    })
                  )
                    openSettings('device')
                }}
              />
            ) : mode === 'sync' ? (
              <SyncDirSetup />
            ) : (
              <ImportPanel />
            )}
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
