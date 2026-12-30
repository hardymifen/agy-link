import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";
import { loadRelayConfig, type RelayConfig } from "./config.js";
import { PairingRegistry } from "./pairing.js";
import { RelayHub } from "./hub.js";
import { RateLimiter } from "./rate-limit.js";

const gzipAsync = promisify(zlib.gzip);
const GZIP_HTTP_MIN_BYTES = 1024;
const COMPRESSIBLE_EXTS = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".svg",
  ".webmanifest"
]);

export function acceptsGzipHeader(rawHeader: string | string[] | undefined): boolean {
  const raw = Array.isArray(rawHeader) ? rawHeader.join(",") : String(rawHeader ?? "");
  if (!raw.trim()) return false;
  let gzipQ: number | null = null;
  let wildcardQ: number | null = null;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(";").map((s) => s.trim());
    const coding = (segments[0] ?? "").toLowerCase();
    if (!coding) continue;
    let q = 1;
    for (let i = 1; i < segments.length; i++) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(segments[i] ?? "");
      if (m) {
        const parsed = Number(m[1]);
        q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
      }
    }
    if (coding === "gzip" || coding === "x-gzip") {
      gzipQ = q;
    } else if (coding === "*") {
      wildcardQ = q;
    }
  }
  if (gzipQ !== null) return gzipQ > 0;
  if (wildcardQ !== null) return wildcardQ > 0;
  return false;
}

function acceptsGzip(req: http.IncomingMessage): boolean {
  return acceptsGzipHeader(req.headers["accept-encoding"]);
}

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

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "frame-ancestors 'none'"
};

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function isDirectLocalPeer(req: http.IncomingMessage): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  const hasForwarded =
    Boolean(req.headers["x-forwarded-for"]) ||
    Boolean(req.headers["x-forwarded-host"]) ||
    Boolean(req.headers["x-forwarded-proto"]) ||
    Boolean(req.headers["x-real-ip"]);
  return !hasForwarded;
}

function clientIp(req: http.IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const fwd = req.headers["x-forwarded-for"];
    const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
    if (first) return first.slice(0, 64);
    const realIp = req.headers["x-real-ip"];
    const single = (Array.isArray(realIp) ? realIp[0] : realIp)?.trim();
    if (single) return single.slice(0, 64);
  }
  return req.socket.remoteAddress ?? "unknown";
}

async function statFile(p: string): Promise<fs.Stats | null> {
  try {
    const st = await fs.promises.stat(p);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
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
  const pairLookupLimiter = new RateLimiter(config.pairLookupsPerMinute, 60_000);

  const base = config.basePath; // "" or "/agy"
  const distRoot = path.resolve(config.pwaDistDir);
  const gzipAssetCache = new Map<string, { mtimeMs: number; size: number; gz: Buffer }>();

  const server = http.createServer((req, res) => {
    // Nothing a client sends may take the process down.
    handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 400, { ok: false, error: "Bad request" });
      } else {
        res.destroy();
      }
    });
  });
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" });
      res.end();
      return;
    }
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
        basePath: base || "/"
      });
      return;
    }

    // Pairing code lookup. Rate limited per IP so the 6-digit space cannot be swept.
    if (req.method === "GET" && pathname.startsWith("/api/pair/")) {
      if (!pairLookupLimiter.take(clientIp(req, config.trustProxy))) {
        res.setHeader("Retry-After", "60");
        sendJson(res, 429, { ok: false, error: "尝试次数过多，请稍后再试" });
        return;
      }
      const code = decodeURIComponent(pathname.slice("/api/pair/".length));
      if (!/^[0-9A-Za-z]{4,16}$/.test(code)) {
        sendJson(res, 404, { ok: false, error: "配对码无效或已过期" });
        return;
      }
      const entry = pairing.peek(code);
      if (!entry) {
        sendJson(res, 404, { ok: false, error: "配对码无效或已过期" });
        return;
      }
      // The public key lets the phone bind its pairing proof to this computer before it
      // claims the code. The device id stays private until the claim succeeds.
      sendJson(res, 200, {
        ok: true,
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
    if (!fs.existsSync(distRoot)) {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("AgyLink Relay running. Build apps/pwa to serve the PWA frontend.");
      return;
    }

    const cleanPath = pathname === "/" ? "/index.html" : pathname;
    const candidate = path.resolve(distRoot, "." + cleanPath);
    const insideDist =
      candidate === distRoot || candidate.startsWith(distRoot + path.sep);

    const serveHtml = async (htmlPath: string) => {
      let html = await fs.promises.readFile(htmlPath, "utf8");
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
      const rawBuf = Buffer.from(html, "utf8");
      const canGzip = acceptsGzip(req) && rawBuf.length >= GZIP_HTTP_MIN_BYTES;
      const body = canGzip ? await gzipAsync(rawBuf, { level: 6 }) : rawBuf;
      const headers: Record<string, string> = {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": String(body.length),
        "Cache-Control": "no-store, no-cache, must-revalidate",
        Pragma: "no-cache",
        Vary: "Accept-Encoding",
        ...SECURITY_HEADERS
      };
      if (canGzip) {
        headers["Content-Encoding"] = "gzip";
      }
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : body);
    };

    const fileStat = insideDist ? await statFile(candidate) : null;
    if (fileStat) {
      const ext = path.extname(candidate).toLowerCase();
      if (ext === ".html") {
        await serveHtml(candidate);
        return;
      }
      const mime = MIME_TYPES[ext] ?? "application/octet-stream";
      const isNoStoreShell =
        cleanPath === "/sw.js" || cleanPath === "/version.json";
      const isImmutableAsset = cleanPath.startsWith("/assets/");
      const cache = isNoStoreShell
        ? "no-store, no-cache, must-revalidate"
        : isImmutableAsset
          ? "public, max-age=31536000, immutable"
          : "no-cache";
      const compressible = COMPRESSIBLE_EXTS.has(ext);
      const shouldGzip =
        compressible && fileStat.size >= GZIP_HTTP_MIN_BYTES && acceptsGzip(req);

      if (shouldGzip) {
        let gz: Buffer | undefined;
        if (isImmutableAsset) {
          const cached = gzipAssetCache.get(candidate);
          if (
            cached &&
            cached.mtimeMs === fileStat.mtimeMs &&
            cached.size === fileStat.size
          ) {
            gz = cached.gz;
          }
        }
        if (!gz) {
          const rawBuf = await fs.promises.readFile(candidate);
          gz = await gzipAsync(rawBuf, { level: 6 });
          if (isImmutableAsset) {
            if (gzipAssetCache.size >= 256) {
              const oldestKey = gzipAssetCache.keys().next().value;
              if (oldestKey !== undefined) gzipAssetCache.delete(oldestKey);
            }
            gzipAssetCache.set(candidate, {
              mtimeMs: fileStat.mtimeMs,
              size: fileStat.size,
              gz
            });
          }
        }
        const headers: Record<string, string> = {
          "Content-Type": mime,
          "Content-Encoding": "gzip",
          "Content-Length": String(gz.length),
          "Cache-Control": cache,
          Vary: "Accept-Encoding",
          "X-Content-Type-Options": "nosniff"
        };
        if (isNoStoreShell) {
          headers.Pragma = "no-cache";
        }
        res.writeHead(200, headers);
        res.end(req.method === "HEAD" ? undefined : gz);
        return;
      }

      const headers: Record<string, string> = {
        "Content-Type": mime,
        "Content-Length": String(fileStat.size),
        "Cache-Control": cache,
        "X-Content-Type-Options": "nosniff"
      };
      if (compressible) {
        headers.Vary = "Accept-Encoding";
      }
      if (isNoStoreShell) {
        headers.Pragma = "no-cache";
      }
      res.writeHead(200, headers);
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      const stream = fs.createReadStream(candidate);
      stream.on("error", () => res.destroy());
      stream.pipe(res);
      return;
    }

    // SPA fallback (only for non-asset, non-API routes)
    const indexHtml = path.join(distRoot, "index.html");
    if (
      !pathname.startsWith("/api/") &&
      !pathname.startsWith("/assets/") &&
      (await statFile(indexHtml))
    ) {
      await serveHtml(indexHtml);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  /** Browsers always send Origin; the daemon and CLI tools do not. */
  const originAllowed = (req: http.IncomingMessage): boolean => {
    const origin = req.headers.origin;
    if (!origin) return true;
    if (config.allowedOrigins.includes(origin)) return true;
    try {
      const originHost = new URL(origin).host;
      const fwdHost = req.headers["x-forwarded-host"];
      const hosts = [req.headers.host, Array.isArray(fwdHost) ? fwdHost[0] : fwdHost];
      return hosts.some((h) => typeof h === "string" && h === originHost);
    } catch {
      return false;
    }
  };

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.maxPayloadBytes
  });

  const expectedWsPath = `${base}/ws`;
  server.on("upgrade", (req, socket, head) => {
    const reject = (status: string) => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    socket.on("error", () => socket.destroy());
    let wsPath: string;
    try {
      wsPath = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      reject("400 Bad Request");
      return;
    }
    if (wsPath !== expectedWsPath && wsPath !== "/ws") {
      reject("404 Not Found");
      return;
    }
    if (!originAllowed(req)) {
      reject("403 Forbidden");
      return;
    }
    const ip = clientIp(req, config.trustProxy);
    const exemptLocalDaemon = isDirectLocalPeer(req) && !req.headers.origin;
    if (
      hub.getSocketCount() >= config.maxConnections ||
      (!exemptLocalDaemon && hub.countSocketsForIp(ip) >= config.maxConnectionsPerIp)
    ) {
      reject("503 Service Unavailable");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      hub.attachSocket(ws, exemptLocalDaemon ? "local-daemon" : ip);
    });
  });

  const close = async () => {
    hub.stop();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return { server, wss, hub, pairing, config, close };
}
