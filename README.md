# LabRemote · 实验室远程助手

一个跨平台（macOS / Windows / Ubuntu）的桌面应用，用来连接实验室的 Ubuntu 服务器：

- **SSH 终端**：内置多标签终端（xterm.js）；也能一键在系统终端或 VS Code Remote-SSH 中打开
- **持久终端（tmux）**：终端默认跑在服务器的 tmux 会话里——关闭标签、断网、电脑睡眠后训练继续跑，断线自动重连回原处；「终端会话」页列出所有会话，可预览最后输出、重连、改名、结束；换一台电脑也能接着用
- **Moonlight 远程桌面**：调用本机 Moonlight 串流，可设置分辨率/帧率/码率；**一键自动配对**（经 SSH 隧道把 PIN 提交给 Sunshine，不需要开放 47990 端口）、重启 Sunshine、打开 Sunshine 管理页
- **Docker 管理**：容器列表与 CPU/内存、启动/停止/重启/删除、实时日志、进入容器终端、inspect、镜像列表/拉取/删除、docker compose 项目
- **服务器概览**：CPU / 内存 / 磁盘 / GPU 利用率与显存，**GPU 进程属于哪个用户、哪个容器**
- **文件管理 (SFTP)**：浏览、上传/下载文件和文件夹（支持拖拽）、新建、重命名、删除、小文本文件直接编辑
- **端口转发**：Jupyter / TensorBoard / Gradio 等一键映射到本机并在浏览器打开，可设为自动启动
- **快捷命令**：每台主机和通用的常用命令，一键在终端执行或直接获取输出
- **IP 变化自动找回**：校园网 DHCP 给服务器换了 IP（或者旧 IP 被分给了别的机器）时，自动在网段里按主机指纹找到服务器并更新配置，其他电脑通过同步跟着更新；只认指纹，不会连错，也不会去登录别的机器
- **网络唤醒**：Wake-on-LAN，支持通过实验室里另一台常开机器中转
- **一次配置，处处可用**：密钥、主机指纹、转发规则、快捷命令都在一份加密配置里，可以通过网盘文件夹自动同步，或导出成「配置码」粘贴到新电脑
- **写入 `~/.ssh/config`**：生成独立区块（含私钥路径和 known_hosts），任何终端里 `ssh lab` 即可，scp/rsync/VS Code 都能直接用

## 开发与打包

需要 Node.js 20+。

```bash
npm install
npm run dev          # 开发模式（热更新）
npm run typecheck    # 类型检查
npm run dist:linux   # 打包 AppImage + deb（在 Linux 上）
npm run dist:win     # 打包 Windows 安装包 + 便携版（在 Windows 上）
npm run dist:mac     # 打包 dmg（在 macOS 上）
```

三个平台的安装包最好在各自系统上打包。推到 GitHub 后打一个 `v*` 标签，`.github/workflows/build.yml` 会在 GitHub Actions 上同时构建三个平台并上传产物。

> 目前没有代码签名：macOS 第一次打开需要右键 →「打开」，Windows SmartScreen 需要点「仍要运行」。

## 第一次使用

### 1. 服务器（实验室 Ubuntu）准备，只做一次

```bash
sudo apt install openssh-server tmux     # SSH；tmux 用于持久终端
sudo usermod -aG docker $USER            # Docker 免 sudo（重新登录生效）
ip -brief addr; ip -brief link           # 记下 IP 和网卡 MAC
```

- Sunshine：在它的网页里设置好用户名和密码（LabRemote 用它来自动配对）
- 建议开启**自动登录桌面**（Wayland/GDM 登录界面下 Sunshine 往往无法捕获画面），配合锁屏脚本保证安全
- 如果要网络唤醒：BIOS 里打开 Wake-on-LAN，并 `sudo ethtool -s <网卡> wol g`
- 最好让网络管理员给服务器绑定固定 IP（DHCP 保留）。没有的话也不要紧：IP 变了 LabRemote 会按主机指纹自动找回（见下文）

### 2. 第一台电脑

1. 添加主机：填 IP、用户名
2. 「登录方式」→ 生成新密钥 → **部署公钥到服务器**（输入一次登录密码，不会保存）
3. 「远程桌面」→ 填 Sunshine 网页账号密码
4. 概览页 → **配对这台电脑**（全自动）→ 开始串流
5. 设置 → 同步与迁移：选一个网盘里的文件夹（坚果云 / OneDrive / iCloud Drive / Syncthing 都行）并设置同步密码

### 3. 其他电脑

安装 LabRemote 和 Moonlight，然后二选一：

- **有网盘**：欢迎页 → 从同步目录加载 → 选同一个文件夹，输入同步密码
- **没网盘**：在第一台电脑上「设置 → 同步与迁移 → 生成配置码」，通过微信/邮件发过来，在新电脑欢迎页粘贴导入

之后在这台电脑上点一次「配对这台电脑」（Moonlight 的配对证书是每台电脑各自的，无法同步，但填了 Sunshine 账号就是一键完成），SSH、容器、文件、VS Code 都不需要任何额外配置。

## 持久终端（tmux）怎么用

- 点「SSH 终端」就是持久终端（标签上有会话名，比如 `实验室 · lr-1`）。在主机设置 →「基本」里可以关掉，改回普通终端；「终端会话」页也能随时新建普通终端
- **关闭标签 = 分离**：程序继续在服务器上跑。到「终端会话」页点「连接」回到原处，或点「预览」不连接直接看最后 200 行输出
- **断网 / 睡眠**：标签会自动重连（也可以按 Enter 立即重连），回来时输出还在
- **换电脑**：在另一台电脑的「终端会话」页连接同一个会话即可；两边可以同时连着
- 结束会话：在会话里 `exit`，或在「终端会话」页点删除（会提醒里面正在运行什么）
- 鼠标：滚轮翻看历史；拖动选中自动复制到本机剪贴板；按住 Shift（macOS 上是 Option）拖动则使用终端自己的选择；右键粘贴
- 只对 LabRemote 打开的会话开启鼠标模式，不修改你的 `~/.tmux.conf` 和其他 tmux 会话
- 快捷命令、文件页「在此打开终端」也会开在新的持久会话里；容器终端、compose / 拉取镜像这类一次性命令不使用 tmux
- 服务器没有安装 tmux 时会提示并自动退回普通终端

## IP 变化自动找回怎么用

默认开着，不需要设置。第一次成功连接时记录的主机指纹（SHA256）就是服务器的身份证：

- **连不上**（连续两次检测失败，约半分钟）→ 在服务器上次 IP 所在的 /24 网段里查找。之前用过的 IP 最先试，其余按离原 IP 的远近排序
- **IP 被分给了别的机器**（端口能连上但指纹不符）→ 标题显示「IP 被占用」，同样自动查找；为了安全不会连接那台机器
- 找到后自动更新主机地址（Moonlight 单独填的同一地址也一起改），旧 IP 记入历史；开了配置同步的话其他电脑也会更新；写入过 `~/.ssh/config` 的话那里的地址也自动更新，`ssh lab` 照常可用
- 没找到（多半是服务器没开机）：10 分钟后再试，之后间隔翻倍，最长 2 小时；检测到服务器回来后恢复正常
- 主机页的「查找新 IP」「指定范围…」可以随时手动查找。实验室网段比 /24 大时，在主机设置 → 高级 →「额外查找范围」里填，例如 `10.20.0.0/22`（一次最多 4096 个地址）

查找过程：先对范围内每个地址的 SSH 端口做一次 TCP 连接；能连上的再做 SSH 握手，读到主机公钥就断开（相当于 `ssh-keyscan`），不会进入认证，不会把密钥或密码发给任何机器。一次 /24 查找大约是 254 次端口连接，校园网的安全设备有可能把它当成端口扫描；介意的话可以在主机设置里关掉「自动查找」，只在需要时手动点。

## 安全说明

- 本机配置用系统钥匙串加密保存（macOS Keychain / Windows DPAPI / Linux libsecret，通过 Electron safeStorage）
- 同步文件和配置码用你的同步密码加密：scrypt 派生密钥 + AES-256-GCM。没有密码拿到文件也无法读出私钥
- 界面进程拿不到私钥和密码明文，只拿到「是否已保存」
- 首次连接时记录服务器的主机指纹（随配置同步），之后指纹变化会拒绝连接，避免校园网 IP 被重新分配后连错机器
- Sunshine 管理接口只通过 SSH 隧道访问，不需要对外开放 47990 端口

## 项目结构

```
src/
  main/            Electron 主进程（Node）
    ssh.ts           连接池、命令执行、终端会话、主机指纹校验、部署公钥
    tmux.ts          持久终端：tmux 会话的新建 / 重连 / 列表 / 预览 / 改名 / 结束
    discovery.ts     IP 变化自动找回：按主机指纹在网段里查找服务器
    docker.ts        docker / compose 命令
    monitor.ts       CPU/内存/磁盘/GPU 采集（一次 SSH 执行一个脚本）
    sftp.ts          文件浏览与传输
    forward.ts       本地端口转发
    moonlight.ts     查找 Moonlight、串流、自动配对
    sunshine.ts      经 SSH 隧道调用 Sunshine Web API
    sync.ts          同步目录 / 导入导出
    crypto.ts        同步文件加密
    store.ts         配置存储（safeStorage 加密）
    integrations.ts  ~/.ssh/config、系统终端、VS Code
    net-tools.ts     在线检测、Wake-on-LAN
    ipc.ts           IPC 接口
  preload/         安全桥接（contextIsolation + sandbox）
  shared/          主进程与界面共用的类型和 API 定义
  renderer/        React 界面
```

## 后续可以做的功能

按对实验室场景的价值大致排序：

1. **训练完成 / GPU 空闲通知**：盯住某个进程、容器或 tmux 会话，结束、报错或 GPU 空出来时弹系统通知
2. **容器模板**：一键创建带 `--gpus all`、挂载目录、端口、`--shm-size` 的开发容器，模板随配置同步；顺带「在容器里启动 Jupyter 并自动转发」
3. **坚果云 WebDAV 同步**：不装网盘客户端也能自动同步
4. **系统托盘 + 全局快捷键**：一键连远程桌面 / 打开终端
5. **项目目录同步**：rsync 一键把本地代码推到服务器（或反向拉结果）
6. **串流前自检**：Sunshine 没运行、显示器未登录时自动提示或修复
7. **自动更新与代码签名**：electron-updater + GitHub Releases
