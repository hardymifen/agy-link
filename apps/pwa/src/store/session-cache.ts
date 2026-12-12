import type {
  DeviceInfo,
  ModelUsageReport,
  PromptFileAttachment,
  PromptImage,
  SessionConfigState,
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

const memSessions = new Map<string, CachedSessionEntry>();
const memDevices = new Map<string, CachedDeviceSnapshot>();
const memQueues = new Map<string, CachedQueueEntry>();
const memSessionWriteSeq = new Map<string, number>();
const memDeviceWriteSeq = new Map<string, number>();
let cacheWriteSeq = 0;
const dirtyQueueKeys = new Set<string>();
let memQueuesSeeded = false;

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
                  typeof (a as Record<string, unknown>).content === "string"
              )
          )
          .map((a) => ({
            name: String(a.name).trim(),
            ...(typeof a.mimeType === "string" ? { mimeType: a.mimeType } : {}),
            content: String(a.content),
            ...(typeof a.size === "number" && a.size >= 0 ? { size: a.size } : {})
          }))
      : [];
    if (!id || (!text.trim() && images.length === 0 && attachments.length === 0)) continue;
    out.push({
      id,
      text,
      images,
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
      stripped[k] = items.map((it) => ({
        ...it,
        images: [],
        ...(it.attachments && it.attachments.length > 0
          ? {
              attachments: it.attachments.map((a) => ({
                ...a,
                content: ""
              }))
            }
          : {})
      }));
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

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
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
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function pruneOldSessions(db: IDBDatabase): Promise<void> {
  try {
    const tx = db.transaction(STORE_SESSIONS, "readwrite");
    const store = tx.objectStore(STORE_SESSIONS);
    const total = await idbReq(store.count());
    if (total <= MAX_IDB_SESSIONS) return;
    let toDelete = total - MAX_IDB_SESSIONS;
    const idx = store.index("by_savedAt");
    await new Promise<void>((resolve) => {
      const cursorReq = idx.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor || toDelete <= 0) {
          resolve();
          return;
        }
        cursor.delete();
        toDelete -= 1;
        cursor.continue();
      };
      cursorReq.onerror = () => resolve();
    });
  } catch {
    // Non-fatal
  }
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
      tx.objectStore(STORE_SESSIONS).get(key)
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
}): void {
  if (!input.deviceId || !input.sessionId) return;
  const key = sessionKey(input.deviceId, input.sessionId);
  memSessionWriteSeq.set(key, ++cacheWriteSeq);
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

  void openCacheDb().then(async (db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_SESSIONS, "readwrite");
      tx.objectStore(STORE_SESSIONS).put(entry);
      await new Promise<void>((resolve) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
      await pruneOldSessions(db);
    } catch {
      // Ignore quota / private-mode write errors
    }
  });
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
      tx.objectStore(STORE_DEVICES).get(deviceId)
    );
    const existingL1 = memDevices.get(deviceId);
    if ((memDeviceWriteSeq.get(deviceId) ?? 0) !== seqBefore) {
      return existingL1 ?? null;
    }
    if (!snap || snap.deviceId !== deviceId) return null;
    if (existingL1 && existingL1.savedAt >= snap.savedAt) {
      return existingL1;
    }
    memDevices.set(deviceId, snap);
    return snap;
  } catch {
    return null;
  }
}

export function saveCachedDevice(
  deviceId: string,
  patch: Partial<Omit<CachedDeviceSnapshot, "deviceId" | "savedAt">>
): void {
  if (!deviceId) return;
  memDeviceWriteSeq.set(deviceId, ++cacheWriteSeq);
  const prev = memDevices.get(deviceId);
  const next: CachedDeviceSnapshot = {
    deviceId,
    deviceInfo: patch.deviceInfo !== undefined ? patch.deviceInfo : (prev?.deviceInfo ?? null),
    sessions: patch.sessions !== undefined ? patch.sessions : (prev?.sessions ?? []),
    skills: patch.skills !== undefined ? patch.skills : (prev?.skills ?? []),
    lastSessionId:
      patch.lastSessionId !== undefined ? patch.lastSessionId : (prev?.lastSessionId ?? null),
    modelUsage:
      patch.modelUsage !== undefined ? patch.modelUsage : (prev?.modelUsage ?? null),
    savedAt: Date.now()
  };
  memDevices.set(deviceId, next);

  void openCacheDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_DEVICES, "readwrite");
      tx.objectStore(STORE_DEVICES).put(next);
    } catch {
      // Ignore storage errors
    }
  });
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
        store.put(entry);
      } else {
        store.delete(key);
      }
    } catch {
      // Ignore storage errors
    }
  });
}

export async function loadAllCachedQueues(): Promise<{
  queues: Record<string, CachedQueuedPrompt[]>;
  paused: Record<string, boolean>;
}> {
  ensureMemQueuesSeeded();
  const db = await openCacheDb();
  if (db) {
    try {
      const tx = db.transaction(STORE_QUEUES, "readonly");
      const entries = await idbReq<CachedQueueEntry[]>(
        tx.objectStore(STORE_QUEUES).getAll()
      );
      if (Array.isArray(entries)) {
        for (const rec of entries) {
          if (!rec || typeof rec.key !== "string" || dirtyQueueKeys.has(rec.key)) continue;
          const items = sanitizeQueuedItems(rec.items);
          if (items.length === 0) continue;
          memQueues.set(rec.key, {
            key: rec.key,
            deviceId: rec.deviceId || rec.key.split("::")[0] || "",
            items,
            paused: Boolean(rec.paused),
            savedAt: typeof rec.savedAt === "number" ? rec.savedAt : Date.now()
          });
        }
        syncMirrorFromMemQueues();
      }
    } catch {
      // Fallback to seeded localStorage state
    }
  }
  return loadQueuedStateSync();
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
