import path from "node:path";
import { fileURLToPath } from "node:url";

export interface RelayConfig {
  port: number;
  host: string;
  basePath: string;
  pwaDistDir: string;
  pairTtlMs: number;
  maxPayloadBytes: number;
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
    port: overrides.port ?? Number(process.env.PORT ?? 8796),
    host: overrides.host ?? process.env.HOST ?? "127.0.0.1",
    basePath: normalizeBasePath(overrides.basePath ?? process.env.BASE_PATH),
    pwaDistDir: overrides.pwaDistDir ?? process.env.PWA_DIST_DIR ?? defaultPwaDist,
    pairTtlMs: overrides.pairTtlMs ?? Number(process.env.PAIR_TTL_MS ?? 5 * 60 * 1000),
    maxPayloadBytes:
      overrides.maxPayloadBytes ?? Number(process.env.MAX_PAYLOAD_BYTES ?? 15 * 1024 * 1024)
  };
}
