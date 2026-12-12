import test from "node:test";
import assert from "node:assert/strict";
import {
  APPROVAL_MAX_AGE_MS,
  addApproval,
  approvalsFor,
  clearApprovals,
  clearDeviceRevoked,
  createStore,
  dismissToast,
  markDeviceRevoked,
  pickApproval,
  pruneExpiredApprovals,
  removeApproval,
  replaceApprovals,
  showToast,
  toastDurationMs,
  uiStore
} from "../src/store/ui-store.ts";

const request = (requestId: string, sessionId: string, title = "运行命令") => ({
  requestId,
  sessionId,
  title,
  options: [{ optionId: "allow_once", name: "允许一次" }],
  createdAt: 1
});

test("createStore only notifies when a field really changed", () => {
  const store = createStore({ a: 1, b: "x" });
  let calls = 0;
  const off = store.subscribe(() => {
    calls += 1;
  });
  store.set({ a: 1 });
  assert.equal(calls, 0);
  store.set((s) => ({ a: s.a + 1 }));
  assert.equal(calls, 1);
  assert.deepEqual(store.get(), { a: 2, b: "x" });
  off();
  store.set({ b: "y" });
  assert.equal(calls, 1);
});

test("approval requests are kept per computer until answered, expired or replaced", () => {
  const dev = "device-a";
  clearApprovals(dev);
  assert.equal(addApproval(dev, request("r1", "s1"), 1000), true);
  assert.equal(addApproval(dev, request("r1", "s1"), 2000), false, "announced twice");
  assert.equal(addApproval(dev, { requestId: "", options: [] }, 2000), false, "malformed");
  assert.equal(addApproval(dev, request("r2", "s2"), 3000), true);
  assert.equal(addApproval("device-b", request("r9", "s9"), 3000), true);
  assert.deepEqual(
    approvalsFor(uiStore.get(), dev).map((a) => a.requestId),
    ["r1", "r2"]
  );

  // The open conversation's own request first; otherwise the oldest one, flagged as elsewhere.
  const list = approvalsFor(uiStore.get(), dev);
  assert.deepEqual(
    [pickApproval(list, "s2").request?.requestId, pickApproval(list, "s2").elsewhere, pickApproval(list, "s2").more],
    ["r2", false, 1]
  );
  assert.deepEqual(
    [pickApproval(list, "s7").request?.requestId, pickApproval(list, "s7").elsewhere, pickApproval(list, "s7").more],
    ["r1", true, 1]
  );
  assert.deepEqual(pickApproval([], "s1"), { request: null, elsewhere: false, more: 0 });

  // The computer's list wins: r1 was answered elsewhere, r3 is new, r2 keeps its arrival time.
  replaceApprovals(dev, [request("r2", "s2"), request("r3", "s3")], 9000);
  const after = approvalsFor(uiStore.get(), dev);
  assert.deepEqual(
    after.map((a) => [a.requestId, a.receivedAt]),
    [
      ["r2", 3000],
      ["r3", 9000]
    ]
  );
  // An unchanged list does not notify subscribers (no re-render on every reconnect).
  let calls = 0;
  const off = uiStore.subscribe(() => {
    calls += 1;
  });
  replaceApprovals(dev, [request("r2", "s2"), request("r3", "s3")], 9500);
  assert.equal(calls, 0);
  off();

  removeApproval(dev, "r2");
  removeApproval(dev, "missing");
  assert.deepEqual(
    approvalsFor(uiStore.get(), dev).map((a) => a.requestId),
    ["r3"]
  );

  // Older computers never announce a timeout: the phone forgets the request by itself.
  pruneExpiredApprovals(9000 + APPROVAL_MAX_AGE_MS - 1);
  assert.equal(approvalsFor(uiStore.get(), dev).length, 1);
  pruneExpiredApprovals(9000 + APPROVAL_MAX_AGE_MS);
  assert.equal(approvalsFor(uiStore.get(), dev).length, 0);
  assert.equal(dev in uiStore.get().approvalsByDevice, false);
  assert.equal(approvalsFor(uiStore.get(), "device-b").length, 0, "pruned too");
  replaceApprovals(dev, "garbage");
  assert.deepEqual(approvalsFor(uiStore.get(), dev), []);
});

test("removed pairings are remembered until the phone pairs again", () => {
  markDeviceRevoked("device-x");
  markDeviceRevoked("device-x");
  assert.deepEqual(uiStore.get().revokedDeviceIds.filter((id) => id === "device-x"), ["device-x"]);
  clearDeviceRevoked("device-x");
  assert.equal(uiStore.get().revokedDeviceIds.includes("device-x"), false);
});

test("a toast stays long enough to read and the newest one wins", () => {
  assert.equal(toastDurationMs("好"), 2600);
  assert.equal(toastDurationMs("字".repeat(40)), 1800 + 40 * 90);
  assert.equal(toastDurationMs("字".repeat(500)), 8000);
  showToast("第一条");
  const first = uiStore.get().toast;
  showToast("  第二条  ");
  const second = uiStore.get().toast;
  assert.equal(second?.text, "第二条");
  assert.notEqual(second?.id, first?.id);
  showToast("   ");
  assert.equal(uiStore.get().toast?.text, "第二条", "blank text is ignored");
  dismissToast();
  assert.equal(uiStore.get().toast, null);
});
