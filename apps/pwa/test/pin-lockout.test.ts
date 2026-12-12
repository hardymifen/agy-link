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
import { PULL_MAX, PULL_TRIGGER, PullTracker, damp } from "../src/utils/pull.ts";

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

test("pull to refresh fires only for a real downward pull that starts at the top", () => {
  assert.equal(damp(-5), 0);
  assert.equal(damp(100), 50);
  assert.equal(damp(10_000), PULL_MAX);

  const t = new PullTracker();
  // Far enough down from the top: refresh.
  t.start(100, 100, 0);
  assert.deepEqual(t.move(101, 104, 0), { pull: 0, capture: false }, "inside the slop");
  const far = t.move(102, 100 + 8 + PULL_TRIGGER * 2, 0);
  assert.equal(far.capture, true);
  assert.equal(far.pull, PULL_TRIGGER);
  assert.equal(t.end(), true);

  // Let go too early: nothing.
  t.start(100, 100, 0);
  t.move(100, 160, 0);
  assert.equal(t.end(), false);

  // Started while scrolled down: an ordinary scroll, however far the finger goes.
  t.start(100, 100, 40);
  assert.deepEqual(t.move(100, 400, 0), { pull: 0, capture: false });
  assert.equal(t.end(), false);

  // A sideways swipe (row actions) or an upward scroll is left alone.
  t.start(100, 100, 0);
  assert.equal(t.move(160, 110, 0).capture, false);
  assert.equal(t.move(160, 400, 0).capture, false, "decided for this touch");
  assert.equal(t.end(), false);
  t.start(100, 100, 0);
  assert.equal(t.move(100, 60, 0).capture, false);
  assert.equal(t.end(), false);

  // A cancelled touch never refreshes.
  t.start(100, 100, 0);
  t.move(100, 400, 0);
  assert.equal(t.end(true), false);
});
