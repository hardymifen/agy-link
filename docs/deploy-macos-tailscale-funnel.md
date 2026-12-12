# macOS 常驻服务（LaunchAgents）+ Tailscale Funnel 部署指南

适用于将一台长期开机的 macOS 机器（如 Mac mini）同时作为 **中继服务 + 静态 PWA 托管节点** 与 **桌面端被控节点**，并通过 Tailscale Funnel 暴露公网 HTTPS 入口（无需自购域名与备案）。

---

## 1. 环境准备

1. 已构建仓库：
   ```bash
   pnpm install && pnpm build
   ```
2. 已安装并登录 Tailscale（且在 Tailscale 控制台开启当前 tailnet 的 Funnel 权限）。

---

## 2. 安装 LaunchAgents（Relay + Daemon）

> **macOS TCC 注意事项**：请勿把启动脚本或代码仓库放在 `~/Desktop`、`~/Documents` 或 `~/Downloads`，否则 `launchd` 后台执行可能报 `Operation not permitted`。推荐放在 `~/Projects/agy-link`，运行脚本与日志由安装脚本自动放入 `~/Library/Application Support/agy-link/`。

### 2.1 部署 Relay（含 PWA 静态托管）

```bash
# 如需挂载在根路径 /，BASE_PATH 留空；如需与其他服务共用端口，可设为 BASE_PATH=/agy
HOST=127.0.0.1 PORT=8796 BASE_PATH=/agy ./scripts/install-macos-relay.sh
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.agylink.relay.plist"
```

### 2.2 部署本机 Daemon

```bash
# 连本机刚启动的 Relay（注意与上一步 BASE_PATH 保持一致）
AGY_LINK_RELAY_URL="ws://127.0.0.1:8796/agy/ws" \
  AGY_LINK_DEVICE_NAME="Mac mini" \
  ./scripts/install-macos-daemon.sh

launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.agylink.daemon.plist"
```

验证本地服务健康状态：

```bash
curl -fsS http://127.0.0.1:8796/agy/api/health
```

---

## 3. 开启 Tailscale Funnel 公网入口

- **根路径挂载**（`BASE_PATH=""`）：
  ```bash
  tailscale funnel --bg --yes --https=443 http://127.0.0.1:8796
  ```
- **子路径挂载**（`BASE_PATH=/agy`，适合与现有 Web 服务共享同一 HTTPS 端口）：
  ```bash
  tailscale funnel --bg --yes --https=443 --set-path=/agy http://127.0.0.1:8796
  ```

完成后，手机浏览器访问：
- `https://your-machine.your-tailnet.ts.net/agy/`

添加到 iOS / Android 主屏幕即可使用。如需接入另一台 Windows 电脑，参考 Windows 安装脚本并将 `RelayUrl` 指向 `wss://your-machine.your-tailnet.ts.net/agy/ws`。

---

## 4. 稳定性与常见坑排查

1. **公网握手偶尔 EOF / 超时**：
   若本地网络到 Tailscale DERP 中继节点存在 IPv6 丢包，建议在当前物理网卡关闭 IPv6：
   ```bash
   networksetup -setv6off "Ethernet"
   networksetup -setv6off "Wi-Fi"
   ```
   若同时接入有线网与 Wi-Fi 容易触发切换抖动，托管机建议仅保留有线网口。
2. **macOS「在后台允许」分组拦截**：
   系统设置「登录项与扩展 → 在后台允许」中，切勿关闭 `bash` / `sh` / `node` 的后台权限，否则重启登录后 LaunchAgents 不会自动拉起。
3. **Funnel 守护自愈（Watchdog）**：
   Tailscale 更新或休眠唤醒后极少数情况会重置 Funnel 规则，可基于 `scripts/funnel-watchdog.example.sh` 配置定时自检重建（若同一台机器还有其它 Funnel 端口，注意在单一 Watchdog 脚本里统一维护全部路径，避免 `funnel reset` 覆盖彼此）。

---

## 5. 更新迭代与回滚

### 拉取更新并重启生效

```bash
git pull origin main
pnpm install && pnpm build
launchctl kickstart -k "gui/$(id -u)/com.agylink.relay"
launchctl kickstart -k "gui/$(id -u)/com.agylink.daemon"
```

### 卸载回滚

```bash
launchctl bootout "gui/$(id -u)/com.agylink.daemon" 2>/dev/null || true
launchctl bootout "gui/$(id -u)/com.agylink.relay" 2>/dev/null || true
tailscale funnel --set-path=/agy off
```
