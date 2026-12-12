import path from "node:path";
import { fileURLToPath } from "node:url";

export interface RelayConfig {
  port: number;
  host: string;
  basePath: string;
  pwaDistDir: string;
  pairTtlMs: number;
  maxPayloadBytes: number;
  /** Extra browser origins allowed to open the WebSocket (same host is always allowed). */
  allowedOrigins: string[];
  /** Trust X-Forwarded-For (set only when the relay sits behind your own reverse proxy). */
  trustProxy: boolean;
  maxConnections: number;
  maxConnectionsPerIp: number;
  /** Pairing-code lookups allowed per IP per minute. */
  pairLookupsPerMinute: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function normalizeBasePath(raw?: string): string {
  if (!raw) return "";
  let clean = raw.trim();
  if (!clean || clean === "/") return "";
  if (!clean.startsWith("/")) clean = "/" + clean;
  clean = clean.replace(/\/+$/, "");
  return clean === "/" ? "" : clean;
}

export function loadRelayConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const defaultPwaDist = path.resolve(here, "../../pwa/dist");
  return {
    port: overrides.port ?? positiveInt(process.env.PORT, 8796),
    host: overrides.host ?? process.env.HOST ?? "127.0.0.1",
    basePath: normalizeBasePath(overrides.basePath ?? process.env.BASE_PATH),
    pwaDistDir: overrides.pwaDistDir ?? process.env.PWA_DIST_DIR ?? defaultPwaDist,
    pairTtlMs: overrides.pairTtlMs ?? positiveInt(process.env.PAIR_TTL_MS, 5 * 60 * 1000),
    maxPayloadBytes:
      overrides.maxPayloadBytes ?? positiveInt(process.env.MAX_PAYLOAD_BYTES, 15 * 1024 * 1024),
    allowedOrigins:
      overrides.allowedOrigins ??
      (process.env.ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    trustProxy: overrides.trustProxy ?? /^(1|true|yes)$/i.test(process.env.TRUST_PROXY ?? ""),
    maxConnections: overrides.maxConnections ?? positiveInt(process.env.MAX_CONNECTIONS, 2000),
    maxConnectionsPerIp:
      overrides.maxConnectionsPerIp ?? positiveInt(process.env.MAX_CONNECTIONS_PER_IP, 40),
    pairLookupsPerMinute:
      overrides.pairLookupsPerMinute ?? positiveInt(process.env.PAIR_LOOKUPS_PER_MINUTE, 12)
  };
}
