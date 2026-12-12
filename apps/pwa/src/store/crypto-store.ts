import {
  computeSafetyCode,
  deriveSessionKey,
  generateIdentityKeyPair,
  type ExecPolicy,
  type PlatformKind,
  type SerializedKeyPair,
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
  identityKeyPair: SerializedKeyPair;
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
  return "cli-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export async function loadOrCreateClientProfile(): Promise<ClientProfile> {
  const raw = localStorage.getItem(PROFILE_KEY);
  if (raw) {
    try {
      return JSON.parse(raw) as ClientProfile;
    } catch {
      // regenerate
    }
  }
  const identityKeyPair = await generateIdentityKeyPair();
  const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isAndroid = /Android/i.test(navigator.userAgent);
  const clientName = isIOS ? "iPhone / iPad" : isAndroid ? "Android Phone" : "Mobile Browser";
  const profile: ClientProfile = {
    clientId: randomUuid(),
    clientName,
    identityKeyPair
  };
  localStorage.setItem(PROFILE_KEY, JSON.stringify(profile));
  return profile;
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
  const key = await deriveSessionKey(
    profile.identityKeyPair.privateJwk,
    device.publicJwk
  );
  keyCache.set(device.deviceId, key);
  return key;
}

export function clearDeviceKeyCache(deviceId?: string): void {
  if (deviceId) keyCache.delete(deviceId);
  else keyCache.clear();
}

export async function hashPin(pin: string): Promise<string> {
  const data = new TextEncoder().encode("agy-pin:" + pin);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function getSavedPinHash(): string | null {
  return localStorage.getItem(PIN_KEY);
}

export function savePinHash(hash: string | null): void {
  if (!hash) localStorage.removeItem(PIN_KEY);
  else localStorage.setItem(PIN_KEY, hash);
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
