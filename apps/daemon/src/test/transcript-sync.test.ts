import test from "node:test";
import assert from "node:assert/strict";
import { utf8JsonByteLength, checkSyncBatch } from "@agy-link/protocol";
import { TranscriptSyncService } from "../transcript-sync.js";
import { encodeBoundedProjection, projectToWireMessage } from "../transcript-projection.js";

test("TranscriptSyncService handles snapshot, empty delta, incremental upsert, epoch reset, and cross-session media isolation", async () => {
  const svc = new TranscriptSyncService();
  const received: Array<{ sessionId: string; fromRev: number; toRev: number; ops: number }> = [];

  const bigImgB64 = Buffer.alloc(120_000, 0x42).toString("base64");
  const initialItems = [
    {
      id: "u-1",
      role: "user" as const,
      content: "看看这张截图",
      images: [{ mimeType: "image/png", dataBase64: bigImgB64, name: "shot.png" }]
    },
    {
      id: "a-1",
      role: "assistant" as const,
      content: "好的，我先分析内容。"
    }
  ];

  // 1. Initial snapshot strips heavy base64 image body into media ref
  const first = await svc.sync({
    clientId: "cli-A",
    deviceId: "dev-1",
    sessionId: "sess-1",
    items: initialItems,
    config: null,
    running: false,
    hasMoreHistory: false,
    emitEvent: (b) => {
      received.push({
        sessionId: b.sessionId,
        fromRev: b.from.revision,
        toRev: b.to.revision,
        ops: b.operations.length
      });
    }
  });
  first.flushBuffered();
  assert.equal(first.response.mode, "snapshot");
  assert.equal(first.response.messages?.length, 2);
  assert.ok(utf8JsonByteLength(first.response) < 64 * 1024, "snapshot must stay well below 64 KiB");
  const mediaRef = first.response.messages?.[0].media[0];
  assert.ok(mediaRef?.id);

  // 2. Authorized fetch returns the image; cross-session lookup is rejected
  const ownMedia = svc.store.getMedia("sess-1", mediaRef.id);
  assert.equal(ownMedia?.mimeType, "image/png");
  assert.equal(svc.store.getMedia("sess-OTHER", mediaRef.id), null);

  // 3. No-change reconnect with valid cursor yields empty delta (ops=[])
  const noChange = await svc.sync({
    clientId: "cli-A",
    deviceId: "dev-1",
    sessionId: "sess-1",
    cursor: first.response.cursor,
    items: initialItems,
    config: null,
    running: false,
    hasMoreHistory: false,
    emitEvent: () => undefined
  });
  noChange.flushBuffered();
  assert.equal(noChange.response.mode, "delta");
  assert.deepEqual(noChange.response.operations, []);

  // 4. Incremental update triggers delta & preserves exact revision continuity
  const nextItems = [
    ...initialItems,
    { id: "a-2", role: "assistant" as const, content: "新增一条回复" }
  ];
  await svc.ingestNormalizedWindow("sess-1", nextItems);
  const delta = await svc.sync({
    clientId: "cli-A",
    deviceId: "dev-1",
    sessionId: "sess-1",
    cursor: noChange.response.cursor,
    items: nextItems,
    config: null,
    running: false,
    hasMoreHistory: false,
    emitEvent: () => undefined
  });
  delta.flushBuffered();
  assert.equal(delta.response.mode, "delta");
  assert.equal(delta.response.operations?.length, 1);
  assert.equal(
    checkSyncBatch(noChange.response.to, delta.response.from!, delta.response.to),
    "apply"
  );

  // 5. Revoked client cursor is rejected immediately and falls back to snapshot
  svc.revokeClient("cli-A");
  const afterRevoke = await svc.sync({
    clientId: "cli-A",
    deviceId: "dev-1",
    sessionId: "sess-1",
    cursor: delta.response.cursor,
    items: nextItems,
    config: null,
    running: false,
    hasMoreHistory: false,
    emitEvent: () => undefined
  });
  afterRevoke.flushBuffered();
  assert.equal(afterRevoke.response.mode, "snapshot");

  // 6. Reset changes epoch and invalidates old cursors
  const oldEpoch = afterRevoke.response.to.epoch;
  await svc.ingestNormalizedWindow("sess-1", nextItems.slice(0, 1), { reset: true });
  const afterReset = await svc.sync({
    clientId: "cli-B",
    deviceId: "dev-1",
    sessionId: "sess-1",
    cursor: afterRevoke.response.cursor,
    items: nextItems.slice(0, 1),
    config: null,
    running: false,
    hasMoreHistory: false,
    emitEvent: () => undefined
  });
  afterReset.flushBuffered();
  assert.equal(afterReset.response.mode, "snapshot");
  assert.notEqual(afterReset.response.to.epoch, oldEpoch);
});

test("encodeBoundedProjection respects 64KiB UTF-8 byte budget for Chinese & oversized messages", () => {
  const svc = new TranscriptSyncService();
  const state = svc.store.getState("sess-big");
  const hugeContent = "中文测试内容与转义\"\\字符".repeat(6_000);
  const wire = projectToWireMessage(
    state,
    { id: "big-1", role: "assistant", content: hugeContent },
    1,
    64 * 1024
  );
  assert.equal(wire.contentComplete, false);
  assert.ok(wire.contentRef);
  assert.ok(wire.detailsRef);
  const storedDetails = svc.store.getDetails("sess-big", wire.detailsRef);
  assert.equal(storedDetails?.content, hugeContent);

  const many = Array.from({ length: 20 }, (_, i) =>
    projectToWireMessage(
      state,
      { id: `m-${i}`, role: "assistant", content: "测试".repeat(3000) },
      i + 1,
      64 * 1024
    )
  );
  const bounded = encodeBoundedProjection(many, 64 * 1024);
  assert.ok(bounded.jsonBytes <= 64 * 1024);
  assert.ok(bounded.remaining.length > 0);
});

test("buffered events during snapshot handshake are flushed after response with exact watchToken", async () => {
  const svc = new TranscriptSyncService();
  const delivered: Array<{ from: number; to: number; watchToken: string }> = [];
  const { response, flushBuffered } = await svc.sync({
    clientId: "cli-buf",
    deviceId: "dev-1",
    sessionId: "sess-buf",
    items: [{ id: "m-1", role: "user", content: "hello" }],
    config: null,
    running: false,
    hasMoreHistory: false,
    emitEvent: (b) => {
      delivered.push({ from: b.from.revision, to: b.to.revision, watchToken: b.watchToken });
    }
  });
  // Message arrives between snapshot capture and flushBuffered()
  await svc.ingestNormalizedWindow("sess-buf", [
    { id: "m-1", role: "user", content: "hello" },
    { id: "m-2", role: "assistant", content: "world" }
  ]);
  assert.equal(delivered.length, 0, "must buffer until response flush");
  flushBuffered();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].from, response.to.revision);
  assert.equal(delivered[0].watchToken, response.watchToken);
  // Stale watchToken cannot unsubscribe newer subscription
  assert.equal(svc.unsubscribe("cli-buf", "sess-buf", "wt_stale"), false);
  assert.equal(svc.unsubscribe("cli-buf", "sess-buf", response.watchToken), true);
});
