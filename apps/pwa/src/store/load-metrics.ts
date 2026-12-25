/**
 * Local-only, bounded, sanitized load timing diagnostics.
 *
 * Never stores message contents, images, file paths, keys, tokens, or full
 * session identifiers. Kept solely in localStorage for local troubleshooting.
 */
export type LoadMetricStage =
  | "js-start"
  | "cache-read-start"
  | "cache-read-end"
  | "cache-rendered"
  | "relay-open"
  | "device-ready"
  | "sync-sent"
  | "sync-result"
  | "messages-committed"
  | "messages-painted"
  | "sync-complete";

export interface LoadMetricRecord {
  loadId: string;
  buildId: string;
  source: "cold-boot" | "select-session" | "side-question" | "resume" | "retry";
  startedAt: number;
  marks: Partial<Record<LoadMetricStage, number>>;
  cacheHit: boolean;
  isSnapshot: boolean;
  payloadBytes?: number;
  pageCount?: number;
  reconnectCount: number;
  fallbackReason?: string;
  cacheWriteMs?: number;
  failureKind?: string;
}

const LS_LOAD_METRICS_KEY = "agy_link_load_metrics_v1";
const MAX_STORED_RECORDS = 40;

let metricCounter = 0;
let activeLoad: LoadMetricRecord | null = null;
let cachedRecords: LoadMetricRecord[] | null = null;

function currentBuildId(): string {
  try {
    if (typeof __AGY_PWA_VERSION__ !== "undefined" && __AGY_PWA_VERSION__?.buildId) {
      return String(__AGY_PWA_VERSION__.buildId).slice(0, 64);
    }
  } catch {
    // Ignore outside Vite build
  }
  return "dev";
}

function nowOffset(startedAt: number, ts = Date.now()): number {
  return Math.max(0, Math.round(ts - startedAt));
}

function readRecordsFromStorage(): LoadMetricRecord[] {
  if (cachedRecords) return cachedRecords;
  if (typeof localStorage === "undefined") {
    cachedRecords = [];
    return cachedRecords;
  }
  try {
    const raw = localStorage.getItem(LS_LOAD_METRICS_KEY);
    if (!raw) {
      cachedRecords = [];
      return cachedRecords;
    }
    const parsed = JSON.parse(raw) as unknown;
    cachedRecords = Array.isArray(parsed)
      ? (parsed.slice(-MAX_STORED_RECORDS) as LoadMetricRecord[])
      : [];
  } catch {
    cachedRecords = [];
  }
  return cachedRecords;
}

function persistRecords(records: LoadMetricRecord[]): void {
  const trimmed = records.slice(-MAX_STORED_RECORDS);
  cachedRecords = trimmed;
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(LS_LOAD_METRICS_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota / private-mode errors
  }
}

export function startLoadMetric(
  source: LoadMetricRecord["source"],
  startedAt = Date.now()
): LoadMetricRecord {
  metricCounter += 1;
  const rec: LoadMetricRecord = {
    loadId: `lm-${startedAt.toString(36)}-${metricCounter}`,
    buildId: currentBuildId(),
    source,
    startedAt,
    marks: { "js-start": 0 },
    cacheHit: false,
    isSnapshot: false,
    reconnectCount: 0
  };
  activeLoad = rec;
  return rec;
}

export function markLoadStage(
  stage: LoadMetricStage,
  patch?: Partial<
    Pick<
      LoadMetricRecord,
      | "cacheHit"
      | "isSnapshot"
      | "payloadBytes"
      | "pageCount"
      | "reconnectCount"
      | "fallbackReason"
      | "cacheWriteMs"
      | "failureKind"
    >
  >,
  targetLoadId?: string
): void {
  const rec = activeLoad;
  if (!rec) return;
  if (targetLoadId && rec.loadId !== targetLoadId) return;
  rec.marks[stage] = nowOffset(rec.startedAt);
  if (patch) {
    if (typeof patch.cacheHit === "boolean") rec.cacheHit = patch.cacheHit;
    if (typeof patch.isSnapshot === "boolean") rec.isSnapshot = patch.isSnapshot;
    if (typeof patch.payloadBytes === "number" && Number.isFinite(patch.payloadBytes)) {
      rec.payloadBytes = Math.max(0, Math.floor(patch.payloadBytes));
    }
    if (typeof patch.pageCount === "number" && Number.isFinite(patch.pageCount)) {
      rec.pageCount = Math.max(0, Math.floor(patch.pageCount));
    }
    if (typeof patch.reconnectCount === "number" && Number.isFinite(patch.reconnectCount)) {
      rec.reconnectCount = Math.max(0, Math.floor(patch.reconnectCount));
    }
    if (typeof patch.fallbackReason === "string") {
      rec.fallbackReason = patch.fallbackReason.slice(0, 64);
    }
    if (typeof patch.cacheWriteMs === "number" && Number.isFinite(patch.cacheWriteMs)) {
      rec.cacheWriteMs = Math.max(0, Math.round(patch.cacheWriteMs));
    }
    if (typeof patch.failureKind === "string") {
      rec.failureKind = patch.failureKind.slice(0, 64);
    }
  }
}

export function commitLoadMetric(targetLoadId?: string): void {
  const rec = activeLoad;
  if (!rec) return;
  if (targetLoadId && rec.loadId !== targetLoadId) return;
  if (rec.marks["sync-complete"] === undefined) {
    rec.marks["sync-complete"] = nowOffset(rec.startedAt);
  }
  const existing = readRecordsFromStorage().filter((r) => r.loadId !== rec.loadId);
  persistRecords([...existing, rec]);
  activeLoad = null;
}

export function getRecentLoadMetrics(): LoadMetricRecord[] {
  return [...readRecordsFromStorage()];
}

export function __resetLoadMetricsForTests(): void {
  activeLoad = null;
  cachedRecords = null;
  metricCounter = 0;
}

export function estimateJsonUtf8Bytes(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(json).byteLength;
    }
    return json.length * 2;
  } catch {
    return 0;
  }
}
