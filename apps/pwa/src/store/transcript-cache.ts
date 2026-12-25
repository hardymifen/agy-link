import type { TranscriptVersion, WireMediaRef, WireMessage } from "@agy-link/protocol";

/**
 * Dedicated IndexedDB database for Batch 2 incremental transcript sync.
 *
 * Intentionally separate from `agy_link_cache_v1` (kept at version 2) so rolling
 * back to an older PWA build never encounters an IndexedDB version mismatch error
 * and existing unsent queues remain 100% untouched.
 */
const TRANSCRIPT_DB_NAME = "agy_link_transcript_v1";
const TRANSCRIPT_DB_VERSION = 1;
const STORE_SNAPSHOTS = "snapshots";
const STORE_MEDIA = "media";

export interface StoredTranscriptSnapshot {
  key: string; // `${deviceId}::${sessionId}`
  deviceId: string;
  sessionId: string;
  version: TranscriptVersion;
  cursor: string;
  messages: WireMessage[];
  hasMoreHistory: boolean;
  historyCursor?: string;
  savedAt: number;
}

export interface StoredMediaEntry {
  key: string; // `${deviceId}::${sessionId}::${mediaId}`
  meta: WireMediaRef;
  dataBase64: string;
  savedAt: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openTranscriptDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(TRANSCRIPT_DB_NAME, TRANSCRIPT_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
          const snap = db.createObjectStore(STORE_SNAPSHOTS, { keyPath: "key" });
          snap.createIndex("by_device", "deviceId", { unique: false });
          snap.createIndex("by_savedAt", "savedAt", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_MEDIA)) {
          const media = db.createObjectStore(STORE_MEDIA, { keyPath: "key" });
          media.createIndex("by_savedAt", "savedAt", { unique: false });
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

function makeKey(deviceId: string, sessionId: string): string {
  return `${deviceId}::${sessionId}`;
}

export async function readTranscriptSnapshot(
  deviceId: string,
  sessionId: string
): Promise<StoredTranscriptSnapshot | null> {
  const db = await openTranscriptDb();
  if (!db) return null;
  try {
    return await new Promise<StoredTranscriptSnapshot | null>((resolve) => {
      const tx = db.transaction(STORE_SNAPSHOTS, "readonly");
      const req = tx.objectStore(STORE_SNAPSHOTS).get(makeKey(deviceId, sessionId));
      req.onsuccess = () => {
        const val = req.result as StoredTranscriptSnapshot | undefined;
        resolve(val && Array.isArray(val.messages) && val.version ? val : null);
      };
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

/**
 * Atomically persists messages and their matching sync cursor in ONE IndexedDB
 * record and transaction so a crash never pairs old messages with a newer cursor.
 */
export async function saveTranscriptSnapshotAtomic(
  input: Omit<StoredTranscriptSnapshot, "key" | "savedAt">
): Promise<boolean> {
  const db = await openTranscriptDb();
  if (!db) return false;
  const record: StoredTranscriptSnapshot = {
    ...input,
    key: makeKey(input.deviceId, input.sessionId),
    savedAt: Date.now()
  };
  try {
    const tx = db.transaction(STORE_SNAPSHOTS, "readwrite");
    tx.objectStore(STORE_SNAPSHOTS).put(record);
    return await new Promise<boolean>((resolve) => {
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function readCachedMediaAsset(
  deviceId: string,
  sessionId: string,
  mediaId: string
): Promise<StoredMediaEntry | null> {
  const db = await openTranscriptDb();
  if (!db) return null;
  try {
    return await new Promise<StoredMediaEntry | null>((resolve) => {
      const tx = db.transaction(STORE_MEDIA, "readonly");
      const req = tx.objectStore(STORE_MEDIA).get(`${deviceId}::${sessionId}::${mediaId}`);
      req.onsuccess = () => resolve((req.result as StoredMediaEntry | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function saveCachedMediaAsset(
  deviceId: string,
  sessionId: string,
  meta: WireMediaRef,
  dataBase64: string
): Promise<boolean> {
  const db = await openTranscriptDb();
  if (!db) return false;
  const rec: StoredMediaEntry = {
    key: `${deviceId}::${sessionId}::${meta.id}`,
    meta,
    dataBase64,
    savedAt: Date.now()
  };
  try {
    const tx = db.transaction(STORE_MEDIA, "readwrite");
    tx.objectStore(STORE_MEDIA).put(rec);
    return await new Promise<boolean>((resolve) => {
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  } catch {
    return false;
  }
}
