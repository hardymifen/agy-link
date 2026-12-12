# AgyLink — Antigravity 多端控制 PWA（E2EE · 免翻墙直连）

参考 [Cindy (`makecindy/cindy`)](https://github.com/makecindy/cindy) 的 **Desktop-as-Truth-Source + Dumb Relay** 架构，为 **Google Antigravity (`agy`)** 打造的开源多端控制 PWA。

手机端浏览器（iOS Safari / Android Chrome / 微信内置浏览器）打开即可添加到主屏幕，**中国大陆无需翻墙**，通过自建中继或 Tailscale Funnel 即可端到端加密遥控家里/办公室的 **Windows / macOS** 电脑。

---

## 核心特性

1. **端到端加密哑中继（E2EE Dumb Relay）**
   - 手机与电脑各自在本地生成 `ECDH P-256` 身份密钥，配对时通过 `HKDF-SHA256` 派生独立 `AES-256-GCM` 会话密钥，并生成 8 位可核对安全指纹。
   - 中继服务器（`apps/relay`）仅在内存中路由密文封包，**不解密、不落盘聊天内容与代码**，无账号数据库负担。
2. **中国大陆免翻墙与弱网无感自愈**
   - 前端 100% 静态资源本地打包，**零 Google Fonts、零海外 CDN、零 Google FCM**；自带本地 Service Worker 更新弹窗提示。
   - 短时网络闪断与切后台恢复时静默快重连与未送达指令重发，零「连接中/离线」闪烁；消息推送由电脑端 Daemon 直接请求 **飞书 / 企业微信 / Bark / 通用 Webhook**。
   - 连接确实断开时，对话页顶部常驻一条状态栏并提供「立即重试」；重连后通过增量事件与游标自动追赶同步。
   - **可选的系统通知（Web Push）**：在「设置 → 系统通知（这台手机）」打开后，任务完成、等待审批、执行报错时由电脑直接通知这台手机，无需机器人；正在看 App 时不重复提醒。iPhone 需 iOS 16.4+ 并从主屏幕图标打开，走苹果的推送服务，大陆网络可用；安卓 Chrome 走 Google 的推送服务，手机和电脑都需要能访问 Google，否则请继续使用机器人推送。
3. **Antigravity 混合控制与双边实时同步**
   - 主控通道结合官方 `agy acp --stdio`、桌面 Sidecar 与本机 `codex` CLI：支持按项目分组与多对话折叠、对话全文检索（`conversations_fts` 命中摘要）、新建/接力/删除/未读标记、流式思考与工具时间线、按模型真实能力动态约束思考深度与执行模式、实时用量配额看板与中途打断。
   - **长历史零跳变分页**：默认首屏加载最近 **35 轮**完整对话并智能压缩早期冗余步骤；上滑顶部自动续载更早 **25 轮**并原位锚定滚动位置，消除全页下拉刷新误触。
   - **增量低延迟同步**：Daemon 采用尾部增量读取 + 轻量指纹校验与 650ms 桌面运行态感知，多会话零串台隔离，发送后 0ms 回复占位衔接。
4. **交互式 AI 协同与移动端全套工具**
   - 原生支持交互式 `/grill-me` 单选/多选卡片作答、方案与产物卡片一键「批准执行 (Proceed)」及批注修改意见、半屏键盘自适应斜杠指令面板（含项目级与软链接技能发现）、只读 `/btw` 并行旁路快问、桌面阻塞问答手机无感接力、等待队列原位编辑与手动推入。
   - **待审批操作不会漏掉**：任何会话的审批请求都会保留，正在看别的会话时卡片照样出现并标明来源，会话列表有「等你批准」标记；手机重连或重开 App 后会向电脑取回仍在等待的请求，别的手机处理过或已超时的会自动消失。
   - **运行中子智能体（Subagents）与后台任务显眼感知**：顶部实时状态看板与 1 键直达角色胶囊、正文外置动态卡片、会话列表脉冲徽章、底部抽屉实时活动与日志尾部自动追踪。
   - 多电脑切换（Mac + Windows）、全仓库递归 `@` 文件搜索引用、工作区文件与未跟踪新文件 Diff 审阅（内建 `.env*`/私钥等敏感路径防泄露拦截）、图片/剪贴板粘贴与代码文本文件附件、中文语音转写、桌面端按需截屏。

---

## 目录结构

```text
agy-link/
├── packages/protocol/   # 共享协议契约 + WebCrypto E2EE 加解密
├── apps/relay/          # 超轻量哑中继 + PWA 静态托管（支持 BASE_PATH 子路径挂载）
├── apps/daemon/         # 跨平台电脑端守护进程（macOS / Windows / Linux）
├── apps/pwa/            # React + Vite + Tailwind iOS 风格 PWA
├── scripts/             # macOS LaunchAgent / Windows 计划任务 / Funnel 守护脚本模板
├── docs/                # Docker VPS 与 macOS Tailscale Funnel 部署指南
├── Dockerfile
└── docker-compose.yml
```

---

## 快速上手（本地开发 / 自用）

### 1. 安装依赖与构建

```bash
pnpm install
pnpm build
```

### 2. 启动中继 + PWA 服务

```bash
# 默认监听 http://127.0.0.1:8796/
pnpm relay

# 如需挂载在反向代理子路径（例如 /agy）：
BASE_PATH=/agy PORT=8796 pnpm relay
```

### 3. 在被控电脑上启动 Daemon 并配对手机

```bash
# 启动并自动打印 6 位配对码与二维码
node apps/daemon/dist/index.js start --pair

# 如果 Daemon 已在运行，随时生成新配对码：
node apps/daemon/dist/index.js pair

# 检查依赖环境与 Relay 连通性：
node apps/daemon/dist/index.js doctor
```

如果 Daemon 连接远程中继，设置环境变量或在 `~/.agy-link/config.json` 修改 `relayUrl`：

```bash
AGY_LINK_RELAY_URL="wss://your-domain.example/agy/ws" node apps/daemon/dist/index.js start --pair
```

---

## 生产部署方案（含开机自启脚本）

- **方案 A：云服务器 Docker Compose + HTTPS 反代（推荐给国内云主机）**
  详见 [`docs/deploy-docker-vps.md`](docs/deploy-docker-vps.md)，含 `Dockerfile`、`docker-compose.yml`、Caddy / Nginx WebSocket 反代示例及双端 Daemon 启动方式。
- **方案 B：macOS 常驻节点 + Tailscale Funnel 免公网 IP 暴露**
  详见 [`docs/deploy-macos-tailscale-funnel.md`](docs/deploy-macos-tailscale-funnel.md)，配套可复用安装模板：
  - [`scripts/install-macos-relay.sh`](scripts/install-macos-relay.sh)（macOS Relay LaunchAgent）
  - [`scripts/install-macos-daemon.sh`](scripts/install-macos-daemon.sh)（macOS Daemon LaunchAgent）
  - [`scripts/funnel-watchdog.example.sh`](scripts/funnel-watchdog.example.sh)（Funnel 健康巡检守护模板）
- **方案 C：Windows 电脑开机自启被控节点**
  使用 [`scripts/install-windows-daemon.ps1`](scripts/install-windows-daemon.ps1) 注册计划任务。

---

## 安全注意事项

- **配对**：推荐扫描终端里的二维码。二维码里带一次性密钥和电脑公钥指纹（放在链接 `#` 之后，不会发给中继），手机据此校验电脑身份，电脑据此校验手机，中继无法冒充任何一方。只手输 6 位配对码时，手机和电脑终端会显示同一组**安全码**，必须在终端核对并输入 `y` 才会完成配对。配对只在 `agy-link pair` / `start --pair` 打开的窗口期内有效。
- **会话加密**：每次连接用临时密钥协商独立的会话密钥（前向保密），每条消息带方向和序号，重放或回放旧消息会被拒绝。
- **升级须知（不兼容旧版本）**：中继、电脑端 Daemon、手机 PWA 需要一起升级到本版本；已配对的设备无需重新配对。
- **审批列表、取消配对提示、系统通知**需要电脑端 Daemon 也升级；连接旧版 Daemon 时手机端自动退回原有行为，不会报错。
- **在电脑上移除一台手机**后，那台手机会收到一条只有这台电脑能生成的通知（用配对密钥加密，并绑定手机当次连接，中继无法伪造或重放），界面显示「已取消配对」并提供重新配对，而不是一直显示离线。电脑端只为此保留被移除手机的公钥，最多 32 条、90 天。
- **系统通知的内容对推送服务不可见**：通知正文在电脑端按 RFC 8291 加密给手机浏览器，苹果 / Google / Mozilla 的推送服务只经手密文和送达时间。电脑端只向这几家推送服务的域名发请求，签名密钥和订阅保存在 `~/.agy-link/web-push.json`。
- **消息压缩按能力协商**：手机和电脑在握手时各自声明能否解压，只对声明了的一方发送压缩消息。因此新旧版本、以及不支持解压的旧浏览器（如 iOS 16.4 之前的 Safari）可以互通，只是不压缩。
- **工作区默认更严**：新安装默认只开放启动 Daemon 时所在的目录，命令执行默认需要确认（`defaultExecPolicy: "ask"`）。需要更多目录请在 `~/.agy-link/config.json` 的 `workspaceRoots` 里添加。
- **中继限流**：配对码查询、连接数、消息频率都有上限；放在反向代理后面时请设置 `TRUST_PROXY=1`，否则所有用户会被当成同一个 IP。跨域名访问需把页面来源加入 `ALLOWED_ORIGINS`。

- 工作区读取强制限制在 `~/.agy-link/config.json` 的 `workspaceRoots` 白名单内，并自动屏蔽 `.env*`、`.ssh`、`.git-credentials`、`*.pem`、`*.key` 等敏感文件。
- 手机端支持在「设备」设置中开启本地 4~6 位 PIN 锁或面容 ID 锁屏，避免借出手机时误操作电脑。开启面容 ID 需要先设置 PIN，PIN 会保留为备用：面容 ID 的通行密钥被删除或无法使用时，可在锁屏上改用 PIN 解锁。
- 锁屏不只在冷启动时出现：App 切到后台超过 5 分钟，回来时会再次上锁。PIN 连续输错 5 次后需等待 1 分钟，之后每多错一次等待更久（5 分钟、15 分钟、1 小时），次数在重启 App 后仍然累计；解锁成功后清零。PIN 锁是防借用的界面锁，校验在手机本地完成，不等同于对本地数据加密。
- 桌面截屏与上传图片仅通过 E2EE 密文直传，中继节点不存储任何图片或对话记录。
