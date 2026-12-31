/**
 * System notifications on this phone (Web Push), sent by the computer itself. On iPhone this
 * needs iOS 16.4+ and the app opened from its home-screen icon.
 *
 * A browser holds one subscription, and it is signed for one computer's key: turning
 * notifications on for another computer moves them there.
 */
import type { WebPushInfo, WebPushPrefs } from "@agy-link/protocol";
import type { AgyLinkClient } from "./link-client";

export const DEFAULT_WEB_PUSH_PREFS: WebPushPrefs = {
  notifyOnDone: true,
  notifyOnPermission: true,
  notifyOnError: true,
  showDetailsOnLockScreen: false
};

export type PushState =
  /** This browser cannot show system notifications. */
  | "unsupported"
  /** iPhone/iPad in a browser tab: works once the app is added to the home screen. */
  | "needs-install"
  /** The user (or the system) refused notifications for this site. */
  | "denied"
  | "off"
  | "on"
  /** On, but for another paired computer. */
  | "elsewhere";

export function decodeBase64Url(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(b.length));
  for (let i = 0; i < b.length; i += 1) out[i] = b.charCodeAt(i);
  return out;
}

export function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

export function pushSupport(): "ok" | "needs-install" | "unsupported" {
  if (typeof window === "undefined" || typeof navigator === "undefined") return "unsupported";
  if (!("serviceWorker" in navigator)) return "unsupported";
  // Typed as the plain interface so the `in` checks do not narrow `window` away.
  const w: Window = window;
  if ("PushManager" in w && "Notification" in w) return "ok";
  const ios =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone =
    w.matchMedia("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true;
  return ios && !standalone ? "needs-install" : "unsupported";
}

/** The service worker, or an error if it never came up (notifications need it). */
function worker(): Promise<ServiceWorkerRegistration> {
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error("后台服务没有启动，请完全关掉 App 再打开")),
        5000
      )
    )
  ]);
}

async function currentSubscription(): Promise<PushSubscription | null> {
  return (await worker()).pushManager.getSubscription();
}

function subscriptionParams(sub: PushSubscription): {
  endpoint: string;
  p256dh: string;
  auth: string;
} {
  const json = sub.toJSON();
  return {
    endpoint: sub.endpoint,
    p256dh: json.keys?.p256dh ?? "",
    auth: json.keys?.auth ?? ""
  };
}

export async function pushStatusWithPrefs(
  client: AgyLinkClient,
  deviceId: string
): Promise<{ state: PushState; prefs: WebPushPrefs }> {
  const support = pushSupport();
  if (support !== "ok") return { state: support, prefs: { ...DEFAULT_WEB_PUSH_PREFS } };
  if (Notification.permission === "denied") {
    return { state: "denied", prefs: { ...DEFAULT_WEB_PUSH_PREFS } };
  }
  const sub = await currentSubscription();
  if (!sub || Notification.permission !== "granted") {
    return { state: "off", prefs: { ...DEFAULT_WEB_PUSH_PREFS } };
  }
  const info = await client.call<WebPushInfo>(deviceId, "push.info", { endpoint: sub.endpoint });
  const prefs: WebPushPrefs = {
    notifyOnDone:
      typeof info.prefs?.notifyOnDone === "boolean"
        ? info.prefs.notifyOnDone
        : DEFAULT_WEB_PUSH_PREFS.notifyOnDone,
    notifyOnPermission:
      typeof info.prefs?.notifyOnPermission === "boolean"
        ? info.prefs.notifyOnPermission
        : DEFAULT_WEB_PUSH_PREFS.notifyOnPermission,
    notifyOnError:
      typeof info.prefs?.notifyOnError === "boolean"
        ? info.prefs.notifyOnError
        : DEFAULT_WEB_PUSH_PREFS.notifyOnError,
    showDetailsOnLockScreen:
      typeof info.prefs?.showDetailsOnLockScreen === "boolean"
        ? info.prefs.showDetailsOnLockScreen
        : DEFAULT_WEB_PUSH_PREFS.showDetailsOnLockScreen
  };
  if (!sameBytes(sub.options.applicationServerKey, decodeBase64Url(info.publicKey))) {
    return { state: "elsewhere", prefs };
  }
  return { state: info.subscribed ? "on" : "off", prefs };
}

export async function pushStatus(client: AgyLinkClient, deviceId: string): Promise<PushState> {
  return (await pushStatusWithPrefs(client, deviceId)).state;
}

export async function updatePushPrefs(
  client: AgyLinkClient,
  deviceId: string,
  patch: Partial<WebPushPrefs>
): Promise<WebPushPrefs> {
  const sub = await currentSubscription();
  const res = await client.call<{ ok?: boolean; prefs?: WebPushPrefs }>(deviceId, "push.prefs", {
    endpoint: sub?.endpoint ?? undefined,
    ...patch
  });
  return {
    notifyOnDone:
      typeof res.prefs?.notifyOnDone === "boolean"
        ? res.prefs.notifyOnDone
        : patch.notifyOnDone ?? DEFAULT_WEB_PUSH_PREFS.notifyOnDone,
    notifyOnPermission:
      typeof res.prefs?.notifyOnPermission === "boolean"
        ? res.prefs.notifyOnPermission
        : patch.notifyOnPermission ?? DEFAULT_WEB_PUSH_PREFS.notifyOnPermission,
    notifyOnError:
      typeof res.prefs?.notifyOnError === "boolean"
        ? res.prefs.notifyOnError
        : patch.notifyOnError ?? DEFAULT_WEB_PUSH_PREFS.notifyOnError,
    showDetailsOnLockScreen:
      typeof res.prefs?.showDetailsOnLockScreen === "boolean"
        ? res.prefs.showDetailsOnLockScreen
        : patch.showDetailsOnLockScreen ?? DEFAULT_WEB_PUSH_PREFS.showDetailsOnLockScreen
  };
}

/** Call straight from a tap: iOS only asks for permission in response to one. */
export async function enablePush(client: AgyLinkClient, deviceId: string): Promise<PushState> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "denied" : "off";
  const { publicKey } = await client.call<WebPushInfo>(deviceId, "push.info", {});
  const key = decodeBase64Url(publicKey);
  const reg = await worker();
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameBytes(sub.options.applicationServerKey, key)) {
    // Signed for another computer: a browser keeps one subscription, so it moves here.
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await client.call(deviceId, "push.subscribe", subscriptionParams(sub));
  return "on";
}

export async function disablePush(client: AgyLinkClient, deviceId: string): Promise<void> {
  const sub = await currentSubscription();
  await client.call(deviceId, "push.unsubscribe", { endpoint: sub?.endpoint ?? null });
  await sub?.unsubscribe();
}

const lastSyncAt = new Map<string, number>();
const inFlightSync = new Map<string, Promise<void>>();
const SYNC_EVERY_MS = 10 * 60_000;

/** Reset synchronization throttle state (exported for deterministic tests). */
export function resetPushSyncState(): void {
  lastSyncAt.clear();
  inFlightSync.clear();
}

/**
 * After connecting: make sure the computer still knows this phone's subscription (its list is
 * lost when the computer's data folder is reset). Does nothing unless notifications are already
 * allowed and the subscription was made for this computer.
 *
 * Only records the 10-minute cooldown timestamp AFTER synchronization succeeds or confirms a
 * valid no-op, so a transient disconnect during recovery does not suppress push restore for 10 min.
 */
export async function syncPush(client: AgyLinkClient, deviceId: string): Promise<void> {
  if (pushSupport() !== "ok" || Notification.permission !== "granted") return;
  const now = Date.now();
  if (now - (lastSyncAt.get(deviceId) ?? 0) < SYNC_EVERY_MS) return;
  const existing = inFlightSync.get(deviceId);
  if (existing) return existing;

  const task = (async () => {
    const sub = await currentSubscription();
    if (!sub) {
      lastSyncAt.set(deviceId, Date.now());
      return;
    }
    const info = await client.call<WebPushInfo>(deviceId, "push.info", { endpoint: sub.endpoint });
    if (
      info.subscribed ||
      !sameBytes(sub.options.applicationServerKey, decodeBase64Url(info.publicKey))
    ) {
      lastSyncAt.set(deviceId, Date.now());
      return;
    }
    await client.call(deviceId, "push.subscribe", subscriptionParams(sub));
    lastSyncAt.set(deviceId, Date.now());
  })();

  inFlightSync.set(deviceId, task);
  try {
    await task;
  } finally {
    if (inFlightSync.get(deviceId) === task) {
      inFlightSync.delete(deviceId);
    }
  }
}

/** True when a system notification could reach this phone at all (so presence is worth sending). */
export function pushMayBeActive(): boolean {
  return pushSupport() === "ok" && Notification.permission === "granted";
}
