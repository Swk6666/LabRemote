# LabRemote v0.3.0 使用教程（主控端 + 被控端 · GUI & 全命令行）

> 适用版本：**LabRemote v0.3.0+** · 支持 **macOS / Ubuntu (Linux) / Windows**
> 项目主页与安装包下载：https://github.com/Swk6666/LabRemote/releases

---

## 一、核心架构与三种角色

LabRemote v0.3.0 采用 **「个人私有分组 + 实验室共享分组」双网隔离架构**，通过单个 EasyTier 后台服务同时维护多张独立加密虚拟网：

| 设备角色 | 典型例子 | 所在虚拟网 | 隔离与同步行为 |
| :--- | :--- | :--- | :--- |
| **主控端** | 你的 MacBook / Windows 笔记本 | 个人私网 `10.126.126.x` + 可选共享网 `10.126.127+.x` | 与自己的其他个人设备双向加密同步；在共享网里仅作访客，**不暴露自身 SSH/桌面/私钥** |
| **个人被控端** | 仅你自己用的实验室台式机 / Ubuntu | 个人私网 `10.126.126.x`（端口 `11010`） | 由你的个人口令加密组网，支持 SSH / tmux / Moonlight / 文件 / Docker，他人不可见 |
| **实验室公用机** | 多人共用的 GPU 服务器（如 `bit`） | 仅共享网 `10.126.<127..246>.x`（端口 `11011+`） | **单向只读名片广播**（地址、指纹、桌面是否占用），**绝不拉取或保存任何人的个人配置与私钥** |

### 核心特性一览
- **校内外自动择优**：校园网直连优先，离校/手机热点自动切换至延迟最低的 EasyTier / Tailscale / IPv6 线路，前台每 5 秒零限流实时刷新延迟。
- **Clash Verge TUN 无痛共存**：自动备份原配置、保留原有置顶规则，排除内网与中继路由、过滤 fake-ip，支持常开 TUN 模式且切换任意海外节点不受影响。
- **全命令行等价控制**：所有图形界面设置、主机管理、密钥部署、端口转发、共享组与公用机接入均可直接用 `labremote` CLI 完成。
- **公用机防抢屏**：零密码实时检测 Sunshine 远程桌面占用状态，有人串流时明确提示 **「桌面正被占用」** 并在连接前二次确认。

---

## 二、安装软件与命令行工具 `labremote`

### 1. 下载安装
前往 https://github.com/Swk6666/LabRemote/releases 下载对应系统的最新安装包：
- **macOS (Apple Silicon)**：打开 `LabRemote-0.3.0-arm64.dmg`，拖入「应用程序（Applications）」。
- **Ubuntu / Debian (x64)**：
  ```bash
  sudo apt install -y ./lab-remote_0.3.0_amd64.deb
  ```
- **Windows (x64)**：双击 `LabRemote-Setup-0.3.0.exe` 安装。

### 2. 安装 `labremote` 命令行工具
1. 打开一次 LabRemote 客户端（让后台本地控制服务启动）。
2. 在 GUI 中点左下角 **「设置 → 命令行工具 → 一键安装」**，即可把 `labremote` 注册到系统 PATH（macOS/Linux 默认 `~/.local/bin/labremote`）。
3. 验证是否生效：
   ```bash
   labremote version
   labremote doctor
   ```
> 提示：任意命令后加 `--launch` 可在 GUI 未启动时自动拉起后台；加 `--json` 可输出结构化 JSON 方便脚本调用。

---

## 三、被控端配置教程

### 场景 A：个人被控端（只属于你自己的电脑）

#### 方式 1：图形界面（推荐新手）
1. 在被控电脑上打开 LabRemote，点击左下角 **「本机与分组」**。
2. 确认顶部身份选为 **「被控电脑（允许其他电脑控制）」**。
3. **如果是你的第一台电脑**：
   - 点 **「一键配好这台电脑」**（自动完成 Clash TUN 共存、下载安装 EasyTier、单次系统密码弹窗安装/启动 SSH + tmux + Sunshine、初始化账号并开机自启）。
   - 然后在下方点 **「设置个人设备组口令」**，设置一个 ≥ 10 位的强口令（例如 `MyLab2026!Pass`），以后其他电脑输同一口令即可自动加入，免传邀请码。
4. **如果你已有老电脑启用了个人口令**：
   - 直接在欢迎页或「本机与分组」点 **「凭个人口令加入」**，输入你的个人口令，勾选「被控电脑」，点一键加入即可自动拉取密钥、授权本机并上线。

#### 方式 2：全命令行（适合无头 SSH / 习惯终端）
```bash
# 首台个人被控机：一键完成全部本机配置并启用个人口令
labremote setup --host
labremote passphrase set "你的至少10位个人强口令" --host

# 第二台及以后的个人被控机：凭同一口令免邀请码一键加入并全自动配置
labremote join "你的至少10位个人强口令" --host
```
> 如果是无图形界面的纯命令行 Linux 服务器，可追加 `--no-sunshine` 跳过桌面组件。

---

### 场景 B：实验室多人公用机（如共享 GPU 服务器）

管理员**只需在公用机上执行一次**，之后全实验室同学各自凭「实验室共享口令」自助接入，互不串号、互不泄露私钥。

#### 方式 1：图形界面
1. 在公用机上打开 LabRemote → 左下角 **「本机与分组」**。
2. 滚动到 **「共享分组与实验室公用机（双网隔离）」** 卡片，切换到 **「把这台电脑设为公用服务器」** 标签。
3. 填写：
   - **共享组名称**：如 `实验室公用机`
   - **实验室共享口令**：设置 ≥ 10 位口令（发给组内允许使用这台机器的同学）
   - **对外显示名称**：如 `bit-MS-7F04`
   - **建议默认登录用户名**：如 `bit`（或留空让同学填各自的系统账号）
   - 勾选 **「允许成员通过 Sunshine / Moonlight 远程桌面」**（自动广播桌面空闲/占用状态）
4. 点击 **「一键启用公用服务器模式」**，按弹窗输一次管理员密码启动 EasyTier 共享网服务即可。

#### 方式 2：全命令行
```bash
# 一键将本机配置为公用共享服务器（单向只读广播，绝不同步任何人的个人配置与密钥）
labremote shared server on "实验室共享口令至少10位" \
  --group "实验室公用机" \
  --name "bit-MS-7F04" \
  --user "bit"

# 查看公用服务器在线状态与共享网 IP
labremote shared list

# 如需关闭公用服务器模式
labremote shared server off
```

> **强烈推荐搭配个人 Docker 容器使用**：在公用 GPU 服务器上为每位同学分配独立容器、独立 SSH 端口（如 `2222`/`2223`/`2224`）和独立宿主机目录（如 `/home/bit/swk_workspace`），同学接入时直接把端口填成自己的容器端口，环境与代码彻底互不干扰。

---

## 四、主控端配置教程（Mac / Windows / Linux 笔记本）

### 1. 初始化自己的个人控制端（接入你的个人设备）

#### 方式 1：图形界面
1. 打开 LabRemote → **「本机与分组」**。
2. 身份选 **「仅控制端（只用来连其他电脑）」**。
3. 输入你在个人被控机上设置的 **个人口令** 点击加入（如果是首台电脑则先「一键配置」再设置个人口令）。
4. 几秒后，侧边栏 **「我的设备」** 中会自动出现你所有的个人电脑，且自动完成免密 SSH 密钥同步。

#### 方式 2：全命令行
```bash
# 已有个人被控机时：凭个人口令一键把本机配好为控制端并自动同步所有个人主机
labremote join "你的至少10位个人强口令" --client

# 查验本机状态、所有主机在线情况与实时延迟
labremote status
```

### 2. 接入实验室公用机（与个人设备完全隔离）

#### 方式 1：图形界面
1. 打开 **「本机与分组」** → 找到 **「共享分组与实验室公用机」** 卡片 → 保持在 **「我是成员」** 标签。
2. 输入共享组名（如 `实验室公用机`）与管理员给的 **实验室共享口令**，点 **「加入共享组并扫描公用机」**。
3. 列表出现公用机卡片（显示校园网 IP、共享网 IP 与 Sunshine 空闲/占用状态）后，点 **「接入到我的列表」**：
   - **接入宿主机**：端口保持 `22`，填写你的登录用户名；如果服务器里还没有你的公钥，填一次「一次性登录密码」会自动写入你的**专属公钥**（密码绝不保存）。
   - **接入公用机上你的专属 Docker 容器**：再次点「再接一个端口 / 容器」，把名称改为如 `swk-cu128`、端口改为 `2222` 即可！
4. 完成后，侧边栏自动分为 **「我的设备」**（仅自己可见）与 **「实验室公用机」**（共享分组）。

#### 方式 2：全命令行
```bash
# 1. 加入共享组（自动配置 Clash TUN 共存 + 启动独立共享 EasyTier 网络并扫描）
labremote shared join "实验室共享口令至少10位" --name "实验室公用机"

# 2. 查看在线公用机名片（含共享网 IP、校园网 IP、桌面是否占用）
labremote shared scan

# 3. 接入公用宿主机（自动使用或为你生成独立 SSH 密钥，并一次性部署公钥）
labremote shared adopt bit-MS-7F04 --user bit --port 22 --password "一次性登录密码"

# 4. 可选：再接入该公用机上你自己的 Docker 容器端口（例如 2222）
labremote shared adopt bit-MS-7F04 --name swk-cu128 --user bit --port 2222
```

---

## 五、日常使用与运维指南

### 1. SSH 终端与 Antigravity / VS Code 集成
- **GUI**：点击主机顶部的 **「SSH 终端」**（默认带 tmux 持久会话，断网/合盖不丢训练任务）或 **「VS Code」**。
- **CLI**：
  ```bash
  labremote ssh bit-MS-7F04              # 经当前最优线路交互式登录
  labremote ssh bit-MS-7F04 nvidia-smi   # 远程执行单条命令
  labremote ssh-config                   # 同步全部主机别名到 ~/.ssh/config（Antigravity / VS Code Remote-SSH 直连）
  ```

### 2. Moonlight 远程桌面（免手输自动配对 + 防抢屏）
- **GUI**：点顶部 **「远程桌面」**；如未装 Moonlight 会一键下载安装；如未配对会自动提交 PIN 完成 Sunshine 配对。
  - 若主机标题旁出现橙色 **「桌面正被占用」** 标签，说明此刻已有同学在串流桌面，点击连接会弹出二次确认防误顶下线。
- **CLI**：
  ```bash
  labremote pair bit-MS-7F04             # 单独执行自动配对
  labremote desktop bit-MS-7F04          # 经当前最优线路启动 Moonlight 远程桌面
  labremote sunshine apps bit-MS-7F04    # 查看远端 Sunshine 应用列表
  labremote sunshine restart bit-MS-7F04 # 重启远端 Sunshine
  ```

### 3. 切网与 EasyTier 中继热优化
- 校园网 ↔ 手机热点 ↔ 家里 Wi-Fi 切换时，LabRemote 会自动感知网卡变化并在几秒内刷新中继连接。
- 若遇到某时段公共中继拥堵导致延迟飙升，无需重启服务也无需管理员密码，一键热切最优中继：
  ```bash
  labremote relay                        # 查看当前中继延迟、丢包与对端连接模式（p2p/中继）
  labremote relay optimize --cycle       # 自动探测并热切换到低延迟 0 丢包国内中继
  labremote probe                        # 立即重测全部主机线路并切至最低延迟路线
  ```

---

## 六、全命令行（CLI）完整速查手册

LabRemote 的每一项界面设置和操作均有对应的 `labremote` 命令：

| 分类 | 命令示例 | 说明 |
| :--- | :--- | :--- |
| **状态与诊断** | `labremote status` / `labremote doctor` / `labremote version` | 查看本机跨网状态、全部主机在线与延迟、自检环境 |
| **一键配置与个人组** | `labremote setup --host\|--client [--no-sunshine]` | 一键全自动配置本机（Clash TUN + EasyTier + SSH + Sunshine） |
| | `labremote passphrase set <口令> [--host\|--client]` | 启用或更换个人设备组口令 |
| | `labremote join <口令> [--host\|--client] [--name 名称]` | 新电脑凭个人口令免邀请码一键加入 |
| **共享组与公用机** | `labremote shared server on <口令> --group <名> --name <显示名> --user <用户>` | 将本机设为实验室公用共享服务器 |
| | `labremote shared server off` | 关闭公用共享服务器模式 |
| | `labremote shared join <口令> [--name 组名]` | 成员加入共享组（独立网段，不暴露个人设备） |
| | `labremote shared list` / `labremote shared scan` | 查看已加共享组 / 扫描在线公用机只读名片 |
| | `labremote shared adopt <公用机> --user <用户> [--port 22] [--name 名] [--password 密码]` | 一键接入公用机或容器端口，支持自动部署公钥 |
| | `labremote shared leave <组ID> [--remove-hosts]` | 退出共享组（可选同步清理其主机） |
| **主机完整管理** | `labremote hosts` / `labremote host show <主机>` | 列出全部主机 / 查看主机详情与线路 |
| | `labremote host add --name <名> --host <IP> --user <用户> [--port 22] [--group <组ID>] [--shared]` | 命令行添加任意主机 |
| | `labremote host edit <主机> [--port 2222] [--fps 60] [--bitrate 20000] [--tmux on\|off] [--group <ID\|none>]` | 修改主机任意参数（网络/认证/串流/分组/备注） |
| | `labremote host rm <主机>` / `reset-key <主机>` / `wake <主机>` | 删除主机 / 清除旧指纹 / Wake-on-LAN 唤醒 |
| **SSH 密钥管理** | `labremote key list` / `key gen <名>` / `key import <路径>` | 列出、生成 ed25519 或导入已有私钥 |
| | `labremote key deploy <主机> [密钥] --password <密码>` / `key rm <密钥>` | 一键部署公钥到服务器 / 删除密钥 |
| **多线路与中继** | `labremote route list\|add\|rm\|learn <主机> ...` | 查看、增删备用线路或从服务器自动学习新地址 |
| | `labremote probe [主机]` / `labremote relay [optimize --cycle]` | 立即重测选路 / 热切换优质中继 |
| **端口转发** | `labremote forward list\|add\|rm\|start\|stop <主机> ...` | 全命令行增删与启停本地↔远端端口转发 |
| **本机与邀请码** | `labremote device share\|unshare\|authorize-key\|enable-ssh` | 细粒度控制本机被控、公钥授权与 SSH 开关 |
| | `labremote device invite` / `device join-invite <邀请码> <配对码>` | 生成或使用传统邀请码加入个人组 |
| **全部本机设置** | `labremote settings show` | 查看外观、字号、SSH 前缀、自动同步、悬浮球、引导节点 |
| | `labremote settings set <appearance\|terminalFontSize\|sshAliasPrefix\|autoSync\|streamBall\|moonlightPath> <值>` | 修改任意本机偏好设置 |
| | `labremote settings mesh-peers <tcp://IP:11010 ... \| reset>` | 自定义 EasyTier 引导节点或恢复内置节点 |
| **同步与备份** | `labremote sync [now\|status\|setup <目录> <密码>\|disable]` | 立即直连同步、查看状态或配置网盘加密同步目录 |
| | `labremote sync export <密码> [--out 文件]` / `sync import <源> <密码>` | 导出/导入加密配置备份 |
| **网络与桌面工具** | `labremote tun fix` / `labremote tailscale up\|proxy` | 一键修复 Clash TUN 共存 / 启动或给 Tailscale 配代理 |
| | `labremote sunshine install\|setup\|restart\|apps` | 安装初始化本机 Sunshine / 管理远端 Sunshine |
| | `labremote snippet list\|add\|rm` / `labremote ssh-config` | 管理全局快捷命令 / 刷新 `~/.ssh/config` |

---

## 七、常见问题排查（FAQ）

1. **换手机热点后延迟飙升或暂时连不上？**
   运行 `labremote relay optimize --cycle` 热切到低延迟 0 丢包国内中继，再用 `labremote probe` 刷新线路即可，无需重启服务。
2. **电脑开了 Clash Verge TUN 模式，SSH 进内网或 `apt` 下载失败？**
   运行 `labremote tun fix`（自动备份原配置，保留自定义置顶规则并排除私网与中继段、过滤 fake-ip），生效后即可长期保持 TUN 开启且随意切换代理节点。
3. **新装 Sunshine 打开网页设置用户名密码后一直停在欢迎页？**
   在被控机执行 `labremote sunshine setup`（可跟自定义用户名和密码），自动停止旧进程、修复目录权限、写入凭据并拉起服务。
4. **公用机提示「桌面正被占用」还能用 SSH 或 Docker 吗？**
   **完全可以！**「桌面正被占用」仅表示有人正在串流物理图形桌面（Moonlight）；SSH 终端、tmux、文件传输、端口转发、Docker 容器、VS Code / Antigravity Remote-SSH 均支持多人并发使用，互不干扰。
5. **Ubuntu 无线网卡延迟忽高忽低（30ms ↔ 180ms 抖动）？**
   多为 Linux Wi-Fi 节能模式（Power Save）所致，可在被控 Ubuntu 上关闭节能模式（`sudo iw dev <无线网卡名> set power_save off` 并在 NetworkManager 持久化 `wifi.powersave = 2`），延迟可稳定在 3~15 ms。
