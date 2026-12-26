import type {
  DeviceInfo,
  ModelUsageReport,
  PromptFileAttachment,
  PromptImage,
  SessionConfigState,
  SessionMeta,
  SessionSummary,
  SlashCommandItem,
  TranscriptItem
} from "@agy-link/protocol";

export interface CachedSessionEntry {
  key: string;
  deviceId: string;
  sessionId: string;
  messages: TranscriptItem[];
  config: SessionConfigState | null;
  updatedAt: string;
  savedAt: number;
  hasMoreHistory?: boolean;
  oldestLineIdx?: number;
}

export interface CachedDeviceSnapshot {
  deviceId: string;
  deviceInfo: DeviceInfo | null;
  sessions: SessionSummary[];
  skills: SlashCommandItem[];
  lastSessionId: string | null;
  modelUsage?: ModelUsageReport | null;
  savedAt: number;
}

export interface CachedQueuedPrompt {
  id: string;
  text: string;
  images: PromptImage[];
  /** Preserves image-only item slot in stripped localStorage fallback until IDB hydrates full images. */
  strippedImageCount?: number;
  attachments?: PromptFileAttachment[];
  createdAt: string;
}

export interface CachedQueueEntry {
  key: string; // `${deviceId}::${sessionId}`
  deviceId: string;
  items: CachedQueuedPrompt[];
  paused: boolean;
  savedAt: number;
}

const DB_NAME = "agy_link_cache_v1";
const DB_VERSION = 2;
const STORE_SESSIONS = "sessions";
const STORE_DEVICES = "devices";
const STORE_QUEUES = "queues";
const LS_QUEUES_KEY = "agy_link_queues_v1";

const MAX_MEM_SESSIONS = 40;
const MAX_IDB_SESSIONS = 35;
const MAX_IDB_SESSION_BYTES = 20 * 1024 * 1024;
const SESSION_PERSIST_DEBOUNCE_MS = 250;
const SESSION_PERSIST_MAX_WAIT_MS = 1_000;
const PRUNE_EVERY_N_WRITES = 8;

interface PendingSessionWrite {
  key: string;
  entry: CachedSessionEntry;
  generation: number;
  firstQueuedAt: number;
  estimatedBytes: number;
}

const memSessions = new Map<string, CachedSessionEntry>();
const memDevices = new Map<string, CachedDeviceSnapshot>();
const memQueues = new Map<string, CachedQueueEntry>();
const memSessionWriteSeq = new Map<string, number>();
const memDeviceWriteSeq = new Map<string, number>();
const pendingSessionWrites = new Map<string, PendingSessionWrite>();
const sessionDirtyKeys = new Set<string>();
let sessionFlushTimer: ReturnType<typeof setTimeout> | null = null;
let sessionFlushMaxTimer: ReturnType<typeof setTimeout> | null = null;
let sessionWriterRunning: Promise<void> | null = null;
let writesSinceLastPrune = 0;
let memoryOnlyDegraded = false;
let activeProtectedSessionKey: string | null = null;
let lastSessionPersistStats = { writes: 0, flushes: 0, lastWriteMs: 0, degraded: false };
let cacheWriteSeq = 0;
const dirtyQueueKeys = new Set<string>();
let memQueuesSeeded = false;
let idbQueuesHydrated = false;

let dbPromise: Promise<IDBDatabase | null> | null = null;

export function sanitizeQueuedItems(raw: unknown): CachedQueuedPrompt[] {
  if (!Array.isArray(raw)) return [];
  const out: CachedQueuedPrompt[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : "";
    const text = typeof rec.text === "string" ? rec.text : "";
    const createdAt = typeof rec.createdAt === "string" ? rec.createdAt : new Date().toISOString();
    const images: PromptImage[] = Array.isArray(rec.images)
      ? rec.images.filter(
          (img): img is PromptImage =>
            Boolean(
              img &&
                typeof img === "object" &&
                typeof (img as PromptImage).mimeType === "string" &&
                typeof (img as PromptImage).dataBase64 === "string" &&
                (img as PromptImage).dataBase64.length > 0
            )
        )
      : [];
    const attachments: PromptFileAttachment[] = Array.isArray(rec.attachments)
      ? rec.attachments
          .filter(
            (a): a is Record<string, unknown> =>
              Boolean(
                a &&
                  typeof a === "object" &&
                  typeof (a as Record<string, unknown>).name === "string" &&
                  String((a as Record<string, unknown>).name).trim() &&
                  (typeof (a as Record<string, unknown>).content === "string" ||
                    typeof (a as Record<string, unknown>).dataBase64 === "string")
              )
          )
          .map((a) => ({
            name: String(a.name).trim(),
            ...(typeof a.mimeType === "string" ? { mimeType: a.mimeType } : {}),
            content: typeof a.content === "string" ? a.content : "",
            ...(typeof a.dataBase64 === "string" && a.dataBase64.length > 0
              ? { dataBase64: a.dataBase64 }
              : {}),
            ...(typeof a.size === "number" && a.size >= 0 ? { size: a.size } : {})
          }))
      : [];
    const strippedImageCount =
      typeof rec.strippedImageCount === "number" &&
      Number.isFinite(rec.strippedImageCount) &&
      rec.strippedImageCount > 0
        ? Math.floor(rec.strippedImageCount)
        : 0;
    if (
      !id ||
      (!text.trim() && images.length === 0 && attachments.length === 0 && strippedImageCount === 0)
    ) {
      continue;
    }
    out.push({
      id,
      text,
      images,
      ...(images.length === 0 && strippedImageCount > 0 ? { strippedImageCount } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      createdAt
    });
  }
  return out;
}

function ensureMemQueuesSeeded(): void {
  if (memQueuesSeeded) return;
  memQueuesSeeded = true;
  if (typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(LS_QUEUES_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as {
      queues?: Record<string, unknown>;
      paused?: Record<string, unknown>;
    };
    const qMap = parsed?.queues && typeof parsed.queues === "object" ? parsed.queues : {};
    const pMap = parsed?.paused && typeof parsed.paused === "object" ? parsed.paused : {};
    for (const [key, rawItems] of Object.entries(qMap)) {
      if (!key.includes("::")) continue;
      const items = sanitizeQueuedItems(rawItems);
      if (items.length === 0) continue;
      const deviceId = key.split("::")[0] || "";
      memQueues.set(key, {
        key,
        deviceId,
        items,
        paused: Boolean(pMap[key]),
        savedAt: Date.now()
      });
    }
  } catch {
    // Ignore malformed local mirror
  }
}

function writeQueuesLocalMirror(
  queues: Record<string, CachedQueuedPrompt[]>,
  paused: Record<string, boolean>
): void {
  if (typeof localStorage === "undefined") return;
  const nonEmptyQueues: Record<string, CachedQueuedPrompt[]> = {};
  const nonEmptyPaused: Record<string, boolean> = {};
  for (const [k, items] of Object.entries(queues)) {
    if (items.length > 0) {
      nonEmptyQueues[k] = items;
      if (paused[k]) nonEmptyPaused[k] = true;
    }
  }
  if (Object.keys(nonEmptyQueues).length === 0) {
    try {
      localStorage.removeItem(LS_QUEUES_KEY);
    } catch {
      // Ignore storage errors
    }
    return;
  }

  const writeStripped = () => {
    const stripped: Record<string, CachedQueuedPrompt[]> = {};
    for (const [k, items] of Object.entries(nonEmptyQueues)) {
      stripped[k] = items.map((it) => {
        const imgCount = it.images.length || (it.strippedImageCount ?? 0);
        return {
          ...it,
          images: [],
          ...(imgCount > 0 ? { strippedImageCount: imgCount } : {}),
          ...(it.attachments && it.attachments.length > 0
            ? {
                attachments: it.attachments.map(({ dataBase64: _omitB64, ...restAtt }) => ({
                  ...restAtt,
                  content: ""
                }))
              }
            : {})
        };
      });
    }
    localStorage.setItem(
      LS_QUEUES_KEY,
      JSON.stringify({ queues: stripped, paused: nonEmptyPaused })
    );
  };

  try {
    const encoded = JSON.stringify({ queues: nonEmptyQueues, paused: nonEmptyPaused });
    if (encoded.length > 1_500_000) {
      writeStripped();
      return;
    }
    localStorage.setItem(LS_QUEUES_KEY, encoded);
  } catch {
    try {
      writeStripped();
    } catch {
      // Ignore quota / private-mode storage errors
    }
  }
}

function syncMirrorFromMemQueues(): void {
  const queues: Record<string, CachedQueuedPrompt[]> = {};
  const paused: Record<string, boolean> = {};
  for (const [k, entry] of memQueues.entries()) {
    if (entry.items.length > 0) {
      queues[k] = entry.items;
      if (entry.paused) paused[k] = true;
    }
  }
  writeQueuesLocalMirror(queues, paused);
}

export function loadQueuedStateSync(): {
  queues: Record<string, CachedQueuedPrompt[]>;
  paused: Record<string, boolean>;
} {
  ensureMemQueuesSeeded();
  const queues: Record<string, CachedQueuedPrompt[]> = {};
  const paused: Record<string, boolean> = {};
  for (const [k, entry] of memQueues.entries()) {
    if (entry.items.length > 0) {
      queues[k] = entry.items;
      if (entry.paused) paused[k] = true;
    }
  }
  return { queues, paused };
}

function sessionKey(deviceId: string, sessionId: string): string {
  return `${deviceId}::${sessionId}`;
}

function touchMemSession(entry: CachedSessionEntry): void {
  memSessions.delete(entry.key);
  memSessions.set(entry.key, entry);
  while (memSessions.size > MAX_MEM_SESSIONS) {
    const oldestKey = memSessions.keys().next().value;
    if (oldestKey === undefined) break;
    memSessions.delete(oldestKey);
  }
}

let idbOpenTimeoutMs = 2500;
let idbReadTimeoutMs = 2500;

export function __setCacheIdbTimeoutsForTests(openMs: number, readMs: number): void {
  idbOpenTimeoutMs = openMs;
  idbReadTimeoutMs = readMs;
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  const pending: Promise<IDBDatabase | null> = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const clearIfCurrent = () => {
      if (dbPromise === pending) {
        dbPromise = null;
      }
    };
    const finish = (db: IDBDatabase | null) => {
      if (settled) {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore
          }
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (!db) clearIfCurrent();
      resolve(db);
    };
    const timer = setTimeout(() => {
      finish(null);
    }, idbOpenTimeoutMs);
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
          const store = db.createObjectStore(STORE_SESSIONS, { keyPath: "key" });
          store.createIndex("by_device", "deviceId", { unique: false });
          store.createIndex("by_savedAt", "savedAt", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_DEVICES)) {
          db.createObjectStore(STORE_DEVICES, { keyPath: "deviceId" });
        }
        if (!db.objectStoreNames.contains(STORE_QUEUES)) {
          const queueStore = db.createObjectStore(STORE_QUEUES, { keyPath: "key" });
          queueStore.createIndex("by_device", "deviceId", { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (settled) {
          try {
            db.close();
          } catch {
            // ignore
          }
          return;
        }
        db.onclose = () => {
          clearIfCurrent();
        };
        finish(db);
      };
      req.onerror = () => {
        finish(null);
      };
      req.onblocked = () => {
        finish(null);
      };
    } catch {
      finish(null);
    }
  });
  dbPromise = pending;
  return pending;
}

function idbReq<T>(req: IDBRequest<T>, timeoutMs?: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer =
      timeoutMs && timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error("IndexedDB request timed out"));
          }, timeoutMs)
        : null;
    req.onsuccess = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(req.result);
    };
    req.onerror = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      reject(req.error);
    };
  });
}

function estimateSessionEntryBytes(entry: CachedSessionEntry): number {
  try {
    return new TextEncoder().encode(JSON.stringify(entry)).byteLength;
  } catch {
    return 0;
  }
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = String((err as { name?: unknown }).name ?? "");
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED";
}

export function setActiveCachedSessionKey(deviceId: string | null, sessionId: string | null): void {
  activeProtectedSessionKey = deviceId && sessionId ? sessionKey(deviceId, sessionId) : null;
}

export function getSessionCacheStats() {
  return {
    ...lastSessionPersistStats,
    dirtyCount: sessionDirtyKeys.size,
    pendingCount: pendingSessionWrites.size
  };
}

export function __resetSessionCacheForTests(): void {
  clearSessionFlushTimers();
  dbPromise = null;
  idbOpenTimeoutMs = 2500;
  idbReadTimeoutMs = 2500;
  memSessions.clear();
  memDevices.clear();
  memSessionWriteSeq.clear();
  memDeviceWriteSeq.clear();
  pendingSessionWrites.clear();
  sessionDirtyKeys.clear();
  sessionWriterRunning = null;
  writesSinceLastPrune = 0;
  memoryOnlyDegraded = false;
  activeProtectedSessionKey = null;
  lastSessionPersistStats = { writes: 0, flushes: 0, lastWriteMs: 0, degraded: false };
}

async function pruneOldSessions(
  db: IDBDatabase,
  opts: { aggressive?: boolean; extraBytes?: number } = {}
): Promise<void> {
  try {
    const tx = db.transaction(STORE_SESSIONS, "readwrite");
    const store = tx.objectStore(STORE_SESSIONS);
    const records: Array<{ key: string; savedAt: number; bytes: number }> = [];
    await new Promise<void>((resolve) => {
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }
        const val = cursor.value as CachedSessionEntry;
        records.push({
          key: val.key,
          savedAt: typeof val.savedAt === "number" ? val.savedAt : 0,
          bytes: estimateSessionEntryBytes(val)
        });
        cursor.continue();
      };
      req.onerror = () => resolve();
    });

    const maxCount = opts.aggressive ? Math.max(5, Math.floor(MAX_IDB_SESSIONS / 2)) : MAX_IDB_SESSIONS;
    const maxBytes = opts.aggressive
      ? Math.floor(MAX_IDB_SESSION_BYTES / 2)
      : MAX_IDB_SESSION_BYTES;
    let totalBytes =
      records.reduce((sum, r) => sum + r.bytes, 0) + Math.max(0, opts.extraBytes ?? 0);
    let totalCount = records.length;

    if (totalCount <= maxCount && totalBytes <= maxBytes) return;

    records.sort((a, b) => a.savedAt - b.savedAt);
    for (const rec of records) {
      if (totalCount <= maxCount && totalBytes <= maxBytes) break;
      if (rec.key === activeProtectedSessionKey || sessionDirtyKeys.has(rec.key)) continue;
      store.delete(rec.key);
      totalCount -= 1;
      totalBytes -= rec.bytes;
    }
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Non-fatal
  }
}

function clearSessionFlushTimers(): void {
  if (sessionFlushTimer !== null) {
    clearTimeout(sessionFlushTimer);
    sessionFlushTimer = null;
  }
  if (sessionFlushMaxTimer !== null) {
    clearTimeout(sessionFlushMaxTimer);
    sessionFlushMaxTimer = null;
  }
}

async function writeSingleSessionEntry(
  db: IDBDatabase,
  entry: CachedSessionEntry
): Promise<{ ok: boolean; quotaExceeded: boolean }> {
  try {
    const tx = db.transaction(STORE_SESSIONS, "readwrite");
    tx.objectStore(STORE_SESSIONS).put(entry);
    const outcome = await new Promise<{ ok: boolean; quotaExceeded: boolean }>((resolve) => {
      let failedErr: unknown = null;
      tx.oncomplete = () => resolve({ ok: true, quotaExceeded: false });
      tx.onerror = () => {
        failedErr = tx.error;
        resolve({ ok: false, quotaExceeded: isQuotaExceededError(failedErr) });
      };
      tx.onabort = () => {
        failedErr = tx.error;
        resolve({ ok: false, quotaExceeded: isQuotaExceededError(failedErr) });
      };
    });
    return outcome;
  } catch (err) {
    return { ok: false, quotaExceeded: isQuotaExceededError(err) };
  }
}

async function drainPendingSessionWrites(): Promise<void> {
  if (sessionWriterRunning) return sessionWriterRunning;
  sessionWriterRunning = (async () => {
    const t0 = Date.now();
    try {
      while (pendingSessionWrites.size > 0) {
        if (memoryOnlyDegraded) {
          pendingSessionWrites.clear();
          break;
        }
        const batch = Array.from(pendingSessionWrites.values());
        pendingSessionWrites.clear();
        const db = await openCacheDb();
        if (!db) break;

        for (const item of batch) {
          if (memoryOnlyDegraded) break;
          let res = await writeSingleSessionEntry(db, item.entry);
          if (!res.ok && res.quotaExceeded) {
            // Evict recoverable older history once, then retry this entry once.
            await pruneOldSessions(db, { aggressive: true, extraBytes: item.estimatedBytes });
            res = await writeSingleSessionEntry(db, item.entry);
            if (!res.ok && res.quotaExceeded) {
              memoryOnlyDegraded = true;
              lastSessionPersistStats.degraded = true;
              break;
            }
          }
          if (res.ok) {
            lastSessionPersistStats.writes += 1;
            writesSinceLastPrune += 1;
            const latestGen = memSessionWriteSeq.get(item.key) ?? 0;
            if (latestGen === item.generation && !pendingSessionWrites.has(item.key)) {
              sessionDirtyKeys.delete(item.key);
            }
          }
        }

        if (!memoryOnlyDegraded && writesSinceLastPrune >= PRUNE_EVERY_N_WRITES) {
          writesSinceLastPrune = 0;
          await pruneOldSessions(db);
        }
      }
    } finally {
      lastSessionPersistStats.flushes += 1;
      lastSessionPersistStats.lastWriteMs = Math.max(0, Date.now() - t0);
      sessionWriterRunning = null;
    }
  })();
  return sessionWriterRunning;
}

function scheduleSessionFlush(): void {
  if (sessionFlushTimer !== null) {
    clearTimeout(sessionFlushTimer);
  }
  sessionFlushTimer = setTimeout(() => {
    clearSessionFlushTimers();
    void drainPendingSessionWrites();
  }, SESSION_PERSIST_DEBOUNCE_MS);
  if (sessionFlushMaxTimer === null) {
    sessionFlushMaxTimer = setTimeout(() => {
      clearSessionFlushTimers();
      void drainPendingSessionWrites();
    }, SESSION_PERSIST_MAX_WAIT_MS);
  }
}

export async function flushCachedSessions(): Promise<void> {
  clearSessionFlushTimers();
  await drainPendingSessionWrites();
}

export function getCachedSessionSync(
  deviceId: string,
  sessionId: string
): CachedSessionEntry | null {
  const key = sessionKey(deviceId, sessionId);
  const hit = memSessions.get(key);
  if (!hit) return null;
  touchMemSession(hit);
  return hit;
}

export async function getCachedSession(
  deviceId: string,
  sessionId: string
): Promise<CachedSessionEntry | null> {
  const syncHit = getCachedSessionSync(deviceId, sessionId);
  if (syncHit) return syncHit;

  const key = sessionKey(deviceId, sessionId);
  const seqBefore = memSessionWriteSeq.get(key) ?? 0;
  const db = await openCacheDb();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE_SESSIONS, "readonly");
    const entry = await idbReq<CachedSessionEntry | undefined>(
      tx.objectStore(STORE_SESSIONS).get(key),
      idbReadTimeoutMs
    );
    const existingL1 = memSessions.get(key);
    if ((memSessionWriteSeq.get(key) ?? 0) !== seqBefore) {
      return existingL1 ?? null;
    }
    if (!entry || !Array.isArray(entry.messages)) return null;
    if (entry.deviceId !== deviceId || entry.sessionId !== sessionId) return null;
    // Never overwrite a newer L1 entry that landed while awaiting IndexedDB
    if (existingL1 && existingL1.savedAt >= entry.savedAt) {
      return existingL1;
    }
    touchMemSession(entry);
    return entry;
  } catch {
    return null;
  }
}

export function saveCachedSession(input: {
  deviceId: string;
  sessionId: string;
  messages: TranscriptItem[];
  config: SessionConfigState | null;
  updatedAt?: string;
  hasMoreHistory?: boolean;
  oldestLineIdx?: number;
  immediate?: boolean;
}): void {
  if (!input.deviceId || !input.sessionId) return;
  const key = sessionKey(input.deviceId, input.sessionId);
  const generation = ++cacheWriteSeq;
  memSessionWriteSeq.set(key, generation);
  const prev = memSessions.get(key);
  const entry: CachedSessionEntry = {
    key,
    deviceId: input.deviceId,
    sessionId: input.sessionId,
    messages: input.messages,
    config: input.config ?? prev?.config ?? null,
    updatedAt: input.updatedAt || prev?.updatedAt || "",
    savedAt: Date.now(),
    hasMoreHistory:
      input.hasMoreHistory !== undefined ? input.hasMoreHistory : prev?.hasMoreHistory,
    oldestLineIdx:
      input.oldestLineIdx !== undefined ? input.oldestLineIdx : prev?.oldestLineIdx
  };
  touchMemSession(entry);

  if (memoryOnlyDegraded) return;
  const existing = pendingSessionWrites.get(key);
  const estimatedBytes = estimateSessionEntryBytes(entry);
  sessionDirtyKeys.add(key);
  pendingSessionWrites.set(key, {
    key,
    entry,
    generation,
    firstQueuedAt: existing ? existing.firstQueuedAt : Date.now(),
    estimatedBytes
  });

  if (input.immediate) {
    void flushCachedSessions();
    return;
  }
  scheduleSessionFlush();
}

const LS_LAST_SESSION_PREFIX = "agy_link_last_session_v1:";

export function loadLastSessionIdSync(deviceId: string): string | null {
  if (!deviceId || typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(LS_LAST_SESSION_PREFIX + deviceId);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function saveLastSessionIdSync(deviceId: string, sessionId: string | null): void {
  if (!deviceId || typeof localStorage === "undefined") return;
  try {
    const clean = sessionId && sessionId.trim() ? sessionId.trim() : null;
    if (clean) localStorage.setItem(LS_LAST_SESSION_PREFIX + deviceId, clean);
    else localStorage.removeItem(LS_LAST_SESSION_PREFIX + deviceId);
  } catch {
    // Ignore private-mode storage errors
  }
}

export function getCachedDeviceSync(deviceId: string): CachedDeviceSnapshot | null {
  return memDevices.get(deviceId) ?? null;
}

export async function getCachedDevice(
  deviceId: string
): Promise<CachedDeviceSnapshot | null> {
  const syncHit = getCachedDeviceSync(deviceId);
  if (syncHit) return syncHit;

  const seqBefore = memDeviceWriteSeq.get(deviceId) ?? 0;
  const db = await openCacheDb();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE_DEVICES, "readonly");
    const snap = await idbReq<CachedDeviceSnapshot | undefined>(
      tx.objectStore(STORE_DEVICES).get(deviceId),
      idbReadTimeoutMs
    );
    if (snap?.lastSessionId && !loadLastSessionIdSync(deviceId)) {
      saveLastSessionIdSync(deviceId, snap.lastSessionId);
    }
    const existingL1 = memDevices.get(deviceId);
    if ((memDeviceWriteSeq.get(deviceId) ?? 0) !== seqBefore) {
      if (existingL1 && snap && snap.deviceId === deviceId) {
        const backfilled: CachedDeviceSnapshot = {
          ...existingL1,
          deviceInfo: existingL1.deviceInfo ?? snap.deviceInfo ?? null,
          sessions: existingL1.sessions.length > 0 ? existingL1.sessions : (snap.sessions ?? []),
          skills: existingL1.skills.length > 0 ? existingL1.skills : (snap.skills ?? []),
          lastSessionId:
            existingL1.lastSessionId ?? snap.lastSessionId ?? loadLastSessionIdSync(deviceId),
          modelUsage: existingL1.modelUsage ?? snap.modelUsage ?? null
        };
        memDevices.set(deviceId, backfilled);
        return backfilled;
      }
      return existingL1 ?? null;
    }
    if (!snap || snap.deviceId !== deviceId) return null;
    if (existingL1 && existingL1.savedAt >= snap.savedAt) {
      return existingL1;
    }
    const hydrated: CachedDeviceSnapshot = {
      ...snap,
      lastSessionId: snap.lastSessionId ?? loadLastSessionIdSync(deviceId)
    };
    memDevices.set(deviceId, hydrated);
    return hydrated;
  } catch {
    return null;
  }
}

export function saveCachedDevice(
  deviceId: string,
  patch: Partial<Omit<CachedDeviceSnapshot, "deviceId" | "savedAt">>
): void {
  if (!deviceId) return;
  const writeSeq = ++cacheWriteSeq;
  memDeviceWriteSeq.set(deviceId, writeSeq);
  if (patch.lastSessionId !== undefined) {
    saveLastSessionIdSync(deviceId, patch.lastSessionId);
  }
  const prev = memDevices.get(deviceId);
  const fallbackLastSid = prev?.lastSessionId ?? loadLastSessionIdSync(deviceId);
  const next: CachedDeviceSnapshot = {
    deviceId,
    deviceInfo: patch.deviceInfo !== undefined ? patch.deviceInfo : (prev?.deviceInfo ?? null),
    sessions: patch.sessions !== undefined ? patch.sessions : (prev?.sessions ?? []),
    skills: patch.skills !== undefined ? patch.skills : (prev?.skills ?? []),
    lastSessionId:
      patch.lastSessionId !== undefined ? patch.lastSessionId : fallbackLastSid,
    modelUsage:
      patch.modelUsage !== undefined ? patch.modelUsage : (prev?.modelUsage ?? null),
    savedAt: Date.now()
  };
  memDevices.set(deviceId, next);

  void openCacheDb().then(async (db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_DEVICES, "readwrite");
      const store = tx.objectStore(STORE_DEVICES);
      let toWrite = next;
      if (!prev) {
        const existingIdb = await idbReq<CachedDeviceSnapshot | undefined>(
          store.get(deviceId)
        ).catch(() => undefined);
        if (existingIdb && existingIdb.deviceId === deviceId) {
          const mergedLastSid =
            patch.lastSessionId !== undefined
              ? patch.lastSessionId
              : (next.lastSessionId ?? existingIdb.lastSessionId ?? null);
          if (mergedLastSid && !loadLastSessionIdSync(deviceId)) {
            saveLastSessionIdSync(deviceId, mergedLastSid);
          }
          toWrite = {
            ...next,
            deviceInfo:
              patch.deviceInfo !== undefined
                ? patch.deviceInfo
                : (next.deviceInfo ?? existingIdb.deviceInfo ?? null),
            sessions:
              patch.sessions !== undefined
                ? patch.sessions
                : next.sessions.length > 0
                  ? next.sessions
                  : (existingIdb.sessions ?? []),
            skills:
              patch.skills !== undefined
                ? patch.skills
                : next.skills.length > 0
                  ? next.skills
                  : (existingIdb.skills ?? []),
            lastSessionId: mergedLastSid,
            modelUsage:
              patch.modelUsage !== undefined
                ? patch.modelUsage
                : (next.modelUsage ?? existingIdb.modelUsage ?? null)
          };
          if (memDeviceWriteSeq.get(deviceId) === writeSeq) {
            memDevices.set(deviceId, toWrite);
          }
        }
      }
      store.put(toWrite);
    } catch {
      // Ignore storage errors
    }
  });
}

export function enrichQueuedItemFromAuthoritative<T extends CachedQueuedPrompt>(
  curItem: T,
  fullItem: CachedQueuedPrompt | undefined
): { item: T; enriched: boolean } {
  if (!fullItem) return { item: curItem, enriched: false };
  let nextImages = curItem.images;
  let enriched = false;
  if (curItem.images.length === 0 && fullItem.images.length > 0) {
    nextImages = fullItem.images;
    enriched = true;
  }

  let nextAttachments = curItem.attachments;
  const fullAtts = fullItem.attachments ?? [];
  if (fullAtts.length > 0) {
    const curAtts = curItem.attachments ?? [];
    if (curAtts.length === 0) {
      nextAttachments = fullAtts;
      enriched = true;
    } else if (curAtts.some((a) => a.content.length === 0)) {
      let attChanged = false;
      const repaired = curAtts.map((att, idx) => {
        if (att.content.length > 0) return att;
        const byIdx =
          fullAtts[idx] && fullAtts[idx]!.name === att.name && fullAtts[idx]!.content.length > 0
            ? fullAtts[idx]
            : undefined;
        const match =
          byIdx ?? fullAtts.find((fa) => fa.name === att.name && fa.content.length > 0);
        if (!match) return att;
        attChanged = true;
        return {
          ...att,
          content: match.content,
          ...(att.mimeType === undefined && match.mimeType !== undefined
            ? { mimeType: match.mimeType }
            : {}),
          ...(att.size === undefined && match.size !== undefined ? { size: match.size } : {})
        };
      });
      if (attChanged) {
        nextAttachments = repaired;
        enriched = true;
      }
    }
  }

  if (!enriched) return { item: curItem, enriched: false };
  const nextItem: T = {
    ...curItem,
    images: nextImages,
    ...(nextAttachments && nextAttachments.length > 0 ? { attachments: nextAttachments } : {})
  };
  if (nextImages.length > 0 && "strippedImageCount" in nextItem) {
    delete nextItem.strippedImageCount;
  }
  return {
    item: nextItem,
    enriched: true
  };
}

function queuedListsEqual(
  a: CachedQueuedPrompt[] | undefined,
  b: CachedQueuedPrompt[] | undefined
): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    const ia = listA[i]!;
    const ib = listB[i]!;
    if (ia.id !== ib.id || ia.text !== ib.text || ia.images.length !== ib.images.length) {
      return false;
    }
    for (let j = 0; j < ia.images.length; j += 1) {
      if (ia.images[j]?.dataBase64 !== ib.images[j]?.dataBase64) return false;
    }
    const attA = ia.attachments ?? [];
    const attB = ib.attachments ?? [];
    if (attA.length !== attB.length) return false;
    for (let j = 0; j < attA.length; j += 1) {
      if (attA[j]?.name !== attB[j]?.name || attA[j]?.content !== attB[j]?.content) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Reconciles initial localStorage queue state with authoritative IndexedDB queues:
 * - For keys NOT mutated since boot, unconditionally adopts IDB `fullList` (even when stripped
 *   localStorage dropped image-only items so lengths differ or localList was empty).
 * - For keys mutated before IDB resolved, reconciles by item `id` so surviving items recover
 *   their full `images` and `attachments` while keeping user text edits / newly added items.
 */
export function reconcileHydratedPendingQueues<T extends CachedQueuedPrompt>(input: {
  localQueues: Record<string, T[]>;
  localPaused: Record<string, boolean>;
  idbQueues: Record<string, T[]>;
  idbPaused: Record<string, boolean>;
  mutatedKeys: ReadonlySet<string>;
}): {
  queues: Record<string, T[]>;
  paused: Record<string, boolean>;
  reconciledMutatedKeys: string[];
  changed: boolean;
} {
  const nextQueues: Record<string, T[]> = { ...input.localQueues };
  const nextPaused: Record<string, boolean> = { ...input.localPaused };
  const reconciledMutatedKeys: string[] = [];
  let changed = false;

  for (const [key, fullList] of Object.entries(input.idbQueues)) {
    if (!fullList || fullList.length === 0) continue;
    if (!input.mutatedKeys.has(key)) {
      const prevList = nextQueues[key];
      const prevPaused = Boolean(nextPaused[key]);
      const targetPaused = Boolean(input.idbPaused[key]);
      if (!queuedListsEqual(prevList, fullList) || prevPaused !== targetPaused) {
        nextQueues[key] = fullList;
        if (targetPaused) nextPaused[key] = true;
        else delete nextPaused[key];
        changed = true;
      }
      continue;
    }

    const curList = nextQueues[key];
    if (!curList || curList.length === 0) continue;
    const fullById = new Map<string, T>(fullList.map((it) => [it.id, it]));
    let listEnriched = false;
    const mergedList = curList.map((curItem) => {
      const { item, enriched } = enrichQueuedItemFromAuthoritative(
        curItem,
        fullById.get(curItem.id)
      );
      if (enriched) listEnriched = true;
      return item;
    });
    if (listEnriched) {
      nextQueues[key] = mergedList;
      reconciledMutatedKeys.push(key);
      changed = true;
    }
  }

  return {
    queues: nextQueues,
    paused: nextPaused,
    reconciledMutatedKeys,
    changed
  };
}

export function persistSessionQueue(
  key: string,
  items: CachedQueuedPrompt[],
  paused: boolean
): void {
  if (!key) return;
  ensureMemQueuesSeeded();
  dirtyQueueKeys.add(key);
  const deviceId = key.split("::")[0] || "";
  const entry: CachedQueueEntry = {
    key,
    deviceId,
    items,
    paused: items.length > 0 ? paused : false,
    savedAt: Date.now()
  };
  if (items.length > 0) {
    memQueues.set(key, entry);
  } else {
    memQueues.delete(key);
  }
  syncMirrorFromMemQueues();

  void openCacheDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_QUEUES, "readwrite");
      const store = tx.objectStore(STORE_QUEUES);
      if (items.length > 0) {
        if (!idbQueuesHydrated) {
          const getReq = store.get(key);
          getReq.onsuccess = () => {
            const existing = getReq.result as CachedQueueEntry | undefined;
            if (existing && Array.isArray(existing.items) && existing.items.length > 0) {
              const fullItems = sanitizeQueuedItems(existing.items);
              const fullById = new Map(fullItems.map((it) => [it.id, it]));
              const enrichedItems = entry.items.map(
                (it) => enrichQueuedItemFromAuthoritative(it, fullById.get(it.id)).item
              );
              store.put({ ...entry, items: enrichedItems });
            } else {
              store.put(entry);
            }
          };
          getReq.onerror = () => {
            store.put(entry);
          };
        } else {
          store.put(entry);
        }
      } else {
        store.delete(key);
      }
    } catch {
      // Ignore storage errors
    }
  });
}

export async function loadFullPendingQueuesFromIdb(): Promise<{
  queues: Record<string, CachedQueuedPrompt[]>;
  paused: Record<string, boolean>;
}> {
  ensureMemQueuesSeeded();
  const idbQueues: Record<string, CachedQueuedPrompt[]> = {};
  const idbPaused: Record<string, boolean> = {};
  const db = await openCacheDb();
  if (db) {
    try {
      const tx = db.transaction(STORE_QUEUES, "readonly");
      const entries = await idbReq<CachedQueueEntry[]>(
        tx.objectStore(STORE_QUEUES).getAll()
      );
      idbQueuesHydrated = true;
      if (Array.isArray(entries)) {
        for (const rec of entries) {
          if (!rec || typeof rec.key !== "string") continue;
          const items = sanitizeQueuedItems(rec.items);
          if (items.length === 0) continue;
          idbQueues[rec.key] = items;
          if (rec.paused) idbPaused[rec.key] = true;
        }
        const localSnap = loadQueuedStateSync();
        const reconciled = reconcileHydratedPendingQueues({
          localQueues: localSnap.queues,
          localPaused: localSnap.paused,
          idbQueues,
          idbPaused,
          mutatedKeys: dirtyQueueKeys
        });
        if (reconciled.changed) {
          for (const [k, items] of Object.entries(reconciled.queues)) {
            if (items.length === 0) {
              memQueues.delete(k);
              continue;
            }
            memQueues.set(k, {
              key: k,
              deviceId: k.split("::")[0] || "",
              items,
              paused: Boolean(reconciled.paused[k]),
              savedAt: Date.now()
            });
          }
          syncMirrorFromMemQueues();
        }
        return { queues: idbQueues, paused: idbPaused };
      }
    } catch {
      // Fallback to seeded localStorage state
    }
  }
  return loadQueuedStateSync();
}

export async function loadAllCachedQueues(): Promise<{
  queues: Record<string, CachedQueuedPrompt[]>;
  paused: Record<string, boolean>;
}> {
  await loadFullPendingQueuesFromIdb();
  return loadQueuedStateSync();
}

export function __resetQueuesCacheForTests(): void {
  memQueues.clear();
  dirtyQueueKeys.clear();
  memQueuesSeeded = false;
  idbQueuesHydrated = false;
}

export async function deleteCachedSession(
  deviceId: string,
  sessionId: string
): Promise<void> {
  if (!deviceId || !sessionId) return;
  const key = sessionKey(deviceId, sessionId);
  memSessionWriteSeq.set(key, ++cacheWriteSeq);
  memSessions.delete(key);
  ensureMemQueuesSeeded();
  dirtyQueueKeys.add(key);
  memQueues.delete(key);
  syncMirrorFromMemQueues();

  const snap = memDevices.get(deviceId);
  if (snap) {
    memDeviceWriteSeq.set(deviceId, ++cacheWriteSeq);
    const nextSnap: CachedDeviceSnapshot = {
      ...snap,
      sessions: snap.sessions.filter((s) => s.sessionId !== sessionId),
      lastSessionId: snap.lastSessionId === sessionId ? null : snap.lastSessionId,
      savedAt: Date.now()
    };
    memDevices.set(deviceId, nextSnap);
  }

  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction([STORE_SESSIONS, STORE_DEVICES, STORE_QUEUES], "readwrite");
    tx.objectStore(STORE_SESSIONS).delete(key);
    tx.objectStore(STORE_QUEUES).delete(key);
    const updatedSnap = memDevices.get(deviceId);
    if (updatedSnap) {
      tx.objectStore(STORE_DEVICES).put(updatedSnap);
    }
  } catch {
    // Non-fatal
  }
}

export async function clearDeviceCache(deviceId: string): Promise<void> {
  memDeviceWriteSeq.set(deviceId, ++cacheWriteSeq);
  memDevices.delete(deviceId);
  saveLastSessionIdSync(deviceId, null);
  for (const [k, v] of memSessions.entries()) {
    if (v.deviceId === deviceId) {
      memSessionWriteSeq.set(k, ++cacheWriteSeq);
      memSessions.delete(k);
    }
  }
  ensureMemQueuesSeeded();
  const prefix = `${deviceId}::`;
  for (const k of Array.from(memQueues.keys())) {
    if (k.startsWith(prefix)) {
      dirtyQueueKeys.add(k);
      memQueues.delete(k);
    }
  }
  syncMirrorFromMemQueues();

  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction([STORE_SESSIONS, STORE_DEVICES, STORE_QUEUES], "readwrite");
    tx.objectStore(STORE_DEVICES).delete(deviceId);
    const deleteByDevice = (storeName: string) =>
      new Promise<void>((resolve) => {
        const idx = tx.objectStore(storeName).index("by_device");
        const req = idx.openCursor(IDBKeyRange.only(deviceId));
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) {
            resolve();
            return;
          }
          cursor.delete();
          cursor.continue();
        };
        req.onerror = () => resolve();
      });
    await Promise.all([deleteByDevice(STORE_SESSIONS), deleteByDevice(STORE_QUEUES)]);
  } catch {
    // Non-fatal
  }
}

// ---------------------------------------------------------------------------
// Persistent App-Level Composer Draft Store (survives ChatView remounts & lock)
// ---------------------------------------------------------------------------

export interface ComposerDraft {
  text: string;
  images: PromptImage[];
  attachments: PromptFileAttachment[];
}

const MAX_COMPOSER_DRAFTS = 60;
const composerDrafts = new Map<string, ComposerDraft>();

export function getComposerDraft(key: string): ComposerDraft {
  if (!key) return { text: "", images: [], attachments: [] };
  const hit = composerDrafts.get(key);
  if (!hit) return { text: "", images: [], attachments: [] };
  return {
    text: hit.text,
    images: [...hit.images],
    attachments: [...hit.attachments]
  };
}

export function setComposerDraft(key: string, draft: ComposerDraft): void {
  if (!key) return;
  const hasContent =
    draft.text.length > 0 || draft.images.length > 0 || draft.attachments.length > 0;
  if (!hasContent) {
    composerDrafts.delete(key);
    return;
  }
  composerDrafts.delete(key);
  composerDrafts.set(key, {
    text: draft.text,
    images: [...draft.images],
    attachments: [...draft.attachments]
  });
  while (composerDrafts.size > MAX_COMPOSER_DRAFTS) {
    const oldest = composerDrafts.keys().next().value;
    if (oldest === undefined) break;
    composerDrafts.delete(oldest);
  }
}

export function clearComposerDraft(key: string): void {
  if (!key) return;
  composerDrafts.delete(key);
}

export function clearComposerDraftsByPrefix(prefix: string): void {
  if (!prefix) return;
  for (const k of Array.from(composerDrafts.keys())) {
    if (k.startsWith(prefix)) {
      composerDrafts.delete(k);
    }
  }
}

export function mergeAttachmentsIntoList(
  existing: PromptFileAttachment[],
  incoming: PromptFileAttachment[],
  maxAttachments = 6
): PromptFileAttachment[] {
  const out = [...existing];
  for (const item of incoming) {
    if (out.length >= maxAttachments) break;
    if (
      out.some(
        (p) =>
          p.name === item.name &&
          p.content === item.content &&
          (p.dataBase64 ?? "") === (item.dataBase64 ?? "")
      )
    ) {
      continue;
    }
    let candidateName = item.name;
    if (out.some((p) => p.name === candidateName)) {
      const dotIdx = item.name.lastIndexOf(".");
      const stem = dotIdx > 0 ? item.name.slice(0, dotIdx) : item.name;
      const ext = dotIdx > 0 ? item.name.slice(dotIdx) : "";
      let suffix = 2;
      while (out.some((p) => p.name === `${stem} (${suffix})${ext}`)) {
        suffix += 1;
      }
      candidateName = `${stem} (${suffix})${ext}`;
    }
    out.push(candidateName === item.name ? item : { ...item, name: candidateName });
  }
  return out.slice(0, maxAttachments);
}

export function appendImagesToComposerDraft(
  key: string,
  incoming: PromptImage[],
  maxImages = 4
): ComposerDraft {
  const cur = getComposerDraft(key);
  const next: ComposerDraft = {
    ...cur,
    images: [...cur.images, ...incoming].slice(0, maxImages)
  };
  setComposerDraft(key, next);
  return next;
}

export function appendAttachmentsToComposerDraft(
  key: string,
  incoming: PromptFileAttachment[],
  maxAttachments = 6
): ComposerDraft {
  const cur = getComposerDraft(key);
  const next: ComposerDraft = {
    ...cur,
    attachments: mergeAttachmentsIntoList(cur.attachments, incoming, maxAttachments)
  };
  setComposerDraft(key, next);
  return next;
}

export function appendTranscribedTextToComposerDraft(
  key: string,
  spoken: string
): ComposerDraft {
  const clean = spoken.trim();
  const cur = getComposerDraft(key);
  if (!clean) return cur;
  const next: ComposerDraft = {
    ...cur,
    text: cur.text ? `${cur.text.trimEnd()} ${clean}` : clean
  };
  setComposerDraft(key, next);
  return next;
}

export function mergeUnsentComposerDraft(
  current: ComposerDraft,
  unsent: ComposerDraft
): ComposerDraft {
  let mergedText = unsent.text;
  if (current.text.trim().length > 0) {
    if (!unsent.text.trim()) {
      mergedText = current.text;
    } else if (current.text === unsent.text) {
      mergedText = current.text;
    } else {
      mergedText = `${unsent.text.trimEnd()}\n${current.text}`;
    }
  }

  const seenImg = new Set<string>();
  const mergedImages: PromptImage[] = [];
  const imgCap = Math.max(4, unsent.images.length + current.images.length);
  for (const img of [...unsent.images, ...current.images]) {
    if (mergedImages.length >= imgCap) break;
    if (seenImg.has(img.dataBase64)) continue;
    seenImg.add(img.dataBase64);
    mergedImages.push(img);
  }

  const attCap = Math.max(6, unsent.attachments.length + current.attachments.length);
  const mergedAttachments = mergeAttachmentsIntoList(
    unsent.attachments,
    current.attachments,
    attCap
  );

  return {
    text: mergedText,
    images: mergedImages,
    attachments: mergedAttachments
  };
}

export function __resetComposerDraftsForTests(): void {
  composerDrafts.clear();
}

// ---------------------------------------------------------------------------
// Queue Auto-Drain State Machine (survives 280ms timer cancellations & reconnects)
// ---------------------------------------------------------------------------

export interface QueueAutoDrainMachineState {
  prevRunningByKey: Map<string, boolean>;
  armedKeys: Set<string>;
}

export interface QueueAutoDrainInput {
  currentQueueKey: string | null;
  effectiveRunningNow: boolean;
  queueLength: number;
  queuePaused: boolean;
  activeOnline: boolean;
  loadingSession: boolean;
  autoDraining: boolean;
  headItemId: string | null;
}

export interface QueueAutoDrainDecision {
  shouldScheduleDrain: boolean;
  targetQueueKey: string | null;
  targetItemId: string | null;
}

export function createQueueAutoDrainMachineState(): QueueAutoDrainMachineState {
  return {
    prevRunningByKey: new Map<string, boolean>(),
    armedKeys: new Set<string>()
  };
}

export function syncSessionsRunningForAutoDrain(
  machine: QueueAutoDrainMachineState,
  deviceId: string | null | undefined,
  sessions: ReadonlyArray<Pick<SessionSummary, "sessionId" | "running">>,
  queuesByKey: Record<string, ReadonlyArray<{ id: string }>>,
  pausedByKey: Record<string, boolean>,
  activeQueueKey: string | null
): void {
  if (!deviceId) return;
  for (const s of sessions) {
    const k = `${deviceId}::${s.sessionId}`;
    if (k === activeQueueKey) continue;
    const wasRunning = machine.prevRunningByKey.get(k) ?? false;
    const isRunning = Boolean(s.running);
    machine.prevRunningByKey.set(k, isRunning);
    const qLen = queuesByKey[k]?.length ?? 0;
    const isPaused = Boolean(pausedByKey[k]);
    if (isRunning || qLen === 0 || isPaused) {
      machine.armedKeys.delete(k);
    } else if (wasRunning && !isRunning) {
      machine.armedKeys.add(k);
    }
  }
}

export function evaluateQueueAutoDrain(
  machine: QueueAutoDrainMachineState,
  input: QueueAutoDrainInput
): QueueAutoDrainDecision {
  const key = input.currentQueueKey;
  if (!key) {
    return { shouldScheduleDrain: false, targetQueueKey: null, targetItemId: null };
  }

  const wasRunning = machine.prevRunningByKey.get(key) ?? false;
  machine.prevRunningByKey.set(key, input.effectiveRunningNow);

  if (input.queueLength === 0 || input.queuePaused || input.effectiveRunningNow) {
    machine.armedKeys.delete(key);
    return { shouldScheduleDrain: false, targetQueueKey: null, targetItemId: null };
  }

  if (wasRunning && !input.effectiveRunningNow) {
    machine.armedKeys.add(key);
  }

  if (
    !machine.armedKeys.has(key) ||
    !input.activeOnline ||
    input.loadingSession ||
    input.autoDraining ||
    !input.headItemId
  ) {
    return { shouldScheduleDrain: false, targetQueueKey: null, targetItemId: null };
  }

  return {
    shouldScheduleDrain: true,
    targetQueueKey: key,
    targetItemId: input.headItemId
  };
}

export function consumeArmedQueueAutoDrain(
  machine: QueueAutoDrainMachineState,
  queueKey: string
): void {
  machine.armedKeys.delete(queueKey);
}

export function removeAutoDrainKeys(
  machine: QueueAutoDrainMachineState,
  match: string | ((key: string) => boolean)
): void {
  if (typeof match === "string") {
    machine.prevRunningByKey.delete(match);
    machine.armedKeys.delete(match);
    return;
  }
  for (const k of Array.from(machine.prevRunningByKey.keys())) {
    if (match(k)) machine.prevRunningByKey.delete(k);
  }
  for (const k of Array.from(machine.armedKeys.keys())) {
    if (match(k)) machine.armedKeys.delete(k);
  }
}

// ---------------------------------------------------------------------------
// Scoped Per-Session, Per-Field Optimistic Metadata Mutation & Rollback
// ---------------------------------------------------------------------------

export interface SessionMetaFieldFlightState {
  latestSeq: number;
  inFlightSeqs: Set<number>;
  highestConfirmedSeq: number;
  confirmedMetaValue: SessionMeta[keyof SessionMeta];
  confirmedTitle?: string;
  confirmedUnread?: boolean;
}

export interface SessionMetaMutationTracker {
  nextSeq: number;
  fieldSeqs: Map<string, number>;
  fieldFlights: Map<string, SessionMetaFieldFlightState>;
}

export interface PendingSessionMetaMutation {
  deviceId: string;
  sessionId: string;
  mutationSeq: number;
  fields: Array<keyof SessionMeta>;
  previousMetaValues: Partial<SessionMeta>;
  hadTitleChange: boolean;
  previousTitle?: string;
  hadUnreadChange: boolean;
  previousUnread?: boolean;
}

export function createSessionMetaMutationTracker(): SessionMetaMutationTracker {
  return {
    nextSeq: 0,
    fieldSeqs: new Map<string, number>(),
    fieldFlights: new Map<string, SessionMetaFieldFlightState>()
  };
}

function metaFieldVersionKey(
  deviceId: string,
  sessionId: string,
  field: keyof SessionMeta
): string {
  return `${deviceId}::${sessionId}::${String(field)}`;
}

function assignMetaField<K extends keyof SessionMeta>(
  target: Partial<SessionMeta>,
  key: K,
  value: SessionMeta[K]
): void {
  target[key] = value;
}

export function applyOptimisticSessionMetaPatch(
  sessions: SessionSummary[],
  tracker: SessionMetaMutationTracker,
  deviceId: string,
  sessionId: string,
  patch: Partial<SessionMeta>
): { sessions: SessionSummary[]; token: PendingSessionMetaMutation } {
  const mutationSeq = ++tracker.nextSeq;
  const fields = Object.keys(patch) as Array<keyof SessionMeta>;
  const target = sessions.find((s) => s.sessionId === sessionId);
  const previousMetaValues: Partial<SessionMeta> = {};

  for (const field of fields) {
    const verKey = metaFieldVersionKey(deviceId, sessionId, field);
    tracker.fieldSeqs.set(verKey, mutationSeq);
    let flight = tracker.fieldFlights.get(verKey);
    if (!flight || flight.inFlightSeqs.size === 0) {
      flight = {
        latestSeq: mutationSeq,
        inFlightSeqs: new Set([mutationSeq]),
        highestConfirmedSeq: 0,
        confirmedMetaValue: target?.meta[field],
        confirmedTitle: target?.title,
        confirmedUnread: target?.unread
      };
      tracker.fieldFlights.set(verKey, flight);
    } else {
      flight.latestSeq = mutationSeq;
      flight.inFlightSeqs.add(mutationSeq);
    }
    assignMetaField(
      previousMetaValues,
      field,
      flight.confirmedMetaValue as SessionMeta[typeof field]
    );
  }
  const hadTitleChange = typeof patch.customTitle === "string";
  const hadUnreadChange = typeof patch.markedAsUnread === "boolean";
  const titleFlight = tracker.fieldFlights.get(
    metaFieldVersionKey(deviceId, sessionId, "customTitle")
  );
  const unreadFlight = tracker.fieldFlights.get(
    metaFieldVersionKey(deviceId, sessionId, "markedAsUnread")
  );

  const nextSessions = sessions.map((s) => {
    if (s.sessionId !== sessionId) return s;
    const nextMeta: SessionMeta = { ...s.meta, ...patch };
    if (typeof patch.customTitle === "string") {
      nextMeta.customTitle = patch.customTitle.trim() || undefined;
    }
    const nextTitle =
      typeof patch.customTitle === "string" && patch.customTitle.trim()
        ? patch.customTitle.trim()
        : s.title;
    const nextUnread =
      patch.markedAsUnread === true
        ? true
        : patch.markedAsUnread === false
          ? false
          : s.unread;
    return {
      ...s,
      title: nextTitle,
      unread: nextUnread,
      meta: nextMeta
    };
  });

  return {
    sessions: nextSessions,
    token: {
      deviceId,
      sessionId,
      mutationSeq,
      fields,
      previousMetaValues,
      hadTitleChange,
      previousTitle: titleFlight?.confirmedTitle ?? target?.title,
      hadUnreadChange,
      previousUnread: unreadFlight?.confirmedUnread ?? target?.unread
    }
  };
}

function hasNewerInFlightOrConfirmed(
  flight: SessionMetaFieldFlightState | undefined,
  mutationSeq: number
): boolean {
  if (!flight) return false;
  if (flight.highestConfirmedSeq > mutationSeq) return true;
  for (const seq of flight.inFlightSeqs) {
    if (seq > mutationSeq) return true;
  }
  return false;
}

export function commitSessionMetaMutationSuccess(
  sessions: SessionSummary[],
  tracker: SessionMetaMutationTracker,
  token: PendingSessionMetaMutation,
  patch: Partial<SessionMeta>,
  serverMeta: SessionMeta
): SessionSummary[] {
  const prefix = `${token.deviceId}::${token.sessionId}::`;
  for (const field of token.fields) {
    const verKey = metaFieldVersionKey(token.deviceId, token.sessionId, field);
    const flight = tracker.fieldFlights.get(verKey);
    if (flight) {
      flight.inFlightSeqs.delete(token.mutationSeq);
      if (token.mutationSeq >= flight.highestConfirmedSeq) {
        flight.highestConfirmedSeq = token.mutationSeq;
        flight.confirmedMetaValue = serverMeta[field];
        if (field === "customTitle" && token.hadTitleChange) {
          const trimmed = typeof patch.customTitle === "string" ? patch.customTitle.trim() : "";
          if (trimmed) flight.confirmedTitle = trimmed;
        }
        if (
          field === "markedAsUnread" &&
          token.hadUnreadChange &&
          typeof patch.markedAsUnread === "boolean"
        ) {
          flight.confirmedUnread = patch.markedAsUnread;
        }
      }
    }
  }

  const next = sessions.map((s) => {
    if (s.sessionId !== token.sessionId) return s;
    const mergedMeta: SessionMeta = { ...serverMeta };
    // Preserve any fields on this session that have a newer confirmed or still-in-flight mutation
    for (const [verKey, flight] of tracker.fieldFlights.entries()) {
      if (!verKey.startsWith(prefix)) continue;
      if (!hasNewerInFlightOrConfirmed(flight, token.mutationSeq)) continue;
      const field = verKey.slice(prefix.length) as keyof SessionMeta;
      const newerVal = s.meta[field];
      if (newerVal === undefined) {
        delete mergedMeta[field];
      } else {
        assignMetaField(mergedMeta, field, newerVal);
      }
    }

    const titleFlight = tracker.fieldFlights.get(
      metaFieldVersionKey(token.deviceId, token.sessionId, "customTitle")
    );
    const nextTitle =
      token.hadTitleChange &&
      !hasNewerInFlightOrConfirmed(titleFlight, token.mutationSeq) &&
      typeof patch.customTitle === "string" &&
      patch.customTitle.trim()
        ? patch.customTitle.trim()
        : s.title;

    const unreadFlight = tracker.fieldFlights.get(
      metaFieldVersionKey(token.deviceId, token.sessionId, "markedAsUnread")
    );
    const nextUnread =
      token.hadUnreadChange && !hasNewerInFlightOrConfirmed(unreadFlight, token.mutationSeq)
        ? patch.markedAsUnread === true
          ? true
          : patch.markedAsUnread === false
            ? false
            : s.unread
        : s.unread;

    return {
      ...s,
      title: nextTitle,
      unread: nextUnread,
      meta: mergedMeta
    };
  });

  // Clean up flights that have zero remaining in-flight requests
  for (const field of token.fields) {
    const verKey = metaFieldVersionKey(token.deviceId, token.sessionId, field);
    const flight = tracker.fieldFlights.get(verKey);
    if (flight && flight.inFlightSeqs.size === 0) {
      tracker.fieldFlights.delete(verKey);
      tracker.fieldSeqs.delete(verKey);
    }
  }
  return next;
}

export function rollbackOptimisticSessionMetaPatch(
  sessions: SessionSummary[],
  tracker: SessionMetaMutationTracker,
  token: PendingSessionMetaMutation
): SessionSummary[] {
  const next = sessions.map((s) => {
    if (s.sessionId !== token.sessionId) return s;
    const nextMeta: SessionMeta = { ...s.meta };
    let nextTitle = s.title;
    let nextUnread = s.unread;
    let anyReverted = false;

    for (const field of token.fields) {
      const verKey = metaFieldVersionKey(token.deviceId, token.sessionId, field);
      const flight = tracker.fieldFlights.get(verKey);
      flight?.inFlightSeqs.delete(token.mutationSeq);

      // Keep UI showing newer still-in-flight optimistic mutation if one exists;
      // otherwise revert to the latest confirmed baseline (never an unconfirmed failed intermediate!).
      if (hasNewerInFlightOrConfirmed(flight, token.mutationSeq)) {
        continue;
      }
      if (flight && flight.inFlightSeqs.size > 0) {
        // An older mutation is still in flight; wait for it to settle unless everything failed
        continue;
      }

      anyReverted = true;
      const confirmedVal = flight
        ? (flight.confirmedMetaValue as SessionMeta[typeof field])
        : token.previousMetaValues[field];
      if (confirmedVal === undefined) {
        delete nextMeta[field];
      } else {
        assignMetaField(nextMeta, field, confirmedVal);
      }
      if (field === "customTitle" && token.hadTitleChange) {
        const baseTitle = flight?.confirmedTitle ?? token.previousTitle;
        if (baseTitle !== undefined) nextTitle = baseTitle;
      }
      if (field === "markedAsUnread" && token.hadUnreadChange) {
        const baseUnread = flight?.confirmedUnread ?? token.previousUnread;
        if (baseUnread !== undefined) nextUnread = baseUnread;
      }
    }

    if (!anyReverted) return s;
    return {
      ...s,
      title: nextTitle,
      unread: nextUnread,
      meta: nextMeta
    };
  });

  for (const field of token.fields) {
    const verKey = metaFieldVersionKey(token.deviceId, token.sessionId, field);
    const flight = tracker.fieldFlights.get(verKey);
    if (flight && flight.inFlightSeqs.size === 0) {
      tracker.fieldFlights.delete(verKey);
      tracker.fieldSeqs.delete(verKey);
    }
  }
  return next;
}

// ---------------------------------------------------------------------------
// Web Lock Screen Relock Cycle (0 = Every open/switch, 60 = 1h, 1440 = 24h, 10080 = 7 days default)
// ---------------------------------------------------------------------------

export const DEFAULT_WEB_RELOCK_MINUTES = 7 * 24 * 60;
const LS_WEB_RELOCK_MINUTES_KEY = "agy_link_web_relock_minutes_v2";

export function loadWebRelockMinutes(defaultMinutes = DEFAULT_WEB_RELOCK_MINUTES): number {
  if (typeof localStorage === "undefined") return defaultMinutes;
  try {
    const raw = localStorage.getItem(LS_WEB_RELOCK_MINUTES_KEY);
    if (raw === null) return defaultMinutes;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return defaultMinutes;
    return Math.max(0, Math.min(10_080, Math.floor(parsed)));
  } catch {
    return defaultMinutes;
  }
}

export function saveWebRelockMinutes(minutes: number): number {
  const clamped = Math.max(
    0,
    Math.min(
      10_080,
      Number.isFinite(minutes) ? Math.floor(minutes) : DEFAULT_WEB_RELOCK_MINUTES
    )
  );
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(LS_WEB_RELOCK_MINUTES_KEY, String(clamped));
    } catch {
      // Ignore private-mode storage errors
    }
  }
  return clamped;
}

export function getWebRelockAfterMs(defaultMs = DEFAULT_WEB_RELOCK_MINUTES * 60_000): number {
  const defaultMinutes = Math.max(0, Math.round(defaultMs / 60_000));
  return loadWebRelockMinutes(defaultMinutes) * 60_000;
}
