import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RELOCK_MINUTES,
  EMPTY_PIN_LOCKOUT,
  PIN_FULL_TRY_UNITS,
  PIN_LOCKOUT_STEPS_MS,
  RELOCK_AFTER_MS,
  clearVerifiedUnlock,
  formatLockoutRemaining,
  loadLastVerifiedUnlockAt,
  pinLockoutRemainingMs,
  recordVerifiedUnlock,
  registerPinFailure,
  shouldRelock,
  shouldRequireLockVerification
} from "../src/store/pin-lockout.ts";

test("four wrong PINs are free, then every further one starts a longer wait", () => {
  let state = EMPTY_PIN_LOCKOUT;
  const now = 1_000_000;
  for (let i = 1; i <= 4; i += 1) {
    state = registerPinFailure(state, PIN_FULL_TRY_UNITS, now);
    assert.equal(pinLockoutRemainingMs(state, now), 0, `try ${i}`);
  }
  const waits: number[] = [];
  for (let i = 5; i <= 10; i += 1) {
    state = registerPinFailure(state, PIN_FULL_TRY_UNITS, now);
    waits.push(pinLockoutRemainingMs(state, now));
  }
  assert.deepEqual(waits, [
    PIN_LOCKOUT_STEPS_MS[0],
    PIN_LOCKOUT_STEPS_MS[1],
    PIN_LOCKOUT_STEPS_MS[2],
    PIN_LOCKOUT_STEPS_MS[3],
    PIN_LOCKOUT_STEPS_MS[3],
    PIN_LOCKOUT_STEPS_MS[3]
  ]);
  // The wait ends by itself, the count does not: the next wrong PIN waits at once again.
  assert.equal(pinLockoutRemainingMs(state, now + PIN_LOCKOUT_STEPS_MS[3]!), 0);
});

test("prefix checks of an old PIN count a third each, so typing the right PIN stays cheap", () => {
  // A correct 6-digit PIN on a phone without a stored length: two wrong prefix checks first.
  let state = registerPinFailure(EMPTY_PIN_LOCKOUT, 1, 0);
  state = registerPinFailure(state, 1, 0);
  assert.deepEqual(state, { units: 2, lockedUntil: 0 });
  // Guessing still hits the limit: 15 single checks.
  for (let i = 0; i < 12; i += 1) state = registerPinFailure(state, 1, 0);
  assert.equal(state.lockedUntil, 0);
  state = registerPinFailure(state, 1, 0);
  assert.equal(state.lockedUntil, PIN_LOCKOUT_STEPS_MS[0]);
  assert.equal(registerPinFailure(EMPTY_PIN_LOCKOUT, 0, 0).units, 1, "never counts nothing");
});

test("lockout time reads naturally and never as zero", () => {
  assert.equal(formatLockoutRemaining(1), "1 秒");
  assert.equal(formatLockoutRemaining(45_000), "45 秒");
  assert.equal(formatLockoutRemaining(89_001), "2 分钟");
  assert.equal(formatLockoutRemaining(5 * 60_000), "5 分钟");
  assert.equal(formatLockoutRemaining(60 * 60_000), "60 分钟");
});

test("the app locks again only after long enough in the background and only with a lock set", () => {
  assert.equal(DEFAULT_RELOCK_MINUTES, 10_080);
  assert.equal(RELOCK_AFTER_MS, 7 * 24 * 60 * 60_000);
  assert.equal(shouldRelock(null, 10, true, RELOCK_AFTER_MS), false);
  assert.equal(shouldRelock(0, RELOCK_AFTER_MS - 1, true, RELOCK_AFTER_MS), false);
  assert.equal(shouldRelock(0, RELOCK_AFTER_MS, true, RELOCK_AFTER_MS), true);
  assert.equal(shouldRelock(0, RELOCK_AFTER_MS * 10, false, RELOCK_AFTER_MS), false);
});

test("7-day verified unlock persists across cold opens and wakes until 7 days elapse", async () => {
  const { loadWebRelockMinutes, getWebRelockAfterMs, saveWebRelockMinutes } = await import(
    "../src/store/session-cache.ts"
  );
  const store = new Map<string, string>();
  const g = globalThis as Record<string, unknown>;
  const prevLs = g.localStorage;
  try {
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      }
    };

    // Legacy v1 value (5 min or 24h) migrates automatically to 7-day v2 default
    store.set("agy_link_web_relock_minutes_v1", "5");
    assert.equal(loadWebRelockMinutes(), 10_080);
    assert.equal(getWebRelockAfterMs(), RELOCK_AFTER_MS);

    const t0 = 1_800_000_000_000;
    // Before first unlock: requires verification
    assert.equal(
      shouldRequireLockVerification({
        lockConfigured: true,
        relockAfterMs: getWebRelockAfterMs(),
        lastUnlockedAt: loadLastVerifiedUnlockAt(),
        now: t0
      }),
      true
    );

    // Record unlock once -> valid across cold boot and background wakes for 7 full days
    recordVerifiedUnlock(t0);
    assert.equal(loadLastVerifiedUnlockAt(), t0);

    for (const deltaMs of [
      0,
      10_000,
      6 * 3600_000,
      3 * 24 * 3600_000,
      RELOCK_AFTER_MS - 1
    ]) {
      // Cold open
      assert.equal(
        shouldRequireLockVerification({
          lockConfigured: true,
          relockAfterMs: getWebRelockAfterMs(),
          lastUnlockedAt: loadLastVerifiedUnlockAt(),
          now: t0 + deltaMs
        }),
        false,
        `cold open at +${deltaMs}ms should skip Face ID`
      );
      // Foreground wake from background
      assert.equal(
        shouldRequireLockVerification({
          lockConfigured: true,
          relockAfterMs: getWebRelockAfterMs(),
          lastUnlockedAt: loadLastVerifiedUnlockAt(),
          now: t0 + deltaMs,
          wasHidden: true
        }),
        false,
        `foreground wake at +${deltaMs}ms should skip Face ID`
      );
    }

    // Exactly 7 days later: prompts for Face ID again
    assert.equal(
      shouldRequireLockVerification({
        lockConfigured: true,
        relockAfterMs: getWebRelockAfterMs(),
        lastUnlockedAt: loadLastVerifiedUnlockAt(),
        now: t0 + RELOCK_AFTER_MS
      }),
      true
    );

    // Abnormal clock rollback (>60s before recorded unlock) fails closed
    assert.equal(
      shouldRequireLockVerification({
        lockConfigured: true,
        relockAfterMs: getWebRelockAfterMs(),
        lastUnlockedAt: t0,
        now: t0 - 120_000
      }),
      true
    );

    // Manual "立即锁定" clears verified timestamp and requires immediate unlock
    clearVerifiedUnlock();
    assert.equal(loadLastVerifiedUnlockAt(), null);
    assert.equal(
      shouldRequireLockVerification({
        lockConfigured: true,
        relockAfterMs: getWebRelockAfterMs(),
        lastUnlockedAt: loadLastVerifiedUnlockAt(),
        now: t0 + 5_000
      }),
      true
    );

    // Explicit "每次" (0 minutes) mode requires verification on cold open & real background return,
    // while ignoring non-hidden visibility jitter
    recordVerifiedUnlock(t0);
    saveWebRelockMinutes(0);
    assert.equal(
      shouldRequireLockVerification({
        lockConfigured: true,
        relockAfterMs: getWebRelockAfterMs(),
        lastUnlockedAt: loadLastVerifiedUnlockAt(),
        now: t0 + 1_000
      }),
      true
    );
    assert.equal(
      shouldRequireLockVerification({
        lockConfigured: true,
        relockAfterMs: getWebRelockAfterMs(),
        lastUnlockedAt: loadLastVerifiedUnlockAt(),
        now: t0 + 1_000,
        wasHidden: false
      }),
      false
    );
    assert.equal(
      shouldRequireLockVerification({
        lockConfigured: true,
        relockAfterMs: getWebRelockAfterMs(),
        lastUnlockedAt: loadLastVerifiedUnlockAt(),
        now: t0 + 1_000,
        wasHidden: true
      }),
      true
    );
  } finally {
    if (prevLs === undefined) delete g.localStorage;
    else g.localStorage = prevLs;
  }
});
