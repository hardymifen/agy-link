/**
 * App-wide interface state that does not belong to one screen: the toast, approval requests
 * that are waiting for an answer, and computers that removed this phone's pairing.
 *
 * It lives outside the React tree on purpose. Components subscribe to the one slice they show,
 * so a toast or a new approval request re-renders a banner, not the whole app, and code that
 * is not a component (event handlers, the connection layer) can update it directly.
 */
import { useSyncExternalStore } from "react";
import type { PermissionRequestEvent } from "@agy-link/protocol";

type Listener = () => void;

export interface Store<T> {
  get(): T;
  set(patch: Partial<T> | ((state: T) => Partial<T>)): void;
  subscribe(listener: Listener): () => void;
}

export function createStore<T extends object>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<Listener>();
  return {
    get: () => state,
    set(patch) {
      const delta = typeof patch === "function" ? patch(state) : patch;
      let changed = false;
      for (const key of Object.keys(delta) as Array<keyof T>) {
        if (!Object.is(state[key], delta[key])) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      state = { ...state, ...delta };
      for (const listener of Array.from(listeners)) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}

/**
 * Subscribes a component to one slice. The selector must return a value taken from the state
 * as it is (a field, or a field of a field), not a new object or array on every call.
 */
export function useStore<T, S>(store: Store<T>, selector: (state: T) => S): S {
  const read = () => selector(store.get());
  return useSyncExternalStore(store.subscribe, read, read);
}

/** An approval request as the phone keeps it. */
export interface PendingApproval extends PermissionRequestEvent {
  /** When this phone learned about it, on the phone's clock. */
  receivedAt: number;
}

export interface ToastState {
  id: number;
  text: string;
}

export interface UiState {
  toast: ToastState | null;
  /** Waiting approval requests per computer, oldest first. */
  approvalsByDevice: Record<string, PendingApproval[]>;
  /** Computers that removed this phone's pairing (kept across restarts). */
  revokedDeviceIds: string[];
}

const REVOKED_KEY = "agy_link_revoked_devices_v1";
/** The computer gives up on a request after five minutes; a little slack for clock skew. */
export const APPROVAL_MAX_AGE_MS = 5 * 60 * 1000 + 20_000;

function loadRevoked(): string[] {
  try {
    const raw = localStorage.getItem(REVOKED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string").slice(0, 32)
      : [];
  } catch {
    return [];
  }
}

function saveRevoked(ids: string[]): void {
  try {
    if (ids.length === 0) localStorage.removeItem(REVOKED_KEY);
    else localStorage.setItem(REVOKED_KEY, JSON.stringify(ids));
  } catch {
    // Storage is unavailable: the state still holds for this run.
  }
}

export const uiStore = createStore<UiState>({
  toast: null,
  approvalsByDevice: {},
  revokedDeviceIds: loadRevoked()
});

// ---------------------------------------------------------------------------------- toast

let toastSeq = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

/** Longer messages stay longer: about reading speed, within sensible limits. */
export function toastDurationMs(text: string): number {
  return Math.max(2600, Math.min(8000, 1800 + text.length * 90));
}

export function showToast(text: string): void {
  const clean = text.trim();
  if (!clean) return;
  toastSeq += 1;
  const id = toastSeq;
  uiStore.set({ toast: { id, text: clean } });
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    if (uiStore.get().toast?.id === id) uiStore.set({ toast: null });
  }, toastDurationMs(clean));
}

export function dismissToast(): void {
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = null;
  uiStore.set({ toast: null });
}

// ------------------------------------------------------------------------------ approvals

const NO_APPROVALS: PendingApproval[] = [];

export function approvalsFor(state: UiState, deviceId: string | null | undefined): PendingApproval[] {
  return (deviceId && state.approvalsByDevice[deviceId]) || NO_APPROVALS;
}

function writeApprovals(deviceId: string, next: PendingApproval[]): void {
  uiStore.set((state) => {
    const rest = { ...state.approvalsByDevice };
    if (next.length === 0) {
      if (!(deviceId in rest)) return {};
      delete rest[deviceId];
    } else {
      rest[deviceId] = next;
    }
    return { approvalsByDevice: rest };
  });
}

function isUsable(ev: unknown): ev is PermissionRequestEvent {
  const rec = ev as Partial<PermissionRequestEvent> | null;
  return Boolean(
    rec &&
      typeof rec.requestId === "string" &&
      rec.requestId &&
      Array.isArray(rec.options)
  );
}

/** A request was announced. Returns false when it was already known. */
export function addApproval(deviceId: string, ev: unknown, now = Date.now()): boolean {
  if (!isUsable(ev)) return false;
  const cur = approvalsFor(uiStore.get(), deviceId);
  if (cur.some((a) => a.requestId === ev.requestId)) return false;
  const next = [...cur, { ...ev, sessionId: ev.sessionId ?? "", receivedAt: now }].sort(
    (a, b) => a.receivedAt - b.receivedAt
  );
  writeApprovals(deviceId, next);
  return true;
}

export function removeApproval(deviceId: string, requestId: string): void {
  const cur = approvalsFor(uiStore.get(), deviceId);
  if (!cur.some((a) => a.requestId === requestId)) return;
  writeApprovals(
    deviceId,
    cur.filter((a) => a.requestId !== requestId)
  );
}

/**
 * The computer's own list of what is still waiting replaces ours: requests it no longer has
 * were answered or expired while this phone was away.
 */
export function replaceApprovals(deviceId: string, list: unknown, now = Date.now()): void {
  const incoming = Array.isArray(list) ? list.filter(isUsable) : [];
  const cur = approvalsFor(uiStore.get(), deviceId);
  const known = new Map(cur.map((a) => [a.requestId, a]));
  const next = incoming
    .map((ev) => known.get(ev.requestId) ?? { ...ev, sessionId: ev.sessionId ?? "", receivedAt: now })
    .sort((a, b) => a.receivedAt - b.receivedAt);
  const same =
    next.length === cur.length && next.every((a, i) => a.requestId === cur[i]?.requestId);
  if (!same) writeApprovals(deviceId, next);
}

/** Drops requests the computer has given up on by now (older computers never say so). */
export function pruneExpiredApprovals(now = Date.now()): void {
  const all = uiStore.get().approvalsByDevice;
  for (const [deviceId, list] of Object.entries(all)) {
    const kept = list.filter((a) => now - a.receivedAt < APPROVAL_MAX_AGE_MS);
    if (kept.length !== list.length) writeApprovals(deviceId, kept);
  }
}

export function clearApprovals(deviceId: string): void {
  writeApprovals(deviceId, []);
}

/**
 * Which request the open conversation should show: its own first, otherwise the oldest one
 * from any other conversation, so nothing that blocks the computer can go unnoticed.
 */
export function pickApproval(
  list: PendingApproval[],
  activeSessionId: string | null | undefined
): { request: PendingApproval | null; elsewhere: boolean; more: number } {
  if (list.length === 0) return { request: null, elsewhere: false, more: 0 };
  const own = list.find((a) => !a.sessionId || a.sessionId === activeSessionId);
  const request = own ?? list[0];
  return { request, elsewhere: !own, more: list.length - 1 };
}

// ---------------------------------------------------------------------------- revoked pairing

export function markDeviceRevoked(deviceId: string): void {
  const cur = uiStore.get().revokedDeviceIds;
  if (cur.includes(deviceId)) return;
  const next = [...cur, deviceId].slice(-32);
  saveRevoked(next);
  uiStore.set({ revokedDeviceIds: next });
}

export function clearDeviceRevoked(deviceId: string): void {
  const cur = uiStore.get().revokedDeviceIds;
  if (!cur.includes(deviceId)) return;
  const next = cur.filter((id) => id !== deviceId);
  saveRevoked(next);
  uiStore.set({ revokedDeviceIds: next });
}
