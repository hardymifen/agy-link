import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { TranscriptItem } from "@agy-link/protocol";
import {
  BrainWatcher,
  aggregateTranscriptLines,
  parseTranscriptLine
} from "../brain-watcher.js";
import { CodexTranscriptStore } from "../codex-bridge.js";
import {
  DaemonRuntime,
  buildCodexAwareTranscriptWindow,
  compactInitialTranscriptWireItems,
  mergeCodexItemsIntoHistoryPage
} from "../daemon-runtime.js";

function makeToolCall(idx: number, name = "run_command") {
  return {
    id: `tc-${idx}`,
    name,
    status: "completed" as const,
    input: { CommandLine: `echo ${idx} ${"x".repeat(800)}`, ExtraBlob: "e".repeat(1500) },
    output: "o".repeat(2000)
  };
}

test("compactInitialTranscriptWireItems removes duplicate steps, strips diff hunks, and caps massive toolCall arrays while preserving UI calls", () => {
  const historicalCalls = [
    { id: "ui-ask", name: "ask_question", status: "completed" as const, input: { questions: [{ question: "Q?" }] }, output: "ok" },
    { id: "ui-sub", name: "invoke_subagent", status: "completed" as const, input: { Role: "Researcher" }, output: "done" },
    ...Array.from({ length: 120 }, (_, i) => makeToolCall(i))
  ];
  const latestCalls = [
    { id: "ui-steps", name: "update_steps", status: "completed" as const, input: { steps: [{ title: "s1", status: "done" }] }, output: "ok" },
    ...Array.from({ length: 150 }, (_, i) => makeToolCall(i + 200))
  ];
  const items: TranscriptItem[] = [
    {
      id: "u1",
      role: "user",
      content: "older question"
    },
    {
      id: "a1",
      role: "assistant",
      content: "older full answer",
      thinking: "t".repeat(3000),
      toolCalls: historicalCalls,
      steps: [{ kind: "thought", text: "dup" }],
      fileChanges: [
        {
          path: "src/app.ts",
          name: "app.ts",
          relativeDir: "src",
          added: 12,
          removed: 4,
          hunks: [
            {
              oldStart: 1,
              newStart: 1,
              lines: [{ type: "add", text: "x".repeat(5000) }]
            }
          ]
        }
      ]
    },
    {
      id: "u2",
      role: "user",
      content: "latest question"
    },
    {
      id: "a2",
      role: "assistant",
      content: "latest full answer",
      thinking: "L".repeat(8000),
      toolCalls: latestCalls,
      steps: [{ kind: "tool", toolName: "run_command", status: "completed", input: { cmd: "dup" } }],
      fileChanges: [
        {
          path: "src/index.ts",
          name: "index.ts",
          relativeDir: "src",
          added: 5,
          removed: 1,
          hunks: [
            {
              oldStart: 1,
              newStart: 1,
              lines: [{ type: "add", text: "y".repeat(5000) }]
            }
          ]
        }
      ]
    }
  ];

  const compacted = compactInitialTranscriptWireItems(items, { fastInitial: true });
  const hist = compacted[1];
  const latest = compacted[3];

  // Full message prose stays intact
  assert.equal(hist.content, "older full answer");
  assert.equal(latest.content, "latest full answer");

  // Duplicate steps removed
  assert.equal(hist.steps, undefined);
  assert.equal(latest.steps, undefined);

  // fileChanges metadata preserved, hunks emptied as an array (safe for ReviewTabView)
  assert.equal(hist.fileChanges?.[0]?.path, "src/app.ts");
  assert.equal(hist.fileChanges?.[0]?.added, 12);
  assert.deepEqual(hist.fileChanges?.[0]?.hunks, []);
  assert.deepEqual(latest.fileChanges?.[0]?.hunks, []);

  // Historical: 2 preserved UI calls + last 12 normal calls = 14
  assert.equal(hist.toolCalls?.length, 14);
  assert.equal(hist.toolCalls?.[0]?.name, "ask_question");
  assert.equal(hist.toolCalls?.[1]?.name, "invoke_subagent");
  assert.equal(hist.toolCalls?.[hist.toolCalls.length - 1]?.id, "tc-119");

  // Latest: 1 preserved UI call + last 24 normal calls = 25
  assert.equal(latest.toolCalls?.length, 25);
  assert.equal(latest.toolCalls?.[0]?.name, "update_steps");
  assert.equal(latest.toolCalls?.[latest.toolCalls.length - 1]?.id, "tc-349");

  // Thinking capped
  assert.ok((hist.thinking?.length ?? 0) <= 402);
  assert.ok((latest.thinking?.length ?? 0) <= 3002);

  // Full-size (non-fastInitial) keeps steps and hunks untouched
  const full = compactInitialTranscriptWireItems(items, { fastInitial: false });
  assert.equal(full[1].steps?.length, 1);
  assert.equal(full[1].fileChanges?.[0]?.hunks.length, 1);

  // Oversized Codex shell command names are flattened and capped on fastInitial
  const codexLike: TranscriptItem[] = [
    {
      id: "codex-a-1",
      role: "assistant",
      content: "done",
      toolCalls: [
        {
          id: "item_1",
          name: `/bin/zsh -lc "cat <<'JS'\n${"a".repeat(8000)}\nJS"`,
          status: "completed",
          input: "cmd",
          output: "ok"
        }
      ]
    }
  ];
  const codexCompacted = compactInitialTranscriptWireItems(codexLike, { fastInitial: true });
  assert.ok((codexCompacted[0].toolCalls?.[0]?.name.length ?? 999) <= 141);
  assert.ok(!codexCompacted[0].toolCalls?.[0]?.name.includes("\n"));
});

test("BrainWatcher falls back to sibling antigravity-cli brain directory for CLI sessions", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-link-cli-brain-"));
  try {
    const mainBrain = path.join(tmp, "antigravity", "brain");
    const cliBrain = path.join(tmp, "antigravity-cli", "brain");
    const convId = "11111111-2222-3333-4444-555555555555";
    fs.mkdirSync(mainBrain, { recursive: true });
    const logsDir = path.join(cliBrain, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "CLI hello" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "CLI world" })
      ].join("\n") + "\n",
      "utf8"
    );

    const bw = new BrainWatcher(mainBrain);
    const snap = bw.readTranscript(convId, 6);
    assert.equal(snap.items.length, 2);
    assert.equal(snap.items[0].content, "CLI hello");
    assert.equal(snap.items[1].content, "CLI world");
    assert.ok(bw.getTranscriptPath(convId).includes(path.join("antigravity-cli", "brain", convId)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("compactInitialTranscriptWireItems omits even latest-turn inline images when includeLatestImages is false", () => {
  const items: TranscriptItem[] = [
    {
      id: "u-img",
      role: "user",
      content: "look at this",
      images: [
        {
          name: "shot.png",
          mimeType: "image/png",
          dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        }
      ]
    },
    { id: "a-img", role: "assistant", content: "seen" }
  ];
  const withLatest = compactInitialTranscriptWireItems(items, { fastInitial: true });
  assert.equal(withLatest[0].images?.length, 1);

  const historyPage = compactInitialTranscriptWireItems(items, {
    fastInitial: true,
    includeLatestImages: false
  });
  assert.equal(historyPage[0].images, undefined);
  assert.match(historyPage[0].content, /\[历史附图: shot\.png\]/);
});

test("buildCodexAwareTranscriptWindow and mergeCodexItemsIntoHistoryPage preserve all Codex history", () => {
  const mkCodex = (count: number): TranscriptItem[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `codex-${i}`,
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `msg ${i}`,
      createdAt: new Date(Date.UTC(2026, 11, 25, 0, i, 0)).toISOString()
    }));

  // Case A: pure Codex session with 30 items and maxTurns=6 keeps last 12 and exposes pagination
  const pureCodex = mkCodex(30);
  const pureWin = buildCodexAwareTranscriptWindow({
    ownSnap: { items: [], lineCount: 0, hasMoreHistory: false, oldestLineIdx: 0 },
    codexItemsAll: pureCodex,
    maxTurns: 6
  });
  assert.equal(pureWin.items.length, 12);
  assert.equal(pureWin.items[0].id, "codex-18");
  assert.equal(pureWin.hasMoreHistory, true);
  assert.equal(pureWin.oldestLineIdx, 18);

  // Case B: mixed session where Brain has no more history keeps all older Codex items
  const mixedFullWin = buildCodexAwareTranscriptWindow({
    ownSnap: {
      items: [{ id: "b-0", role: "user", content: "hi", createdAt: new Date(Date.UTC(2026, 11, 25, 0, 5, 0)).toISOString() }],
      lineCount: 2,
      hasMoreHistory: false,
      oldestLineIdx: 0
    },
    codexItemsAll: pureCodex.slice(0, 18),
    maxTurns: 6
  });
  assert.equal(mixedFullWin.items.length, 19);
  assert.equal(mixedFullWin.hasMoreHistory, false);

  // Case C: mixed session with Brain history merges matching Codex turns into older pages
  const pageWithMore = mergeCodexItemsIntoHistoryPage({
    pageItems: [
      { id: "b-1", role: "user", content: "p1", createdAt: new Date(Date.UTC(2026, 11, 25, 0, 6, 0)).toISOString() },
      { id: "b-2", role: "assistant", content: "p2", createdAt: new Date(Date.UTC(2026, 11, 25, 0, 10, 0)).toISOString() }
    ],
    hasMoreHistory: true,
    codexItemsAll: pureCodex
  });
  assert.deepEqual(
    pageWithMore.filter((m) => m.id.startsWith("codex-")).map((m) => m.id),
    ["codex-6", "codex-7", "codex-8", "codex-9", "codex-10"]
  );

  const finalPage = mergeCodexItemsIntoHistoryPage({
    pageItems: [
      { id: "b-0", role: "user", content: "p0", createdAt: new Date(Date.UTC(2026, 11, 25, 0, 5, 0)).toISOString() }
    ],
    hasMoreHistory: false,
    codexItemsAll: pureCodex
  });
  assert.deepEqual(
    finalPage.filter((m) => m.id.startsWith("codex-")).map((m) => m.id),
    ["codex-0", "codex-1", "codex-2", "codex-3", "codex-4", "codex-5"]
  );

  // Case D: mixed session where Brain's initial window spans older timestamps than codex.slice(-12)
  // keeps all Codex items >= oldestBrainMs so no in-window Codex turns are silently dropped.
  const mixedSpanWin = buildCodexAwareTranscriptWindow({
    ownSnap: {
      items: [
        { id: "b-early", role: "user", content: "early", createdAt: new Date(Date.UTC(2026, 11, 25, 0, 10, 0)).toISOString() },
        { id: "b-late", role: "assistant", content: "late", createdAt: new Date(Date.UTC(2026, 11, 25, 0, 29, 0)).toISOString() }
      ],
      lineCount: 40,
      hasMoreHistory: true,
      oldestLineIdx: 20
    },
    codexItemsAll: pureCodex,
    maxTurns: 6
  });
  const spanCodexIds = mixedSpanWin.items.filter((m) => m.id.startsWith("codex-")).map((m) => m.id);
  assert.equal(spanCodexIds.length, 20);
  assert.equal(spanCodexIds[0], "codex-10");
  assert.equal(spanCodexIds[spanCodexIds.length - 1], "codex-29");
});

test("parseTranscriptLine and aggregateTranscriptLines surface unrecovered ERROR_MESSAGEs, collapse retries, and suppress recovered ones", () => {
  const errLine1 = JSON.stringify({
    step_index: 2406,
    source: "SYSTEM",
    type: "ERROR_MESSAGE",
    status: "DONE",
    error: 'API error (attempt 1): failed to get load code assist response: Post "https://oauth2.googleapis.com/token": context deadline exceeded',
    created_at: "2026-12-26T03:57:58Z"
  });
  const errLine8 = JSON.stringify({
    step_index: 2413,
    source: "SYSTEM",
    type: "ERROR_MESSAGE",
    status: "DONE",
    error: 'API error (attempt 8): failed to get load code assist response: Post "https://oauth2.googleapis.com/token": context deadline exceeded',
    created_at: "2026-12-26T04:06:18Z"
  });

  // 1) Direct parse reads `obj.error` even when `obj.content` is absent
  const parsedErr = parseTranscriptLine(errLine1, 1, { convId: "92fb32bc-dae7-449a-b742-b31f9c6bdccb" });
  assert.ok(parsedErr);
  assert.equal(parsedErr.role, "system");
  assert.equal(parsedErr.id, "b-92fb32bc-brain-err-2406-1");
  assert.match(parsedErr.content, /^模型回复中断：API error \(attempt 1\)/);

  // 2) Unrecovered consecutive retries collapse into ONE deterministic item anchored at the first error ID
  const unrecovered = aggregateTranscriptLines(
    [
      JSON.stringify({ step_index: 2405, type: "USER_INPUT", content: "请发布上线", created_at: "2026-12-26T03:57:48Z" }),
      errLine1,
      errLine8
    ],
    2405,
    { convId: "92fb32bc-dae7-449a-b742-b31f9c6bdccb" }
  );
  assert.equal(unrecovered.length, 2);
  assert.equal(unrecovered[0].role, "user");
  assert.equal(unrecovered[1].role, "system");
  assert.equal(unrecovered[1].id, "b-92fb32bc-brain-err-2406-2406");
  assert.match(unrecovered[1].content, /attempt 8/);
  assert.equal(unrecovered[1].createdAt, "2026-12-26T04:06:18Z");

  // 3) Recovered retries followed by a PLANNER_RESPONSE emit ZERO stale error bubbles
  const recovered = aggregateTranscriptLines(
    [
      JSON.stringify({ step_index: 10, type: "USER_INPUT", content: "检查" }),
      errLine1,
      errLine8,
      JSON.stringify({ step_index: 13, type: "PLANNER_RESPONSE", content: "检查已完成" })
    ],
    10
  );
  assert.equal(recovered.length, 2);
  assert.equal(recovered[0].role, "user");
  assert.equal(recovered[1].role, "assistant");
  assert.equal(recovered[1].content, "检查已完成");

  // 4) Mid-turn unrecovered error does NOT get consumed as a tool output and appears after partial assistant work
  const midTurn = aggregateTranscriptLines(
    [
      JSON.stringify({ step_index: 20, type: "USER_INPUT", content: "执行发布" }),
      JSON.stringify({
        step_index: 21,
        type: "PLANNER_RESPONSE",
        content: "正在检查状态",
        tool_calls: [{ id: "tc-1", name: "run_command", args: { CommandLine: "echo ok" } }]
      }),
      errLine8
    ],
    20
  );
  assert.equal(midTurn.length, 3);
  assert.equal(midTurn[1].role, "assistant");
  assert.equal(midTurn[1].toolCalls?.[0]?.output, undefined);
  assert.equal(midTurn[2].role, "system");
  assert.ok(midTurn[2].id.includes("brain-err-"));

  // 5) Failed turn followed later by user typing "继续" keeps the failure notice between the two user turns
  const continued = aggregateTranscriptLines(
    [
      JSON.stringify({ step_index: 2405, type: "USER_INPUT", content: "请发布上线" }),
      errLine1,
      errLine8,
      JSON.stringify({ step_index: 2415, type: "USER_INPUT", content: "继续" }),
      JSON.stringify({ step_index: 2417, type: "PLANNER_RESPONSE", content: "已继续发布" })
    ],
    2405
  );
  assert.deepEqual(
    continued.map((m) => m.role),
    ["user", "system", "user", "assistant"]
  );
});

test("BrainWatcher resolves sibling antigravity-cli brain dir for artifacts and overview", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cli-art-"));
  try {
    const mainBrain = path.join(tmp, "antigravity", "brain");
    const cliBrain = path.join(tmp, "antigravity-cli", "brain");
    const convId = "33333333-4444-5555-8666-777777777777";
    const convRoot = path.join(cliBrain, convId);
    const logsDir = path.join(convRoot, ".system_generated", "logs");
    fs.mkdirSync(mainBrain, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hi cli" }) + "\n",
      "utf8"
    );
    fs.writeFileSync(path.join(convRoot, "plan.md"), "# CLI Plan\n", "utf8");

    const bw = new BrainWatcher(mainBrain);
    const arts = bw.listArtifacts(convId);
    assert.equal(arts.length, 1);
    assert.equal(arts[0].name, "plan.md");
    const content = bw.readArtifact(convId, "plan.md");
    assert.match(content.content, /CLI Plan/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CodexTranscriptStore caches reads by stat signature and invalidates on append/delete", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-cache-"));
  try {
    const store = new CodexTranscriptStore(tmp);
    const sid = "codex-cache-session-1";
    assert.deepEqual(store.readItems(sid), []);

    store.appendItems(sid, [{ id: "u-1", role: "user", content: "first" }]);
    const first = store.readItems(sid);
    assert.equal(first.length, 1);
    assert.equal(first[0].content, "first");

    // Repeated read hits cache with identical content
    const cached = store.readItems(sid);
    assert.equal(cached.length, 1);
    assert.equal(cached[0].content, "first");

    // Append invalidates cache cleanly
    store.appendItems(sid, [{ id: "a-1", role: "assistant", content: "second" }]);
    const afterAppend = store.readItems(sid);
    assert.equal(afterAppend.length, 2);
    assert.equal(afterAppend[1].content, "second");

    // Delete invalidates cache cleanly
    store.deleteSession(sid);
    assert.deepEqual(store.readItems(sid), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DaemonRuntime default pong deadline strictly exceeds relay heartbeat interval", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hb-defaults-"));
  try {
    const runtime = new DaemonRuntime(tmp) as unknown as {
      relayHeartbeatIntervalMs: number;
      relaySilenceDeadlineMs: number;
    };
    const pongDeadlineMs = runtime.relaySilenceDeadlineMs - runtime.relayHeartbeatIntervalMs;
    assert.ok(
      pongDeadlineMs > runtime.relayHeartbeatIntervalMs,
      `expected pongDeadlineMs (${pongDeadlineMs}) > relayHeartbeatIntervalMs (${runtime.relayHeartbeatIntervalMs})`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
