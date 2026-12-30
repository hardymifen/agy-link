import { useSyncExternalStore } from "react";
import { getBasePath } from "./link-client";

export interface PwaVersionManifest {
  shellVersion: string;
  buildId: string;
  builtAt?: string;
}

export type PwaCheckResult = "available" | "up-to-date" | "failed";

export interface PwaApplyResult {
  ok: boolean;
  reason?: "busy" | "guard" | "unreachable";
}

export interface PwaUpdateState {
  currentBuildId: string;
  currentShellVersion: string;
  available: boolean;
  dismissed: boolean;
  updating: boolean;
  checking: boolean;
  checkStatus: "idle" | "up-to-date" | "available" | "failed";
  targetBuildId: string | null;
  targetShellVersion: string | null;
  source: "sw" | "manifest" | null;
  lastCheckedAt: number | null;
}

const CHECK_THROTTLE_MS = 15_000;
const PERIODIC_POLL_MS = 3 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const RELOAD_GUARD_MS = 15_000;
const RELOAD_GUARD_KEY = "agy-link:pwa-update-reload-guard";
const INITIAL_UPDATE_CHECK_DELAY_MS = 2_500;

const LOCAL_VERSION: PwaVersionManifest & { isDev: boolean } =
  typeof __AGY_PWA_VERSION__ !== "undefined"
    ? __AGY_PWA_VERSION__
    : {
        shellVersion: "agy-link-shell-dev",
        buildId: "agy-link-shell-dev",
        isDev: true
      };

let state: PwaUpdateState = {
  currentBuildId: LOCAL_VERSION.buildId,
  currentShellVersion: LOCAL_VERSION.shellVersion,
  available: false,
  dismissed: false,
  updating: false,
  checking: false,
  checkStatus: "idle",
  targetBuildId: null,
  targetShellVersion: null,
  source: null,
  lastCheckedAt: null
};

const listeners = new Set<() => void>();
let initialized = false;
let swReg: ServiceWorkerRegistration | null = null;
const trackedWorkers = new WeakSet<ServiceWorker>();
const trackedRegistrations = new WeakSet<ServiceWorkerRegistration>();
let inFlightCheck: Promise<PwaCheckResult> | null = null;
let lastAutoCheckAt = 0;
let dismissedTargetKey: string | null = null;
let reloadInitiated = false;

function emit() {
  for (const fn of listeners) fn();
}

function setState(patch: Partial<PwaUpdateState>) {
  state = { ...state, ...patch };
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): PwaUpdateState {
  return state;
}

export function usePwaUpdate(): PwaUpdateState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function resolveTargetKey(
  buildId: string | null,
  shellVersion: string | null,
  source: "sw" | "manifest"
): string {
  return buildId || shellVersion || `sw-pending-${source}`;
}

function markUpdateAvailable(opts: {
  targetBuildId?: string | null;
  targetShellVersion?: string | null;
  source: "sw" | "manifest";
}) {
  const nextBuildId = opts.targetBuildId ?? state.targetBuildId;
  const nextShell = opts.targetShellVersion ?? state.targetShellVersion;
  const key = resolveTargetKey(nextBuildId, nextShell, opts.source);
  const shouldReopen = dismissedTargetKey !== null && dismissedTargetKey !== key;

  setState({
    available: true,
    checkStatus: "available",
    targetBuildId: nextBuildId,
    targetShellVersion: nextShell,
    source: opts.source === "manifest" || !state.source ? opts.source : state.source,
    dismissed: shouldReopen ? false : state.dismissed && dismissedTargetKey === key
  });
}

function clearUpdateAvailable() {
  dismissedTargetKey = null;
  setState({
    available: false,
    dismissed: false,
    checkStatus: "up-to-date",
    targetBuildId: null,
    targetShellVersion: null,
    source: null
  });
}

function hasWaitingWorker(reg: ServiceWorkerRegistration | null): boolean {
  return Boolean(
    reg?.waiting && typeof navigator !== "undefined" && navigator.serviceWorker?.controller
  );
}

function trackInstallingWorker(worker: ServiceWorker | null) {
  if (!worker || trackedWorkers.has(worker)) return;
  trackedWorkers.add(worker);
  worker.addEventListener("statechange", () => {
    if (
      worker.state === "installed" &&
      typeof navigator !== "undefined" &&
      navigator.serviceWorker?.controller
    ) {
      markUpdateAvailable({ source: "sw" });
    }
  });
}

function bindRegistration(reg: ServiceWorkerRegistration) {
  swReg = reg;
  if (hasWaitingWorker(reg)) {
    markUpdateAvailable({ source: "sw" });
  }
  if (reg.installing) {
    trackInstallingWorker(reg.installing);
  }
  if (trackedRegistrations.has(reg)) return;
  trackedRegistrations.add(reg);
  reg.addEventListener("updatefound", () => {
    trackInstallingWorker(reg.installing);
  });
}

async function ensureRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return null;
  }
  if (swReg) return swReg;
  try {
    const existing = await navigator.serviceWorker.getRegistration();
    if (existing) {
      bindRegistration(existing);
      return existing;
    }
  } catch {
    // ignore
  }
  return null;
}

async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return null;
  }
  try {
    const base = getBasePath();
    const swUrl = `${base}/sw.js`;
    const reg = await navigator.serviceWorker.register(swUrl);
    bindRegistration(reg);
    return reg;
  } catch {
    return null;
  }
}

async function fetchRemoteVersionManifest(): Promise<PwaVersionManifest | null> {
  if (LOCAL_VERSION.isDev) return null;
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const base = getBasePath();
    const res = await fetch(`${base}/version.json?t=${Date.now()}`, {
      cache: "no-store",
      signal: ctrl.signal
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<PwaVersionManifest>;
    if (!data || typeof data.buildId !== "string" || !data.buildId.trim()) {
      return null;
    }
    return {
      shellVersion:
        typeof data.shellVersion === "string" && data.shellVersion
          ? data.shellVersion
          : data.buildId,
      buildId: data.buildId.trim(),
      builtAt: typeof data.builtAt === "string" ? data.builtAt : undefined
    };
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Verifies the live server is actually reachable and returns valid shell HTML
 * + primary entry assets BEFORE we touch any existing offline shell cache.
 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = FETCH_TIMEOUT_MS
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

async function verifyAndPrefetchFreshShell(): Promise<{
  ok: boolean;
  htmlResponse?: Response;
  assetUrls?: string[];
  prefetchedAssets?: Map<string, Response>;
}> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { ok: false };
  }
  try {
    const base = getBasePath();
    const shellUrl = `${base}/`;
    const res = await fetchWithTimeout(`${shellUrl}?_upd=${Date.now()}`, {
      cache: "no-store"
    });
    if (!res.ok) return { ok: false };
    const ct = res.headers.get("content-type") || "";
    if (!ct.toLowerCase().includes("text/html")) return { ok: false };

    const html = await res.text();
    if (!html.includes('id="root"') || !html.includes("<script")) {
      return { ok: false };
    }

    const assetMatches = html.match(
      /(?:href|src)=["']([^"']*assets\/[^"'?]+\.(?:js|css))["']/g
    );
    const assetUrls = assetMatches
      ? Array.from(
          new Set(
            assetMatches
              .map((m) => m.replace(/^(?:href|src)=["']|["']$/g, ""))
              .filter(Boolean)
          )
        )
      : [];

    // Reuse cached immutable assets where available and fetch only misses with bounded per-asset
    // timeouts so we never download entry JS twice or leave a half-updated offline shell.
    const prefetchedAssets = new Map<string, Response>();
    await Promise.all(
      assetUrls.map(async (u) => {
        if (typeof window !== "undefined" && "caches" in window) {
          const cached = await window.caches.match(u).catch(() => undefined);
          if (cached && cached.ok) {
            prefetchedAssets.set(u, cached.clone());
            return;
          }
        }
        const assetRes = await fetchWithTimeout(u, { cache: "default" }, FETCH_TIMEOUT_MS);
        if (!assetRes.ok) {
          throw new Error(`Failed to fetch asset: ${u}`);
        }
        prefetchedAssets.set(u, assetRes);
      })
    );

    const cleanHeaders = new Headers(res.headers);
    const htmlResponse = new Response(html, {
      status: 200,
      statusText: "OK",
      headers: cleanHeaders
    });
    return { ok: true, htmlResponse, assetUrls, prefetchedAssets };
  } catch {
    return { ok: false };
  }
}

export async function checkForUpdate(options?: { force?: boolean }): Promise<PwaCheckResult> {
  const force = Boolean(options?.force);
  const now = Date.now();
  if (!force && now - lastAutoCheckAt < CHECK_THROTTLE_MS) {
    return state.available
      ? "available"
      : state.checkStatus === "up-to-date"
        ? "up-to-date"
        : "failed";
  }
  if (inFlightCheck) {
    return inFlightCheck;
  }
  lastAutoCheckAt = now;

  inFlightCheck = (async (): Promise<PwaCheckResult> => {
    setState({ checking: true });
    try {
      const reg = await ensureRegistration();
      let swUpdateOk = false;
      const [remote] = await Promise.all([
        fetchRemoteVersionManifest(),
        reg
          ? reg
              .update()
              .then(() => {
                swUpdateOk = true;
              })
              .catch(() => {
                swUpdateOk = false;
              })
          : Promise.resolve(undefined)
      ]);

      const waiting = hasWaitingWorker(reg);

      if (remote && remote.buildId !== state.currentBuildId) {
        markUpdateAvailable({
          targetBuildId: remote.buildId,
          targetShellVersion: remote.shellVersion,
          source: "manifest"
        });
        setState({ lastCheckedAt: Date.now() });
        return "available";
      }

      if (waiting) {
        markUpdateAvailable({ source: "sw" });
        setState({ lastCheckedAt: Date.now() });
        return "available";
      }

      if (remote && remote.buildId === state.currentBuildId) {
        // Authoritative confirmation that server matches current build and no waiting SW exists;
        // reconcile and clear any stale previous "available" state (e.g. server rollback).
        clearUpdateAvailable();
        setState({ lastCheckedAt: Date.now() });
        return "up-to-date";
      }

      if (LOCAL_VERSION.isDev && swUpdateOk) {
        clearUpdateAvailable();
        setState({ lastCheckedAt: Date.now() });
        return "up-to-date";
      }

      // Remote check failed and no waiting SW was detected: preserve existing `available`
      // state if already known, otherwise explicitly record failed instead of claiming up-to-date.
      if (state.available) {
        return "available";
      }
      setState({ checkStatus: "failed" });
      return "failed";
    } finally {
      setState({ checking: false });
      inFlightCheck = null;
    }
  })();

  return inFlightCheck;
}

function readReloadGuard(): { targetKey: string; ts: number } | null {
  try {
    const raw = window.sessionStorage.getItem(RELOAD_GUARD_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { targetKey?: string; ts?: number };
    if (typeof parsed.targetKey === "string" && typeof parsed.ts === "number") {
      return { targetKey: parsed.targetKey, ts: parsed.ts };
    }
  } catch {
    // ignore storage restriction
  }
  return null;
}

function writeReloadGuard(targetKey: string) {
  try {
    window.sessionStorage.setItem(
      RELOAD_GUARD_KEY,
      JSON.stringify({ targetKey, ts: Date.now() })
    );
  } catch {
    // ignore storage restriction
  }
}

function clearReloadGuardIfCurrent() {
  const guard = readReloadGuard();
  if (!guard) return;
  if (
    guard.targetKey === state.currentBuildId ||
    guard.targetKey === state.currentShellVersion ||
    Date.now() - guard.ts >= RELOAD_GUARD_MS
  ) {
    try {
      window.sessionStorage.removeItem(RELOAD_GUARD_KEY);
    } catch {
      // ignore
    }
  }
}

async function replaceShellHtmlInCaches(
  htmlResponse: Response,
  assetUrls: string[],
  prefetchedAssets?: Map<string, Response>
) {
  if (typeof window === "undefined" || !("caches" in window)) return;
  try {
    const base = getBasePath();
    const shellUrl = new URL(`${base}/`, window.location.origin).href;
    const keys = await window.caches.keys();
    const shellKeys = keys.filter((k) => k.startsWith("agy-link-shell-"));
    for (const k of shellKeys) {
      const cache = await window.caches.open(k);
      // Commit every referenced asset BEFORE overwriting cached HTML so an offline shell is never half-updated.
      for (const u of assetUrls) {
        const pre = prefetchedAssets?.get(u);
        if (pre) {
          await cache.put(u, pre.clone());
        } else {
          const res = await fetchWithTimeout(u, { cache: "default" }, FETCH_TIMEOUT_MS);
          if (!res.ok) throw new Error(`Failed to cache asset: ${u}`);
          await cache.put(u, res);
        }
      }
      await cache.put(shellUrl, htmlResponse.clone());
      await cache.put(new URL("./", window.location.href).href, htmlResponse.clone());
    }
  } catch {
    // ignore cache update error — fresh network response was already verified
  }
}

function triggerSingleReload() {
  if (reloadInitiated) return;
  reloadInitiated = true;
  window.location.reload();
}

function waitForInstalled(worker: ServiceWorker, timeoutMs = 12_000): Promise<boolean> {
  if (worker.state === "installed" || worker.state === "activated") {
    return Promise.resolve(true);
  }
  if (worker.state === "redundant") {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      worker.removeEventListener("statechange", onChange);
      resolve(false);
    }, timeoutMs);
    const onChange = () => {
      if (worker.state === "installed" || worker.state === "activated") {
        window.clearTimeout(timer);
        worker.removeEventListener("statechange", onChange);
        resolve(true);
      } else if (worker.state === "redundant") {
        window.clearTimeout(timer);
        worker.removeEventListener("statechange", onChange);
        resolve(false);
      }
    };
    worker.addEventListener("statechange", onChange);
  });
}

function activateWaitingAndReload(waiting: ServiceWorker): Promise<PwaApplyResult> {
  return new Promise((resolve) => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      triggerSingleReload();
      resolve({ ok: true });
      return;
    }
    let finished = false;
    const finish = (res: PwaApplyResult) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(fallbackTimer);
      navigator.serviceWorker.removeEventListener("controllerchange", onCtrl);
      resolve(res);
    };
    const onCtrl = () => {
      triggerSingleReload();
      finish({ ok: true });
    };
    const fallbackTimer = window.setTimeout(() => {
      void (async () => {
        const verified = await verifyAndPrefetchFreshShell();
        if (verified.ok && verified.htmlResponse) {
          await replaceShellHtmlInCaches(
            verified.htmlResponse,
            verified.assetUrls ?? [],
            verified.prefetchedAssets
          );
          triggerSingleReload();
          finish({ ok: true });
        } else {
          setState({ updating: false });
          finish({ ok: false, reason: "unreachable" });
        }
      })();
    }, 5_000);

    navigator.serviceWorker.addEventListener("controllerchange", onCtrl);
    try {
      waiting.postMessage({ type: "SKIP_WAITING" });
    } catch {
      window.clearTimeout(fallbackTimer);
      navigator.serviceWorker.removeEventListener("controllerchange", onCtrl);
      setState({ updating: false });
      finish({ ok: false, reason: "unreachable" });
    }
  });
}

export async function applyUpdate(): Promise<PwaApplyResult> {
  if (state.updating || reloadInitiated) return { ok: false, reason: "busy" };
  const targetKey =
    state.targetBuildId || state.targetShellVersion || state.source || "manual";
  const guard = readReloadGuard();
  if (guard && guard.targetKey === targetKey && Date.now() - guard.ts < RELOAD_GUARD_MS) {
    setState({ updating: false });
    return { ok: false, reason: "guard" };
  }

  setState({ updating: true });

  try {
    const reg = await ensureRegistration();
    if (reg) {
      if (!reg.waiting && reg.installing) {
        await waitForInstalled(reg.installing);
      }
      if (!reg.waiting && !reg.installing) {
        await reg.update().catch(() => undefined);
        if (reg.installing) {
          await waitForInstalled(reg.installing);
        }
      }
      if (reg.waiting) {
        writeReloadGuard(targetKey);
        return await activateWaitingAndReload(reg.waiting);
      }
    }

    // No waiting SW: verify live server & entry assets FIRST before touching cache or reloading.
    // Never delete existing offline shell caches when the server is unreachable.
    const verified = await verifyAndPrefetchFreshShell();
    if (!verified.ok || !verified.htmlResponse) {
      setState({ updating: false });
      return { ok: false, reason: "unreachable" };
    }

    await replaceShellHtmlInCaches(
      verified.htmlResponse,
      verified.assetUrls ?? [],
      verified.prefetchedAssets
    );
    writeReloadGuard(targetKey);
    triggerSingleReload();
    return { ok: true };
  } catch {
    setState({ updating: false });
    return { ok: false, reason: "unreachable" };
  }
}

export function dismissUpdate(): void {
  dismissedTargetKey = resolveTargetKey(
    state.targetBuildId,
    state.targetShellVersion,
    state.source ?? "manifest"
  );
  setState({ dismissed: true });
}

export function initPwaUpdateWatcher(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  clearReloadGuardIfCurrent();

  const start = async () => {
    await registerServiceWorker();
    await checkForUpdate({ force: true });
  };

  // Defer background SW update & manifest check briefly so cold-boot WebSocket + initial
  // transcript sync never contend with precache downloads on high-RTT Funnel links.
  const scheduleStart = () => {
    window.setTimeout(() => {
      void start();
    }, INITIAL_UPDATE_CHECK_DELAY_MS);
  };

  if (document.readyState === "complete") {
    scheduleStart();
  } else {
    window.addEventListener("load", scheduleStart, { once: true });
  }

  const checkIfVisible = () => {
    if (document.visibilityState === "visible") {
      void checkForUpdate();
    }
  };

  document.addEventListener("visibilitychange", checkIfVisible);
  window.addEventListener("focus", checkIfVisible);
  window.addEventListener("online", checkIfVisible);
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) {
      void checkForUpdate({ force: true });
    } else {
      checkIfVisible();
    }
  });

  window.setInterval(() => {
    if (document.visibilityState === "visible") {
      void checkForUpdate();
    }
  }, PERIODIC_POLL_MS);
}
