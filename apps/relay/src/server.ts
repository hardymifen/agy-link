import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer } from "ws";
import { loadRelayConfig, type RelayConfig } from "./config.js";
import { PairingRegistry } from "./pairing.js";
import { RelayHub } from "./hub.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2"
};

export interface RelayServerHandle {
  server: http.Server;
  wss: WebSocketServer;
  hub: RelayHub;
  pairing: PairingRegistry;
  config: RelayConfig;
  close: () => Promise<void>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(json);
}

function renderManifest(basePath: string): string {
  const prefix = basePath ? `${basePath}/` : "/";
  return JSON.stringify(
    {
      id: prefix,
      name: "AgyLink — Antigravity 多端控制台",
      short_name: "AgyLink",
      description: "端到端加密的 Antigravity 手机遥控与桌面接力 PWA",
      start_url: prefix,
      scope: prefix,
      display: "standalone",
      background_color: "#ffffff",
      theme_color: "#ffffff",
      lang: "zh-CN",
      icons: [
        {
          src: `${prefix}icons/icon-192.png?v=2`,
          sizes: "192x192",
          type: "image/png",
          purpose: "any"
        },
        {
          src: `${prefix}icons/icon-512.png?v=2`,
          sizes: "512x512",
          type: "image/png",
          purpose: "any"
        },
        {
          src: `${prefix}icons/icon-512.png?v=2`,
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable"
        },
        {
          src: `${prefix}icons/icon.svg?v=2`,
          sizes: "any",
          type: "image/svg+xml"
        }
      ]
    },
    null,
    2
  );
}

export function createRelayServer(overrides: Partial<RelayConfig> = {}): RelayServerHandle {
  const config = loadRelayConfig(overrides);
  const pairing = new PairingRegistry(config.pairTtlMs);
  const hub = new RelayHub(pairing);
  hub.startHeartbeat();

  const base = config.basePath; // "" or "/agy"

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://localhost");
    let pathname = reqUrl.pathname;

    // Support both unstripped (/agy/...) and prefix-stripped (/...) reverse proxies (e.g. Tailscale Funnel)
    if (base) {
      if (pathname === base) {
        res.writeHead(302, { Location: `${base}/` + reqUrl.search });
        res.end();
        return;
      }
      if (pathname.startsWith(base + "/")) {
        pathname = pathname.slice(base.length);
      }
    }

    // Health check
    if (req.method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        service: "agy-link-relay",
        version: "0.1.0",
        basePath: base || "/",
        onlineDaemons: hub.getOnlineDaemonCount()
      });
      return;
    }

    // Pairing code lookup (returns public metadata + ECDH public JWK only)
    if (req.method === "GET" && pathname.startsWith("/api/pair/")) {
      const code = decodeURIComponent(pathname.slice("/api/pair/".length));
      const entry = pairing.peek(code);
      if (!entry) {
        sendJson(res, 404, { ok: false, error: "配对码无效或已过期" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        deviceId: entry.deviceId,
        deviceName: entry.deviceName,
        platform: entry.platform,
        publicJwk: entry.publicJwk,
        expiresAt: entry.expiresAt
      });
      return;
    }

    // Dynamic PWA manifest honoring BASE_PATH
    if (req.method === "GET" && pathname === "/manifest.webmanifest") {
      res.writeHead(200, {
        "Content-Type": "application/manifest+json; charset=utf-8",
        "Cache-Control": "no-cache"
      });
      res.end(renderManifest(base));
      return;
    }

    // Serve static PWA dist files
    const distRoot = path.resolve(config.pwaDistDir);
    if (!fs.existsSync(distRoot)) {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("AgyLink Relay running. Build apps/pwa to serve the PWA frontend.");
      return;
    }

    const cleanPath = pathname === "/" ? "/index.html" : pathname;
    const candidate = path.resolve(distRoot, "." + cleanPath);
    const insideDist =
      candidate === distRoot || candidate.startsWith(distRoot + path.sep);

    const serveHtml = (htmlPath: string) => {
      let html = fs.readFileSync(htmlPath, "utf8");
      if (base) {
        html = html
          .replaceAll('href="./', `href="${base}/`)
          .replaceAll('src="./', `src="${base}/`);
      }
      const trailingGuard = base
        ? `if(location.pathname===${JSON.stringify(base)}){location.replace(${JSON.stringify(base + "/")}+location.search+location.hash);}`
        : "";
      const baseScript = `<script>window.__AGY_LINK_BASE__=${JSON.stringify(base)};${trailingGuard}</script>`;
      if (html.includes("</head>")) {
        html = html.replace("</head>", `${baseScript}</head>`);
      } else {
        html = baseScript + html;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        Pragma: "no-cache",
        "X-Content-Type-Options": "nosniff"
      });
      res.end(html);
    };

    if (insideDist && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const ext = path.extname(candidate).toLowerCase();
      if (ext === ".html") {
        serveHtml(candidate);
        return;
      }
      const mime = MIME_TYPES[ext] ?? "application/octet-stream";
      const isNoStoreShell =
        cleanPath === "/sw.js" || cleanPath === "/version.json";
      const cache = isNoStoreShell
        ? "no-store, no-cache, must-revalidate"
        : cleanPath.startsWith("/assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache";
      const headers: Record<string, string> = {
        "Content-Type": mime,
        "Cache-Control": cache,
        "X-Content-Type-Options": "nosniff"
      };
      if (isNoStoreShell) {
        headers.Pragma = "no-cache";
      }
      res.writeHead(200, headers);
      fs.createReadStream(candidate).pipe(res);
      return;
    }

    // SPA fallback (only for non-asset, non-API routes)
    const indexHtml = path.join(distRoot, "index.html");
    if (!pathname.startsWith("/api/") && fs.existsSync(indexHtml)) {
      serveHtml(indexHtml);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.maxPayloadBytes
  });

  const expectedWsPath = `${base}/ws`;
  server.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url ?? "/", "http://localhost");
    if (reqUrl.pathname !== expectedWsPath && reqUrl.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      hub.attachSocket(ws);
    });
  });

  const close = async () => {
    hub.stop();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return { server, wss, hub, pairing, config, close };
}
