import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  WorkspaceService,
  isSensitivePath,
  normalizeLocalFilePath
} from "../workspace.js";
import {
  BrainWatcher,
  aggregateTranscriptLines,
  cleanUserInput,
  extractTurnFileChanges,
  parseAnnotationText,
  parseTranscriptLine,
  splitCompleteTranscriptBatch
} from "../brain-watcher.js";
import { SessionMetaStore } from "../config.js";
import { scanInstalledSkills } from "../skills-scanner.js";
import {
  UsageCollector,
  normalizeUsageModel,
  parseAgyUsageJson,
  parseAgyUsageText
} from "../usage-collector.js";
import {
  CODEX_MODEL_ID,
  FALLBACK_BASE_MODELS,
  isCodexModel,
  parseModelAndThought,
  resolveFullModelId
} from "../model-utils.js";
import {
  DaemonRuntime,
  buildUniversalChannelPrompt,
  extractUnansweredAskQuestions,
  formatRelayContextBlock,
  mergeLiveTurnSnapshot
} from "../daemon-runtime.js";
import { DesktopBridgeClient } from "../desktop-bridge-client.js";
import { startDesktopSidecarServer } from "../desktop-sidecar.js";
import { AcpBridge } from "../acp-bridge.js";
import { NotifierService } from "../notifier.js";
import {
  SecureSession,
  computePairProof,
  deriveSessionKey,
  generateEphemeralKeyPair,
  openHandshake,
  randomToken,
  sealHandshake,
  type EncryptedEnvelope,
  generateIdentityKeyPair
} from "@agy-link/protocol";

/**
 * Performs the phone side of the session handshake against a runtime that is not connected
 * to a relay, by feeding frames straight into `handleWsMessage` and capturing its replies.
 */
async function openTestSession(
  priv: unknown,
  deviceId: string,
  clientId: string,
  clientKp: { publicJwk: JsonWebKey; privateJwk: JsonWebKey },
  /** Capabilities the phone announces; `undefined` stands for a build that sends none. */
  caps?: string[]
) {
  const rt = priv as {
    identity: { identityKeyPair: { publicJwk: JsonWebKey } };
    handleWsMessage: (text: string) => Promise<void>;
    sendRoutedEnvelope: (clientId: string, envelope: EncryptedEnvelope) => boolean;
  };
  const staticKey = await deriveSessionKey(
    clientKp.privateJwk,
    rt.identity.identityKeyPair.publicJwk
  );
  const outbox: EncryptedEnvelope[] = [];
  rt.sendRoutedEnvelope = (_cid, envelope) => {
    outbox.push(envelope);
    return true;
  };
  const wrap = (envelope: EncryptedEnvelope) =>
    JSON.stringify({
      kind: "routed",
      fromRole: "client",
      fromId: clientId,
      toRole: "daemon",
      toId: deviceId,
      envelope
    });
  const sid = randomToken(16);
  const eph = await generateEphemeralKeyPair();
  await rt.handleWsMessage(
    wrap(
      await sealHandshake(
        staticKey,
        { t: "hello", sid, eph: eph.publicJwk, ...(caps ? { caps } : {}) },
        deviceId,
        clientId,
        "c2d"
      )
    )
  );
  const ackEnv = outbox.find((e) => e.k === "hs");
  if (!ackEnv) throw new Error("daemon did not answer the handshake");
  const ack = await openHandshake(staticKey, ackEnv, deviceId, clientId, "d2c");
  if (ack.t !== "ack" || ack.sid !== sid) throw new Error("unexpected handshake reply");
  const session = await SecureSession.establish({
    role: "client",
    sid,
    deviceId,
    clientId,
    myEphemeralPrivate: eph.privateKey,
    peerEphemeralPublic: ack.eph,
    peerCaps: ack.caps
  });
  return {
    session,
    ack,
    outbox,
    staticKey,
    frame: async (payload: unknown) => wrap(await session.seal(payload))
  };
}

test("WorkspaceService blocks path traversal and sensitive credential files", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ws-test-"));
  try {
    const root = path.join(tmp, "proj");
    const outside = path.join(tmp, "secret.txt");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(outside, "top-secret", "utf8");
    fs.writeFileSync(path.join(root, "app.ts"), "export const x = 1;", "utf8");
    fs.writeFileSync(path.join(root, ".env"), "TOKEN=123", "utf8");
    fs.writeFileSync(path.join(root, "private.pem"), "KEY", "utf8");

    const ws = new WorkspaceService(() => [root]);
    const tree = ws.listTree(root);
    assert.deepEqual(
      tree.map((e) => e.name),
      ["app.ts"]
    );

    assert.equal(ws.readFile(path.join(root, "app.ts")).content, "export const x = 1;");
    assert.throws(() => ws.readFile(path.join(root, ".env")));
    assert.throws(() => ws.readFile(path.join(root, "private.pem")));
    assert.throws(() => ws.readFile(outside));
    assert.equal(isSensitivePath("/Users/test/.ssh/id_rsa"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher parses transcript lines and lists artifacts safely", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-brain-test-"));
  try {
    const convUuid = "11111111-2222-4333-8444-555555555555";
    const convDir = path.join(tmp, convUuid);
    const logsDir = path.join(convDir, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    // Non-UUID folder like tempmediaStorage must be ignored
    fs.mkdirSync(path.join(tmp, "tempmediaStorage"), { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-10T10:00:00Z",
          content: "帮我检查一下登录流程"
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-10T10:00:05Z",
          model: "gemini-4-neon-high",
          input_tokens: 1000,
          output_tokens: 120,
          thinking: "先查看 auth.ts",
          tool_calls: [{ id: "t1", name: "read_file", arguments: { path: "auth.ts" } }],
          content: "已定位问题。"
        })
      ].join("\n") + "\n",
      "utf8"
    );
    fs.writeFileSync(path.join(convDir, "report.md"), "# 排查报告\nOK", "utf8");

    const watcher = new BrainWatcher(tmp);
    const convs = watcher.listConversations();
    assert.equal(convs.length, 1);
    assert.equal(convs[0].sessionId, convUuid);
    assert.equal(convs[0].title, "帮我检查一下登录流程");
    assert.equal(convs[0].totalTokens, 1120);
    assert.equal(convs[0].artifactCount, 1);

    const parsed = parseTranscriptLine(
      JSON.stringify({ step_index: 2, type: "GENERIC", content: "Created At: 2026-12-10\nTool output" }),
      2
    );
    assert.equal(parsed?.role, "system");
    assert.equal(parsed?.content, "Tool output");

    const art = watcher.readArtifact(convUuid, "report.md");
    assert.equal(art.kind, "markdown");
    assert.ok(art.content.includes("排查报告"));
    assert.throws(() => watcher.readArtifact(convUuid, "../outside.txt"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cleanUserInput and aggregateTranscriptLines strip XML wrappers and collapse turns", () => {
  const cleaned = cleanUserInput(
    "<USER_REQUEST>\n给pwa 设计一个图标\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>"
  );
  assert.equal(cleaned, "给pwa 设计一个图标");
  assert.equal(cleanUserInput("<SYSTEM_MESSAGE>internal</SYSTEM_MESSAGE>"), "");
  assert.equal(
    cleanUserInput("设计方案 /grill-me\n\n<AGY_LINK_CHANNEL>\nhidden hint\n</AGY_LINK_CHANNEL>"),
    "设计方案 /grill-me"
  );
  assert.equal(
    cleanUserInput(
      "<USER_REQUEST>\nA1: 选项A\n\n<AGY_LINK_CHANNEL>\nignore me\n</AGY_LINK_CHANNEL>\n</USER_REQUEST>"
    ),
    "A1: 选项A"
  );

  const items = aggregateTranscriptLines([
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n检查状态\n</USER_REQUEST>" }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      thinking: "Step 1 thought",
      tool_calls: [{ id: "c1", name: "run_command", arguments: { cmd: "ls" } }]
    }),
    JSON.stringify({ step_index: 2, type: "GENERIC", content: "Created At: x\nCompleted At: y\nfile1.ts" }),
    JSON.stringify({
      step_index: 3,
      type: "PLANNER_RESPONSE",
      thinking: "Step 2 thought",
      content: "<thought>inline thought</thought>已完成检查。"
    })
  ]);

  assert.equal(items.length, 2);
  assert.equal(items[0].role, "user");
  assert.equal(items[0].content, "检查状态");
  assert.equal(items[1].role, "assistant");
  assert.equal(items[1].content, "已完成检查。");
  assert.ok(items[1].thinking?.includes("Step 1 thought"));
  assert.ok(items[1].thinking?.includes("Step 2 thought"));
  assert.ok(items[1].thinking?.includes("inline thought"));
  assert.equal(items[1].toolCalls?.length, 1);
  assert.equal(items[1].toolCalls?.[0].output, "file1.ts");
});

test("BrainWatcher.syncOffset prevents duplicate emission after local ACP writes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sync-test-"));
  try {
    const convId = "22222222-3333-4444-8555-666666666666";
    const logsDir = path.join(tmp, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tPath = path.join(logsDir, "transcript.jsonl");
    fs.writeFileSync(
      tPath,
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hi" }) + "\n",
      "utf8"
    );

    const emitted: unknown[] = [];
    const watcher = new BrainWatcher(tmp);
    const { initial } = watcher.watch(convId, (items) => emitted.push(...items));
    assert.equal(initial.length, 1);

    fs.appendFileSync(
      tPath,
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "hello" }) + "\n",
      "utf8"
    );
    watcher.syncOffset(convId);
    assert.equal(emitted.length, 0);
    watcher.unwatchAll();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("SessionMetaStore persists star, pin, archive and turn stats", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-meta-test-"));
  try {
    const store1 = new SessionMetaStore(tmp);
    store1.update("s1", { starred: true, pinned: true, customTitle: "生产排查" });
    store1.recordTurnStats("s1", { tokens: 500, durationMs: 1200, model: "gemini-4-neon" });

    const store2 = new SessionMetaStore(tmp);
    const meta = store2.get("s1");
    assert.equal(meta.starred, true);
    assert.equal(meta.pinned, true);
    assert.equal(meta.customTitle, "生产排查");
    assert.equal(meta.totalTokens, 500);
    assert.equal(meta.turnCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("normalizeLocalFilePath handles file URIs, Chinese encoding, Windows drive URIs, and line ranges", () => {
  const unix = normalizeLocalFilePath("file:///Users/demo/Desktop/%E9%97%AE%E9%A2%98/notes.md#L10-L20");
  assert.equal(unix.filePath, "/Users/demo/Desktop/问题/notes.md");
  assert.equal(unix.lineRange, "L10-L20");

  const win = normalizeLocalFilePath("file:///C:/Users/demo/docs/plan.md#L5");
  assert.equal(win.filePath, "C:/Users/demo/docs/plan.md");
  assert.equal(win.lineRange, "L5");
});

test("WorkspaceService.previewFile renders markdown, code, images and blocks sensitive paths", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-preview-test-"));
  try {
    const root = path.join(tmp, "proj");
    const chineseDir = path.join(root, "中文目录");
    const agyLinkDir = path.join(tmp, ".agy-link");
    const keychainDir = path.join(tmp, "Library", "Keychains");
    fs.mkdirSync(chineseDir, { recursive: true });
    fs.mkdirSync(agyLinkDir, { recursive: true });
    fs.mkdirSync(keychainDir, { recursive: true });

    const mdPath = path.join(chineseDir, "笔记.md");
    fs.writeFileSync(mdPath, "# 标题\n第2行\n第3行", "utf8");
    const tsPath = path.join(root, "server.ts");
    fs.writeFileSync(tsPath, "const a = 1;\nconst b = 2;\n", "utf8");
    const pngPath = path.join(root, "shot.png");
    fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    fs.writeFileSync(path.join(agyLinkDir, "device.json"), '{"secret":1}', "utf8");
    fs.writeFileSync(path.join(root, "daemon.lock.json"), '{"token":"x"}', "utf8");
    fs.writeFileSync(path.join(root, ".env"), "SECRET=1", "utf8");
    fs.writeFileSync(path.join(keychainDir, "login.keychain-db"), "data", "utf8");

    const outside = path.join(os.tmpdir(), `outside-${Date.now()}.txt`);
    fs.writeFileSync(outside, "nope", "utf8");

    const ws = new WorkspaceService(() => [root]);

    const encodedUri = `file://${encodeURI(mdPath)}#L2-L3`;
    const mdRes = ws.previewFile(encodedUri);
    assert.equal(mdRes.kind, "markdown");
    assert.equal(mdRes.name, "笔记.md");
    assert.equal(mdRes.lineRange, "L2-L3");
    assert.equal(mdRes.isBase64, false);
    assert.ok(mdRes.content.includes("# 标题"));

    const tsRes = ws.previewFile(tsPath);
    assert.equal(tsRes.kind, "code");
    assert.equal(tsRes.language, "typescript");

    const imgRes = ws.previewFile(pngPath);
    assert.equal(imgRes.kind, "image");
    assert.equal(imgRes.mimeType, "image/png");
    assert.equal(imgRes.isBase64, true);

    assert.throws(() =>
      ws.previewFile(path.join(agyLinkDir, "device.json"), { extraAllowedRoots: [tmp] })
    );
    assert.throws(() => ws.previewFile(path.join(root, "daemon.lock.json")));
    assert.throws(() => ws.previewFile(path.join(root, ".env")));
    assert.throws(() =>
      ws.previewFile(path.join(keychainDir, "login.keychain-db"), { extraAllowedRoots: [tmp] })
    );
    assert.throws(() => ws.previewFile(outside));
    assert.equal(isSensitivePath("/Users/test/.ssh/id_rsa"), true);
    assert.equal(isSensitivePath("/Users/test/.agy-link/device.json"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractTurnFileChanges and aggregateTranscriptLines extract per-turn diffs and promptPreview", () => {
  const items = aggregateTranscriptLines([
    JSON.stringify({
      step_index: 10,
      type: "USER_INPUT",
      content: "<USER_REQUEST>\n1、修复\n2、我需要PWA和电脑端同步\n</USER_REQUEST>"
    }),
    JSON.stringify({
      step_index: 11,
      type: "PLANNER_RESPONSE",
      tool_calls: [
        {
          id: "e1",
          name: "edit_file",
          args: {
            Path: '"/Users/demo/Projects/agy-link/apps/pwa/public/sw.js"',
            Target: '"const CACHE_NAME = \\"v4\\";"',
            Replacement: '"const CACHE_NAME = \\"v5\\";"'
          }
        },
        {
          id: "e2",
          name: "edit_file",
          args: {
            Path: '"/tmp/synthetic-nonexistent/apps/daemon/src/test/daemon.test.ts"',
            Edits: JSON.stringify([
              { Target: "const a = 1;", Replacement: "const a = 2;\nconst b = 3;" }
            ])
          }
        },
        {
          id: "w1",
          name: "write_file",
          args: {
            Path: '"/Users/demo/Projects/agy-link/docs/plan.md"',
            Content: '"# Plan\\nLine 2"',
            Overwrite: false
          }
        }
      ],
      content: "已完成修改。"
    }),
    JSON.stringify({
      step_index: 12,
      type: "GENERIC",
      content: "Made 1 replacement in /Users/demo/Projects/agy-link/apps/pwa/public/sw.js starting at line 1 (+1/-1 lines)."
    }),
    JSON.stringify({
      step_index: 13,
      type: "GENERIC",
      content: "Applied 1 edit in daemon.test.ts starting at line 134 (+2/-1 lines)."
    }),
    JSON.stringify({
      step_index: 14,
      type: "GENERIC",
      content: "Created file."
    })
  ]);

  assert.equal(items.length, 2);
  const assistant = items[1];
  assert.equal(assistant.promptPreview, "1、修复");
  assert.equal(assistant.fileChanges?.length, 3);

  const swChange = assistant.fileChanges?.[0];
  assert.equal(swChange?.name, "sw.js");
  assert.equal(swChange?.added, 1);
  assert.equal(swChange?.removed, 1);
  assert.equal(swChange?.hunks[0]?.oldStart, 1);

  const testChange = assistant.fileChanges?.[1];
  assert.equal(testChange?.added, 2);
  assert.equal(testChange?.removed, 1);
  assert.equal(testChange?.hunks[0]?.newStart, 134);

  const docChange = assistant.fileChanges?.[2];
  assert.equal(docChange?.isNew, true);
  assert.equal(docChange?.added, 2);

  const direct = extractTurnFileChanges(assistant.toolCalls ?? []);
  assert.equal(direct.length, 3);
});

test("extractTurnFileChanges anchors multi-edits to real disk line numbers and skips failed calls", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-anchor-test-"));
  try {
    const filePath = path.join(tmp, "sample.ts");
    const fileLines = Array.from({ length: 120 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
    fileLines[9] = "export const alpha = 'updated';";
    fileLines[79] = "export const omega = 'updated_2';";
    fs.writeFileSync(filePath, fileLines.join("\n"), "utf8");

    const items = aggregateTranscriptLines([
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "锚定行号测试" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        thinking: "先看第一处",
        tool_calls: [
          {
            id: "ok1",
            name: "edit_file",
            args: {
              Path: filePath,
              Edits: JSON.stringify([
                { Target: "export const line_10 = 10;", Replacement: "export const alpha = 'updated';" },
                { Target: "export const line_80 = 80;", Replacement: "export const omega = 'updated_2';" }
              ])
            }
          },
          {
            id: "bad1",
            name: "edit_file",
            args: {
              Path: path.join(tmp, "fail.ts"),
              Target: "x",
              Replacement: "y"
            }
          }
        ]
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", content: "Applied 2 edits starting at line 10" }),
      JSON.stringify({ step_index: 3, type: "GENERIC", content: "Encountered error in tool execution: Target not found" }),
      JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", thinking: "核对完毕", content: "完成。" })
    ]);

    assert.equal(items.length, 2);
    const assistant = items[1];
    assert.equal(assistant.fileChanges?.length, 1);
    const sampleChange = assistant.fileChanges?.[0];
    assert.equal(sampleChange?.hunks.length, 2);
    assert.equal(sampleChange?.hunks[0]?.newStart, 10);
    assert.equal(sampleChange?.hunks[1]?.newStart, 80);

    // Check interleaved chronological steps
    assert.equal(assistant.steps?.length, 4);
    assert.equal(assistant.steps?.[0]?.kind, "thought");
    assert.equal(assistant.steps?.[1]?.kind, "tool");
    assert.equal(assistant.steps?.[2]?.kind, "tool");
    assert.equal(assistant.steps?.[2]?.status, "failed");
    assert.equal(assistant.steps?.[3]?.kind, "thought");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("splitCompleteTranscriptBatch holds back pending tool_calls so cross-batch failures are never emitted as succeeded edits", async () => {
  const plannerLine = JSON.stringify({
    step_index: 1,
    type: "PLANNER_RESPONSE",
    tool_calls: [
      {
        id: "bad-edit",
        name: "edit_file",
        args: { Path: "/tmp/does-not-exist.ts", Target: "a", Replacement: "b" }
      }
    ]
  });
  const errorLine = JSON.stringify({
    step_index: 2,
    type: "GENERIC",
    content: "Encountered error in tool execution: Target not found"
  });

  const now = Date.now();
  const held = splitCompleteTranscriptBatch([plannerLine], now - 50, now);
  assert.equal(held.readyLines.length, 0);
  assert.equal(held.holdBackCount, 1);

  const ready = splitCompleteTranscriptBatch([plannerLine, errorLine], now - 50, now);
  assert.equal(ready.readyLines.length, 2);
  assert.equal(ready.holdBackCount, 0);

  const expired = splitCompleteTranscriptBatch([plannerLine], now - 5000, now);
  assert.equal(expired.readyLines.length, 1);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-batch-test-"));
  try {
    const convId = "33333333-4444-4555-8666-777777777777";
    const logsDir = path.join(tmp, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tPath = path.join(logsDir, "transcript.jsonl");
    fs.writeFileSync(
      tPath,
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "测试" }) + "\n",
      "utf8"
    );

    const batches: Array<{
      items: Array<{
        id: string;
        role: string;
        fileChanges?: unknown[];
        toolCalls?: Array<{ status: string }>;
      }>;
      upsert?: boolean;
    }> = [];
    const watcher = new BrainWatcher(tmp);
    watcher.watch(convId, (items, meta) => {
      batches.push({
        items: items as (typeof batches)[number]["items"],
        upsert: meta?.upsert
      });
    });

    fs.appendFileSync(tPath, plannerLine + "\n", "utf8");
    await new Promise((r) => setTimeout(r, 220));
    assert.ok(batches.length >= 1, "expected immediate Turn-Window emit");
    const firstMsg = batches[0].items[0];
    assert.equal(firstMsg.toolCalls?.[0]?.status, "running");
    assert.equal(firstMsg.fileChanges, undefined);

    fs.appendFileSync(tPath, errorLine + "\n", "utf8");
    await new Promise((r) => setTimeout(r, 320));
    watcher.unwatchAll();

    const lastBatch = batches[batches.length - 1];
    assert.equal(lastBatch.upsert, true);
    const updatedMsg = lastBatch.items[0];
    assert.equal(updatedMsg.id, firstMsg.id);
    assert.equal(updatedMsg.toolCalls?.[0]?.status, "failed");
    assert.equal(updatedMsg.fileChanges, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseAnnotationText and BrainWatcher.getConversationOverview parse side questions, subagents, tasks, and goals", () => {
  const annTxt = `
title:"Parent Session"
side_question_cascade_ids:"aaaaaaaa-1111-2222-3333-444444444444"
side_question_cascade_ids:"bbbbbbbb-1111-2222-3333-444444444444"
side_question_titles:{key:"aaaaaaaa-1111-2222-3333-444444444444" value:"分支问题 A"}
side_question_titles:{key:"bbbbbbbb-1111-2222-3333-444444444444" value:"分支问题 \\"B\\""}
`;
  const parsed = parseAnnotationText(annTxt, 123456);
  assert.equal(parsed.sideQuestions?.length, 2);
  assert.equal(parsed.sideQuestions?.[0]?.title, "分支问题 A");
  assert.equal(parsed.sideQuestions?.[1]?.title, '分支问题 "B"');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-overview-test-"));
  try {
    const brainRoot = path.join(tmp, "brain");
    const annRoot = path.join(tmp, "annotations");
    const convId = "99999999-1111-2222-3333-444444444444";
    const subId = "77777777-1111-2222-3333-444444444444";

    fs.mkdirSync(path.join(brainRoot, convId, ".system_generated", "subagents"), {
      recursive: true
    });
    fs.mkdirSync(path.join(brainRoot, convId, ".system_generated", "tasks"), {
      recursive: true
    });
    fs.mkdirSync(path.join(brainRoot, convId, ".system_generated", "logs"), {
      recursive: true
    });
    fs.mkdirSync(annRoot, { recursive: true });

    fs.writeFileSync(path.join(annRoot, `${convId}.pbtxt`), annTxt, "utf8");
    fs.writeFileSync(
      path.join(brainRoot, convId, ".system_generated", "subagents", `${subId}.json`),
      JSON.stringify({
        conversationId: subId,
        subagentDescriptor: { typeName: "browser", role: "PWA Browser Verifier" },
        state: "SUBAGENT_STATE_ALIVE",
        spawnStepIndex: 42
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(brainRoot, convId, ".system_generated", "tasks", "task-101.log"),
      "pnpm build\nDone in 2s\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(brainRoot, convId, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({
        step_index: 55,
        type: "USER_INPUT",
        created_at: "2026-12-11T04:00:00Z",
        content: "<USER_REQUEST>\n实现双向实时同步 /goal\n</USER_REQUEST>"
      }) + "\n",
      "utf8"
    );

    const watcher = new BrainWatcher(brainRoot, tmp);
    const ov = watcher.getConversationOverview(convId);
    assert.equal(ov.subagents.length, 1);
    assert.equal(ov.subagents[0]?.role, "PWA Browser Verifier");
    assert.equal(ov.sideQuestions.length, 2);
    assert.equal(ov.backgroundTasks.length, 1);
    assert.equal(ov.backgroundTasks[0]?.taskId, "task-101");
    assert.match(ov.backgroundTasks[0]?.preview ?? "", /pnpm build/);
    assert.equal(ov.goals.length, 1);
    assert.equal(ov.goals[0]?.text, "实现双向实时同步");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scanInstalledSkills includes Antigravity builtin slash commands and markdown workflows", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-skills-test-"));
  try {
    const wfDir = path.join(tmp, "antigravity", "global_workflows");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(
      path.join(wfDir, "custom-flow.md"),
      "---\ndescription: Custom workflow test\n---\nBody",
      "utf8"
    );
    const list = scanInstalledSkills(tmp);
    assert.equal(list[0]?.name, "grill-me");
    assert.equal(list[0]?.source, "builtin");
    assert.ok(list.some((c) => c.name === "plan" && c.source === "builtin"));
    assert.ok(list.some((c) => c.name === "goal" && c.source === "builtin"));
    assert.ok(
      list.some(
        (c) => c.name === "custom-flow" && c.description === "Custom workflow test"
      )
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseAgyUsageJson and parseAgyUsageText parse official quota groups and buckets", () => {
  const sampleJson =
    "\x1b[?25l⠋ Fetching usage...\r\n" +
    JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          description: "Within each group, models share a weekly limit and a 5-hour limit.",
          groups: [
            {
              name: "Gemini Models",
              description:
                "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  description: "Refresh soon",
                  window: "weekly",
                  remaining_fraction: 0.7269,
                  reset_time: "2026-12-13T01:59:08Z"
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.996,
                  reset_time: "2026-12-11T16:47:40Z"
                }
              ]
            },
            {
              name: "Claude and GPT models",
              description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
              buckets: [
                { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
                { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 }
              ]
            }
          ]
        }
      }
    });

  const parsed = parseAgyUsageJson(sampleJson);
  assert.equal(parsed.groups.length, 2);
  assert.equal(parsed.groups[0].name, "Gemini Models");
  assert.deepEqual(parsed.groups[0].models, [
    "Gemini 4 Neon",
    "Gemini 4 Carbon",
    "Gemini 4 Hydrogen"
  ]);
  assert.equal(parsed.groups[0].buckets[0].window, "weekly");
  assert.ok(Math.abs(parsed.groups[0].buckets[0].remainingFraction - 0.7269) < 1e-6);
  assert.equal(parsed.groups[0].buckets[0].resetTime, "2026-12-13T01:59:08Z");
  assert.equal(parsed.groups[1].models.length, 2);
  assert.ok(parsed.quotaNote?.includes("weekly limit"));

  const plain = [
    "Quota:",
    "Gemini Models          Weekly Limit Remaining     73%   2026-12-13 09:59 CST",
    "Gemini Models          Five Hour Limit Remaining  100%  2026-12-12 00:47 CST",
    "Claude and GPT models  Weekly Limit Remaining     100%  2026-12-15 11:54 CST"
  ].join("\n");
  const fallback = parseAgyUsageText(plain);
  assert.equal(fallback.groups.length, 2);
  assert.equal(fallback.groups[0].buckets[0].remainingFraction, 0.73);
  assert.equal(fallback.groups[0].buckets[1].window, "5h");
  assert.equal(normalizeUsageModel("gemini-4-hydrogen-tiered-xhigh").modelId, "gemini-4-hydrogen");
  assert.equal(normalizeUsageModel("gemini-4-hydrogen-tiered-xhigh").modelName, "Gemini Hydrogen");
  assert.equal(normalizeUsageModel("gemini-helium-high").modelId, "gemini-helium");
  assert.equal(normalizeUsageModel("gemini-helium-high").modelName, "Gemini Helium");
  assert.equal(normalizeUsageModel("gemini-flash-worker-agy").modelId, "gemini-flash-worker-agy");
  assert.equal(normalizeUsageModel(undefined).modelId, "antigravity-legacy");
});

test("UsageCollector aggregates Antigravity & Codex usage across windows and deduplicates Codex cumulative events", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-test-"));
  try {
    const brainRoot = path.join(tmp, "brain");
    const convToday = "11111111-2222-4333-8444-555555555555";
    const convWeek = "22222222-3333-4444-8555-666666666666";
    fs.mkdirSync(path.join(brainRoot, convToday, ".system_generated", "logs"), { recursive: true });
    fs.mkdirSync(path.join(brainRoot, convWeek, ".system_generated", "logs"), { recursive: true });

    const now = Date.now();
    const todayIso = new Date(now - 5 * 60 * 1000).toISOString();
    const twoDaysAgoIso = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const tenDaysAgoIso = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString();

    fs.writeFileSync(
      path.join(brainRoot, convToday, ".system_generated", "logs", "transcript.jsonl"),
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          created_at: todayIso,
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_tokens: 500
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "claude-opus-5-5-high",
          created_at: todayIso,
          input_tokens: 400,
          output_tokens: 100,
          cache_read_tokens: 0
        })
      ].join("\n") + "\n",
      "utf8"
    );

    fs.writeFileSync(
      path.join(brainRoot, convWeek, ".system_generated", "logs", "transcript.jsonl"),
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          created_at: twoDaysAgoIso,
          input_tokens: 3000,
          output_tokens: 300,
          cache_read_tokens: 1000
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-carbon-high",
          created_at: tenDaysAgoIso,
          input_tokens: 5000,
          output_tokens: 500,
          cache_read_tokens: 2000
        })
      ].join("\n") + "\n",
      "utf8"
    );

    const codexHome = path.join(tmp, "codex");
    const codexSessDir = path.join(codexHome, "sessions", "2026", "12", "11");
    fs.mkdirSync(codexSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexSessDir, "rollout-test.jsonl"),
      [
        JSON.stringify({
          timestamp: todayIso,
          type: "turn_context",
          payload: { model: "gpt-6-astra" }
        }),
        JSON.stringify({
          timestamp: todayIso,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 5000,
                cached_input_tokens: 2000,
                output_tokens: 100
              }
            },
            rate_limits: {
              primary: { used_percent: 12, window_minutes: 300, resets_at: Math.floor((now + 3600_000) / 1000) },
              secondary: { used_percent: 30, window_minutes: 10080, resets_at: Math.floor((now + 86400_000) / 1000) }
            }
          }
        }),
        // Duplicate cumulative event must contribute zero extra usage
        JSON.stringify({
          timestamp: todayIso,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 5000,
                cached_input_tokens: 2000,
                output_tokens: 100
              }
            },
            rate_limits: {
              primary: { used_percent: 12, window_minutes: 300, resets_at: Math.floor((now + 3600_000) / 1000) }
            }
          }
        }),
        JSON.stringify({
          timestamp: todayIso,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 8000,
                cached_input_tokens: 4500,
                output_tokens: 250
              }
            }
          }
        })
      ].join("\n") + "\n",
      "utf8"
    );

    let quotaCalls = 0;
    const collector = new UsageCollector({
      getAgyBin: () => "agy",
      getBrainDir: () => brainRoot,
      getAvailableModels: () => FALLBACK_BASE_MODELS,
      getCodexStatus: () => ({
        available: true,
        bin: "codex",
        configuredModel: "gpt-6-astra",
        modelOption: { id: "codex", name: "Codex (gpt-6-astra)" }
      }),
      codexHome,
      execUsage: async () => {
        quotaCalls++;
        return JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
                  buckets: [{ id: "gemini-5h", name: "Five Hour", window: "5h", remaining_fraction: 0.85 }]
                }
              ]
            }
          }
        });
      }
    });

    const report1 = await collector.getUsage(false);
    assert.equal(quotaCalls, 1);
    assert.equal(report1.quotaGroups.length, 2); // Gemini Models + Codex
    const codexGroup = report1.quotaGroups.find((g) => g.source === "codex");
    assert.ok(codexGroup);
    assert.ok(Math.abs((codexGroup.buckets[0]?.remainingFraction ?? 0) - 0.88) < 1e-6);

    // Today Codex uncached input = (8000 - 4500) = 3500, output = 250, total = 3750, cached = 4500
    const codexToday = report1.windows.today.byModel.find((m) => m.source === "codex");
    assert.ok(codexToday);
    assert.equal(codexToday.calls, 2);
    assert.equal(codexToday.inputTokens, 3500);
    assert.equal(codexToday.outputTokens, 250);
    assert.equal(codexToday.cachedReadTokens, 4500);
    assert.equal(codexToday.totalTokens, 3750);

    // Cached quota call without force does not re-run CLI
    const report2 = await collector.getUsage(false);
    assert.equal(quotaCalls, 1);
    assert.equal(report2.windows.month.byModel.some((m) => m.modelId === "gemini-4-carbon"), true);
    assert.equal(report2.windows.week.byModel.some((m) => m.modelId === "gemini-4-carbon"), false);

    // Graceful failure if CLI errors
    const failingCollector = new UsageCollector({
      getAgyBin: () => "agy",
      getBrainDir: () => brainRoot,
      getAvailableModels: () => FALLBACK_BASE_MODELS,
      getCodexStatus: () => ({ available: false, bin: null, configuredModel: null, modelOption: null }),
      codexHome,
      execUsage: async () => {
        throw new Error("CLI offline");
      }
    });
    const reportErr = await failingCollector.getUsage(true);
    assert.match(reportErr.quotaError ?? "", /CLI offline/);
    assert.ok(reportErr.windows.today.totalTokens > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher.watch preserves fast polling and model-utils resolve default session models", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fastpoll-test-"));
  try {
    const convId = "33333333-4444-4555-8666-777777777777";
    const watcher = new BrainWatcher(tmp);
    const seen: unknown[] = [];
    watcher.watch(convId, (items) => seen.push(...items), { skipInitial: true });
    watcher.setFastPoll(convId, true);
    assert.equal(watcher.isWatching(convId), true);
    watcher.setFastPoll(convId, false);
    assert.equal(watcher.isWatching(convId), true);
    watcher.unwatchAll();
    assert.equal(watcher.isWatching(convId), false);

    // Codex & Antigravity base models preserve cleanly across session.create resolution
    assert.equal(isCodexModel("codex"), true);
    assert.equal(parseModelAndThought(CODEX_MODEL_ID)?.model, "codex");
    assert.equal(parseModelAndThought("claude-opus-5-5-medium")?.model, "claude-opus-5-5");
    assert.equal(
      resolveFullModelId("claude-opus-5-5", "high", ["claude-opus-5-5-high"]),
      "claude-opus-5-5-high"
    );
    assert.equal(resolveFullModelId("codex", "high", ["gemini-4-neon-high"]), "codex");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("mergeLiveTurnSnapshot preserves in-flight RAM streaming on mid-turn resume", () => {
  const sid = "44444444-5555-4666-8777-888888888888";
  const disk = [
    { id: "s0", role: "user" as const, content: "老问题" },
    { id: "s1", role: "assistant" as const, content: "老回答" }
  ];

  // When not running, returns disk unchanged
  const idle = mergeLiveTurnSnapshot(
    disk,
    {
      id: "live-1",
      startedAt: Date.now(),
      userMessage: { id: "live-u-1", text: "新问题", createdAt: new Date().toISOString() },
      thinking: "正在想...",
      content: "正在答...",
      toolCalls: []
    },
    false,
    sid
  );
  assert.equal(idle.length, 2);

  // Mid-turn ACP/Codex: disk does not yet have user prompt or partial reply -> both are appended
  const acpLive = mergeLiveTurnSnapshot(
    disk,
    {
      id: "live-2",
      startedAt: Date.now(),
      userMessage: { id: "live-u-2", text: "实时问题", createdAt: new Date().toISOString() },
      thinking: "思考中",
      content: "流式输出一半...",
      toolCalls: [{ id: "tc1", name: "read_file", status: "completed" }],
      model: "codex"
    },
    true,
    sid
  );
  assert.equal(acpLive.length, 4);
  assert.equal(acpLive[2]?.id, "live-u-2");
  assert.equal(acpLive[3]?.id, "live-2");
  assert.equal(acpLive[3]?.content, "流式输出一半...");
  assert.equal(acpLive[3]?.thinking, "思考中");

  // Mid-turn Desktop: disk already has user prompt and completed step -> no duplicate placeholder
  const desktopWithStep = mergeLiveTurnSnapshot(
    [
      ...disk,
      { id: "s2", role: "user" as const, content: "实时问题" },
      { id: "s3", role: "assistant" as const, content: "第一段完成" }
    ],
    {
      id: "live-3",
      startedAt: Date.now(),
      userMessage: { id: "live-u-3", text: "实时问题", createdAt: new Date().toISOString() },
      thinking: "",
      content: "",
      toolCalls: [],
      via: "desktop"
    },
    true,
    sid
  );
  assert.equal(desktopWithStep.length, 4);
  assert.equal(desktopWithStep[3]?.id, "s3");

  // Mid-turn Desktop with no live buffer yet, ending in user prompt -> adds live pending placeholder
  const desktopPending = mergeLiveTurnSnapshot(
    [...disk, { id: "s2", role: "user" as const, content: "桌面端发的消息" }],
    undefined,
    true,
    sid
  );
  assert.equal(desktopPending.length, 4);
  assert.ok(desktopPending[3]?.id.startsWith("live-pending-"));
});

test("buildUniversalChannelPrompt, cleanUserInput, and non-truncated ask_question parsing", () => {
  for (const mode of ["grill-me", "qa-followup", "general", "context-only"] as const) {
    const prompt = buildUniversalChannelPrompt("/grill-me 测试多题", mode);
    assert.equal(prompt, "/grill-me 测试多题");
    assert.equal(prompt.includes("<AGY_LINK_CHANNEL>"), false);
    assert.equal(prompt.includes("agy-qa"), false);
    assert.equal(cleanUserInput(`<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`), "/grill-me 测试多题");
    assert.equal(cleanUserInput(prompt), "/grill-me 测试多题");
  }

  const planPrompt = buildUniversalChannelPrompt("/grill-me 测试多题", "grill-me", {
    readOnlyPlan: true
  });
  assert.ok(planPrompt.includes("<AGY_LINK_CHANNEL>"));
  assert.equal(planPrompt.includes("agy-qa"), false);
  assert.equal(cleanUserInput(`<USER_REQUEST>\n${planPrompt}\n</USER_REQUEST>`), "/grill-me 测试多题");
  assert.equal(cleanUserInput(planPrompt), "/grill-me 测试多题");

  // Long ask_question args (> 2500 chars) must not be truncated by aggregateTranscriptLines
  const longQuestions = Array.from({ length: 6 }, (_, i) => ({
    question: `问题 ${i + 1}：` + "细节".repeat(120),
    is_multi_select: i === 2,
    options: ["(Recommended) 方案甲" + "说明".repeat(40), "方案乙" + "说明".repeat(40)]
  }));
  const items = aggregateTranscriptLines([
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "请提问" }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      content: "请先确认这几个点：",
      tool_calls: [{ id: "ask-long", name: "ask_question", args: { questions: longQuestions } }]
    })
  ]);
  assert.equal(items.length, 2);
  const tcInput = items[1].toolCalls?.[0]?.input;
  assert.equal(typeof tcInput, "object");
  const pending = extractUnansweredAskQuestions(items);
  assert.ok(pending);
  assert.equal(pending.length, 6);
  assert.equal(pending[2]?.isMultiSelect, true);

  const ctx = formatRelayContextBlock(items, pending);
  assert.ok(ctx.includes("Q1:"));
  assert.ok(ctx.includes("Q6:"));
  assert.ok(ctx.includes("Q3 [可多选]:"));

  // Once answered (GENERIC output) or followed by a user message, extractUnansweredAskQuestions returns null
  const answeredItems = aggregateTranscriptLines([
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "请提问" }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      content: "请选择：",
      tool_calls: [
        {
          id: "ask-1",
          name: "ask_question",
          args: {
            questions: JSON.stringify([
              { question: "选哪个？", is_multi_select: false, options: ["A", "B"] }
            ])
          }
        }
      ]
    }),
    JSON.stringify({ step_index: 2, type: "GENERIC", content: "Duration: 2s\nA1: A" })
  ]);
  assert.equal(extractUnansweredAskQuestions(answeredItems), null);
});

test("DaemonRuntime seamlessly relays desktop-blocked ask_question turns and hides superseded shell", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-relay-test-"));
  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  const homeDir = path.join(tmp, "home");
  const brainDir = path.join(tmp, "brain");
  const origSid = "55555555-6666-4777-8888-999999999999";
  const newSid = "66666666-7777-4888-9999-aaaaaaaaaaaa";
  const projDir = path.join(tmp, "project");
  fs.mkdirSync(projDir, { recursive: true });
  const logsDir = path.join(brainDir, origSid, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-12T00:00:00Z",
        content: "帮我规划创作流水线"
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T00:00:10Z",
        model: "gemini-4-hydrogen-tiered-high",
        content: "先确认两个边界：",
        tool_calls: [
          {
            id: "ask-step-1",
            name: "ask_question",
            args: {
              questions: JSON.stringify([
                { question: "颗粒度？", is_multi_select: false, options: ["(Recommended) 浓缩版", "全量版"] },
                { question: "续跑方式？", is_multi_select: false, options: ["先审前面", "冻结等我"] }
              ])
            }
          }
        ]
      })
    ].join("\n") + "\n",
    "utf8"
  );

  process.env.AGY_BRAIN_DIR = brainDir;
  const runtime = new DaemonRuntime(homeDir);
  const sent: Array<{ conversationId: string; text: string; model?: string }> = [];
  const deletedOnDesktop: string[] = [];
  try {
    await runtime.start({ disableAcp: true });
    (runtime as unknown as { desktopBridge: unknown }).desktopBridge = {
      isAvailable: async () => true,
      listConversations: async () => [
        {
          id: origSid,
          title: "AI小说批量创作建议",
          runState: "RUN_STATE_RUNNING",
          updateTime: "2026-12-12T00:00:10Z"
        }
      ],
      getConversationState: async (id: string) =>
        id === origSid
          ? {
              ok: true,
              exists: true,
              conversationId: origSid,
              runState: "RUN_STATE_RUNNING",
              projectId: "proj-1",
              title: "AI小说批量创作建议"
            }
          : {
              ok: true,
              exists: true,
              conversationId: newSid,
              runState: "RUN_STATE_IDLE",
              projectId: "proj-1",
              title: "AI小说批量创作建议"
            },
      createConversation: async (input: { projectId?: string; title?: string }) => ({
        ok: true,
        conversationId: newSid,
        projectId: input.projectId ?? "proj-1"
      }),
      sendMessage: async (input: { conversationId: string; text: string; model?: string }) => {
        sent.push(input);
        return { ok: true, conversationId: input.conversationId, attachedPaths: [] };
      },
      updateConversation: async () => ({ ok: true }),
      deleteConversation: async (id: string) => {
        deletedOnDesktop.push(id);
        return { ok: true };
      }
    };

    const rpc = (method: string, params: Record<string, unknown>) =>
      (
        runtime as unknown as {
          dispatchRpc: (m: string, p: Record<string, unknown>, c?: string) => Promise<unknown>;
        }
      ).dispatchRpc(method, params, "test-client");

    const promptRes = (await rpc("session.prompt", {
      sessionId: origSid,
      text: "A1: 浓缩版\nA2: 先审前面",
      cwd: projDir
    })) as { started: boolean; sessionId: string; relayedFromSessionId?: string };

    assert.equal(promptRes.started, true);
    assert.equal(promptRes.sessionId, newSid);
    assert.equal(promptRes.relayedFromSessionId, origSid);
    assert.deepEqual(deletedOnDesktop, [origSid]);

    // Simulate desktop deleting origSid's brain folder; snapshot must keep full ancestor history
    fs.rmSync(path.join(brainDir, origSid), { recursive: true, force: true });

    // Wait briefly for scheduled setTimeout dispatch
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.conversationId, newSid);
    assert.ok(sent[0]?.text.includes("A1: 浓缩版\nA2: 先审前面"));
    assert.ok(sent[0]?.text.includes("Q1: 颗粒度？"));
    assert.ok(sent[0]?.text.includes("<AGY_LINK_CHANNEL>"));
    assert.equal(sent[0]?.text.includes("agy-qa"), false);

    // Relayed session's session.load prepends ancestor transcript + live user turn
    const loaded = (await rpc("session.load", {
      sessionId: newSid,
      cwd: projDir
    })) as { transcript: Array<{ id: string; role: string; content: string }> };
    assert.ok(loaded.transcript.some((m) => m.id.startsWith(`cont-${origSid.slice(0, 8)}-`) && m.content.includes("帮我规划创作流水线")));
    assert.ok(loaded.transcript.some((m) => m.role === "user" && m.content.includes("A1: 浓缩版")));

    // session.list hides superseded origSid shell while exposing newSid
    const listed = (await rpc("session.list", {})) as { sessions: Array<{ sessionId: string }> };
    assert.equal(listed.sessions.some((s) => s.sessionId === origSid), false);
    assert.equal(listed.sessions.some((s) => s.sessionId === newSid), true);
  } finally {
    await runtime.stop();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseTranscriptLine & BrainWatcher hydrate uploaded images inside brainDir and strip raw paths", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-img-test-"));
  try {
    const brainRoot = path.join(tmp, "brain");
    const convId = "77777777-8888-4999-aaaa-bbbbbbbbbbbb";
    const uploadDir = path.join(brainRoot, convId, ".user_uploaded");
    const logsDir = path.join(brainRoot, convId, ".system_generated", "logs");
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    // Valid 1x1 PNG inside brainDir and one outside file that must NEVER be read
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const imgPath1 = path.join(uploadDir, "pwa_1001_0.png");
    const imgPath2 = path.join(uploadDir, "media_1002_desktop.png");
    const outsidePath = path.join(tmp, "outside_secret.png");
    fs.writeFileSync(imgPath1, pngBytes);
    fs.writeFileSync(imgPath2, pngBytes);
    fs.writeFileSync(outsidePath, pngBytes);

    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      [
        // Step 0: image-only user message with [Attached image: ...]
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          content: `[Attached image: ${imgPath1}]`
        }),
        // Step 1: text + [Attached image: ...] + desktop media[] + attempt at outside path
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          content: `看看这张截图\n\n[Attached image: ${imgPath1}]\n\n[Attached image: ${outsidePath}]`,
          media: [{ mime_type: "image/png", uri: imgPath2 }]
        })
      ].join("\n") + "\n",
      "utf8"
    );

    const watcher = new BrainWatcher(brainRoot, tmp);
    const { items } = watcher.readTranscript(convId, 50);
    assert.equal(items.length, 2);

    // Step 0: image-only prompt hydrates into images[] with clean empty text
    assert.equal(items[0]?.role, "user");
    assert.equal(items[0]?.content, "");
    assert.equal(items[0]?.images?.length, 1);
    assert.equal(items[0]?.images?.[0]?.mimeType, "image/png");
    assert.equal(items[0]?.images?.[0]?.dataBase64, pngBytes.toString("base64"));

    // Step 1: loads imgPath1 + desktop media imgPath2, blocks outsidePath cleanly without leaking raw dir
    assert.equal(items[1]?.images?.length, 2);
    assert.ok(!items[1]?.content.includes(imgPath1));
    assert.ok(!items[1]?.content.includes(tmp));
    assert.ok(items[1]?.content.includes("看看这张截图"));
    assert.ok(items[1]?.content.includes("[已附图: outside_secret.png]"));

    // Conversation list title must say "图片对话" instead of raw file path
    const convs = watcher.listConversations(10);
    assert.equal(convs.length, 1);
    assert.equal(convs[0]?.title, "图片对话");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DaemonRuntime deduplicates retried encrypted session.prompt RPCs with identical reqId", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dedup-test-"));
  const homeDir = path.join(tmp, "home");
  const brainDir = path.join(tmp, "brain");
  const projDir = path.join(tmp, "proj");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  process.env.AGY_BRAIN_DIR = brainDir;
  const sid = "88888888-1111-4222-8333-444444444444";
  const logsDir = path.join(brainDir, sid, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(logsDir + "/transcript.jsonl", "", "utf8");

  const clientKp = await generateIdentityKeyPair();
  const runtime = new DaemonRuntime(homeDir);
  const sentPrompts: Array<{ conversationId: string; text: string }> = [];
  const sentFrames: unknown[] = [];

  try {
    const info = await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      identity: {
        deviceId: string;
        identityKeyPair: { publicJwk: JsonWebKey };
        pairedClients: Array<{
          clientId: string;
          clientName: string;
          publicJwk: JsonWebKey;
          pairedAt: string;
        }>;
      };
      desktopBridge: unknown;
      desktopRunningSessions: Map<string, { timer: NodeJS.Timeout | null }>;
      liveTurns: Map<string, unknown>;
      sendEncryptedToClient: (clientId: string, payload: unknown) => Promise<void>;
      handleWsMessage: (text: string) => Promise<void>;
    };

    const clientId = "mobile-retry-client";
    priv.identity.pairedClients.push({
      clientId,
      clientName: "iPhone",
      publicJwk: clientKp.publicJwk,
      pairedAt: new Date().toISOString()
    });
    priv.desktopBridge = {
      isAvailable: async () => true,
      listConversations: async () => [
        {
          id: sid,
          title: "Test Session",
          runState: "RUN_STATE_IDLE",
          updateTime: "2026-12-12T02:00:00Z"
        }
      ],
      getConversationState: async () => ({
        ok: true,
        exists: true,
        conversationId: sid,
        runState: "RUN_STATE_IDLE",
        projectId: "proj-1",
        title: "Test Session"
      }),
      sendMessage: async (input: { conversationId: string; text: string }) => {
        sentPrompts.push(input);
        return { ok: true, conversationId: input.conversationId, attachedPaths: [] };
      },
      updateConversation: async () => ({ ok: true }),
      deleteConversation: async () => ({ ok: true })
    };
    priv.sendEncryptedToClient = async (_cid: string, payload: unknown) => {
      sentFrames.push(payload);
    };

    const link = await openTestSession(priv, info.deviceId, clientId, clientKp);

    const makeFrame = async (reqId: string, text: string) =>
      link.frame({
        kind: "rpc.req",
        reqId,
        method: "session.prompt",
        params: { sessionId: sid, text, cwd: projDir }
      });

    // Simulate mobile client sending req-dup-1, socket dropping right before res arrives,
    // and client replaying the exact same reqId after reconnect with a fresh AES-GCM IV
    const frame1 = await makeFrame("req-dup-1", "请继续执行");
    const frame1Retry = await makeFrame("req-dup-1", "请继续执行");
    await priv.handleWsMessage(frame1);
    await priv.handleWsMessage(frame1Retry);
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(sentPrompts.length, 1);
    const resFrames = sentFrames.filter(
      (f): f is { kind: string; reqId: string; ok: boolean; result: { turnId?: string } } =>
        Boolean(f && typeof f === "object" && (f as { kind?: string }).kind === "rpc.res")
    );
    assert.equal(resFrames.length, 2);
    assert.equal(resFrames[0]?.ok, true);
    assert.equal(resFrames[1]?.ok, true);
    assert.deepEqual(resFrames[0]?.result, resFrames[1]?.result);

    // Once the first turn finishes, a genuinely new reqId runs normally
    const activeDesktopTurn = priv.desktopRunningSessions.get(sid);
    if (activeDesktopTurn?.timer) clearTimeout(activeDesktopTurn.timer);
    priv.desktopRunningSessions.delete(sid);
    priv.liveTurns.delete(sid);

    const frame2 = await makeFrame("req-fresh-2", "第二条指令");
    await priv.handleWsMessage(frame2);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sentPrompts.length, 2);

    // A captured frame replayed by the relay is dropped before it reaches the RPC layer,
    // even after the reqId de-duplication window would have forgotten it.
    const framesBefore = sentFrames.length;
    await priv.handleWsMessage(frame2);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sentPrompts.length, 2);
    assert.equal(sentFrames.length, framesBefore);

    // Frames in the pre-session format are ignored outright.
    await priv.handleWsMessage(
      JSON.stringify({
        kind: "routed",
        fromRole: "client",
        fromId: clientId,
        toRole: "daemon",
        toId: info.deviceId,
        envelope: { v: 1, iv: "AAAAAAAAAAAAAAAA", ct: "AAAA" }
      })
    );
    assert.equal(sentPrompts.length, 2);
  } finally {
    await runtime.stop();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher Turn-Window upgrades live running tool call to completed with fileChanges under same session-scoped ID", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-turn-upsert-"));
  try {
    const convId = "44444444-5555-4666-8777-888888888888";
    const logsDir = path.join(tmp, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tPath = path.join(logsDir, "transcript.jsonl");
    fs.writeFileSync(
      tPath,
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "修改文件" }) + "\n",
      "utf8"
    );

    const batches: Array<{
      items: Array<{
        id: string;
        role: string;
        fileChanges?: Array<{ path: string }>;
        toolCalls?: Array<{ status: string }>;
      }>;
      meta?: { upsert?: boolean };
    }> = [];
    const watcher = new BrainWatcher(tmp);
    watcher.watch(convId, (items, meta) => {
      batches.push({
        items: items as (typeof batches)[number]["items"],
        meta
      });
    });

    const editLine = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      tool_calls: [
        {
          id: "edit-ok-1",
          name: "edit_file",
          args: {
            Path: "/Users/demo/Projects/agy-link/apps/pwa/src/App.tsx",
            Target: "old()",
            Replacement: "new()"
          }
        }
      ]
    });
    fs.appendFileSync(tPath, editLine + "\n", "utf8");
    await new Promise((r) => setTimeout(r, 220));
    assert.ok(batches.length >= 1);
    const liveItem = batches[0].items[0];
    assert.ok(liveItem.id.startsWith("b-44444444-brain-"));
    assert.equal(liveItem.toolCalls?.[0]?.status, "running");
    assert.equal(liveItem.fileChanges, undefined);

    const okLine = JSON.stringify({
      step_index: 2,
      type: "GENERIC",
      content: "Applied 1 edit in App.tsx"
    });
    fs.appendFileSync(tPath, okLine + "\n", "utf8");
    await new Promise((r) => setTimeout(r, 300));
    watcher.unwatchAll();

    const finalBatch = batches[batches.length - 1];
    assert.equal(finalBatch.meta?.upsert, true);
    assert.equal(finalBatch.items[0].id, liveItem.id);
    assert.equal(finalBatch.items[0].toolCalls?.[0]?.status, "completed");
    assert.equal(finalBatch.items[0].fileChanges?.length, 1);
    assert.match(finalBatch.items[0].fileChanges?.[0]?.path ?? "", /App\.tsx$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher defers incomplete trailing JSONL bytes and emits reset: true on truncation/rewrite", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-truncate-reset-"));
  const watcher = new BrainWatcher(tmp);
  try {
    const convId = "55555555-6666-4777-8888-999999999999";
    const logsDir = path.join(tmp, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tPath = path.join(logsDir, "transcript.jsonl");
    const u0 = JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "初始提问" }) + "\n";
    fs.writeFileSync(tPath, u0, "utf8");

    const events: Array<{
      items: Array<{ id: string; role: string; content: string }>;
      meta?: { upsert?: boolean; reset?: boolean };
    }> = [];
    const handle = watcher.watch(
      convId,
      (items, meta) => {
        events.push({
          items: items as (typeof events)[number]["items"],
          meta
        });
      },
      { skipInitial: true }
    );
    assert.equal(handle.byteOffset, Buffer.byteLength(u0, "utf8"));

    // Append partial JSONL without trailing newline -> must not advance or fail
    const fullReply = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      content: "完整返回内容"
    });
    const splitAt = Math.floor(fullReply.length / 2);
    fs.appendFileSync(tPath, fullReply.slice(0, splitAt), "utf8");
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(events.length, 0);

    // Finish line + newline -> emitted cleanly
    fs.appendFileSync(tPath, fullReply.slice(splitAt) + "\n", "utf8");
    await new Promise((r) => setTimeout(r, 260));
    assert.ok(events.length >= 1);
    assert.equal(events[events.length - 1].items.some((i) => i.content.includes("完整返回内容")), true);

    // Rewrite/truncate transcript to shorter content -> reset: true emitted
    const shorter =
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "截断重建" }) +
      "\n" +
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "新回复" }) +
      "\n";
    fs.writeFileSync(tPath, shorter, "utf8");
    await new Promise((r) => setTimeout(r, 950));
    watcher.unwatchAll();

    const resetEvt = events.find((e) => e.meta?.reset === true);
    assert.ok(resetEvt, "expected reset: true event after transcript rewrite");
    assert.equal(resetEvt.items.some((i) => i.content.includes("新回复")), true);
  } finally {
    watcher.unwatchAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher.watch supports ref-counted unsubscribe and afterOffset catch-up across listeners", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-multilisten-"));
  const watcher = new BrainWatcher(tmp);
  try {
    const convId = "66666666-7777-4888-9999-aaaaaaaaaaaa";
    const logsDir = path.join(tmp, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tPath = path.join(logsDir, "transcript.jsonl");
    fs.writeFileSync(
      tPath,
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "起点" }) + "\n",
      "utf8"
    );

    const seen1: string[] = [];
    const seen2: string[] = [];
    const sub1 = watcher.watch(
      convId,
      (items) => {
        for (const it of items) seen1.push(it.content);
      },
      { skipInitial: true }
    );
    const cursorBeforeMissed = sub1.byteOffset;

    // Append message while sub1 is watching
    fs.appendFileSync(
      tPath,
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "追赶消息" }) + "\n",
      "utf8"
    );
    const deadline1 = Date.now() + 1500;
    while (!seen1.some((c) => c.includes("追赶消息")) && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(seen1.some((c) => c.includes("追赶消息")));

    // Second client joins late with cursorBeforeMissed -> receives catch-up without killing sub1
    const sub2 = watcher.watch(
      convId,
      (items) => {
        for (const it of items) seen2.push(it.content);
      },
      { skipInitial: true, afterOffset: cursorBeforeMissed }
    );
    const deadline2 = Date.now() + 1000;
    while (!seen2.some((c) => c.includes("追赶消息")) && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(seen2.some((c) => c.includes("追赶消息")));

    // Unsubscribe sub1 only -> sub2 still receives future events
    sub1.unsubscribe();
    const count1AfterUnsub = seen1.length;
    fs.appendFileSync(
      tPath,
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", content: "仅二号接收" }) + "\n",
      "utf8"
    );
    const deadline3 = Date.now() + 1500;
    while (!seen2.some((c) => c.includes("仅二号接收")) && Date.now() < deadline3) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(seen1.length, count1AfterUnsub);
    assert.ok(seen2.some((c) => c.includes("仅二号接收")));

    sub2.unsubscribe();
  } finally {
    watcher.unwatchAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DaemonRuntime session.btw launches parallel side question hidden from top-level list and cleanUserInput strips wrapper", async () => {
  assert.equal(
    cleanUserInput(
      "[旁路分支提问 / Side Question]\n请只读分析。\n\n旁路问题：为什么这里会超时？"
    ),
    "为什么这里会超时？"
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-btw-test-"));
  const homeDir = path.join(tmp, "home");
  const brainDir = path.join(tmp, "brain");
  const projDir = path.join(tmp, "proj");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  process.env.AGY_BRAIN_DIR = brainDir;
  const parentSid = "12121212-3434-4567-89ab-cccccccccccc";
  const sideSid = "34343434-5656-4789-9abc-dddddddddddd";
  fs.mkdirSync(path.join(brainDir, parentSid, ".system_generated", "logs"), {
    recursive: true
  });
  fs.writeFileSync(
    path.join(brainDir, parentSid, ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "主会话任务" }) +
      "\n" +
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", response: "正在执行主任务" }) +
      "\n",
    "utf8"
  );
  fs.mkdirSync(path.join(brainDir, sideSid, ".system_generated", "logs"), {
    recursive: true
  });
  fs.writeFileSync(
    path.join(brainDir, sideSid, ".system_generated", "logs", "transcript.jsonl"),
    "",
    "utf8"
  );

  const runtime = new DaemonRuntime(homeDir);
  const createdRequests: Array<{ tags?: string[]; prompt?: string }> = [];

  try {
    await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      desktopBridge: unknown;
      dispatchRpc: (
        method: string,
        params: Record<string, unknown>,
        fromClientId?: string
      ) => Promise<unknown>;
    };
    priv.desktopBridge = {
      isAvailable: async () => true,
      listConversations: async () => [
        {
          id: parentSid,
          title: "Parent Running Session",
          runState: "RUN_STATE_RUNNING",
          updateTime: "2026-12-12T04:00:00Z"
        },
        {
          id: sideSid,
          title: "旁路：查看同步延迟",
          runState: "RUN_STATE_RUNNING",
          updateTime: "2026-12-12T04:01:00Z"
        }
      ],
      getConversationState: async (cid: string) => ({
        ok: true,
        exists: true,
        conversationId: cid,
        runState: "RUN_STATE_RUNNING",
        projectId: "proj-btw",
        title: cid === parentSid ? "Parent Running Session" : "旁路：查看同步延迟"
      }),
      createConversation: async (input: { tags?: string[]; prompt?: string }) => {
        createdRequests.push(input);
        return { conversationId: sideSid, projectId: "proj-btw" };
      },
      sendMessage: async (input: { conversationId: string; text: string }) => ({
        ok: true,
        conversationId: input.conversationId,
        attachedPaths: []
      }),
      updateConversation: async () => ({ ok: true }),
      deleteConversation: async () => ({ ok: true })
    };

    const btwRes = (await priv.dispatchRpc(
      "session.btw",
      {
        parentSessionId: parentSid,
        question: "查看同步延迟原因",
        cwd: projDir
      },
      "iphone-1"
    )) as { sessionId: string; title: string; parentSessionId?: string; via: string };

    assert.equal(btwRes.sessionId, sideSid);
    assert.equal(btwRes.parentSessionId, parentSid);
    assert.equal(btwRes.via, "desktop");
    assert.match(btwRes.title, /查看同步延迟原因/);
    assert.deepEqual(createdRequests[0]?.tags, ["side-question"]);
    assert.match(createdRequests[0]?.prompt ?? "", /\[旁路分支提问 \/ Side Question\]/);

    const listRes = (await priv.dispatchRpc("session.list", {}, "iphone-1")) as {
      sessions: Array<{ sessionId: string }>;
    };
    assert.ok(listRes.sessions.some((s) => s.sessionId === parentSid));
    assert.equal(
      listRes.sessions.some((s) => s.sessionId === sideSid),
      false,
      "side question must stay excluded from top-level session.list"
    );

    const ovRes = (await priv.dispatchRpc(
      "brain.overview",
      {
        sessionId: parentSid
      },
      "iphone-1"
    )) as {
      overview: {
        sideQuestions: Array<{ conversationId: string; title?: string }>;
      };
    };
    assert.ok(
      ovRes.overview.sideQuestions.some((sq) => sq.conversationId === sideSid),
      "parent overview must include linked side question"
    );
  } finally {
    await runtime.stop();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher.getConversationModelState ignores internal worker engine gemini-flash-worker-agy and preserves user model", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-worker-model-test-"));
  try {
    const convId = "abcdef12-3456-4789-9abc-123456789012";
    const logsDir = path.join(tmp, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "检查任务" }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          model: "gemini-pro-orchestrator",
          content: "开始调度"
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          model: "gemini-flash-worker-agy",
          content: "后台工具执行"
        })
      ].join("\n") + "\n",
      "utf8"
    );
    const watcher = new BrainWatcher(tmp);
    const st = watcher.getConversationModelState(convId);
    assert.equal(st.model, "gemini-pro-orchestrator");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher detects equal-length and growing rewrites via prefix/tail fingerprint & aligns tail to turn boundary", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gen-rewrite-"));
  const watcher = new BrainWatcher(tmp);
  try {
    const convId = "78787878-1111-4222-8333-444444444444";
    const logsDir = path.join(tmp, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tPath = path.join(logsDir, "transcript.jsonl");
    const u0 = JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "初始问题AAAA" }) + "\n";
    const a0 = JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "初始答案1111" }) + "\n";
    fs.writeFileSync(tPath, u0 + a0, "utf8");

    const resets: Array<Array<{ id: string; content: string }>> = [];
    watcher.watch(
      convId,
      (items, meta) => {
        if (meta?.reset) {
          resets.push(items.map((it) => ({ id: it.id, content: it.content })));
        }
      },
      { skipInitial: true }
    );

    // Equal-length replacement (exact same byte count!)
    const uEq = JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "初始问题BBBB" }) + "\n";
    const aEq = JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "等长替换2222" }) + "\n";
    assert.equal(Buffer.byteLength(uEq + aEq, "utf8"), Buffer.byteLength(u0 + a0, "utf8"));
    fs.writeFileSync(tPath, uEq + aEq, "utf8");
    await new Promise((r) => setTimeout(r, 950));
    assert.equal(resets.length >= 1, true);
    assert.equal(resets[resets.length - 1].some((m) => m.content.includes("等长替换2222")), true);

    // Growing full replacement
    const prevCount = resets.length;
    const uGrow = JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "扩容全新内容" }) + "\n";
    const aGrow =
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        content: "扩容重写更长内容_" + "x".repeat(80)
      }) + "\n";
    fs.writeFileSync(tPath, uGrow + aGrow, "utf8");
    await new Promise((r) => setTimeout(r, 950));
    assert.ok(resets.length > prevCount);
    assert.equal(resets[resets.length - 1].some((m) => m.content.includes("扩容重写更长内容_")), true);

    // Tail truncation with 280 steps inside one single turn -> alignStartIdxToTurnBoundary preserves brain-1 ID
    const convBig = "89898989-1111-4222-8333-444444444444";
    const bigLogs = path.join(tmp, convBig, ".system_generated", "logs");
    fs.mkdirSync(bigLogs, { recursive: true });
    const bigLines: string[] = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "超长单轮任务" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "起始规划步骤" })
    ];
    for (let s = 2; s < 270; s++) {
      bigLines.push(JSON.stringify({ step_index: s, type: "GENERIC", content: `步骤输出 ${s}` }));
    }
    fs.writeFileSync(path.join(bigLogs, "transcript.jsonl"), bigLines.join("\n") + "\n", "utf8");
    const snap = watcher.readTranscript(convBig, 250);
    assert.equal(snap.items[0]?.role, "user");
    assert.equal(snap.items[1]?.id, "b-89898989-brain-1-1");
  } finally {
    watcher.unwatchAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DaemonRuntime enforces Codex /btw read-only execPolicy and blocks revoked client key access", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sec-lock-"));
  const homeDir = path.join(tmp, "home");
  const brainDir = path.join(tmp, "brain");
  const projDir = path.join(tmp, "proj");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  process.env.AGY_BRAIN_DIR = brainDir;
  const runtime = new DaemonRuntime(homeDir);
  const clientKp = await generateIdentityKeyPair();

  try {
    const info = await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      identity: {
        deviceId: string;
        identityKeyPair: { publicJwk: JsonWebKey };
        pairedClients: Array<{
          clientId: string;
          clientName: string;
          publicJwk: JsonWebKey;
          pairedAt: string;
        }>;
      };
      metaStore: SessionMetaStore;
      codexBridge: { detectStatus: () => { available: boolean }; runTurn: () => Promise<never> };
      revokeClientAuth: (clientId: string) => number;
      getClientAesKey: (clientId: string) => Promise<CryptoKey | null>;
      sendEncryptedToClient: (clientId: string, payload: unknown) => Promise<void>;
      handleWsMessage: (text: string) => Promise<void>;
      dispatchRpc: (
        method: string,
        params: Record<string, unknown>,
        fromClientId?: string
      ) => Promise<unknown>;
    };

    const clientId = "revoked-client-1";
    priv.identity.pairedClients.push({
      clientId,
      clientName: "iPhone",
      publicJwk: clientKp.publicJwk,
      pairedAt: new Date().toISOString()
    });
    assert.ok(await priv.getClientAesKey(clientId));
    const link = await openTestSession(priv, info.deviceId, clientId, clientKp);
    priv.revokeClientAuth(clientId);
    assert.equal(await priv.getClientAesKey(clientId), null);

    // Even a frame of a session that was valid before the revoke must not dispatch RPCs,
    // and the revoked phone cannot open a new session either.
    const sent: unknown[] = [];
    priv.sendEncryptedToClient = async (_cid, payload) => {
      sent.push(payload);
    };
    await priv.handleWsMessage(
      await link.frame({ kind: "rpc.req", reqId: "r-revoked", method: "session.list", params: {} })
    );
    assert.equal(sent.length, 0);
    await assert.rejects(() => openTestSession(priv, info.deviceId, clientId, clientKp));

    // Verify Codex /btw defaults to execPolicy = "plan", preserves "plan" on model/config refresh,
    // and allows explicit manual unlock via session.setConfig
    priv.codexBridge.detectStatus = () => ({ available: true }) as { available: boolean };
    priv.codexBridge.runTurn = async () =>
      new Promise(() => undefined) as never;
    const res = (await priv.dispatchRpc(
      "session.btw",
      { question: "只读检查", model: "codex", cwd: projDir },
      "iphone-ok"
    )) as { sessionId: string; via: string };
    assert.equal(res.via, "codex");
    assert.equal(priv.metaStore.get(res.sessionId).execPolicy, "plan");

    const modelOnlyCfg = (await priv.dispatchRpc(
      "session.setConfig",
      { sessionId: res.sessionId, model: "codex" },
      "iphone-ok"
    )) as { config: { execPolicy: string } };
    assert.equal(modelOnlyCfg.config.execPolicy, "plan");

    const unlockedCfg = (await priv.dispatchRpc(
      "session.setConfig",
      { sessionId: res.sessionId, model: "codex", execPolicy: "auto" },
      "iphone-ok"
    )) as { config: { execPolicy: string } };
    assert.equal(unlockedCfg.config.execPolicy, "auto");
  } finally {
    await runtime.stop();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher.getConversationOverview distinguishes live vs completed tasks and normalizes subagent status", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ov-test-"));
  try {
    const antiRoot = path.join(tmp, ".gemini", "antigravity");
    const brainDir = path.join(antiRoot, "brain");
    const parentId = "aaaaaaaa-1111-4222-8333-444444444444";
    const subDoneId = "bbbbbbbb-1111-4222-8333-444444444444";
    const subRunId = "cccccccc-1111-4222-8333-444444444444";
    const logsDir = path.join(brainDir, parentId, ".system_generated", "logs");
    const tasksDir = path.join(brainDir, parentId, ".system_generated", "tasks");
    const subDir = path.join(brainDir, parentId, ".system_generated", "subagents");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });

    // Create SQLite DB where subDone is IDLE and subRun is RUNNING
    const sqlite = (await import("node:sqlite")) as unknown as {
      DatabaseSync: new (p: string) => { exec: (sql: string) => void; close: () => void };
    };
    const db = new sqlite.DatabaseSync(path.join(antiRoot, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_uris TEXT,
        project_id TEXT,
        app_data_dir TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        agent_name TEXT,
        last_modified_time TEXT,
        status TEXT
      );
      CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY);
      INSERT INTO conversation_summaries VALUES
        ('${parentId}', 'Parent', '', 'p1', 'antigravity', '', 0, '', '2026-12-12T04:00:00Z', 'CASCADE_RUN_STATUS_IDLE'),
        ('${subDoneId}', 'Done Sub', '', 'p1', 'antigravity', '${parentId}', 1, 'research', '2026-12-12T03:50:00Z', 'CASCADE_RUN_STATUS_IDLE'),
        ('${subRunId}', 'Run Sub', '', 'p1', 'antigravity', '${parentId}', 1, 'self', '2026-12-12T04:01:00Z', 'CASCADE_RUN_STATUS_RUNNING');
    `);
    db.close();

    // Both subagent JSON files remain frozen at SUBAGENT_STATE_ALIVE on disk
    fs.writeFileSync(
      path.join(subDir, `${subDoneId}.json`),
      JSON.stringify({
        conversationId: subDoneId,
        subagentDescriptor: { typeName: "research", role: "Completed Researcher" },
        state: "SUBAGENT_STATE_ALIVE",
        spawnStepIndex: 10
      })
    );
    fs.writeFileSync(
      path.join(subDir, `${subRunId}.json`),
      JSON.stringify({
        conversationId: subRunId,
        subagentDescriptor: { typeName: "self", role: "Active Worker" },
        state: "SUBAGENT_STATE_ALIVE",
        spawnStepIndex: 5
      })
    );

    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 101,
          type: "GENERIC",
          status: "RUNNING",
          created_at: nowIso,
          content: `Tool is running as a background task with task id: ${parentId}/task-101\nTask Description: cd /tmp/proj && pnpm test\nTask logs are available at: file:///tmp/task-101.log`
        }),
        JSON.stringify({
          step_index: 102,
          type: "GENERIC",
          status: "RUNNING",
          created_at: nowIso,
          content: `Tool is running as a background task with task id: ${parentId}/task-102\nTask Description: Timer: 5s, Prompt: done timer`
        }),
        JSON.stringify({
          step_index: 103,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: nowIso,
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=${parentId}/task-102 content=Task id "${parentId}/task-102" finished with result:\nok\n</SYSTEM_MESSAGE>`
        })
      ].join("\n") + "\n",
      "utf8"
    );

    const runningLogPath = path.join(tasksDir, "task-101.log");
    const doneLogPath = path.join(tasksDir, "task-102.log");
    const staleLogPath = path.join(tasksDir, "task-103.log");
    fs.writeFileSync(runningLogPath, "first-line\nsecond-line\ntail-live-progress\n", "utf8");
    fs.writeFileSync(doneLogPath, "finished-log\n", "utf8");
    fs.writeFileSync(staleLogPath, "old-orphan\n", "utf8");
    const oldTime = new Date(Date.now() - 15 * 60_000);
    fs.utimesSync(staleLogPath, oldTime, oldTime);

    const watcher = new BrainWatcher(brainDir, path.join(tmp, "projects"));
    const ov = watcher.getConversationOverview(parentId, false);

    assert.equal(ov.subagents.length, 2);
    assert.equal(ov.subagents[0].conversationId, subRunId);
    assert.equal(ov.subagents[0].running, true);
    assert.equal(ov.subagents[0].state, "RUNNING");
    assert.equal(ov.subagents[1].conversationId, subDoneId);
    assert.equal(ov.subagents[1].running, false);
    assert.equal(ov.subagents[1].state, "DONE");

    const t101 = ov.backgroundTasks.find((t) => t.taskId === "task-101");
    const t102 = ov.backgroundTasks.find((t) => t.taskId === "task-102");
    const t103 = ov.backgroundTasks.find((t) => t.taskId === "task-103");
    assert.ok(t101 && t102 && t103);
    assert.equal(ov.backgroundTasks[0].taskId, "task-101");
    assert.equal(t101.running, true);
    assert.equal(t101.status, "running");
    assert.equal(t101.title, "pnpm test");
    assert.match(t101.preview ?? "", /tail-live-progress/);
    assert.equal(t102.running, false);
    assert.equal(t102.status, "done");
    assert.equal(t103.running, false);
    assert.equal(t103.status, "idle");
    assert.equal(watcher.getActiveTaskCount(parentId, false), 1);

    const snap = watcher.getSqliteSnapshot();
    assert.equal(snap.activeSubagentsByParent.get(parentId), 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher.watch emits overviewDirty on task updates and DaemonRuntime resolves bridge subagent + session counts", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-live-rpc-test-"));
  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  const homeDir = path.join(tmp, "home");
  const brainDir = path.join(tmp, ".gemini", "antigravity", "brain");
  const projDir = path.join(tmp, "proj");
  const parentId = "dddddddd-1111-4222-8333-444444444444";
  const subId = "eeeeeeee-1111-4222-8333-444444444444";
  const logsDir = path.join(brainDir, parentId, ".system_generated", "logs");
  const tasksDir = path.join(brainDir, parentId, ".system_generated", "tasks");
  const subDir = path.join(brainDir, parentId, ".system_generated", "subagents");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, "config.json"),
    JSON.stringify({
      relayUrl: "ws://127.0.0.1:1/ws",
      workspaceRoots: [projDir],
      defaultCwd: projDir,
      agyBin: "/usr/bin/true"
    })
  );
  fs.writeFileSync(
    path.join(logsDir, "transcript.jsonl"),
    JSON.stringify({
      step_index: 1,
      type: "USER_INPUT",
      created_at: new Date().toISOString(),
      content: "hi"
    }) + "\n"
  );
  fs.writeFileSync(
    path.join(subDir, `${subId}.json`),
    JSON.stringify({
      conversationId: subId,
      subagentDescriptor: { typeName: "research", role: "Bridge Checked Sub" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 2
    })
  );
  fs.writeFileSync(path.join(tasksDir, "task-50.log"), "running step\n", "utf8");

  process.env.AGY_BRAIN_DIR = brainDir;
  const runtime = new DaemonRuntime(homeDir);
  await runtime.start({ disableAcp: true });
  try {
    const watcher = new BrainWatcher(brainDir, tmp);
    let dirtySeen = false;
    const w = watcher.watch(
      parentId,
      (_items, meta) => {
        if (meta?.overviewDirty) dirtySeen = true;
      },
      { skipInitial: true }
    );
    fs.writeFileSync(path.join(tasksDir, "task-50.log"), "running step\nmore bytes\n", "utf8");
    const deadline = Date.now() + 2000;
    while (!dirtySeen && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    w.unsubscribe();
    assert.equal(dirtySeen, true);

    const priv = runtime as unknown as {
      brainWatcher: BrainWatcher;
      acpBridges: Map<string, { listSessions: () => Promise<unknown[]> }>;
      desktopBridge: {
        isAvailable: () => Promise<boolean>;
        listConversations: () => Promise<unknown[]>;
        getConversationState: (id: string) => Promise<{
          ok: boolean;
          exists: boolean;
          conversationId: string;
          runState?: string;
        }>;
      };
      dispatchRpc: (
        method: string,
        params: Record<string, unknown>,
        fromClientId?: string
      ) => Promise<unknown>;
    };
    priv.brainWatcher.unwatchAll();
    priv.brainWatcher = new BrainWatcher(brainDir, tmp);
    const acp = priv.acpBridges.get("antigravity");
    if (acp) acp.listSessions = async () => [];
    priv.desktopBridge = {
      isAvailable: async () => true,
      listConversations: async () => [
        { id: parentId, title: "Parent", runState: "RUN_STATE_IDLE" }
      ],
      getConversationState: async (id: string) => ({
        ok: true,
        exists: true,
        conversationId: id,
        runState: id === subId ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE"
      })
    };

    const ovRes = (await priv.dispatchRpc("brain.overview", { sessionId: parentId })) as {
      overview: { subagents: Array<{ conversationId: string; running?: boolean; state: string }> };
    };
    assert.equal(ovRes.overview.subagents[0].conversationId, subId);
    assert.equal(ovRes.overview.subagents[0].running, true);
    assert.equal(ovRes.overview.subagents[0].state, "RUNNING");

    const slRes = (await priv.dispatchRpc("session.list", {})) as {
      sessions: Array<{
        sessionId: string;
        running?: boolean;
        activeTaskCount?: number;
      }>;
    };
    const parentRow = slRes.sessions.find((s) => s.sessionId === parentId);
    assert.ok(parentRow);
    assert.equal(parentRow.running, false);
    assert.equal(parentRow.activeTaskCount, 1);
  } finally {
    await runtime.stop();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher.readTranscript and readTranscriptHistory paginate full turns across heavy tool transcripts", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-history-test-"));
  try {
    const convId = "44444444-1111-4222-8333-444444444444";
    const logsDir = path.join(tmp, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tPath = path.join(logsDir, "transcript.jsonl");

    const lines: string[] = [];
    let step = 0;
    for (let turn = 1; turn <= 45; turn++) {
      lines.push(
        JSON.stringify({
          step_index: step++,
          type: "USER_INPUT",
          content: `第 ${turn} 轮提问`
        })
      );
      if (turn >= 42) {
        for (let t = 0; t < 20; t++) {
          lines.push(
            JSON.stringify({
              step_index: step++,
              type: "PLANNER_RESPONSE",
              tool_calls: [{ name: "read_file", args: { Path: `/repo/file-${t}.ts` } }]
            })
          );
          lines.push(
            JSON.stringify({
              step_index: step++,
              type: "GENERIC",
              content: `content-${t}`
            })
          );
        }
      }
      lines.push(
        JSON.stringify({
          step_index: step++,
          type: "PLANNER_RESPONSE",
          content: `第 ${turn} 轮回复`
        })
      );
    }
    fs.writeFileSync(tPath, lines.join("\n") + "\n", "utf8");

    const watcher = new BrainWatcher(tmp);
    const initial = watcher.readTranscript(convId, 35);
    assert.equal(initial.totalTurns, 45);
    assert.equal(initial.hasMoreHistory, true);
    assert.ok(initial.oldestLineIdx > 0);
    assert.equal(initial.items[0]?.content, "第 11 轮提问");
    assert.equal(initial.items[initial.items.length - 1]?.content, "第 45 轮回复");

    const page1 = watcher.readTranscriptHistory(convId, initial.oldestLineIdx, 25);
    assert.equal(page1.hasMoreHistory, false);
    assert.equal(page1.oldestLineIdx, 0);
    assert.equal(page1.items[0]?.content, "第 1 轮提问");
    assert.equal(page1.items[page1.items.length - 1]?.content, "第 10 轮回复");

    const seen = new Set(initial.items.map((it) => it.id));
    for (const oldItem of page1.items) {
      assert.equal(seen.has(oldItem.id), false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher.getConversationOverview correlates parent transcript subagent lifecycle and latestActivity", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-submeta-test-"));
  try {
    const parentId = "55555555-1111-4222-8333-444444444444";
    const subRunId = "66666666-1111-4222-8333-444444444444";
    const subDoneId = "77777777-1111-4222-8333-444444444444";
    const oldTs = new Date(Date.now() - 120_000).toISOString();

    const pLogs = path.join(tmp, parentId, ".system_generated", "logs");
    const sRunLogs = path.join(tmp, subRunId, ".system_generated", "logs");
    const subDir = path.join(tmp, parentId, ".system_generated", "subagents");
    fs.mkdirSync(pLogs, { recursive: true });
    fs.mkdirSync(sRunLogs, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });

    fs.writeFileSync(
      path.join(subDir, `${subDoneId}.json`),
      JSON.stringify({
        conversationId: subDoneId,
        subagentDescriptor: { typeName: "research", role: "Finished Reviewer" },
        state: "SUBAGENT_STATE_ALIVE"
      }),
      "utf8"
    );
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(path.join(subDir, `${subDoneId}.json`), oldTime, oldTime);

    fs.writeFileSync(
      path.join(sRunLogs, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Audit runtime" }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "run_command", args: { toolSummary: "Auditing subagent cache" } }]
        })
      ].join("\n") + "\n",
      "utf8"
    );

    fs.writeFileSync(
      path.join(pLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "PLANNER_RESPONSE",
          created_at: oldTs,
          tool_calls: [
            {
              name: "invoke_subagent",
              args: { TypeName: "research", Role: "Finished Reviewer" }
            }
          ]
        }),
        JSON.stringify({
          step_index: 1,
          type: "GENERIC",
          created_at: oldTs,
          content: `Created the following subagent:\n${JSON.stringify({
            spec: { typeName: "research", role: "Finished Reviewer" },
            result: { conversationId: subDoneId }
          })}`
        }),
        JSON.stringify({
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          created_at: oldTs,
          content: `<SYSTEM_MESSAGE>\nsender=${subDoneId} finished cleanly`
        }),
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          created_at: new Date().toISOString(),
          tool_calls: [
            {
              name: "invoke_subagent",
              args: { TypeName: "self", Role: "Codebase Auditor" }
            }
          ]
        }),
        JSON.stringify({
          step_index: 4,
          type: "GENERIC",
          created_at: new Date().toISOString(),
          content: `Created the following subagent:\n${JSON.stringify({
            spec: { typeName: "self", role: "Codebase Auditor" },
            result: { conversationId: subRunId }
          })}`
        })
      ].join("\n") + "\n",
      "utf8"
    );

    const watcher = new BrainWatcher(tmp);
    const ov = watcher.getConversationOverview(parentId, true);
    assert.equal(ov.subagents.length, 2);
    assert.equal(ov.subagents[0]?.conversationId, subRunId);
    assert.equal(ov.subagents[0]?.running, true);
    assert.equal(ov.subagents[0]?.latestActivity, "Auditing subagent cache");
    assert.equal(ov.subagents[1]?.conversationId, subDoneId);
    assert.equal(ov.subagents[1]?.running, false);
    assert.equal(watcher.getActiveSubagentCount(parentId, true), 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("daemon only pairs inside an open window and with a proof bound to the pairing code", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pair-proof-"));
  const runtime = new DaemonRuntime(path.join(tmp, "home"));
  try {
    await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      identity: {
        identityKeyPair: { publicJwk: JsonWebKey };
        pairedClients: Array<{ clientId: string }>;
      };
      pairWindow: { code: string; secret: string; expiresAt: number; pending?: unknown } | null;
      handleWsMessage: (text: string) => Promise<void>;
    };
    const devicePub = priv.identity.identityKeyPair.publicJwk;
    const phone = await generateIdentityKeyPair();
    const accepted = (clientId: string, kp: { publicJwk: JsonWebKey }, proof?: string, code = "123456") =>
      JSON.stringify({
        kind: "control",
        type: "pair.accepted",
        code,
        clientId,
        clientName: "iPhone",
        publicJwk: kp.publicJwk,
        proof
      });
    const proofFor = (
      kp: { publicJwk: JsonWebKey; privateJwk: JsonWebKey },
      clientId: string,
      secret: string,
      code = "123456"
    ) =>
      computePairProof(kp.privateJwk, devicePub, {
        code,
        secret,
        clientId,
        clientPublicJwk: kp.publicJwk,
        devicePublicJwk: devicePub
      });
    const open = () => {
      priv.pairWindow = { code: "123456", secret: "qr-secret-0000000", expiresAt: Date.now() + 60_000 };
    };
    const paired = () => priv.identity.pairedClients.map((c) => c.clientId);

    // 1. No window open: a relay cannot introduce a phone on its own.
    await priv.handleWsMessage(accepted("c-injected", phone, await proofFor(phone, "c-injected", "")));
    assert.deepEqual(paired(), []);

    // 2. Window open but no / wrong proof: rejected; single bad proof keeps window alive up to 5 attempts.
    open();
    await priv.handleWsMessage(accepted("c-noproof", phone));
    assert.deepEqual(paired(), []);
    open();
    await priv.handleWsMessage(accepted("c-bad", phone, await proofFor(phone, "c-bad", "", "000000")));
    assert.deepEqual(paired(), []);
    assert.ok(priv.pairWindow !== null, "single bad proof does not burn the open pairing window");
    assert.equal(runtime.getPairStatus().state, "waiting");
    for (let i = 0; i < 4; i++) {
      await priv.handleWsMessage(accepted(`c-bad-${i}`, phone, await proofFor(phone, `c-bad-${i}`, "", "000000")));
    }
    assert.equal(priv.pairWindow, null);
    assert.equal(runtime.getPairStatus().state, "rejected");

    // 3. A relay that swaps in its own key cannot reuse the phone's proof.
    open();
    const mallory = await generateIdentityKeyPair();
    await priv.handleWsMessage(accepted("c-mitm", mallory, await proofFor(phone, "c-mitm", "qr-secret-0000000")));
    assert.deepEqual(paired(), []);

    // 4. Typed code: valid proof without the QR secret waits for confirmation on the computer.
    open();
    await priv.handleWsMessage(accepted("c-typed", phone, await proofFor(phone, "c-typed", "")));
    assert.deepEqual(paired(), []);
    const st = runtime.getPairStatus();
    assert.equal(st.state, "confirm");
    assert.match((st as { safetyCode: string }).safetyCode, /^[0-9A-F]{5}-[0-9A-F]{5}-[0-9A-F]{5}$/);
    assert.equal(runtime.confirmPendingPair(false), true);
    assert.deepEqual(paired(), []);

    open();
    await priv.handleWsMessage(accepted("c-typed", phone, await proofFor(phone, "c-typed", "")));
    assert.equal(runtime.confirmPendingPair(true), true);
    assert.deepEqual(paired(), ["c-typed"]);
    assert.equal(runtime.confirmPendingPair(true), false);

    // 5. Scanned QR: the proof includes the secret, so the phone is paired immediately.
    open();
    const phone2 = await generateIdentityKeyPair();
    await priv.handleWsMessage(accepted("c-qr", phone2, await proofFor(phone2, "c-qr", "qr-secret-0000000")));
    assert.deepEqual(paired(), ["c-typed", "c-qr"]);
    assert.equal(runtime.getPairStatus().state, "paired");

    // 6. An expired window does not pair.
    priv.pairWindow = { code: "123456", secret: "qr-secret-0000000", expiresAt: Date.now() - 1 };
    const phone3 = await generateIdentityKeyPair();
    await priv.handleWsMessage(accepted("c-late", phone3, await proofFor(phone3, "c-late", "qr-secret-0000000")));
    assert.deepEqual(paired(), ["c-typed", "c-qr"]);
  } finally {
    await runtime.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a restarted daemon asks the phone to redo the handshake instead of accepting old frames", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sess-reset-"));
  const homeDir = path.join(tmp, "home");
  const clientKp = await generateIdentityKeyPair();
  const clientId = "phone-reset";
  let runtime = new DaemonRuntime(homeDir);
  try {
    const info = await runtime.start({ disableAcp: true });
    const pair = (rt: DaemonRuntime) =>
      (rt as unknown as { identity: { pairedClients: unknown[] } }).identity.pairedClients.push({
        clientId,
        clientName: "iPhone",
        publicJwk: clientKp.publicJwk,
        pairedAt: new Date().toISOString()
      });
    pair(runtime);
    const first = await openTestSession(runtime, info.deviceId, clientId, clientKp);
    const stale = await first.frame({ kind: "rpc.req", reqId: "r1", method: "device.ping", params: {} });
    await runtime.stop();

    runtime = new DaemonRuntime(homeDir);
    await runtime.start({ disableAcp: true });
    pair(runtime);
    const outbox: EncryptedEnvelope[] = [];
    const calls: string[] = [];
    const priv = runtime as unknown as {
      sendRoutedEnvelope: (cid: string, env: EncryptedEnvelope) => boolean;
      dispatchRpc: (method: string) => Promise<unknown>;
      handleWsMessage: (text: string) => Promise<void>;
    };
    priv.sendRoutedEnvelope = (_cid, env) => {
      outbox.push(env);
      return true;
    };
    priv.dispatchRpc = async (method) => {
      calls.push(method);
      return {};
    };
    await priv.handleWsMessage(stale);
    assert.deepEqual(calls, []);
    assert.equal(outbox.length, 1);
    const reset = await openHandshake(first.staticKey, outbox[0], info.deviceId, clientId, "d2c");
    assert.equal(reset.t, "reset");
    assert.equal(reset.sid, first.session.sid);
  } finally {
    await runtime.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the daemon announces gzip and compresses only for phones that announced it too", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sess-caps-"));
  const clientKp = await generateIdentityKeyPair();
  const clientId = "phone-caps";
  const runtime = new DaemonRuntime(path.join(tmp, "home"));
  try {
    const info = await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      identity: { pairedClients: unknown[] };
      clientSessions: Map<string, { bySid: Map<string, { compressesOutbound: boolean }> }>;
    };
    priv.identity.pairedClients.push({
      clientId,
      clientName: "iPhone",
      publicJwk: clientKp.publicJwk,
      pairedAt: new Date().toISOString()
    });
    const daemonSide = (sid: string) => priv.clientSessions.get(clientId)?.bySid.get(sid);

    // A phone on a build without capabilities (or a browser that cannot gunzip) says nothing:
    // the daemon must keep sending it plain frames.
    const legacy = await openTestSession(runtime, info.deviceId, clientId, clientKp);
    assert.deepEqual(legacy.ack.t === "ack" ? legacy.ack.caps : null, ["gzip"]);
    assert.equal(daemonSide(legacy.session.sid)?.compressesOutbound, false);

    const modern = await openTestSession(runtime, info.deviceId, clientId, clientKp, ["gzip"]);
    assert.equal(daemonSide(modern.session.sid)?.compressesOutbound, true);
    assert.equal(modern.session.compressesOutbound, true);
  } finally {
    await runtime.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stale peer.offline arriving during an RPC still delivers direct rpc.res while suppressing broadcasts", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-peer-offline-race-"));
  const clientKp = await generateIdentityKeyPair();
  const clientId = "phone-race";
  const runtime = new DaemonRuntime(path.join(tmp, "home"));
  try {
    const info = await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      identity: { pairedClients: unknown[] };
      ws: { readyState: number } | null;
      handleWsMessage: (text: string) => Promise<void>;
      dispatchRpc: (method: string) => Promise<unknown>;
      broadcastEvent: (event: string, data: unknown) => Promise<void>;
      sendRoutedEnvelope: (cid: string, env: EncryptedEnvelope) => boolean;
    };
    priv.identity.pairedClients.push({
      clientId,
      clientName: "iPhone",
      publicJwk: clientKp.publicJwk,
      pairedAt: new Date().toISOString()
    });
    const peer = await openTestSession(runtime, info.deviceId, clientId, clientKp);
    priv.ws = { readyState: 1 };

    const outbox: EncryptedEnvelope[] = [];
    priv.sendRoutedEnvelope = (_cid, env) => {
      outbox.push(env);
      return true;
    };

    // Simulate a delayed peer.offline notice arriving while the daemon is still executing the RPC
    priv.dispatchRpc = async (method) => {
      assert.equal(method, "brain.watch");
      await priv.handleWsMessage(
        JSON.stringify({ kind: "control", type: "peer.offline", clientId, ts: Date.now() })
      );
      return { items: [{ id: "m1", role: "assistant", content: "ok" }] };
    };

    const reqFrame = await peer.frame({
      kind: "rpc.req",
      reqId: "req-race-1",
      method: "brain.watch",
      params: { sessionId: "s1" }
    });
    await priv.handleWsMessage(reqFrame);

    // Direct rpc.res reply MUST still be delivered despite the racing peer.offline
    assert.equal(outbox.length, 1);
    const decrypted = await peer.session.open<{
      kind: string;
      reqId: string;
      ok: boolean;
      result: { items: Array<{ content: string }> };
    }>(outbox[0]);
    assert.equal(decrypted.kind, "rpc.res");
    assert.equal(decrypted.reqId, "req-race-1");
    assert.equal(decrypted.ok, true);
    assert.equal(decrypted.result.items[0]?.content, "ok");

    // Unsolicited broadcasts (without viaSid) remain suppressed while client is marked offline
    await priv.broadcastEvent("sessions.changed", { ts: Date.now() });
    assert.equal(outbox.length, 1);
  } finally {
    await runtime.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Codex-only side question switches to Antigravity model without Session not found and relays seamlessly on next prompt", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-switch-"));
  const homeDir = path.join(tmp, "home");
  const projDir = path.join(tmp, "proj");
  fs.mkdirSync(projDir, { recursive: true });
  const runtime = new DaemonRuntime(homeDir);
  try {
    await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      metaStore: SessionMetaStore;
      codexTranscripts: {
        appendItems: (sid: string, items: unknown[]) => void;
      };
      desktopBridge: {
        isAvailable: () => Promise<boolean>;
        getConversationState: (id: string) => Promise<{ exists: boolean }>;
        createConversation: (opts: Record<string, unknown>) => Promise<{ conversationId: string; projectId?: string }>;
        sendMessage: (input: Record<string, unknown>) => Promise<{ ok: boolean }>;
      };
      dispatchRpc: (method: string, params: Record<string, unknown>) => Promise<unknown>;
    };

    const codexSideId = "b48ea065-0896-4480-96f9-7721e61ddca8";
    const parentId = "92fb32bc-dae7-449a-b742-b31f9c6bdccb";
    priv.metaStore.update(codexSideId, {
      isSideQuestion: true,
      parentSessionId: parentId,
      customTitle: "旁路：Codex 行情梳理",
      projectName: "proj",
      projectPath: projDir,
      execPolicy: "plan",
      lastModel: "codex:gpt-6.3-astra",
      lastThoughtLevel: "high",
      codexUpdatedAt: "2026-12-28T03:39:18.035Z",
      codexThreadId: "01a2ba29-38b5-7ac1-80de-9ee4309dfe88"
    });
    priv.codexTranscripts.appendItems(codexSideId, [
      { id: "codex-u-1", role: "user", content: "先帮我分析第一轮逻辑", createdAt: "2026-12-28T03:38:00.000Z" },
      { id: "codex-a-1", role: "assistant", content: "主线集中在红利与AI", createdAt: "2026-12-28T03:39:00.000Z" }
    ]);

    const handedOffId = "99999999-1111-4222-8333-444444444444";
    const createdCalls: Array<Record<string, unknown>> = [];
    const sentPrompts: Array<Record<string, unknown>> = [];
    priv.desktopBridge = {
      isAvailable: async () => true,
      getConversationState: async (id) => ({ exists: id === handedOffId }),
      createConversation: async (opts) => {
        createdCalls.push(opts);
        return { conversationId: handedOffId, projectId: "proj-1" };
      },
      sendMessage: async (input) => {
        sentPrompts.push(input);
        return { ok: true };
      }
    };

    // Switching from Codex to Gemini on the side question (model-only patch) preserves default read-only plan
    // and must NOT fail with Session not found
    const cfgRes = (await priv.dispatchRpc("session.setConfig", {
      sessionId: codexSideId,
      model: "gemini-4-neon",
      thoughtLevel: "medium"
    })) as { config: { model: string; thoughtLevel?: string; execPolicy: string } };
    assert.equal(cfgRes.config.model, "gemini-4-neon");
    assert.equal(cfgRes.config.execPolicy, "plan", "side question remains read-only plan until manually unlocked");

    // Sending a follow-up prompt seamlessly hands off to Antigravity Desktop read-only conversation
    const promptRes = (await priv.dispatchRpc("session.prompt", {
      sessionId: codexSideId,
      text: "换 Gemini 再帮我补充风险点",
      cwd: projDir
    })) as { started: boolean; sessionId: string; relayedFromSessionId?: string };

    assert.equal(promptRes.started, true);
    assert.equal(promptRes.relayedFromSessionId, codexSideId);
    assert.equal(promptRes.sessionId, handedOffId);
    assert.equal(createdCalls[0]?.readOnly, true);
    assert.deepEqual(createdCalls[0]?.tags, ["side-question"]);

    const newMeta = priv.metaStore.get(handedOffId);
    assert.equal(newMeta.isSideQuestion, true);
    assert.equal(newMeta.parentSessionId, parentId);
    assert.equal(newMeta.execPolicy, "plan");
    assert.equal(newMeta.continuedFromSessionId, codexSideId);
    assert.equal(priv.metaStore.get(codexSideId).supersededBySessionId, handedOffId);

    const watched = (await priv.dispatchRpc("brain.watch", {
      sessionId: handedOffId,
      maxTurns: 15
    })) as { items: Array<{ content: string }> };
    assert.equal(watched.items.some((it) => it.content.includes("先帮我分析第一轮逻辑")), true);
    assert.equal(watched.items.some((it) => it.content.includes("主线集中在红利与AI")), true);

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sentPrompts[0]?.conversationId, handedOffId);
    assert.equal(sentPrompts[0]?.readOnly, true);
    assert.match(String(sentPrompts[0]?.text), /主线集中在红利与AI/);
    assert.match(String(sentPrompts[0]?.text), /换 Gemini 再帮我补充风险点/);
  } finally {
    await runtime.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sendPromptSmart falls back cleanly to AcpBridge in plan mode when Desktop send-message lacks --read-only, and remembers capability", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ro-fallback-"));
  const runtime = new DaemonRuntime(tmp);
  const sid1 = "db1c014b-2981-4554-b532-7c215b12ccd7";
  const sid2 = "ec2d125c-3a92-4665-9643-8d326c23dde8";

  const desktopSendCalls: Array<Record<string, unknown>> = [];
  const acpLoaded: string[] = [];
  const acpConfigs: Array<{ sessionId: string; patch: Record<string, unknown>; strictMode?: boolean }> = [];
  const acpPrompts: Array<{ sessionId: string; text: string }> = [];

  try {
    await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      disableAcp: boolean;
      metaStore: SessionMetaStore;
      desktopBridge: {
        isAvailable: () => Promise<boolean>;
        getConversationState: (id: string) => Promise<{ exists: boolean; updateTime?: string }>;
        sendMessage: (inp: Record<string, unknown>) => Promise<void>;
      };
      acpBridges: Map<string, unknown>;
      desktopRunningSessions: Map<string, unknown>;
      desktopSendSupportsReadOnly: boolean | null;
      sendPromptSmart: (
        sid: string,
        inp: { text: string; cwd: string }
      ) => Promise<void>;
    };
    priv.disableAcp = false;

    priv.metaStore.update(sid1, {
      isSideQuestion: true,
      execPolicy: "plan",
      lastModel: "gemini-pro-orchestrator-neon",
      projectPath: tmp
    });
    priv.metaStore.update(sid2, {
      isSideQuestion: true,
      execPolicy: "plan",
      lastModel: "gemini-pro-orchestrator-neon",
      projectPath: tmp
    });

    priv.desktopBridge = {
      isAvailable: async () => true,
      getConversationState: async () => ({ exists: true, updateTime: "2026-12-28T00:00:00Z" }),
      sendMessage: async (inp) => {
        desktopSendCalls.push(inp);
        throw new Error(
          "DesktopBridge POST /send-message failed (500): agentapi send-message failed (1): flag provided but not defined: -read-only"
        );
      }
    };

    const loadedSet = new Set<string>();
    const cfgState = new Map<string, { execPolicy: string; model: string; thoughtLevel: string }>();
    priv.acpBridges.set("antigravity", {
      hasSessionLoaded: (id: string) => loadedSet.has(id),
      loadOrResumeSession: async (id: string) => {
        acpLoaded.push(id);
        loadedSet.add(id);
        const st = { execPolicy: "default", model: "gemini-pro-orchestrator-neon", thoughtLevel: "medium" };
        cfgState.set(id, st);
        return st;
      },
      getSessionConfig: (id: string) => cfgState.get(id),
      getAppliedBackendExecPolicy: (id: string) => cfgState.get(id)?.execPolicy,
      setConfig: async (
        id: string,
        patch: Record<string, unknown>,
        opts?: { strictMode?: boolean }
      ) => {
        acpConfigs.push({ sessionId: id, patch, strictMode: opts?.strictMode });
        const cur = cfgState.get(id) ?? {
          execPolicy: "default",
          model: "gemini-pro-orchestrator-neon",
          thoughtLevel: "medium"
        };
        if (typeof patch.execPolicy === "string") cur.execPolicy = patch.execPolicy;
        if (typeof patch.model === "string") cur.model = patch.model;
        if (typeof patch.thoughtLevel === "string") cur.thoughtLevel = patch.thoughtLevel;
        cfgState.set(id, cur);
        return cur;
      },
      sendPrompt: async (id: string, inp: { text: string }) => {
        acpPrompts.push({ sessionId: id, text: inp.text });
      },
      isRunningSession: () => false,
      closeSession: async () => {},
      stop: () => {}
    });

    await priv.sendPromptSmart(sid1, { text: "请结合最新版本，合并你的改动", cwd: tmp });
    assert.equal(desktopSendCalls.length, 1);
    assert.equal(desktopSendCalls[0]?.readOnly, true);
    assert.equal(priv.desktopSendSupportsReadOnly, false);
    assert.equal(acpLoaded.includes(sid1), true);
    assert.equal(
      acpConfigs.some((c) => c.sessionId === sid1 && c.patch.execPolicy === "plan" && c.strictMode),
      true
    );
    assert.deepEqual(acpPrompts[0], {
      sessionId: sid1,
      text: "请结合最新版本，合并你的改动"
    });
    assert.equal(priv.desktopRunningSessions.size, 0);

    // Subsequent side-question turn skips the failing Desktop /send-message round-trip
    await priv.sendPromptSmart(sid2, { text: "第二轮跟进", cwd: tmp });
    assert.equal(desktopSendCalls.length, 1);
    assert.equal(acpLoaded.includes(sid2), true);
    assert.deepEqual(acpPrompts[1], {
      sessionId: sid2,
      text: "第二轮跟进"
    });
  } finally {
    await runtime.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DesktopSidecar returns HTTP 400 READ_ONLY_UNSUPPORTED when agentapi rejects --read-only", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sidecar-ro-400-"));
  const homeDir = path.join(tmp, "home");
  const agDir = path.join(homeDir, ".gemini", "antigravity");
  fs.mkdirSync(agDir, { recursive: true });

  const mockAgentApi = path.join(tmp, "mock-agentapi.mjs");
  fs.writeFileSync(
    mockAgentApi,
    `if (process.argv.includes("--read-only")) {
  console.error("flag provided but not defined: -read-only");
  process.exit(1);
}
console.log("ok");
`,
    "utf8"
  );

  let sidecar: Awaited<ReturnType<typeof startDesktopSidecarServer>> | null = null;
  try {
    sidecar = await startDesktopSidecarServer({
      homeDir,
      antigravityDir: agDir,
      lsAddress: "",
      csrfToken: "",
      agentApiBin: { file: process.execPath, prefix: [mockAgentApi] }
    });
    const client = new DesktopBridgeClient(homeDir);
    const sid = "11111111-1111-4111-8111-111111111111";

    await assert.rejects(
      () => client.sendMessage({ conversationId: sid, text: "readonly test", readOnly: true }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /\(400\)/);
        assert.match(msg, /Read-only CLI prompt execution is not supported by agentapi/);
        return true;
      }
    );

    await client.sendMessage({ conversationId: sid, text: "normal test", readOnly: false });
  } finally {
    if (sidecar) await sidecar.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sendPromptSmart recovers and injects pending continued-snapshot context after earlier failed handoff or blank-session turns", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-handoff-recover-"));
  const homeDir = path.join(tmp, "home");
  const brainRoot = path.join(tmp, "brain");
  const sid = "db1c014b-2981-4554-b532-7c215b12ccd7";
  const parentCodexId = "b48ea065-0896-4480-96f9-7721e61ddca8";
  const prevBrainEnv = process.env.AGY_BRAIN_DIR;
  process.env.AGY_BRAIN_DIR = brainRoot;

  // Simulate legacy/failed handoff where Antigravity transcript only has blank-session turns
  // without any <AGY_LINK_CHANNEL> / [旁路分支提问 / Side Question] context block delivered yet.
  const txDir = path.join(brainRoot, sid, ".system_generated", "logs");
  fs.mkdirSync(txDir, { recursive: true });
  fs.writeFileSync(
    path.join(txDir, "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\n/plan 继续\n</USER_REQUEST>"
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "这是一个全新的空白会话，里面没有你之前的对话记录"
      })
    ].join("\n") + "\n",
    "utf8"
  );

  const runtime = new DaemonRuntime(homeDir);
  const sentPrompts: Array<{ sessionId: string; text: string }> = [];

  try {
    await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      disableAcp: boolean;
      metaStore: SessionMetaStore;
      saveContinuedSnapshot: (
        id: string,
        items: Array<{ id: string; role: "user" | "assistant"; content: string }>
      ) => void;
      acpBridges: Map<string, unknown>;
      desktopBridge: {
        isAvailable: () => Promise<boolean>;
      };
      sendPromptSmart: (sid: string, inp: { text: string; cwd: string }) => Promise<void>;
    };
    priv.disableAcp = false;
    priv.desktopBridge = { isAvailable: async () => false };

    priv.saveContinuedSnapshot(sid, [
      { id: "cont-u1", role: "user", content: "学长今天的帖子分析一下下一轮行情核心主线" },
      { id: "cont-a1", role: "assistant", content: "核心主线聚焦网络安全、金融科技与机器人" }
    ]);
    priv.metaStore.update(sid, {
      isSideQuestion: true,
      execPolicy: "plan",
      continuedFromSessionId: parentCodexId,
      continuedFromCount: 2,
      lastModel: "gemini-pro-orchestrator-neon",
      projectPath: tmp
    });

    const loadedSet = new Set<string>();
    const cfgState = new Map<string, { execPolicy: string; model: string; thoughtLevel: string }>();
    priv.acpBridges.set("antigravity", {
      hasSessionLoaded: (id: string) => loadedSet.has(id),
      loadOrResumeSession: async (id: string) => {
        loadedSet.add(id);
        const st = { execPolicy: "plan", model: "gemini-pro-orchestrator-neon", thoughtLevel: "high" };
        cfgState.set(id, st);
        return st;
      },
      getSessionConfig: (id: string) => cfgState.get(id),
      getAppliedBackendExecPolicy: (id: string) => cfgState.get(id)?.execPolicy,
      setConfig: async (id: string, patch: Record<string, unknown>) => {
        const cur = cfgState.get(id) ?? {
          execPolicy: "plan",
          model: "gemini-pro-orchestrator-neon",
          thoughtLevel: "high"
        };
        if (typeof patch.execPolicy === "string") cur.execPolicy = patch.execPolicy;
        cfgState.set(id, cur);
        return cur;
      },
      sendPrompt: async (id: string, inp: { text: string }) => {
        sentPrompts.push({ sessionId: id, text: inp.text });
      },
      isRunningSession: () => false,
      closeSession: async () => {},
      stop: () => {}
    });

    await priv.sendPromptSmart(sid, { text: "继续", cwd: tmp });
    assert.equal(sentPrompts.length, 1);
    assert.match(sentPrompts[0]!.text, /\[旁路分支提问 \/ Side Question\]/);
    assert.match(sentPrompts[0]!.text, /忽略前面关于空白会话的判断/);
    assert.match(sentPrompts[0]!.text, /核心主线聚焦网络安全、金融科技与机器人/);
    assert.match(sentPrompts[0]!.text, /旁路问题：继续/);
    assert.equal(priv.metaStore.get(sid).continuedContextDelivered, true);

    // Subsequent turn after delivery succeeds does NOT re-inject the huge ancestor history
    await priv.sendPromptSmart(sid, { text: "再展开讲讲机器人", cwd: tmp });
    assert.equal(sentPrompts.length, 2);
    assert.equal(sentPrompts[1]!.text, "再展开讲讲机器人");
  } finally {
    if (prevBrainEnv === undefined) {
      delete process.env.AGY_BRAIN_DIR;
    } else {
      process.env.AGY_BRAIN_DIR = prevBrainEnv;
    }
    await runtime.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AcpBridge forwards permission requests on side questions to phone instead of silently cancelling", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-side-perm-"));
  const store = new SessionMetaStore(tmp);
  const sid = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  store.update(sid, {
    isSideQuestion: true,
    execPolicy: "plan",
    projectPath: tmp
  });

  const events: Array<{ name: string; data: Record<string, unknown> }> = [];
  const written: Array<Record<string, unknown>> = [];
  const notifier = new NotifierService(() => ({
    enabled: false,
    notifyOnDone: false,
    notifyOnError: false,
    notifyOnPermission: false,
    feishuWebhook: "",
    wecomWebhook: "",
    barkUrl: "",
    customWebhook: ""
  }));

  const bridge = new AcpBridge(
    () => "agy",
    store,
    notifier,
    {
      onSessionEvent: (name, data) => events.push({ name, data: data as Record<string, unknown> }),
      getInstalledSkills: () => [],
      defaultExecPolicy: () => "plan"
    },
    "antigravity"
  );

  try {
    const priv = bridge as unknown as {
      handlePermissionRequest: (rpcId: number, params: Record<string, unknown>) => Promise<void>;
      writeJsonLine: (obj: Record<string, unknown>) => void;
    };
    priv.writeJsonLine = (obj) => {
      written.push(obj);
    };

    const reqPromise = priv.handlePermissionRequest(77, {
      sessionId: sid,
      title: "Check recent conversations and workspaces",
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" }
      ]
    });

    const permEvent = events.find((e) => e.name === "permission.request");
    assert.ok(permEvent, "side-question permission request must be forwarded to the phone");
    assert.equal(written.length, 0, "must wait for phone approval rather than silently cancelling");

    const reqId = String(permEvent.data.requestId);
    assert.equal(bridge.respondPermission(reqId, "allow_once"), true);
    await reqPromise;
    assert.deepEqual(written[0]?.result, {
      outcome: { outcome: "selected", optionId: "allow_once" }
    });
  } finally {
    bridge.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cleanUserInput strips ACP /plan prefix combined with side-question relay wrapper", () => {
  const raw =
    "<USER_REQUEST>\n" +
    "/plan [旁路分支提问 / Side Question]\n" +
    "请针对末尾的「旁路问题」仅做只读检索、分析与简明作答。\n\n" +
    "## 历史对话摘要\n[用户]: 前情\n\n" +
    "旁路问题：继续\n" +
    "</USER_REQUEST>";
  assert.equal(cleanUserInput(raw), "继续");
});

test("side questions default to plan read-only and allow manual unlock to auto or ask via session.setConfig", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-side-unlock-"));
  const runtime = new DaemonRuntime(tmp);
  const agySideSid = "12121212-1212-4212-8212-121212121212";
  const codexSideSid = "34343434-3434-4434-8434-343434343434";

  const desktopSendCalls: Array<Record<string, unknown>> = [];
  const acpCalls: Array<{ op: string; sid: string; payload?: unknown }> = [];

  try {
    await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      disableAcp: boolean;
      metaStore: SessionMetaStore;
      desktopBridge: {
        isAvailable: () => Promise<boolean>;
        getConversationState: (id: string) => Promise<{ exists: boolean; updateTime?: string }>;
        sendMessage: (inp: Record<string, unknown>) => Promise<void>;
      };
      acpBridges: Map<string, unknown>;
      dispatchRpc: (
        method: string,
        params: Record<string, unknown>
      ) => Promise<{ config: { execPolicy: string; executionChannel?: string } }>;
      sendPromptSmart: (sid: string, inp: { text: string; cwd: string }) => Promise<void>;
    };
    priv.disableAcp = false;
    priv.desktopBridge = {
      isAvailable: async () => true,
      getConversationState: async () => ({ exists: true, updateTime: "2026-12-28T00:00:00Z" }),
      sendMessage: async (inp) => {
        desktopSendCalls.push(inp);
      }
    };

    const loadedSet = new Set<string>();
    const cfgState = new Map<string, { execPolicy: string; model: string; thoughtLevel: string }>();
    const appliedBackend = new Map<string, string>();
    priv.acpBridges.set("antigravity", {
      hasSessionLoaded: (id: string) => loadedSet.has(id),
      loadOrResumeSession: async (id: string) => {
        loadedSet.add(id);
        const st = {
          execPolicy: "plan",
          model: "gemini-pro-orchestrator-neon",
          thoughtLevel: "high"
        };
        cfgState.set(id, st);
        appliedBackend.set(id, "plan");
        acpCalls.push({ op: "load", sid: id });
        return st;
      },
      getSessionConfig: (id: string) => cfgState.get(id),
      getAppliedBackendExecPolicy: (id: string) => appliedBackend.get(id),
      setConfig: async (
        id: string,
        patch: { execPolicy?: string; model?: string; thoughtLevel?: string }
      ) => {
        acpCalls.push({ op: "setConfig", sid: id, payload: patch });
        const cur = cfgState.get(id) ?? {
          execPolicy: "plan",
          model: "gemini-pro-orchestrator-neon",
          thoughtLevel: "high"
        };
        if (patch.execPolicy) {
          cur.execPolicy = patch.execPolicy;
          appliedBackend.set(id, patch.execPolicy);
        }
        if (patch.model) cur.model = patch.model;
        if (patch.thoughtLevel) cur.thoughtLevel = patch.thoughtLevel;
        cfgState.set(id, cur);
        return { ...cur, executionChannel: "acp" };
      },
      sendPrompt: async (id: string, inp: { text: string }) => {
        acpCalls.push({ op: "prompt", sid: id, payload: inp.text });
      },
      isRunningSession: () => false,
      closeSession: async () => {},
      stop: () => {}
    });

    // Side questions start in read-only "plan" by default
    priv.metaStore.update(agySideSid, {
      isSideQuestion: true,
      execPolicy: "plan",
      lastModel: "gemini-pro-orchestrator-neon",
      projectPath: tmp
    });
    priv.metaStore.update(codexSideSid, {
      isSideQuestion: true,
      execPolicy: "plan",
      lastModel: "codex:gpt-6.3-high",
      codexUpdatedAt: "2026-12-28T00:00:00.000Z",
      projectPath: tmp
    });

    // Manually unlock Antigravity side question to "auto"
    const unlockAgy = await priv.dispatchRpc("session.setConfig", {
      sessionId: agySideSid,
      execPolicy: "auto"
    });
    assert.equal(unlockAgy.config.execPolicy, "auto");
    assert.equal(priv.metaStore.get(agySideSid).execPolicy, "auto");

    // Subsequent prompt routes via ACP in "auto" mode (does not stay stuck on Desktop readOnly stub)
    await priv.sendPromptSmart(agySideSid, { text: "执行修改", cwd: tmp });
    assert.equal(desktopSendCalls.length, 0);
    assert.equal(
      acpCalls.some((c) => c.op === "prompt" && c.sid === agySideSid && c.payload === "执行修改"),
      true
    );
    assert.equal(appliedBackend.get(agySideSid), "auto");

    // Can switch back to read-only "plan" cleanly
    const relockAgy = await priv.dispatchRpc("session.setConfig", {
      sessionId: agySideSid,
      execPolicy: "plan"
    });
    assert.equal(relockAgy.config.execPolicy, "plan");
    assert.equal(priv.metaStore.get(agySideSid).execPolicy, "plan");

    // Codex side question can also be manually unlocked to "auto"
    const unlockCodex = await priv.dispatchRpc("session.setConfig", {
      sessionId: codexSideSid,
      execPolicy: "auto"
    });
    assert.equal(unlockCodex.config.execPolicy, "auto");
    assert.equal(priv.metaStore.get(codexSideSid).execPolicy, "auto");
  } finally {
    await runtime.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("re-subscribing the same client and session reuses the active BrainWatcher state without unwatch churn", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-resub-watch-test-"));
  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  const homeDir = path.join(tmp, "home");
  const brainDir = path.join(tmp, ".gemini", "antigravity", "brain");
  const projDir = path.join(tmp, "proj");
  const sid = "11111111-2222-4333-8444-555555555555";
  const logsDir = path.join(brainDir, sid, ".system_generated", "logs");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, "config.json"),
    JSON.stringify({
      relayUrl: "ws://127.0.0.1:1/ws",
      workspaceRoots: [projDir],
      defaultCwd: projDir,
      agyBin: "/usr/bin/true"
    })
  );
  fs.writeFileSync(
    path.join(logsDir, "transcript.jsonl"),
    JSON.stringify({
      step_index: 1,
      type: "USER_INPUT",
      created_at: new Date().toISOString(),
      content: "hello"
    }) + "\n"
  );

  process.env.AGY_BRAIN_DIR = brainDir;
  const runtime = new DaemonRuntime(homeDir);
  await runtime.start({ disableAcp: true });
  try {
    const priv = runtime as unknown as {
      brainWatcher: {
        unwatch: (convId: string) => void;
        activeWatches: Map<string, { listeners: Map<symbol, unknown> }>;
      };
      subscribeClientToBrainWatch: (
        clientId: string,
        sessionId: string,
        options?: { skipInitial?: boolean; maxTurns?: number }
      ) => { watchToken: string };
      unsubscribeClientBrainWatch: (
        clientId: string,
        sessionId: string,
        expectedToken?: string
      ) => void;
    };

    const origUnwatch = priv.brainWatcher.unwatch.bind(priv.brainWatcher);
    let unwatchCalls = 0;
    priv.brainWatcher.unwatch = (convId: string) => {
      unwatchCalls += 1;
      origUnwatch(convId);
    };

    const first = priv.subscribeClientToBrainWatch("client-a", sid, { skipInitial: true });
    const stateBefore = priv.brainWatcher.activeWatches.get(sid);
    assert.ok(stateBefore);
    assert.equal(stateBefore.listeners.size, 1);

    const second = priv.subscribeClientToBrainWatch("client-a", sid, { skipInitial: true });
    const stateAfter = priv.brainWatcher.activeWatches.get(sid);
    assert.equal(stateAfter, stateBefore);
    assert.equal(stateAfter?.listeners.size, 1);
    assert.equal(unwatchCalls, 0);
    assert.notEqual(second.watchToken, first.watchToken);

    priv.unsubscribeClientBrainWatch("client-a", sid, second.watchToken);
    assert.equal(unwatchCalls, 1);
    assert.equal(priv.brainWatcher.activeWatches.has(sid), false);
  } finally {
    await runtime.stop();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
