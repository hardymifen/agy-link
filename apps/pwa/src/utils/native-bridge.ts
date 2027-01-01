export interface NativeIOSBridgeState {
  version: string;
  biometricSupported: boolean;
  biometricEnabled: boolean;
  relockMinutes: number;
}

interface WebKitMessageHandler {
  postMessage: (msg: Record<string, unknown>) => void;
}

interface NativeWindowGlobals {
  __AGY_NATIVE_IOS__?: Partial<NativeIOSBridgeState>;
  __agyNativeResolve?: (reqId: string, payload: unknown) => void;
  webkit?: {
    messageHandlers?: {
      agyNative?: WebKitMessageHandler;
    };
  };
}

function getNativeWin(): (Window & NativeWindowGlobals) | null {
  if (typeof window === "undefined") return null;
  return window as unknown as Window & NativeWindowGlobals;
}

export function isNativeIOSApp(): boolean {
  const w = getNativeWin();
  return Boolean(w && w.__AGY_NATIVE_IOS__ && w.webkit?.messageHandlers?.agyNative);
}

export function getNativeIOSState(): NativeIOSBridgeState | null {
  const w = getNativeWin();
  const raw = w?.__AGY_NATIVE_IOS__;
  if (!raw || !w?.webkit?.messageHandlers?.agyNative) return null;
  return {
    version: typeof raw.version === "string" ? raw.version : "1.0",
    biometricSupported: raw.biometricSupported !== false,
    biometricEnabled: raw.biometricEnabled !== false,
    relockMinutes:
      typeof raw.relockMinutes === "number" &&
      Number.isFinite(raw.relockMinutes) &&
      raw.relockMinutes >= 0
        ? Math.min(10_080, Math.floor(raw.relockMinutes))
        : 10_080
  };
}

let reqCounter = 0;
const pendingCalls = new Map<
  string,
  {
    resolve: (val: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

function ensureResolverInstalled(w: Window & NativeWindowGlobals): void {
  if (typeof w.__agyNativeResolve === "function") return;
  w.__agyNativeResolve = (reqId: string, payload: unknown) => {
    const entry = pendingCalls.get(reqId);
    if (!entry) return;
    pendingCalls.delete(reqId);
    clearTimeout(entry.timer);
    if (payload && typeof payload === "object") {
      const rec = payload as Record<string, unknown>;
      if (w.__AGY_NATIVE_IOS__) {
        if (typeof rec.biometricEnabled === "boolean") {
          w.__AGY_NATIVE_IOS__.biometricEnabled = rec.biometricEnabled;
        }
        if (typeof rec.biometricSupported === "boolean") {
          w.__AGY_NATIVE_IOS__.biometricSupported = rec.biometricSupported;
        }
        if (typeof rec.relockMinutes === "number") {
          w.__AGY_NATIVE_IOS__.relockMinutes = rec.relockMinutes;
        }
      }
    }
    entry.resolve(payload);
  };
}

function callNativeBridge<T>(
  action: string,
  params: Record<string, unknown> = {},
  timeoutMs = 60_000
): Promise<T | null> {
  const w = getNativeWin();
  const handler = w?.webkit?.messageHandlers?.agyNative;
  if (!w || !handler) return Promise.resolve(null);
  ensureResolverInstalled(w);
  const reqId = `nat-${Date.now()}-${++reqCounter}`;
  return new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(reqId);
      resolve(null);
    }, timeoutMs);
    pendingCalls.set(reqId, {
      resolve: (val) => resolve((val as T) ?? null),
      timer
    });
    try {
      handler.postMessage({ ...params, action, reqId });
    } catch {
      clearTimeout(timer);
      pendingCalls.delete(reqId);
      resolve(null);
    }
  });
}

export function subscribeNativeIOSState(
  listener: (state: NativeIOSBridgeState) => void
): () => void {
  const w = getNativeWin();
  if (!w || typeof w.addEventListener !== "function") return () => undefined;
  const onEvent = () => {
    const st = getNativeIOSState();
    if (st) listener(st);
  };
  w.addEventListener("agy:native-state", onEvent);
  return () => {
    w.removeEventListener("agy:native-state", onEvent);
  };
}

export async function setNativeBiometricEnabled(
  enabled: boolean
): Promise<{ ok: boolean; enabled: boolean; error?: string }> {
  const res = await callNativeBridge<{
    ok?: boolean;
    biometricEnabled?: boolean;
    error?: string;
  }>("setBiometricEnabled", { enabled });
  if (!res) {
    return {
      ok: false,
      enabled: getNativeIOSState()?.biometricEnabled ?? false,
      error: "原生面容通道未响应，请重试"
    };
  }
  return {
    ok: Boolean(res.ok),
    enabled:
      typeof res.biometricEnabled === "boolean"
        ? res.biometricEnabled
        : enabled && Boolean(res.ok),
    error: typeof res.error === "string" && res.error ? res.error : undefined
  };
}

export async function setNativeRelockMinutes(
  relockMinutes: number
): Promise<{ ok: boolean; relockMinutes: number }> {
  const clamped = Math.max(
    0,
    Math.min(10_080, Number.isFinite(relockMinutes) ? Math.floor(relockMinutes) : 10_080)
  );
  const res = await callNativeBridge<{ ok?: boolean; relockMinutes?: number }>(
    "setRelockMinutes",
    { relockMinutes: clamped },
    10_000
  );
  const effective =
    typeof res?.relockMinutes === "number" ? res.relockMinutes : clamped;
  return { ok: Boolean(res?.ok), relockMinutes: effective };
}

export function lockNativeAppNow(): void {
  const w = getNativeWin();
  try {
    w?.webkit?.messageHandlers?.agyNative?.postMessage({ action: "lockNow" });
  } catch {
    // ignore
  }
}

export function openNativeServerSettings(): void {
  const w = getNativeWin();
  try {
    w?.webkit?.messageHandlers?.agyNative?.postMessage({ action: "openServerSettings" });
  } catch {
    // ignore
  }
}

let lastNotifiedTopHex = "";

export function notifyNativeTopColor(hex: string): void {
  if (!hex || hex === lastNotifiedTopHex) return;
  const w = getNativeWin();
  const handler = w?.webkit?.messageHandlers?.agyNative;
  if (!w?.__AGY_NATIVE_IOS__ || !handler) return;
  lastNotifiedTopHex = hex;
  try {
    handler.postMessage({ action: "setTopColor", hex });
  } catch {
    // ignore
  }
}

export interface NativeShortcutEvent {
  type: "shortcut";
  shortcut: "new_chat" | "voice_task" | "automations";
}

export interface NativeSharedPayloadEvent {
  type: "shared";
  text?: string;
  url?: string;
  fileName?: string;
  mimeType?: string;
  dataBase64?: string;
}

export interface NativeNotificationActionEvent {
  type: "notification_action";
  action: "APPROVE_ONCE" | "DENY" | "REPLY_TEXT" | "OPEN";
  sessionId?: string;
  deviceId?: string;
  requestId?: string;
  replyText?: string;
}

export type NativePendingEvent =
  | NativeShortcutEvent
  | NativeSharedPayloadEvent
  | NativeNotificationActionEvent;

export function syncNativeBadgeCount(count: number): void {
  const safe = Math.max(0, Math.min(999, Math.floor(count)));
  void callNativeBridge("setBadgeCount", { count: safe }, 3_000);
}

export function requestNativeNotificationPermission(): Promise<boolean> {
  return callNativeBridge<{ ok?: boolean; granted?: boolean }>(
    "requestNativeNotificationPermission",
    {},
    15_000
  ).then((res) => Boolean(res?.granted));
}

export function postNativeNotification(input: {
  title: string;
  body: string;
  sessionId?: string;
  deviceId?: string;
  requestId?: string;
  category?: "AGY_APPROVAL" | "AGY_DONE";
}): void {
  void callNativeBridge("postNativeNotification", input, 4_000);
}

export async function consumePendingNativeEvents(): Promise<NativePendingEvent[]> {
  if (!isNativeIOSApp()) return [];
  const res = await callNativeBridge<{ events?: NativePendingEvent[] }>(
    "consumePendingNativeEvents",
    {},
    4_000
  );
  return Array.isArray(res?.events) ? res.events : [];
}

export function subscribeNativeEvent<T>(
  eventName:
    | "agy:native-shortcut"
    | "agy:native-shared-payload"
    | "agy:native-notification-action",
  listener: (detail: T) => void
): () => void {
  const w = getNativeWin();
  if (!w || typeof w.addEventListener !== "function") return () => undefined;
  const handler = (ev: Event) => {
    const ce = ev as CustomEvent<T>;
    if (ce?.detail) listener(ce.detail);
  };
  w.addEventListener(eventName, handler);
  return () => w.removeEventListener(eventName, handler);
}
