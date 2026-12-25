import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { TranscriptItem } from "@agy-link/protocol";
import { BrainWatcher } from "../brain-watcher.js";
import { compactInitialTranscriptWireItems } from "../daemon-runtime.js";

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
