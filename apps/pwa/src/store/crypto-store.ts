import {
  computeSafetyCode,
  deriveSessionKey,
  generateIdentityKeyPair,
  importPrivateKey,
  type ExecPolicy,
  type PlatformKind,
  type ThoughtLevel
} from "@agy-link/protocol";

export interface PairedDevice {
  deviceId: string;
  deviceName: string;
  platform: PlatformKind;
  publicJwk: JsonWebKey;
  safetyCode: string;
  pairedAt: string;
}

export type ThemeMode = "system" | "light" | "dark";

export interface ClientProfile {
  clientId: string;
  clientName: string;
  identityKeyPair: { publicJwk: JsonWebKey };
  /**
   * The identity private key. Normally a non-extractable CryptoKey kept in IndexedDB, so page
   * scripts (and anything injected into the page) can use it but never read it out.
   */
  privateKey: CryptoKey;
}

export interface DefaultModelPrefs {
  model: string;
  thoughtLevel: ThoughtLevel;
  execPolicy: ExecPolicy;
}

const PROFILE_KEY = "agy_link_client_profile_v1";
const DEFAULT_MODEL_PREFIX = "agy_link_default_model_v1:";
const DEVICES_KEY = "agy_link_paired_devices_v1";
const ACTIVE_DEVICE_KEY = "agy_link_active_device_v1";
const THEME_KEY = "agy_link_theme_v1";
const PIN_KEY = "agy_link_pin_hash_v1";

function randomUuid(): string {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  const buf = new Uint8Array(16);
  globalThis.crypto.getRandomValues(buf);
  return "cli-" + Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

const KEY_DB = "agy-link-keys";
const KEY_STORE = "kv";
const IDENTITY_RECORD = "identity-v1";
const IDB_OPEN_TIMEOUT_MS = 3000;

export class IdentityStorageUnavailableError extends Error {
  constructor(message = "本地密钥库暂时不可用，请重试") {
    super(message);
    this.name = "IdentityStorageUnavailableError";
  }
}

interface StoredIdentity {
  clientId: string;
  clientName: string;
  publicJwk: JsonWebKey;
  privateKey: CryptoKey;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestPersistentStorage(): void {
  try {
    const storage = globalThis.navigator?.storage as
      | { persist?: () => Promise<boolean> }
      | undefined;
    if (typeof storage?.persist === "function") {
      void storage.persist().catch(() => undefined);
    }
  } catch {
    // ignore storage persist errors
  }
}

function openKeyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("IndexedDB open timed out"));
    }, IDB_OPEN_TIMEOUT_MS);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(KEY_DB, 1);
    } catch (err) {
      finish(() => reject(err));
      return;
    }
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(KEY_STORE)) {
        req.result.createObjectStore(KEY_STORE);
      }
    };
    req.onsuccess = () => finish(() => resolve(req.result));
    req.onerror = () => finish(() => reject(req.error ?? new Error("IndexedDB open failed")));
    req.onblocked = () => finish(() => reject(new Error("IndexedDB blocked")));
  });
}

async function idbGetIdentity(): Promise<StoredIdentity | null> {
  const db = await openKeyDb();
  try {
    return await new Promise<StoredIdentity | null>((resolve, reject) => {
      const req = db.transaction(KEY_STORE, "readonly").objectStore(KEY_STORE).get(IDENTITY_RECORD);
      req.onsuccess = () => resolve((req.result as StoredIdentity | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function idbPutIdentity(rec: StoredIdentity): Promise<void> {
  const db = await openKeyDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(KEY_STORE, "readwrite");
      tx.objectStore(KEY_STORE).put(rec, IDENTITY_RECORD);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write aborted"));
    });
  } finally {
    db.close();
  }
}

function defaultClientName(): string {
  const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isAndroid = /Android/i.test(navigator.userAgent);
  return isIOS ? "iPhone / iPad" : isAndroid ? "Android Phone" : "Mobile Browser";
}

interface LegacyProfile {
  clientId?: string;
  clientName?: string;
  identityKeyPair?: { publicJwk?: JsonWebKey; privateJwk?: JsonWebKey };
}

function readLegacyProfile(): LegacyProfile | null {
  const raw = localStorage.getItem(PROFILE_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as LegacyProfile;
  } catch {
    return null;
  }
}

/** localStorage keeps only the public half, for code that needs the id before IndexedDB opens. */
function writePublicMarker(rec: { clientId: string; clientName: string; publicJwk: JsonWebKey }): void {
  localStorage.setItem(
    PROFILE_KEY,
    JSON.stringify({
      clientId: rec.clientId,
      clientName: rec.clientName,
      identityKeyPair: { publicJwk: rec.publicJwk }
    })
  );
}

function toProfile(rec: StoredIdentity): ClientProfile {
  return {
    clientId: rec.clientId,
    clientName: rec.clientName,
    identityKeyPair: { publicJwk: rec.publicJwk },
    privateKey: rec.privateKey
  };
}

type IdentityReadResult =
  | { status: "found"; record: StoredIdentity }
  | { status: "empty" }
  | { status: "error"; error: unknown };

async function readIdentityWithRetry(
  maxAttempts = 3,
  baseDelayMs = 120
): Promise<IdentityReadResult> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const stored = await idbGetIdentity();
      if (stored?.privateKey && stored.clientId) {
        return { status: "found", record: stored };
      }
      return { status: "empty" };
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts && baseDelayMs > 0) {
        await sleep(baseDelayMs * attempt);
      }
    }
  }
  return { status: "error", error: lastError };
}

/**
 * Loads this browser's identity, creating it on first run.
 *
 * Earlier builds kept the private key as an exportable JWK in localStorage, readable by any
 * script on the page. It is now imported once as a non-extractable CryptoKey, stored in
 * IndexedDB, and the JWK is erased. Pairings survive the migration because the key itself
 * does not change.
 */
export async function loadOrCreateClientProfile(opts?: {
  retryDelayMs?: number;
}): Promise<ClientProfile> {
  const retryDelayMs = opts?.retryDelayMs ?? 120;
  const readResult = await readIdentityWithRetry(3, retryDelayMs);
  if (readResult.status === "found") {
    requestPersistentStorage();
    return toProfile(readResult.record);
  }
  const idbUsable = readResult.status !== "error";

  const legacy = readLegacyProfile();
  const legacyJwk = legacy?.identityKeyPair?.privateJwk;
  const legacyPub = legacy?.identityKeyPair?.publicJwk;
  if (legacy?.clientId && legacyJwk && legacyPub) {
    const rec: StoredIdentity = {
      clientId: legacy.clientId,
      clientName: legacy.clientName || defaultClientName(),
      publicJwk: legacyPub,
      privateKey: await importPrivateKey(legacyJwk, false)
    };
    if (idbUsable) {
      try {
        await idbPutIdentity(rec);
        writePublicMarker(rec);
        requestPersistentStorage();
      } catch {
        // Could not persist the CryptoKey (e.g. storage disabled): keep the legacy record so
        // the identity is not lost; the key is still used through the non-extractable handle.
      }
    }
    return toProfile(rec);
  }

  if (legacy?.clientId && !legacyJwk) {
    if (readResult.status === "error") {
      throw new IdentityStorageUnavailableError();
    }
    if (retryDelayMs > 0) {
      await sleep(retryDelayMs);
    }
    let confirmStored: StoredIdentity | null = null;
    try {
      confirmStored = await idbGetIdentity();
    } catch {
      throw new IdentityStorageUnavailableError();
    }
    if (confirmStored?.privateKey && confirmStored.clientId) {
      requestPersistentStorage();
      return toProfile(confirmStored);
    }
    // Both initial and confirmation reads succeeded cleanly and found no record:
    // the key store was actually wiped, so existing pairings are unusable.
    console.warn("[agy-link] identity key store was cleared; devices must be paired again");
    localStorage.removeItem(DEVICES_KEY);
    localStorage.removeItem(ACTIVE_DEVICE_KEY);
  }

  const fresh = await generateIdentityKeyPair();
  const rec: StoredIdentity = {
    clientId: randomUuid(),
    clientName: defaultClientName(),
    publicJwk: fresh.publicJwk,
    privateKey: await importPrivateKey(fresh.privateJwk, false)
  };
  let persisted = false;
  if (idbUsable) {
    try {
      await idbPutIdentity(rec);
      writePublicMarker(rec);
      requestPersistentStorage();
      persisted = true;
    } catch {
      persisted = false;
    }
  }
  if (!persisted) {
    // Last resort for browsers without usable IndexedDB: the legacy layout.
    localStorage.setItem(
      PROFILE_KEY,
      JSON.stringify({
        clientId: rec.clientId,
        clientName: rec.clientName,
        identityKeyPair: fresh
      })
    );
  }
  return toProfile(rec);
}

export function loadPairedDevices(): PairedDevice[] {
  const raw = localStorage.getItem(DEVICES_KEY);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as PairedDevice[];
  } catch {
    return [];
  }
}

export function savePairedDevices(devices: PairedDevice[]): void {
  localStorage.setItem(DEVICES_KEY, JSON.stringify(devices));
}

export function getActiveDeviceId(): string | null {
  return localStorage.getItem(ACTIVE_DEVICE_KEY);
}

export function setActiveDeviceId(deviceId: string | null): void {
  if (!deviceId) {
    localStorage.removeItem(ACTIVE_DEVICE_KEY);
  } else {
    localStorage.setItem(ACTIVE_DEVICE_KEY, deviceId);
  }
}

export function loadThemeMode(): ThemeMode {
  const val = localStorage.getItem(THEME_KEY);
  if (val === "light" || val === "dark" || val === "system") return val;
  return "system";
}

export function saveThemeMode(mode: ThemeMode): void {
  localStorage.setItem(THEME_KEY, mode);
}

export async function buildPairedDevice(
  profile: ClientProfile,
  info: {
    deviceId: string;
    deviceName: string;
    platform: PlatformKind;
    publicJwk: JsonWebKey;
  }
): Promise<PairedDevice> {
  const safetyCode = await computeSafetyCode(
    profile.identityKeyPair.publicJwk,
    info.publicJwk
  );
  return {
    deviceId: info.deviceId,
    deviceName: info.deviceName,
    platform: info.platform,
    publicJwk: info.publicJwk,
    safetyCode,
    pairedAt: new Date().toISOString()
  };
}

const keyCache = new Map<string, CryptoKey>();

export async function getDeviceAesKey(
  profile: ClientProfile,
  device: PairedDevice
): Promise<CryptoKey> {
  const cached = keyCache.get(device.deviceId);
  if (cached) return cached;
  const key = await deriveSessionKey(profile.privateKey, device.publicJwk);
  keyCache.set(device.deviceId, key);
  return key;
}

export function clearDeviceKeyCache(deviceId?: string): void {
  if (deviceId) keyCache.delete(deviceId);
  else keyCache.clear();
}

const PIN_ITERATIONS = 200_000;

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function pbkdf2Pin(pin: string, saltHex: string, iterations: number): Promise<string> {
  const salt = new Uint8Array(saltHex.match(/.{2}/g)?.map((h) => parseInt(h, 16)) ?? []);
  const base = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("agy-pin:" + pin),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    base,
    256
  );
  return toHex(bits);
}

/**
 * Salted, slow hash of the local PIN: `pbkdf2$<iterations>$<salt>$<hash>`.
 * The PIN is a screen lock for a lent phone, not encryption, but a stored hash should still
 * not be reversible by trying one million candidates in a few milliseconds.
 */
export async function hashPin(pin: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const saltHex = toHex(salt.buffer);
  return `pbkdf2$${PIN_ITERATIONS}$${saltHex}$${await pbkdf2Pin(pin, saltHex, PIN_ITERATIONS)}`;
}

/** Checks a PIN against the saved hash, upgrading hashes written by older builds. */
export async function verifyPin(pin: string): Promise<boolean> {
  const saved = getSavedPinHash();
  if (!saved) return false;
  if (saved.startsWith("pbkdf2$")) {
    const [, iterRaw, saltHex, expected] = saved.split("$");
    const iterations = Number(iterRaw);
    if (!Number.isFinite(iterations) || iterations < 1 || !saltHex || !expected) return false;
    const actual = await pbkdf2Pin(pin, saltHex, iterations);
    if (actual.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
    return diff === 0;
  }
  // Legacy: unsalted SHA-256.
  const legacy = toHex(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode("agy-pin:" + pin))
  );
  if (legacy !== saved) return false;
  savePinHash(await hashPin(pin));
  return true;
}

const PIN_LENGTH_KEY = "agy_link_pin_len_v1";

/**
 * How many digits the saved PIN has, when known. With it the lock screen checks a PIN once,
 * when it is complete, and can say "wrong" straight away. PINs set by older builds have no
 * stored length until the first successful unlock records it.
 */
export function getSavedPinLength(): number | null {
  const n = Number(localStorage.getItem(PIN_LENGTH_KEY));
  return Number.isInteger(n) && n >= 4 && n <= 6 ? n : null;
}

export function savePinLength(length: number | null): void {
  if (length === null) localStorage.removeItem(PIN_LENGTH_KEY);
  else localStorage.setItem(PIN_LENGTH_KEY, String(length));
}

export function getSavedPinHash(): string | null {
  return localStorage.getItem(PIN_KEY);
}

export function savePinHash(hash: string | null): void {
  if (!hash) {
    localStorage.removeItem(PIN_KEY);
    localStorage.removeItem(PIN_LENGTH_KEY);
  } else localStorage.setItem(PIN_KEY, hash);
}

function parseDefaultModelPrefs(raw: string | null): DefaultModelPrefs | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const model = typeof parsed.model === "string" ? parsed.model.trim() : "";
    if (!model) return null;
    const thoughtLevel: ThoughtLevel =
      parsed.thoughtLevel === "low" ||
      parsed.thoughtLevel === "medium" ||
      parsed.thoughtLevel === "high" ||
      parsed.thoughtLevel === "xhigh"
        ? parsed.thoughtLevel
        : "high";
    const execPolicy: ExecPolicy =
      parsed.execPolicy === "auto" ||
      parsed.execPolicy === "ask" ||
      parsed.execPolicy === "plan"
        ? parsed.execPolicy
        : "auto";
    return { model, thoughtLevel, execPolicy };
  } catch {
    return null;
  }
}

export function loadDefaultModelPrefs(
  deviceId?: string | null
): DefaultModelPrefs | null {
  if (typeof localStorage === "undefined") return null;
  if (deviceId) {
    const devPrefs = parseDefaultModelPrefs(
      localStorage.getItem(`${DEFAULT_MODEL_PREFIX}${deviceId}`)
    );
    if (devPrefs) return devPrefs;
  }
  return parseDefaultModelPrefs(
    localStorage.getItem(`${DEFAULT_MODEL_PREFIX}global`)
  );
}

export function saveDefaultModelPrefs(
  deviceId: string | null | undefined,
  prefs: DefaultModelPrefs
): void {
  if (typeof localStorage === "undefined") return;
  const clean: DefaultModelPrefs = {
    model: prefs.model.trim(),
    thoughtLevel: prefs.thoughtLevel,
    execPolicy: prefs.execPolicy
  };
  if (!clean.model) return;
  const json = JSON.stringify(clean);
  try {
    localStorage.setItem(`${DEFAULT_MODEL_PREFIX}global`, json);
    if (deviceId) {
      localStorage.setItem(`${DEFAULT_MODEL_PREFIX}${deviceId}`, json);
    }
  } catch {
    // Ignore storage quota errors
  }
}
