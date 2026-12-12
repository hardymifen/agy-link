# 云服务器 Docker + HTTPS 反向代理部署指南（免翻墙直连）

适用于在阿里云、腾讯云或任意 Linux VPS 上通过 Docker Compose 一键部署 **Relay + PWA**，配合已备案域名实现中国大陆手机端无感直连。

---

## 1. 一键启动 Relay 容器

在服务器上拉取仓库并启动：

```bash
git clone https://github.com/hardymifen/agy-link.git
cd agy-link
docker compose up -d --build
```

默认仅监听宿主机本地回环 `127.0.0.1:8796`，再由宿主机反代（Caddy / Nginx / 1Panel）提供 HTTPS 与 WebSocket 转发。

> 如果希望挂载在现有域名的子路径（例如 `https://agy.example.com/agy/`），请在 `docker-compose.yml` 中取消 `BASE_PATH=/agy` 注释后重建容器。

---

## 2. 配置 HTTPS 与 WebSocket 反向代理

### 方案 A：Caddy（自动申请并续期 SSL 证书）

- 根路径 `/`：
  ```caddyfile
  agy.example.com {
    reverse_proxy 127.0.0.1:8796
  }
  ```
- 子路径 `/agy`（此时容器需设置 `BASE_PATH=/agy`）：
  ```caddyfile
  agy.example.com {
    handle /agy* {
      reverse_proxy 127.0.0.1:8796
    }
  }
  ```

### 方案 B：Nginx

务必开启 `Upgrade` 与 `Connection` 头以透传 WebSocket 长连接，并适当调大读超时：

```nginx
server {
  listen 443 ssl http2;
  server_name agy.example.com;

  location /agy/ {
    proxy_pass http://127.0.0.1:8796/agy/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
  }
}
```

---

## 3. 连接被控电脑（Daemon）

Relay 上线后（`curl -fsS https://agy.example.com/api/health` 返回 `"ok": true`）：

- **macOS 电脑**：
  ```bash
  git clone https://github.com/hardymifen/agy-link.git
  cd agy-link && pnpm install && pnpm build
  AGY_LINK_RELAY_URL="wss://agy.example.com/ws" ./scripts/install-macos-daemon.sh
  launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.agylink.daemon.plist"
  node apps/daemon/dist/index.js pair
  ```
- **Windows 电脑**（PowerShell）：
  ```powershell
  git clone https://github.com/hardymifen/agy-link.git
  cd agy-link
  pnpm install
  pnpm build
  .\scripts\install-windows-daemon.ps1 -RelayUrl "wss://agy.example.com/ws"
  Start-ScheduledTask -TaskName "AgyLinkDaemon"
  node apps\daemon\dist\index.js pair
  ```

---

## 4. 后续版本更新

1. **云端 Relay + PWA**：
   ```bash
   git pull origin main
   docker compose up -d --build
   ```
   手机端 PWA 在下次联网打开或切换前台时会自动检测新版并弹出更新提醒条。
2. **电脑端 Daemon**：
   `git pull origin main && pnpm install && pnpm build`，随后重启计划任务或 LaunchAgent。
