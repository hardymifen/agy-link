import test from "node:test";
import assert from "node:assert/strict";
import { deriveSessionStatus } from "../src/store/session-status.ts";

const base = {
  hasDevice: true,
  relayConnected: true,
  deviceOnline: true,
  linkRevoked: false,
  loadingSession: false,
  syncingSession: false,
  bootHydrating: false,
  running: false,
  waitingForApproval: false,
  serverConfirmedEmpty: false
};

test("session status prioritizes an actionable sync failure over generic loading state", () => {
  const status = deriveSessionStatus({
    ...base,
    syncingSession: true,
    sessionLoadError: "请求超时：未能拉取该会话记录"
  });
  assert.equal(status.kind, "error");
  assert.equal(status.canRetry, true);
  assert.match(status.detail, /请求超时/);
});

test("session status explains cached/offline experience without pretending the session is ready", () => {
  const status = deriveSessionStatus({
    ...base,
    deviceOnline: false
  });
  assert.deepEqual(
    { kind: status.kind, label: status.label, tone: status.tone, canRetry: status.canRetry },
    { kind: "offline", label: "电脑暂时离线", tone: "orange", canRetry: true }
  );
});

test("session status surfaces approval before a generic running label", () => {
  const status = deriveSessionStatus({
    ...base,
    running: true,
    waitingForApproval: true
  });
  assert.equal(status.kind, "waiting");
  assert.equal(status.label, "等待你拍板");
});

test("confirmed empty sessions are distinct from a failed empty load", () => {
  const ready = deriveSessionStatus({ ...base, serverConfirmedEmpty: true });
  const failed = deriveSessionStatus({ ...base, serverConfirmedEmpty: false, sessionLoadError: "同步失败" });
  assert.equal(ready.kind, "ready");
  assert.equal(ready.label, "会话已确认为空");
  assert.equal(failed.kind, "error");
});
