import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startDesktopSidecarServer } from "../desktop-sidecar.js";
import { DesktopBridgeClient } from "../desktop-bridge-client.js";
import { BrainWatcher, computeUnreadState, parseAnnotationText } from "../brain-watcher.js";
import {
  extractCodexModelSlug,
  isCodexModel,
  normalizeCodexModelId,
  parseAgyModelsOutput,
  parseModelAndThought,
  resolveFullModelId
} from "../model-utils.js";
import {
  CodexTranscriptStore,
  GPT6_CODEX_FALLBACK_SLUGS,
  buildCodexExecArgs,
  detectCodexRuntime,
  formatPriorContextForCodex,
  humanizeCodexErrorMessage,
  isTransientCodexRetryNotice,
  mergeChronologicalTranscripts
} from "../codex-bridge.js";

test("DesktopSidecar + DesktopBridgeClient enforce auth, proxy ConversationService & agentapi, and never leak CSRF", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-desktop-bridge-"));
  const homeDir = path.join(tmp, ".agy-link");
  const agDir = path.join(tmp, ".gemini", "antigravity");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(agDir, { recursive: true });

  const mockCalls: Array<{ method: string; body: Record<string, unknown>; csrf: string | undefined }> = [];
  const fakeConvId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const secretCsrf = "super-secret-csrf-token-value-12345";
  let currentRunState = "RUN_STATE_RUNNING";

  const mockLs = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const ch of req) {
      chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
    }
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
    const method = (req.url || "").split("/").pop() || "";
    mockCalls.push({
      method,
      body: parsed,
      csrf: req.headers["x-antigravity-csrf-token"] as string | undefined
    });

    if (method === "CreateConversation") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          conversation: {
            id: fakeConvId,
            metadata: { projectId: parsed.projectId ?? "proj-default" }
          }
        })
      );
      return;
    }

    if (method === "GetConversation") {
      if (parsed.conversationId !== fakeConvId) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "not_found", message: "conversation not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: fakeConvId,
          metadata: { projectId: "3bb33657-041d-4367-b360-08e8ac7af994" },
          annotations: { title: "测试同步会话" },
          state: { runState: currentRunState, updateTime: "2026-12-11T05:00:00Z" }
        })
      );
      return;
    }

    if (method === "ListConversations") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          conversations: [
            {
              id: fakeConvId,
              metadata: { projectId: "3bb33657-041d-4367-b360-08e8ac7af994" },
              annotations: { title: "测试同步会话", pinned: true },
              state: { runState: currentRunState, updateTime: "2026-12-11T05:00:00Z" }
            }
          ]
        })
      );
      return;
    }

    if (method === "UpdateConversation" || method === "DeleteConversation") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const lsPort = await new Promise<number>((resolve) => {
    mockLs.listen(0, "127.0.0.1", () => {
      const addr = mockLs.address() as { port: number };
      resolve(addr.port);
    });
  });

  const agentApiLog = path.join(tmp, "agentapi_calls.jsonl");
  const mockAgentApiJs = path.join(tmp, "mock_agentapi.mjs");
  fs.writeFileSync(
    mockAgentApiJs,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(agentApiLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log("ok");
`,
    "utf8"
  );

  let handle: Awaited<ReturnType<typeof startDesktopSidecarServer>> | null = null;
  try {
    handle = await startDesktopSidecarServer({
      homeDir,
      antigravityDir: agDir,
      lsAddress: `127.0.0.1:${lsPort}`,
      csrfToken: secretCsrf,
      agentApiBin: { file: process.execPath, prefix: [mockAgentApiJs] }
    });

    // Lockfile exists with 0o600 semantics and zero CSRF leak
    const lockRaw = fs.readFileSync(handle.lockPath, "utf8");
    assert.equal(lockRaw.includes(secretCsrf), false);
    assert.equal(lockRaw.includes(String(lsPort)), false);

    // Unauthenticated request rejected 401
    const unauth = await fetch(`http://127.0.0.1:${handle.port}/health`);
    assert.equal(unauth.status, 401);
    const wrongAuth = await fetch(`http://127.0.0.1:${handle.port}/health`, {
      headers: { Authorization: "Bearer wrong-token" }
    });
    assert.equal(wrongAuth.status, 401);

    const client = new DesktopBridgeClient(homeDir);
    assert.equal(await client.isAvailable(), true);
    const health = await client.checkHealth(true);
    assert.equal(health?.ok, true);
    assert.equal(JSON.stringify(health).includes(secretCsrf), false);

    // Create conversation with projectId
    const created = await client.createConversation({
      projectId: "3bb33657-041d-4367-b360-08e8ac7af994"
    });
    assert.equal(created.conversationId, fakeConvId);
    assert.equal(created.projectId, "3bb33657-041d-4367-b360-08e8ac7af994");
    assert.equal(mockCalls[0].method, "CreateConversation");
    assert.equal(mockCalls[0].body.projectId, "3bb33657-041d-4367-b360-08e8ac7af994");
    assert.equal(mockCalls[0].csrf, secretCsrf);

    // Conversation state RUNNING -> IDLE & NOT_FOUND -> exists: false
    const st1 = await client.getConversationState(fakeConvId);
    assert.equal(st1.exists, true);
    assert.equal(st1.runState, "RUN_STATE_RUNNING");
    currentRunState = "RUN_STATE_IDLE";
    const st2 = await client.getConversationState(fakeConvId);
    assert.equal(st2.exists, true);
    assert.equal(st2.runState, "RUN_STATE_IDLE");

    const stMissing = await client.getConversationState("99999999-9999-4999-8999-999999999999");
    assert.equal(stMissing.exists, false);

    // List conversations returns live Desktop states cleanly
    const listed = await client.listConversations();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, fakeConvId);
    assert.equal(listed[0].runState, "RUN_STATE_IDLE");
    assert.equal(listed[0].pinned, true);

    // Send message with PNG image attachment & verify mock agentapi args (and no rawOutput field)
    const tinyPngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    const sent = await client.sendMessage({
      conversationId: fakeConvId,
      text: "请同步分析",
      model: "gemini-4-neon",
      images: [{ mimeType: "image/png", dataBase64: tinyPngB64 }]
    });
    assert.equal(sent.ok, true);
    assert.equal("rawOutput" in sent, false);
    assert.equal(sent.attachedPaths.length, 1);
    assert.ok(fs.existsSync(sent.attachedPaths[0]));
    assert.ok(
      sent.attachedPaths[0].startsWith(
        path.join(agDir, "brain", fakeConvId, ".user_uploaded")
      )
    );

    const agentCalls = fs
      .readFileSync(agentApiLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    assert.equal(agentCalls.length, 1);
    assert.deepEqual(agentCalls[0].slice(0, 4), [
      "send-message",
      "--as-user",
      "--model=gemini-4-neon",
      "--"
    ]);
    assert.equal(agentCalls[0][4], fakeConvId);
    assert.ok(agentCalls[0][5].includes("请同步分析"));
    assert.ok(agentCalls[0][5].includes(`[Attached image: ${sent.attachedPaths[0]}]`));

    // Reject non-UUID conversationId
    await assert.rejects(() =>
      client.sendMessage({ conversationId: "../escape", text: "hi" })
    );

    // Update conversation annotations
    const upd = await client.updateConversation(fakeConvId, {
      pinned: true,
      title: "新标题"
    });
    assert.equal(upd.ok, true);
    assert.equal(mockCalls.at(-1)?.method, "UpdateConversation");
    assert.deepEqual(mockCalls.at(-1)?.body.annotations, {
      title: "新标题",
      pinned: true
    });

    // Lockfile cleaned on close
    const lp = handle.lockPath;
    await handle.close();
    handle = null;
    assert.equal(fs.existsSync(lp), false);
    assert.equal(await client.isAvailable(), false);

    // Stale lock with dead PID is ignored cleanly
    fs.writeFileSync(
      lp,
      JSON.stringify({ pid: 99999999, port: 65000, token: "dead", startedAt: "", hasAgentApi: true, hasConversationService: true }),
      "utf8"
    );
    assert.equal(await client.isAvailable(), false);
  } finally {
    if (handle) await handle.close();
    await new Promise<void>((resolve) => mockLs.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher resolves project configs from JSON and upgrades empty watch dynamically to transcript_full.jsonl", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bw-proj-"));
  try {
    const brainDir = path.join(tmp, "antigravity", "brain");
    const projectsDir = path.join(tmp, "config", "projects");
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(projectsDir, { recursive: true });

    const projPath = "/Users/example/Projects/问题排查";

    fs.writeFileSync(
      path.join(projectsDir, "proj-1.json"),
      JSON.stringify({
        id: "3bb33657-041d-4367-b360-08e8ac7af994",
        name: "问题排查",
        projectResources: {
          resources: [{ folderUri: `file://${encodeURI(projPath)}` }]
        }
      }),
      "utf8"
    );

    const watcher = new BrainWatcher(brainDir, projectsDir);
    const matched = watcher.getProjectForPath(projPath);
    assert.equal(matched?.projectId, "3bb33657-041d-4367-b360-08e8ac7af994");
    assert.equal(matched?.projectName, "问题排查");
    assert.equal(watcher.getProjectForPath("/var/folders/xx/tmp"), null);

    const convId = "44444444-5555-4666-8777-888888888888";
    const emitted: Array<{ role: string; content: string }> = [];
    const { initial } = watcher.watch(
      convId,
      (items) => {
        for (const it of items) {
          emitted.push({ role: it.role, content: it.content });
        }
      },
      { skipInitial: true }
    );
    assert.equal(initial.length, 0);
    assert.equal(watcher.isWatching(convId), true);

    const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript_full.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "桌面同步测试" }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "DESKTOP_SYNC_OK" })
      ].join("\n") + "\n",
      "utf8"
    );

    watcher.flush(convId);
    watcher.unwatchAll();

    assert.equal(emitted.length, 2);
    assert.equal(emitted[0].role, "user");
    assert.equal(emitted[0].content, "桌面同步测试");
    assert.equal(emitted[1].role, "assistant");
    assert.equal(emitted[1].content, "DESKTOP_SYNC_OK");

    // Verify mid-stream upgrade when transcript.jsonl has already emitted step 0 and transcript_full.jsonl appears
    const convId2 = "55555555-6666-4777-8888-999999999999";
    const logsDir2 = path.join(brainDir, convId2, ".system_generated", "logs");
    fs.mkdirSync(logsDir2, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir2, "transcript.jsonl"),
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "第一句" }) + "\n",
      "utf8"
    );
    const emitted2: Array<{ role: string; content: string }> = [];
    watcher.watch(convId2, (items) => {
      for (const it of items) emitted2.push({ role: it.role, content: it.content });
    });
    fs.writeFileSync(
      path.join(logsDir2, "transcript_full.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "第一句" }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "全量回复" })
      ].join("\n") + "\n",
      "utf8"
    );
    watcher.flush(convId2);
    watcher.unwatchAll();
    assert.equal(emitted2.length, 1);
    assert.equal(emitted2[0].role, "assistant");
    assert.equal(emitted2[0].content, "全量回复");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Codex model helpers, runtime detection, and transcript store merge cleanly", () => {
  assert.equal(isCodexModel("codex"), true);
  assert.equal(isCodexModel("codex:gpt-6-astra"), true);
  assert.equal(isCodexModel("gemini-4-neon"), false);
  assert.equal(resolveFullModelId("codex", "xhigh"), "codex");
  assert.deepEqual(parseModelAndThought("Codex (gpt-6-astra)"), {
    model: "codex",
    thoughtLevel: undefined
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-test-"));
  const origBin = process.env.AGY_LINK_CODEX_BIN;
  try {
    const fakeCodex = path.join(tmp, "codex");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\necho Not logged in\n", { mode: 0o755 });
    process.env.AGY_LINK_CODEX_BIN = fakeCodex;

    const codexHome = path.join(tmp, "codex-home");
    fs.mkdirSync(codexHome, { recursive: true });
    assert.equal(detectCodexRuntime(codexHome).available, false);

    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      'model_provider = "custom"\nmodel = "gpt-6-astra"\n',
      "utf8"
    );
    const detected = detectCodexRuntime(codexHome);
    assert.equal(detected.available, true);
    assert.equal(detected.configuredModel, "gpt-6-astra");
    assert.deepEqual(detected.modelOption, {
      id: "codex",
      name: "Codex (gpt-6-astra)"
    });

    const agyHome = path.join(tmp, "agy-home");
    const store = new CodexTranscriptStore(agyHome);
    store.appendItems("sess-1", [
      {
        id: "cx-u1",
        role: "user",
        content: "Review patch",
        createdAt: "2026-12-11T10:05:00Z"
      },
      {
        id: "cx-a1",
        role: "assistant",
        content: "LGTM",
        model: "gpt-6-astra",
        createdAt: "2026-12-11T10:05:08Z"
      }
    ]);
    const primary = [
      {
        id: "br-1",
        role: "user" as const,
        content: "Initial prompt",
        createdAt: "2026-12-11T10:00:00Z"
      }
    ];
    const merged = mergeChronologicalTranscripts(primary, store.readItems("sess-1"));
    assert.deepEqual(
      merged.map((i) => i.id),
      ["br-1", "cx-u1", "cx-a1"]
    );
    const ctx = formatPriorContextForCodex(primary);
    assert.match(ctx, /Initial prompt/);

    store.deleteSession("sess-1");
    assert.equal(store.readItems("sess-1").length, 0);
  } finally {
    if (origBin === undefined) delete process.env.AGY_LINK_CODEX_BIN;
    else process.env.AGY_LINK_CODEX_BIN = origBin;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseAnnotationText, computeUnreadState, and model-utils accurately sync unread and model state", () => {
  const ann = parseAnnotationText(
    'title:"Demo" last_user_view_time:{seconds:1796966428 nanos:500000000} marked_as_unread:false',
    Date.parse("2026-12-11T05:20:29Z")
  );
  assert.equal(ann.title, "Demo");
  assert.equal(ann.markedAsUnread, false);
  assert.ok((ann.lastUserViewMs ?? 0) > 1_796_966_428_000);

  // Reply finished after view -> unread is true (even though marked_as_unread:false was written before reply)
  assert.equal(
    computeUnreadState({
      running: false,
      updatedAtMs: Date.parse("2026-12-11T05:24:00Z"),
      lastUserViewMs: Date.parse("2026-12-11T05:20:28Z"),
      markedAsUnread: false,
      annotationMtimeMs: Date.parse("2026-12-11T05:20:29Z")
    }),
    true
  );

  // Running session suppresses unread dot
  assert.equal(
    computeUnreadState({
      running: true,
      updatedAtMs: Date.parse("2026-12-11T05:24:00Z"),
      lastUserViewMs: Date.parse("2026-12-11T05:20:28Z")
    }),
    false
  );

  // Viewed in PWA after update -> read
  assert.equal(
    computeUnreadState({
      running: false,
      updatedAtMs: Date.parse("2026-12-11T05:24:00Z"),
      lastUserViewMs: Date.parse("2026-12-11T05:20:28Z"),
      pwaLastViewedAt: "2026-12-11T05:24:10Z"
    }),
    false
  );

  // Explicitly marked unread in PWA -> unread even after viewing
  assert.equal(
    computeUnreadState({
      running: false,
      updatedAtMs: Date.parse("2026-12-11T05:24:00Z"),
      lastUserViewMs: Date.parse("2026-12-11T05:25:00Z"),
      pwaLastViewedAt: "2026-12-11T05:25:10Z",
      pwaMarkedAsUnread: true,
      pwaMarkedAsUnreadAt: Date.parse("2026-12-11T05:26:00Z")
    }),
    true
  );

  // Explicitly marked read in PWA after desktop marked_as_unread -> read
  assert.equal(
    computeUnreadState({
      running: false,
      updatedAtMs: Date.parse("2026-12-11T05:24:00Z"),
      lastUserViewMs: Date.parse("2026-12-11T05:20:00Z"),
      markedAsUnread: true,
      annotationMtimeMs: Date.parse("2026-12-11T05:24:30Z"),
      pwaLastViewedAt: "2026-12-11T05:25:00Z",
      pwaMarkedAsUnread: false,
      pwaMarkedAsUnreadAt: Date.parse("2026-12-11T05:25:00Z")
    }),
    false
  );

  assert.deepEqual(parseModelAndThought("gemini-4-hydrogen-tiered-high"), {
    model: "gemini-4-hydrogen",
    thoughtLevel: "high"
  });
  assert.deepEqual(parseModelAndThought("Gemini 4 Neon (High)"), {
    model: "gemini-4-neon",
    thoughtLevel: "high"
  });
  assert.deepEqual(parseModelAndThought("Gemini Neon (High)"), {
    model: "gemini-4-neon",
    thoughtLevel: "high"
  });
  assert.deepEqual(parseModelAndThought("Gemini Helium (Medium)"), {
    model: "gemini-helium",
    thoughtLevel: "medium"
  });
  assert.deepEqual(parseModelAndThought("claude-opus-5-5-medium"), {
    model: "claude-opus-5-5",
    thoughtLevel: "medium"
  });

  const parsedCli = parseAgyModelsOutput(
    "gemini-4-neon-high             Gemini 4 Neon (High)\n" +
      "gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)\n" +
      "claude-opus-5-5-high           Claude Opus 5.5 (High)\n"
  );
  assert.equal(parsedCli.baseModels.length, 2);
  assert.equal(
    resolveFullModelId("claude-opus-5-5", "xhigh", parsedCli.fullModelIds),
    "claude-opus-5-5-high"
  );

  // Transcript model extraction honors USER_SETTINGS_CHANGE over earlier PLANNER_RESPONSE
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-model-tx-"));
  try {
    const convId = "66666666-7777-4888-9999-aaaaaaaaaaaa";
    const logsDir = path.join(tmp, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript_full.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-11T05:20:00Z",
          model: "gemini-4-hydrogen-tiered-high",
          content: "ok"
        }),
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-12-11T05:27:00Z",
          content:
            "<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini 4 Hydrogen (High) to Gemini 4 Neon (High).\n</USER_SETTINGS_CHANGE>"
        })
      ].join("\n") + "\n",
      "utf8"
    );
    const bw = new BrainWatcher(tmp);
    const ms = bw.getConversationModelState(convId);
    assert.equal(ms.model, "gemini-4-neon");
    assert.equal(ms.thoughtLevel, "high");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Codex model helpers, runtime detection, and transcript store merge cleanly", () => {
  assert.equal(isCodexModel("codex"), true);
  assert.equal(isCodexModel("codex:gpt-6-astra"), true);
  assert.equal(isCodexModel("gemini-4-neon"), false);
  assert.equal(resolveFullModelId("codex", "xhigh"), "codex");
  assert.deepEqual(parseModelAndThought("Codex (gpt-6-astra)"), {
    model: "codex",
    thoughtLevel: undefined
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-test-"));
  const origBin = process.env.AGY_LINK_CODEX_BIN;
  try {
    const fakeCodex = path.join(tmp, "codex");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\necho Not logged in\n", { mode: 0o755 });
    process.env.AGY_LINK_CODEX_BIN = fakeCodex;

    const codexHome = path.join(tmp, "codex-home");
    fs.mkdirSync(codexHome, { recursive: true });
    assert.equal(detectCodexRuntime(codexHome).available, false);

    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      'model_provider = "custom"\nmodel = "gpt-6-astra"\n',
      "utf8"
    );
    const detected = detectCodexRuntime(codexHome);
    assert.equal(detected.available, true);
    assert.equal(detected.configuredModel, "gpt-6-astra");
    assert.deepEqual(detected.modelOption, {
      id: "codex",
      name: "Codex (gpt-6-astra)"
    });

    const agyHome = path.join(tmp, "agy-home");
    const store = new CodexTranscriptStore(agyHome);
    store.appendItems("sess-1", [
      {
        id: "cx-u1",
        role: "user",
        content: "Review patch",
        createdAt: "2026-12-11T10:05:00Z"
      },
      {
        id: "cx-a1",
        role: "assistant",
        content: "LGTM",
        model: "gpt-6-astra",
        createdAt: "2026-12-11T10:05:08Z"
      }
    ]);
    const primary = [
      {
        id: "br-1",
        role: "user" as const,
        content: "Initial prompt",
        createdAt: "2026-12-11T10:00:00Z"
      }
    ];
    const merged = mergeChronologicalTranscripts(primary, store.readItems("sess-1"));
    assert.deepEqual(
      merged.map((i) => i.id),
      ["br-1", "cx-u1", "cx-a1"]
    );
    const ctx = formatPriorContextForCodex(primary);
    assert.match(ctx, /Initial prompt/);

    store.deleteSession("sess-1");
    assert.equal(store.readItems("sess-1").length, 0);
  } finally {
    if (origBin === undefined) delete process.env.AGY_LINK_CODEX_BIN;
    else process.env.AGY_LINK_CODEX_BIN = origBin;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("GPT-6 Codex models preserve specific codex:<slug> IDs, discover catalog entries, and pass -c model", () => {
  assert.equal(extractCodexModelSlug("codex"), null);
  assert.equal(extractCodexModelSlug("codex:local"), null);
  assert.equal(extractCodexModelSlug("codex:gpt-6.3-astra"), "gpt-6.3-astra");
  assert.equal(normalizeCodexModelId("codex"), "codex");
  assert.equal(normalizeCodexModelId("codex:gpt-6.3-astra"), "codex:gpt-6.3-astra");
  assert.deepEqual(parseModelAndThought("codex:gpt-6.3-astra"), {
    model: "codex:gpt-6.3-astra",
    thoughtLevel: undefined
  });
  assert.equal(resolveFullModelId("codex:gpt-6.3-astra", "high"), "codex:gpt-6.3-astra");

  const freshArgs = buildCodexExecArgs({
    cwd: "/tmp",
    thoughtLevel: "high",
    execPolicy: "auto",
    model: "codex:gpt-6.2-sol"
  });
  assert.equal(freshArgs.explicitModel, "gpt-6.2-sol");
  assert.ok(freshArgs.args.includes("-c") && freshArgs.args.includes('model="gpt-6.2-sol"'));
  assert.equal(freshArgs.args[0], "exec");
  assert.notEqual(freshArgs.args[1], "resume");

  const resumeArgs = buildCodexExecArgs({
    cwd: "/tmp",
    threadId: "thr-123",
    thoughtLevel: "medium",
    execPolicy: "plan",
    model: "codex:gpt-6.2-sol"
  });
  assert.equal(resumeArgs.explicitModel, "gpt-6.2-sol");
  assert.equal(resumeArgs.args[0], "exec");
  assert.equal(resumeArgs.args[1], "resume");
  assert.ok(resumeArgs.args.includes('model="gpt-6.2-sol"'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-gpt6-"));
  const origBin = process.env.AGY_LINK_CODEX_BIN;
  try {
    const fakeCodex = path.join(tmp, "codex");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    process.env.AGY_LINK_CODEX_BIN = fakeCodex;

    const codexHome = path.join(tmp, "codex-home");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, "cc-switch-model-catalog.json"),
      JSON.stringify({
        models: [
          { slug: "gpt-6.4-astra", visibility: "list" },
          { slug: "gpt-6.2-astra", visibility: "list" },
          { slug: "gpt-6-astra", visibility: "list" },
          { slug: "gpt-6.2-sol", visibility: "list" },
          { slug: "gpt-6.1-sol", visibility: "list" },
          { slug: "gpt-6", visibility: "list" },
          { slug: "gpt-6.9-hidden", visibility: "hidden" },
          { slug: "gpt-5.6-sol", visibility: "list" }
        ]
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      'model_provider = "custom"\nmodel = "gpt-6.3-astra"\n',
      "utf8"
    );

    const detected = detectCodexRuntime(codexHome);
    assert.equal(detected.available, true);
    assert.deepEqual(detected.modelOption, {
      id: "codex",
      name: "Codex (gpt-6.3-astra)"
    });
    const ids = (detected.modelOptions ?? []).map((m) => m.id);
    assert.deepEqual(ids, [
      "codex:gpt-6.4-astra",
      "codex:gpt-6.3-astra",
      "codex:gpt-6.2-astra",
      "codex:gpt-6.2-sol",
      "codex:gpt-6.1-terra",
      "codex:gpt-6-luna"
    ]);
    assert.equal(GPT6_CODEX_FALLBACK_SLUGS.length, 5);
    assert.equal(
      isTransientCodexRetryNotice(
        "Reconnecting... 1/5 (stream disconnected before completion: Our servers are currently overloaded.)"
      ),
      true
    );
    assert.equal(isTransientCodexRetryNotice("exceeded retry limit, last status: 429"), false);
    assert.ok(
      humanizeCodexErrorMessage("exceeded retry limit, last status: 429 Too Many Requests").includes(
        "触发限流"
      )
    );
  } finally {
    if (origBin === undefined) delete process.env.AGY_LINK_CODEX_BIN;
    else process.env.AGY_LINK_CODEX_BIN = origBin;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
