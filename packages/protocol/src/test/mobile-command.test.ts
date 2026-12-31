import test from "node:test";
import assert from "node:assert/strict";
import {
  canResumeAgentRun,
  deviceConnectionLabel,
  formatReviewAnnotationBundle,
  isSafeLocalPreviewUrl,
  normalizeReviewAnnotations,
  redactNotification
} from "../mobile-command.js";

test("review annotations are normalized, deduplicated and packed once", () => {
  const rows = normalizeReviewAnnotations([
    { id: "a", filePath: " src/a.ts ", lineRange: " 10-12 ", text: "  修复 这里  ", createdAt: "2026-01-01" },
    { id: "a", text: "duplicate", createdAt: "2026-01-01" },
    { id: "b", text: "", createdAt: "2026-01-01" }
  ]);
  assert.equal(rows.length, 1);
  assert.equal(formatReviewAnnotationBundle({ sessionId: "s", summary: "先保留兼容行为", annotations: rows }),
    "请按以下审阅批注继续修改当前任务：\n总体要求：先保留兼容行为\n1. [src/a.ts · 行 10-12] 修复 这里");
});

test("lock-screen notifications are privacy safe", () => {
  const n = redactNotification("permission");
  assert.equal(n.title, "AgyLink 需要你处理");
  assert.doesNotMatch(`${n.title} ${n.body}`, /仓库|\/Users|npm|secret|prompt/i);
});

test("local preview only accepts loopback HTTP(S)", () => {
  assert.equal(isSafeLocalPreviewUrl("http://localhost:3000/"), true);
  assert.equal(isSafeLocalPreviewUrl("https://127.0.0.1:4173/app"), true);
  assert.equal(isSafeLocalPreviewUrl("file:///etc/passwd"), false);
  assert.equal(isSafeLocalPreviewUrl("https://example.com/"), false);
});

test("connection states and resumable runs have explicit semantics", () => {
  assert.equal(deviceConnectionLabel("connected_relay"), "已连接 · 公网中继");
  assert.equal(canResumeAgentRun({ mode: "desktop", state: "offline", sessionId: "s", resumable: true, updatedAt: "" }), true);
  assert.equal(canResumeAgentRun({ mode: "desktop", state: "completed", sessionId: "s", resumable: true, updatedAt: "" }), false);
});
