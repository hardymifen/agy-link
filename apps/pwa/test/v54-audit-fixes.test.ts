import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { SessionSummary } from "@agy-link/protocol";
import {
  __resetComposerDraftsForTests,
  __resetQueuesCacheForTests,
  appendAttachmentsToComposerDraft,
  appendImagesToComposerDraft,
  appendTranscribedTextToComposerDraft,
  applyOptimisticSessionMetaPatch,
  clearComposerDraft,
  commitSessionMetaMutationSuccess,
  consumeArmedQueueAutoDrain,
  createQueueAutoDrainMachineState,
  createSessionMetaMutationTracker,
  evaluateQueueAutoDrain,
  getComposerDraft,
  getWebRelockAfterMs,
  getCachedDeviceSync,
  loadLastSessionIdSync,
  loadQueuedStateSync,
  loadWebRelockMinutes,
  mergeUnsentComposerDraft,
  persistSessionQueue,
  reconcileHydratedPendingQueues,
  rollbackOptimisticSessionMetaPatch,
  saveCachedDevice,
  saveLastSessionIdSync,
  saveWebRelockMinutes,
  setComposerDraft,
  syncSessionsRunningForAutoDrain,
  type CachedQueuedPrompt
} from "../src/store/session-cache.ts";
import { shouldRelock } from "../src/store/pin-lockout.ts";

test("Defect 1: large >1.5MB mixed queue [imageOnlyItem, textItem] survives stripped localStorage + IDB hydration intact", () => {
  const g = globalThis as Record<string, unknown>;
  const prevLs = g.localStorage;
  const store = new Map<string, string>();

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
    __resetQueuesCacheForTests();

    const queueKey = "dev-1::sess-mixed";
    const bigBase64 = "A".repeat(1_600_000);
    const imageOnlyItem: CachedQueuedPrompt = {
      id: "q-img-only",
      text: "",
      images: [{ mimeType: "image/jpeg", dataBase64: bigBase64, name: "photo.jpg" }],
      createdAt: "2026-12-13T10:00:00.000Z"
    };
    const textWithDocItem: CachedQueuedPrompt = {
      id: "q-text-doc",
      text: "请对比这张截图和配置",
      images: [{ mimeType: "image/png", dataBase64: "BBBB", name: "thumb.png" }],
      attachments: [
        { name: "config.json", mimeType: "application/json", content: '{"ok":true}', size: 11 }
      ],
      createdAt: "2026-12-13T10:01:00.000Z"
    };

    // Persist >1.5MB queue -> triggers stripped localStorage fallback
    persistSessionQueue(queueKey, [imageOnlyItem, textWithDocItem], false);

    // Simulate page reload before IDB resolves: localStorage mirror dropped image-only item!
    __resetQueuesCacheForTests();
    const syncBoot = loadQueuedStateSync();
    assert.equal(
      syncBoot.queues[queueKey]?.length,
      2,
      "stripped localStorage mirror preserves image-only slot via strippedImageCount"
    );
    assert.equal(syncBoot.queues[queueKey]?.[0]?.id, "q-img-only");
    assert.equal(syncBoot.queues[queueKey]?.[0]?.images.length, 0);
    assert.equal(syncBoot.queues[queueKey]?.[0]?.strippedImageCount, 1);
    assert.equal(syncBoot.queues[queueKey]?.[1]?.id, "q-text-doc");
    assert.equal(syncBoot.queues[queueKey]?.[1]?.images.length, 0);
    assert.equal(syncBoot.queues[queueKey]?.[1]?.attachments?.[0]?.content, "");

    // Authoritative IndexedDB hydration unconditionally restores full [imageOnlyItem, textWithDocItem]
    const hydrated = reconcileHydratedPendingQueues({
      localQueues: syncBoot.queues,
      localPaused: syncBoot.paused,
      idbQueues: { [queueKey]: [imageOnlyItem, textWithDocItem] },
      idbPaused: {},
      mutatedKeys: new Set()
    });
    assert.equal(hydrated.changed, true);
    assert.equal(hydrated.queues[queueKey]?.length, 2);
    assert.equal(hydrated.queues[queueKey]?.[0]?.id, "q-img-only");
    assert.equal(hydrated.queues[queueKey]?.[0]?.images[0]?.dataBase64.length, 1_600_000);
    assert.equal(hydrated.queues[queueKey]?.[0]?.strippedImageCount, undefined);
    assert.equal(hydrated.queues[queueKey]?.[1]?.id, "q-text-doc");
    assert.equal(hydrated.queues[queueKey]?.[1]?.images[0]?.dataBase64, "BBBB");
    assert.equal(hydrated.queues[queueKey]?.[1]?.attachments?.[0]?.content, '{"ok":true}');

    // Image-only queue (where localList was completely empty/undefined) also hydrates cleanly
    const imgOnlyKey = "dev-1::sess-img-only";
    const hydratedEmptyLocal = reconcileHydratedPendingQueues({
      localQueues: {},
      localPaused: {},
      idbQueues: { [imgOnlyKey]: [imageOnlyItem] },
      idbPaused: { [imgOnlyKey]: true },
      mutatedKeys: new Set()
    });
    assert.equal(hydratedEmptyLocal.changed, true);
    assert.equal(hydratedEmptyLocal.queues[imgOnlyKey]?.length, 1);
    assert.equal(hydratedEmptyLocal.queues[imgOnlyKey]?.[0]?.id, "q-img-only");
    assert.equal(hydratedEmptyLocal.paused[imgOnlyKey], true);

    // Pre-hydration user edit on item #2 + appending item #3 preserves item #1 (image-only!) AND recovers full media!
    const imageOnlyPlaceholder = syncBoot.queues[queueKey]![0]!;
    const editedLocalItem: CachedQueuedPrompt = {
      ...syncBoot.queues[queueKey]![1]!,
      text: "请对比这张截图和配置（已修改文案）"
    };
    const newlyEnqueuedItem: CachedQueuedPrompt = {
      id: "q-new-before-idb",
      text: "顺便跑一下测试",
      images: [],
      createdAt: "2026-12-13T10:02:00.000Z"
    };
    const hydratedMutated = reconcileHydratedPendingQueues({
      localQueues: { [queueKey]: [imageOnlyPlaceholder, editedLocalItem, newlyEnqueuedItem] },
      localPaused: {},
      idbQueues: { [queueKey]: [imageOnlyItem, textWithDocItem] },
      idbPaused: {},
      mutatedKeys: new Set([queueKey])
    });
    assert.equal(hydratedMutated.changed, true);
    assert.deepEqual(hydratedMutated.reconciledMutatedKeys, [queueKey]);
    assert.equal(hydratedMutated.queues[queueKey]?.length, 3);
    assert.equal(hydratedMutated.queues[queueKey]?.[0]?.id, "q-img-only");
    assert.equal(hydratedMutated.queues[queueKey]?.[0]?.images[0]?.dataBase64.length, 1_600_000);
    assert.equal(hydratedMutated.queues[queueKey]?.[0]?.strippedImageCount, undefined);
    assert.equal(hydratedMutated.queues[queueKey]?.[1]?.text, "请对比这张截图和配置（已修改文案）");
    assert.equal(hydratedMutated.queues[queueKey]?.[1]?.images[0]?.dataBase64, "BBBB");
    assert.equal(hydratedMutated.queues[queueKey]?.[1]?.attachments?.[0]?.content, '{"ok":true}');
    assert.equal(hydratedMutated.queues[queueKey]?.[2]?.id, "q-new-before-idb");
  } finally {
    __resetQueuesCacheForTests();
    if (prevLs === undefined) delete g.localStorage;
    else g.localStorage = prevLs;
  }
});

test("Defects 2, 3 & 4: persistent ComposerDraft store survives remounts/locks, merges aborted pre-send prompts, and isolates delayed async media/STT to originDraftKey", () => {
  __resetComposerDraftsForTests();

  const keyA = "dev-mac::sess-a";
  const keyB = "dev-win::sess-b";

  // Defect 3: drafts persist across ChatView unmounts/remounts and lock transitions
  setComposerDraft(keyA, {
    text: "正在编写长指令",
    images: [{ mimeType: "image/jpeg", dataBase64: "IMG_A", name: "a.jpg" }],
    attachments: [{ name: "spec.md", content: "# Spec" }]
  });
  setComposerDraft(keyB, {
    text: "另一台电脑的草稿",
    images: [],
    attachments: []
  });

  assert.equal(getComposerDraft(keyA).text, "正在编写长指令");
  assert.equal(getComposerDraft(keyA).images.length, 1);
  assert.equal(getComposerDraft(keyA).attachments[0]?.name, "spec.md");
  assert.equal(getComposerDraft(keyB).text, "另一台电脑的草稿");

  // Defect 2: pre-send abort (e.g. context switched during session.create) restores/merges unsent prompt
  const unsentFromDraft = {
    text: "新建会话时的首条长消息",
    images: [{ mimeType: "image/png", dataBase64: "IMG_UNSENT", name: "screen.png" }],
    attachments: [{ name: "notes.txt", content: "important notes" }]
  };
  clearComposerDraft(keyA);
  // Suppose user switched back to keyA and typed "补充说明" before session.create aborted
  setComposerDraft(keyA, {
    text: "补充说明",
    images: [{ mimeType: "image/png", dataBase64: "IMG_NEW", name: "new.png" }],
    attachments: [{ name: "notes.txt", content: "different notes" }]
  });
  const merged = mergeUnsentComposerDraft(getComposerDraft(keyA), unsentFromDraft);
  setComposerDraft(keyA, merged);

  const recoveredA = getComposerDraft(keyA);
  assert.equal(recoveredA.text, "新建会话时的首条长消息\n补充说明");
  assert.deepEqual(
    recoveredA.images.map((i) => i.dataBase64),
    ["IMG_UNSENT", "IMG_NEW"]
  );
  assert.deepEqual(
    recoveredA.attachments.map((a) => a.name),
    ["notes.txt", "notes (2).txt"]
  );

  // Defect 4: delayed image compression, file reading, and voice transcription after switching keyA -> keyB
  // must commit exclusively into originDraftKey (keyA) without contaminating keyB!
  clearComposerDraft(keyA);
  setComposerDraft(keyA, { text: "初始头：", images: [], attachments: [] });
  setComposerDraft(keyB, { text: "当前打开会话 B", images: [], attachments: [] });

  appendImagesToComposerDraft(keyA, [
    { mimeType: "image/jpeg", dataBase64: "DELAYED_IMG", name: "delayed.jpg" }
  ]);
  appendAttachmentsToComposerDraft(keyA, [
    { name: "report.sql", content: "SELECT * FROM ledger;" }
  ]);
  appendTranscribedTextToComposerDraft(keyA, "这是后台转写完成的语音内容");

  const finalA = getComposerDraft(keyA);
  const finalB = getComposerDraft(keyB);
  assert.equal(finalA.text, "初始头： 这是后台转写完成的语音内容");
  assert.equal(finalA.images.length, 1);
  assert.equal(finalA.images[0]?.dataBase64, "DELAYED_IMG");
  assert.equal(finalA.attachments.length, 1);
  assert.equal(finalA.attachments[0]?.name, "report.sql");

  // Active conversation B remains 100% uncontaminated
  assert.equal(finalB.text, "当前打开会话 B");
  assert.equal(finalB.images.length, 0);
  assert.equal(finalB.attachments.length, 0);

  __resetComposerDraftsForTests();
});

test("Defect 5: queue auto-drain survives 280ms timer cancellation on queue edits, temporary offline turns, and brief conversation switches", () => {
  const machine = createQueueAutoDrainMachineState();
  const keyA = "dev-1::sess-a";
  const keyB = "dev-1::sess-b";

  // 1. Turn is running on sess-a with 2 queued items
  let dec = evaluateQueueAutoDrain(machine, {
    currentQueueKey: keyA,
    effectiveRunningNow: true,
    queueLength: 2,
    queuePaused: false,
    activeOnline: true,
    loadingSession: false,
    autoDraining: false,
    headItemId: "q-1"
  });
  assert.equal(dec.shouldScheduleDrain, false);

  // 2. Turn finishes (running -> idle): 280ms timer is scheduled
  dec = evaluateQueueAutoDrain(machine, {
    currentQueueKey: keyA,
    effectiveRunningNow: false,
    queueLength: 2,
    queuePaused: false,
    activeOnline: true,
    loadingSession: false,
    autoDraining: false,
    headItemId: "q-1"
  });
  assert.equal(dec.shouldScheduleDrain, true);
  assert.equal(dec.targetItemId, "q-1");

  // 3. Before 280ms fires, user edits queued item #2 (re-running effect while effectiveRunningNow is already false!)
  dec = evaluateQueueAutoDrain(machine, {
    currentQueueKey: keyA,
    effectiveRunningNow: false,
    queueLength: 2,
    queuePaused: false,
    activeOnline: true,
    loadingSession: false,
    autoDraining: false,
    headItemId: "q-1"
  });
  assert.equal(
    dec.shouldScheduleDrain,
    true,
    "editing another queued item during 280ms window must keep auto-drain armed"
  );
  assert.equal(dec.targetItemId, "q-1");

  // Timer fires and consumes armed state
  consumeArmedQueueAutoDrain(machine, keyA);
  dec = evaluateQueueAutoDrain(machine, {
    currentQueueKey: keyA,
    effectiveRunningNow: false,
    queueLength: 1,
    queuePaused: false,
    activeOnline: true,
    loadingSession: false,
    autoDraining: false,
    headItemId: "q-2"
  });
  assert.equal(dec.shouldScheduleDrain, false);

  // 4. Turn finishes while temporarily offline (!activeOnline), then reconnects
  evaluateQueueAutoDrain(machine, {
    currentQueueKey: keyA,
    effectiveRunningNow: true,
    queueLength: 1,
    queuePaused: false,
    activeOnline: false,
    loadingSession: false,
    autoDraining: false,
    headItemId: "q-2"
  });
  dec = evaluateQueueAutoDrain(machine, {
    currentQueueKey: keyA,
    effectiveRunningNow: false,
    queueLength: 1,
    queuePaused: false,
    activeOnline: false,
    loadingSession: false,
    autoDraining: false,
    headItemId: "q-2"
  });
  assert.equal(dec.shouldScheduleDrain, false, "cannot drain while offline, but stays armed");

  // Briefly peek at sess-b while offline, then return to sess-a once online
  evaluateQueueAutoDrain(machine, {
    currentQueueKey: keyB,
    effectiveRunningNow: false,
    queueLength: 0,
    queuePaused: false,
    activeOnline: true,
    loadingSession: false,
    autoDraining: false,
    headItemId: null
  });
  dec = evaluateQueueAutoDrain(machine, {
    currentQueueKey: keyA,
    effectiveRunningNow: false,
    queueLength: 1,
    queuePaused: false,
    activeOnline: true,
    loadingSession: false,
    autoDraining: false,
    headItemId: "q-2"
  });
  assert.equal(
    dec.shouldScheduleDrain,
    true,
    "reconnecting and returning to armed conversation auto-drains head item"
  );
  assert.equal(dec.targetItemId, "q-2");

  // 5. Pausing queue immediately disarms pending auto-drain
  dec = evaluateQueueAutoDrain(machine, {
    currentQueueKey: keyA,
    effectiveRunningNow: false,
    queueLength: 1,
    queuePaused: true,
    activeOnline: true,
    loadingSession: false,
    autoDraining: false,
    headItemId: "q-2"
  });
  assert.equal(dec.shouldScheduleDrain, false);
  dec = evaluateQueueAutoDrain(machine, {
    currentQueueKey: keyA,
    effectiveRunningNow: false,
    queueLength: 1,
    queuePaused: false,
    activeOnline: true,
    loadingSession: false,
    autoDraining: false,
    headItemId: "q-2"
  });
  assert.equal(dec.shouldScheduleDrain, false, "unpausing requires explicit resume or new turn");

  // 6. Background session turn completion via syncSessionsRunningForAutoDrain arms background queue
  syncSessionsRunningForAutoDrain(
    machine,
    "dev-1",
    [{ sessionId: "sess-b", running: true }],
    { [keyB]: [{ id: "qb-1" }] },
    {},
    keyA
  );
  syncSessionsRunningForAutoDrain(
    machine,
    "dev-1",
    [{ sessionId: "sess-b", running: false }],
    { [keyB]: [{ id: "qb-1" }] },
    {},
    keyA
  );
  dec = evaluateQueueAutoDrain(machine, {
    currentQueueKey: keyB,
    effectiveRunningNow: false,
    queueLength: 1,
    queuePaused: false,
    activeOnline: true,
    loadingSession: false,
    autoDraining: false,
    headItemId: "qb-1"
  });
  assert.equal(dec.shouldScheduleDrain, true);
  assert.equal(dec.targetItemId, "qb-1");
});

test("Defect 6: scoped optimistic metadata rollback reverts only failed (sessionId, field) at matching mutationSeq without clobbering other sessions or newer mutations", () => {
  const tracker = createSessionMetaMutationTracker();
  const baseSessions: SessionSummary[] = [
    {
      sessionId: "sess-A",
      cwd: "/repo/a",
      title: "Session A",
      updatedAt: "2026-12-13T10:00:00.000Z",
      source: "brain",
      unread: false,
      meta: { sessionId: "sess-A", pinned: false, starred: false }
    },
    {
      sessionId: "sess-B",
      cwd: "/repo/b",
      title: "Session B",
      updatedAt: "2026-12-13T10:00:00.000Z",
      source: "brain",
      unread: false,
      meta: { sessionId: "sess-B", pinned: false, starred: false }
    }
  ];

  // Step 1: User pins Session A (optimistic seq 1)
  const step1 = applyOptimisticSessionMetaPatch(baseSessions, tracker, "dev-1", "sess-A", {
    pinned: true
  });
  let sessions = step1.sessions;
  assert.equal(sessions[0]?.meta.pinned, true);

  // Step 2: While A-pin is in flight, user stars Session B (optimistic seq 2) and it succeeds!
  const step2 = applyOptimisticSessionMetaPatch(sessions, tracker, "dev-1", "sess-B", {
    starred: true
  });
  sessions = step2.sessions;
  sessions = commitSessionMetaMutationSuccess(
    sessions,
    tracker,
    step2.token,
    { starred: true },
    { sessionId: "sess-B", pinned: false, starred: true }
  );
  assert.equal(sessions[1]?.meta.starred, true);

  // Step 3: User also stars Session A (optimistic seq 3) while A-pin (seq 1) is still in flight
  const step3 = applyOptimisticSessionMetaPatch(sessions, tracker, "dev-1", "sess-A", {
    starred: true
  });
  sessions = step3.sessions;

  // Step 4: Session A's pin RPC (seq 1) FAILS!
  sessions = rollbackOptimisticSessionMetaPatch(sessions, tracker, step1.token);

  // Verify: A.pinned rolled back to false, A.starred (seq 3) stayed true, B.starred stayed true!
  assert.equal(sessions[0]?.meta.pinned, false, "failed A.pinned reverted");
  assert.equal(sessions[0]?.meta.starred, true, "unrelated A.starred preserved");
  assert.equal(sessions[1]?.meta.starred, true, "successful B.starred preserved");

  // Step 5: Stale failure on an overwritten field version must NOT revert newer mutation on same field
  const rename1 = applyOptimisticSessionMetaPatch(sessions, tracker, "dev-1", "sess-A", {
    customTitle: "标题一"
  });
  sessions = rename1.sessions;
  assert.equal(sessions[0]?.title, "标题一");

  const rename2 = applyOptimisticSessionMetaPatch(sessions, tracker, "dev-1", "sess-A", {
    customTitle: "标题二（最新）"
  });
  sessions = rename2.sessions;
  assert.equal(sessions[0]?.title, "标题二（最新）");

  // Earlier rename1 fails out-of-order: rename2 must stay intact!
  sessions = rollbackOptimisticSessionMetaPatch(sessions, tracker, rename1.token);
  assert.equal(sessions[0]?.title, "标题二（最新）");
  assert.equal(sessions[0]?.meta.customTitle, "标题二（最新）");

  // If rename2 ALSO fails, title MUST revert to the confirmed baseline ("Session A"), NOT the failed "标题一"!
  sessions = rollbackOptimisticSessionMetaPatch(sessions, tracker, rename2.token);
  assert.equal(sessions[0]?.title, "Session A");
  assert.equal(sessions[0]?.meta.customTitle, undefined);

  // Overlapping pin=true -> pin=false where BOTH reject must restore confirmed baseline pinned=false (never true!)
  const pinOn = applyOptimisticSessionMetaPatch(sessions, tracker, "dev-1", "sess-A", {
    pinned: true
  });
  sessions = pinOn.sessions;
  const pinOff = applyOptimisticSessionMetaPatch(sessions, tracker, "dev-1", "sess-A", {
    pinned: false
  });
  sessions = pinOff.sessions;
  sessions = rollbackOptimisticSessionMetaPatch(sessions, tracker, pinOn.token);
  assert.equal(sessions[0]?.meta.pinned, false);
  sessions = rollbackOptimisticSessionMetaPatch(sessions, tracker, pinOff.token);
  assert.equal(
    sessions[0]?.meta.pinned,
    false,
    "overlapping failed mutations must restore confirmed baseline, not unconfirmed intermediate"
  );
});

test("Defects 7 & 8: 0-minute immediate relock works cleanly and sw.js cache version is bumped to v54", () => {
  const g = globalThis as Record<string, unknown>;
  const prevLs = g.localStorage;
  const store = new Map<string, string>();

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

    assert.equal(loadWebRelockMinutes(), 10_080);
    assert.equal(getWebRelockAfterMs(), 7 * 24 * 60 * 60_000);
    assert.equal(saveWebRelockMinutes(0), 0);
    assert.equal(loadWebRelockMinutes(), 0);
    assert.equal(getWebRelockAfterMs(), 0);
    // Any background visit (even 0ms elapsed) triggers immediate relock when set to 0 minutes
    assert.equal(shouldRelock(1_000, 1_000, true, getWebRelockAfterMs()), true);

    // Cold-boot partial saveCachedDevice({ sessions: [] }) must never wipe persisted lastSessionId
    saveLastSessionIdSync("dev-cold-1", "sess-keep-99");
    saveCachedDevice("dev-cold-1", { sessions: [] });
    assert.equal(loadLastSessionIdSync("dev-cold-1"), "sess-keep-99");
    assert.equal(getCachedDeviceSync("dev-cold-1")?.lastSessionId, "sess-keep-99");
  } finally {
    if (prevLs === undefined) delete g.localStorage;
    else g.localStorage = prevLs;
  }

  const swSource = fs.readFileSync(
    fileURLToPath(new URL("../public/sw.js", import.meta.url)),
    "utf8"
  );
  const swMatch = swSource.match(/const CACHE_NAME = "agy-link-shell-v(\d+)";/);
  assert.ok(swMatch, "expected versioned agy-link-shell-vN cache name");
  assert.ok(Number(swMatch[1]) >= 54, `expected SW cache version >= 54, got v${swMatch[1]}`);
});
