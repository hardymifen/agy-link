import test from "node:test";
import assert from "node:assert/strict";
import {
  EMPTY_PIN_LOCKOUT,
  PIN_FULL_TRY_UNITS,
  PIN_LOCKOUT_STEPS_MS,
  RELOCK_AFTER_MS,
  formatLockoutRemaining,
  pinLockoutRemainingMs,
  registerPinFailure,
  shouldRelock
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
  assert.equal(shouldRelock(null, 10, true, RELOCK_AFTER_MS), false);
  assert.equal(shouldRelock(0, RELOCK_AFTER_MS - 1, true, RELOCK_AFTER_MS), false);
  assert.equal(shouldRelock(0, RELOCK_AFTER_MS, true, RELOCK_AFTER_MS), true);
  assert.equal(shouldRelock(0, RELOCK_AFTER_MS * 10, false, RELOCK_AFTER_MS), false);
});
