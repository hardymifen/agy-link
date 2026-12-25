/**
 * Rate limit for the lock-screen PIN.
 *
 * The PIN is a screen lock for a phone that is lent or left on a table, not encryption: the
 * check runs on the phone itself. Without a limit, though, all 10,000 four-digit PINs can be
 * tried by hand in an afternoon, so wrong tries are counted across restarts and followed by
 * growing waits.
 *
 * Wrong tries are counted in "units": a complete wrong PIN is 3 units. Phones whose PIN was set
 * before the PIN length was stored check every prefix from 4 digits on, and each of those
 * checks counts 1 unit (so typing a correct 6-digit PIN costs 2 units, wiped by the success).
 */

export interface PinLockoutState {
  units: number;
  /** Epoch ms until which no PIN is accepted; 0 when not locked out. */
  lockedUntil: number;
}

export const PIN_FULL_TRY_UNITS = 3;
/** Five complete wrong PINs are free; the next ones each start a wait. */
export const PIN_FREE_UNITS = 5 * PIN_FULL_TRY_UNITS;
export const PIN_LOCKOUT_STEPS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

export const EMPTY_PIN_LOCKOUT: PinLockoutState = { units: 0, lockedUntil: 0 };

const LOCKOUT_KEY = "agy_link_pin_lockout_v1";

export function registerPinFailure(
  prev: PinLockoutState,
  units: number,
  now: number
): PinLockoutState {
  const total = prev.units + Math.max(1, Math.floor(units));
  if (total < PIN_FREE_UNITS) return { units: total, lockedUntil: 0 };
  const step = Math.min(
    PIN_LOCKOUT_STEPS_MS.length - 1,
    Math.floor((total - PIN_FREE_UNITS) / PIN_FULL_TRY_UNITS)
  );
  return { units: total, lockedUntil: now + PIN_LOCKOUT_STEPS_MS[step] };
}

export function pinLockoutRemainingMs(state: PinLockoutState, now: number): number {
  return Math.max(0, state.lockedUntil - now);
}

/** "3 分钟" / "45 秒": how long is left, rounded up so it never reads "0". */
export function formatLockoutRemaining(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds >= 90) return `${Math.ceil(seconds / 60)} 分钟`;
  return `${Math.max(1, seconds)} 秒`;
}

export function loadPinLockout(): PinLockoutState {
  try {
    const raw = localStorage.getItem(LOCKOUT_KEY);
    if (!raw) return EMPTY_PIN_LOCKOUT;
    const parsed = JSON.parse(raw) as Partial<PinLockoutState>;
    const units = Number(parsed.units);
    const lockedUntil = Number(parsed.lockedUntil);
    if (!Number.isFinite(units) || !Number.isFinite(lockedUntil)) return EMPTY_PIN_LOCKOUT;
    return { units: Math.max(0, Math.floor(units)), lockedUntil: Math.max(0, lockedUntil) };
  } catch {
    return EMPTY_PIN_LOCKOUT;
  }
}

export function savePinLockout(state: PinLockoutState): void {
  try {
    if (state.units <= 0 && state.lockedUntil <= 0) localStorage.removeItem(LOCKOUT_KEY);
    else localStorage.setItem(LOCKOUT_KEY, JSON.stringify(state));
  } catch {
    // Storage is unavailable: the limit still holds for this run.
  }
}

/**
 * Should the app lock again after being out of sight? Only when a lock is set up and the app
 * was away for at least `relockAfterMs`.
 */
export function shouldRelock(
  hiddenAt: number | null,
  now: number,
  lockConfigured: boolean,
  relockAfterMs: number
): boolean {
  if (!lockConfigured || hiddenAt === null) return false;
  return now - hiddenAt >= relockAfterMs;
}

export const DEFAULT_RELOCK_MINUTES = 7 * 24 * 60;
export const RELOCK_AFTER_MS = DEFAULT_RELOCK_MINUTES * 60_000;

const LAST_UNLOCKED_AT_KEY = "agy_link_last_unlocked_at_v1";
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

export function loadLastVerifiedUnlockAt(): number | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(LAST_UNLOCKED_AT_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return Math.floor(parsed);
  } catch {
    return null;
  }
}

export function recordVerifiedUnlock(now = Date.now()): void {
  if (typeof localStorage === "undefined") return;
  try {
    const clean = Number.isFinite(now) && now > 0 ? Math.floor(now) : Date.now();
    localStorage.setItem(LAST_UNLOCKED_AT_KEY, String(clean));
  } catch {
    // Ignore private-mode storage errors.
  }
}

export function clearVerifiedUnlock(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(LAST_UNLOCKED_AT_KEY);
  } catch {
    // Ignore private-mode storage errors.
  }
}

/**
 * Determines whether Face ID / PIN verification is required right now (on cold boot or foreground wake).
 *
 * - When no lock is configured (`!lockConfigured`), never lock (`false`).
 * - When `relockAfterMs <= 0` ("每次"): require verification on every cold open (`wasHidden === undefined`)
 *   and on every return from background (`wasHidden === true`).
 * - When `relockAfterMs > 0` (default 7 days): a verified unlock stays valid across app closes,
 *   page reloads, and background switches until `relockAfterMs` has elapsed since `lastUnlockedAt`.
 */
export function shouldRequireLockVerification(opts: {
  lockConfigured: boolean;
  relockAfterMs: number;
  lastUnlockedAt: number | null;
  now: number;
  wasHidden?: boolean;
}): boolean {
  const { lockConfigured, relockAfterMs, lastUnlockedAt, now, wasHidden } = opts;
  if (!lockConfigured) return false;
  if (relockAfterMs <= 0) {
    return wasHidden === undefined ? true : Boolean(wasHidden);
  }
  if (lastUnlockedAt === null || !Number.isFinite(lastUnlockedAt) || lastUnlockedAt <= 0) {
    return true;
  }
  if (lastUnlockedAt > now + CLOCK_SKEW_TOLERANCE_MS) {
    return true;
  }
  return Math.max(0, now - lastUnlockedAt) >= relockAfterMs;
}
