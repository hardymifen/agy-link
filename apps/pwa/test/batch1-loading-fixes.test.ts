import test from "node:test";
import assert from "node:assert/strict";
import {
  FAST_WATCH_MAX_TURNS,
  computeChatBootHydrating,
  fastSessionLoadParams,
  fastWatchParams,
  isCachedSessionFresh
} from "../src/store/session-load-policy.ts";
import { isNonRetryableError, recoveryPolicy } from "../src/store/rpc-policy.ts";
import {
  INITIAL_SESSION_LOAD_STATE,
  describeSessionLoadPhase,
  reduceSessionLoadState
} from "../src/store/session-load-state.ts";
import {
  __resetLoadMetricsForTests,
  commitLoadMetric,
  estimateJsonUtf8Bytes,
  getRecentLoadMetrics,
  markLoadStage,
  startLoadMetric
} from "../src/store/load-metrics.ts";
import {
  __resetSessionCacheForTests,
  __setCacheIdbTimeoutsForTests,
  flushCachedSessions,
  getCachedDevice,
  getCachedSession,
  getCachedSessionSync,
  getSessionCacheStats,
  saveCachedSession
} from "../src/store/session-cache.ts";
import {
  applySyncBatch,
  checkSyncBatch,
  createEmptySyncStream
} from "../src/store/transcript-sync.ts";

test("fastWatchParams and fastSessionLoadParams share 6-turn lightweight policy", () => {
  assert.equal(FAST_WATCH_MAX_TURNS, 6);
  assert.deepEqual(fastWatchParams("s-1"), {
    sessionId: "s-1",
    maxTurns: 6,
    includeArtifacts: false
  });
  assert.deepEqual(fastSessionLoadParams("s-1", "/proj"), {
    sessionId: "s-1",
    cwd: "/proj",
    maxTurns: 6
  });
});

test("rpc recovery policy retries only audited read methods and fails closed on mutations/unknowns", () => {
  for (const m of [
    "device.info",
    "skills.list",
    "session.list",
    "session.history",
    "brain.artifacts.list",
    "brain.artifacts.read",
    "transcript.sync"
  ]) {
    assert.equal(recoveryPolicy(m), "retry-read", `expected ${m} retryable`);
  }
  for (const m of [
    "session.prompt",
    "session.new",
    "session.cancel",
    "permission.respond",
    "project.create",
    "session.delete",
    "session.load",
    "brain.watch",
    "unknown.future.method"
  ]) {
    assert.equal(recoveryPolicy(m), "manual-confirm", `expected ${m} manual-confirm`);
  }
  assert.equal(isNonRetryableError({ name: "DeviceRevokedError", message: "revoked" }), true);
  assert.equal(isNonRetryableError({ name: "AbortError", message: "aborted" }), true);
  assert.equal(isNonRetryableError(new Error("电脑已取消这台手机的配对")), true);
  assert.equal(isNonRetryableError(new Error("network reset")), false);
});

test("session-load-state preserves cached messages on error/offline and blocks empty flash until server confirms", () => {
  let st = reduceSessionLoadState(INITIAL_SESSION_LOAD_STATE, {
    type: "begin",
    deviceId: "d1",
    sessionId: "s1",
    generation: 1,
    hasReadableMessages: true,
    online: true
  });
  assert.equal(st.phase, "showing-cache");
  assert.equal(st.serverConfirmed, false);

  st = reduceSessionLoadState(st, {
    type: "sync-started",
    deviceId: "d1",
    sessionId: "s1",
    generation: 1
  });
  assert.equal(st.phase, "syncing");
  assert.equal(
    describeSessionLoadPhase(st, { relayConnected: true }),
    "正在同步最新消息…"
  );

  // Sync error keeps readable messages visible with honest status copy
  st = reduceSessionLoadState(st, {
    type: "sync-failed",
    deviceId: "d1",
    sessionId: "s1",
    generation: 1,
    online: true,
    errorCode: "TIMEOUT"
  });
  assert.equal(st.phase, "error");
  assert.equal(st.hasReadableMessages, true);
  assert.equal(
    describeSessionLoadPhase(st, { relayConnected: true }),
    "当前为本地记录，最新消息尚未同步"
  );

  // Stale generation result must be ignored
  const ignored = reduceSessionLoadState(st, {
    type: "sync-succeeded",
    deviceId: "d1",
    sessionId: "s1",
    generation: 0,
    hasReadableMessages: false
  });
  assert.equal(ignored, st);

  // Going offline flips cached view to offline-cache
  st = reduceSessionLoadState(st, { type: "connection-changed", online: false });
  assert.equal(st.phase, "offline-cache");
  assert.equal(st.hasReadableMessages, true);

  // Cold miss stays unconfirmed until valid server success
  let cold = reduceSessionLoadState(INITIAL_SESSION_LOAD_STATE, {
    type: "begin",
    deviceId: "d1",
    sessionId: "s2",
    generation: 2,
    hasReadableMessages: false,
    online: true
  });
  assert.equal(cold.serverConfirmed, false);
  cold = reduceSessionLoadState(cold, {
    type: "sync-succeeded",
    deviceId: "d1",
    sessionId: "s2",
    generation: 2,
    hasReadableMessages: false
  });
  assert.equal(cold.phase, "ready");
  assert.equal(cold.serverConfirmed, true);
});

test("load-metrics stores bounded sanitized records and measures UTF-8 JSON bytes", () => {
  __resetLoadMetricsForTests();
  const store = new Map<string, string>();
  const g = globalThis as Record<string, unknown>;
  const prevLs = g.localStorage;
  try {
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k)
    };
    for (let i = 0; i < 45; i++) {
      const m = startLoadMetric("cold-boot", 1_000 + i * 10);
      markLoadStage("cache-read-start", { cacheHit: i % 2 === 0 }, m.loadId);
      markLoadStage("sync-result", { payloadBytes: 2048, pageCount: 1 }, m.loadId);
      commitLoadMetric(m.loadId);
    }
    const recs = getRecentLoadMetrics();
    assert.equal(recs.length, 40);
    assert.ok(recs[0].marks["js-start"] === 0);
    assert.equal(recs[0].payloadBytes, 2048);
    assert.equal(estimateJsonUtf8Bytes({ text: "中文" }), new TextEncoder().encode(JSON.stringify({ text: "中文" })).byteLength);
  } finally {
    if (prevLs === undefined) delete g.localStorage;
    else g.localStorage = prevLs;
  }
});

test("session-cache coalesces bursts of saves in memory and tracks dirty keys safely", async () => {
  __resetSessionCacheForTests();
  for (let i = 1; i <= 50; i++) {
    saveCachedSession({
      deviceId: "dev-1",
      sessionId: "sess-burst",
      messages: [{ id: `m-${i}`, role: "assistant", content: `msg ${i}` }],
      config: null
    });
  }
  const latest = getCachedSessionSync("dev-1", "sess-burst");
  assert.equal(latest?.messages[0]?.content, "msg 50");
  assert.equal(getSessionCacheStats().pendingCount, 1);
  assert.equal(getSessionCacheStats().dirtyCount, 1);
  // Flush without indexedDB present finishes cleanly without hanging or crashing
  await flushCachedSessions();
  assert.equal(getSessionCacheStats().pendingCount, 0);
});

test("client transcript-sync applies ordered deltas, drops duplicates, detects gaps, and protects complete bodies", () => {
  const epoch = "ep_1";
  const baseVer = { epoch, sessionId: "s1", revision: 0, projectionVersion: 1 as const };
  assert.equal(
    checkSyncBatch(baseVer, baseVer, { ...baseVer, revision: 1 }),
    "apply"
  );
  assert.equal(
    checkSyncBatch({ ...baseVer, revision: 2 }, { ...baseVer, revision: 1 }, { ...baseVer, revision: 2 }),
    "duplicate"
  );
  assert.equal(
    checkSyncBatch(baseVer, { ...baseVer, revision: 2 }, { ...baseVer, revision: 3 }),
    "resync"
  );
  assert.equal(
    checkSyncBatch(baseVer, { ...baseVer, epoch: "ep_2", revision: 0 }, { ...baseVer, epoch: "ep_2", revision: 1 }),
    "resync"
  );

  let stream = createEmptySyncStream();
  const snap = applySyncBatch(stream, {
    mode: "snapshot",
    from: null,
    to: { ...baseVer, revision: 1 },
    cursor: "cur_1",
    messages: [
      {
        id: "m1",
        revision: 1,
        role: "assistant",
        content: "full content body",
        contentComplete: true,
        media: []
      }
    ]
  });
  assert.equal(snap.action, "applied");
  stream = snap.state;

  // Duplicate snapshot/delta is ignored
  const dup = applySyncBatch(stream, {
    mode: "delta",
    from: { ...baseVer, revision: 0 },
    to: { ...baseVer, revision: 1 },
    cursor: "cur_1",
    operations: []
  });
  assert.equal(dup.action, "duplicate");

  // Late partial projection at same revision must NOT overwrite complete content
  const next = applySyncBatch(stream, {
    mode: "delta",
    from: { ...baseVer, revision: 1 },
    to: { ...baseVer, revision: 2 },
    cursor: "cur_2",
    operations: [
      {
        revision: 2,
        kind: "upsert",
        message: {
          id: "m2",
          revision: 2,
          role: "user",
          content: "follow up",
          contentComplete: true,
          media: []
        }
      },
      {
        revision: 1,
        kind: "upsert",
        message: {
          id: "m1",
          revision: 1,
          role: "assistant",
          content: "partial",
          contentComplete: false,
          media: []
        }
      }
    ]
  });
  assert.equal(next.action, "applied");
  assert.equal(next.state.messages.length, 2);
  assert.equal(next.state.messages[0].content, "full content body");
  assert.equal(next.state.messages[0].contentComplete, true);

  // Gap forces resync
  const gap = applySyncBatch(next.state, {
    mode: "delta",
    from: { ...baseVer, revision: 5 },
    to: { ...baseVer, revision: 6 },
    cursor: "cur_6",
    operations: []
  });
  assert.equal(gap.action, "resync");
});

test("isCachedSessionFresh blocks serving stale caches ending in an unanswered user turn", () => {
  const base = {
    messages: [{ role: "user" }, { role: "assistant" }],
    running: false,
    unread: false,
    markedAsUnread: false,
    hasUnparsedImage: false,
    hasMoreHistoryKnown: true,
    cachedUpdatedAt: "2026-12-25T12:00:00.000Z",
    serverUpdatedAt: "2026-12-25T12:00:00.000Z",
    hasConfig: true
  };
  assert.equal(isCachedSessionFresh(base), true);
  assert.equal(
    isCachedSessionFresh({ ...base, messages: [{ role: "user" }, { role: "assistant" }, { role: "user" }] }),
    false
  );
  assert.equal(isCachedSessionFresh({ ...base, running: true }), false);
  assert.equal(isCachedSessionFresh({ ...base, unread: true }), false);
  assert.equal(isCachedSessionFresh({ ...base, markedAsUnread: true }), false);
  assert.equal(isCachedSessionFresh({ ...base, hasUnparsedImage: true }), false);
  assert.equal(isCachedSessionFresh({ ...base, hasMoreHistoryKnown: false }), false);
  assert.equal(isCachedSessionFresh({ ...base, hasConfig: false }), false);
  assert.equal(isCachedSessionFresh({ ...base, cachedUpdatedAt: "2026-12-25T11:59:00.000Z" }), false);
  assert.equal(isCachedSessionFresh({ ...base, messages: [] }), false);
});

test("computeChatBootHydrating exits skeleton once active session settles or errors even if device list sync is slow", () => {
  const base = {
    hasActiveDevice: true,
    activeSessionId: "s-1",
    hydratingCache: false,
    initialDeviceSynced: false,
    activeRevoked: false,
    hasDraftTarget: false,
    loadingSession: true,
    sessionLoadError: null as string | null,
    serverConfirmedForActive: false
  };
  assert.equal(computeChatBootHydrating(base), true);
  // Error surfaced for active session -> exit skeleton immediately so user sees retry card
  assert.equal(
    computeChatBootHydrating({
      ...base,
      loadingSession: false,
      hydratingCache: true,
      sessionLoadError: "连接已中断，结果待确认，请刷新核对后再重试"
    }),
    false
  );
  // Confirmed empty by server -> exit skeleton immediately even before session.list finishes
  assert.equal(
    computeChatBootHydrating({
      ...base,
      loadingSession: false,
      hydratingCache: true,
      serverConfirmedForActive: true
    }),
    false
  );
  // Draft target or revoked device never trapped on boot skeleton
  assert.equal(computeChatBootHydrating({ ...base, hasDraftTarget: true }), false);
  assert.equal(computeChatBootHydrating({ ...base, activeRevoked: true }), false);
});

test("session-cache times out stalled or blocked IndexedDB open/read and recovers on next attempt", async () => {
  __resetSessionCacheForTests();
  __setCacheIdbTimeoutsForTests(25, 25);
  const g = globalThis as Record<string, unknown>;
  const prevIdb = g.indexedDB;
  let openCalls = 0;
  let closedLate = false;
  try {
    // 1. Hanging indexedDB.open must time out promptly and NOT poison subsequent opens
    g.indexedDB = {
      open: () => {
        openCalls++;
        const req: Record<string, unknown> = {};
        if (openCalls === 1) {
          // Simulate late onsuccess firing after timeout; must close leaked handle cleanly
          setTimeout(() => {
            req.result = { close: () => { closedLate = true; } };
            if (typeof req.onsuccess === "function") (req.onsuccess as () => void)();
          }, 50);
          return req;
        }
        if (openCalls === 2) {
          // Simulate onblocked; must also clear dbPromise so attempt #3 can succeed
          queueMicrotask(() => {
            if (typeof req.onblocked === "function") (req.onblocked as () => void)();
          });
          return req;
        }
        // Attempt #3 opens cleanly and returns a cached session record
        queueMicrotask(() => {
          req.result = {
            close: () => undefined,
            onclose: null,
            transaction: () => ({
              objectStore: () => ({
                get: (key: string) => {
                  const getReq: Record<string, unknown> = {};
                  if (key === "dev-hang::sess-hang") {
                    // Never resolves -> must trigger idbReadTimeoutMs
                    return getReq;
                  }
                  queueMicrotask(() => {
                    getReq.result = {
                      key,
                      deviceId: "dev-ok",
                      sessionId: "sess-ok",
                      messages: [{ id: "m1", role: "assistant", content: "recovered" }],
                      config: null,
                      updatedAt: "2026-12-26T00:00:00.000Z",
                      savedAt: Date.now()
                    };
                    if (typeof getReq.onsuccess === "function") (getReq.onsuccess as () => void)();
                  });
                  return getReq;
                }
              })
            })
          };
          if (typeof req.onsuccess === "function") (req.onsuccess as () => void)();
        });
        return req;
      }
    };

    const t0 = Date.now();
    const first = await getCachedSession("dev-1", "sess-1");
    assert.equal(first, null);
    assert.ok(Date.now() - t0 < 500, "hanging IDB open should resolve quickly via timeout");

    const blocked = await getCachedDevice("dev-1");
    assert.equal(blocked, null);

    // Attempt #3 opens cleanly: hanging store.get times out without hanging caller
    const hungRead = await getCachedSession("dev-hang", "sess-hang");
    assert.equal(hungRead, null);

    // And a healthy read on the recovered DB succeeds
    const recovered = await getCachedSession("dev-ok", "sess-ok");
    assert.equal(recovered?.messages[0]?.content, "recovered");

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(closedLate, true);
  } finally {
    __resetSessionCacheForTests();
    if (prevIdb === undefined) delete g.indexedDB;
    else g.indexedDB = prevIdb;
  }
});
