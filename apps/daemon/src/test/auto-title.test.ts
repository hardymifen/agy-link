import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DaemonRuntime } from "../daemon-runtime.js";
import {
  deriveAutoConversationTitle,
  isUntitledConversationTitle
} from "../model-utils.js";

test("deriveAutoConversationTitle produces concise clean titles across prompts, attachments, and media replies", () => {
  assert.equal(isUntitledConversationTitle(""), true);
  assert.equal(isUntitledConversationTitle("Untitled conversation"), true);
  assert.equal(isUntitledConversationTitle("Untitled"), true);
  assert.equal(isUntitledConversationTitle("新对话"), true);
  assert.equal(isUntitledConversationTitle("登录超时问题排查"), false);

  assert.equal(
    deriveAutoConversationTitle({
      userText: "/plan 请帮我看看为什么在手机端选中 GPT 6.3 创建会话没有自动命名？"
    }),
    "为什么在手机端选中 GPT 6.3 创建会话没有自动命名"
  );

  assert.equal(
    deriveAutoConversationTitle({
      userText:
        '帮我分析这份配置\n\n<AGY_LINK_ATTACHED_FILE id="1a2b" name="config.json">\n{"a":1}\n</AGY_LINK_ATTACHED_FILE_1a2b>'
    }),
    "分析这份配置"
  );

  // Generic short media prompt upgrades cleanly once assistant reply arrives
  assert.equal(
    deriveAutoConversationTitle({
      userText: "看看这张图",
      assistantText: "**结论：数据库连接池耗尽导致网关返回 503 超时。**\n具体原因如下...",
      imageCount: 1
    }),
    "数据库连接池耗尽导致网关返回 503 超时"
  );

  // Pure image before assistant reply gets clean media title, then upgrades on assistant reply
  assert.equal(deriveAutoConversationTitle({ imageCount: 2 }), "图片分析对话");
  assert.equal(
    deriveAutoConversationTitle({
      imageCount: 1,
      assistantText: "# 订单清算对账差异分析\n共有 3 笔跨日交易未冲正。"
    }),
    "订单清算对账差异分析"
  );

  assert.equal(
    deriveAutoConversationTitle({ attachmentNames: ["季度财报汇总.xlsx"] }),
    "文件分析：季度财报汇总.xlsx"
  );
});

test("DaemonRuntime auto-titles new GPT 6.3 sessions, upgrades media titles after turn 1, and backfills existing Desktop Untitled conversations", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-autotitle-"));
  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  process.env.AGY_BRAIN_DIR = path.join(tmp, "brain");
  const runtime = new DaemonRuntime(path.join(tmp, "home"));

  try {
    await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      desktopBridge: {
        isAvailable: () => Promise<boolean>;
        listConversations: () => Promise<Array<Record<string, unknown>>>;
        getConversationState: (id: string) => Promise<Record<string, unknown>>;
        createConversation: (inp: Record<string, unknown>) => Promise<Record<string, unknown>>;
        updateConversation: (id: string, ann: Record<string, unknown>) => Promise<{ ok: boolean }>;
      };
      codexBridge: {
        detectStatus: () => { available: boolean };
        isRunning: () => boolean;
        cancelSession: () => boolean;
        runTurn: (inp: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };
      codexTranscripts: {
        appendItems: (sid: string, items: Array<Record<string, unknown>>) => void;
      };
      metaStore: {
        get: (sid: string) => { customTitle?: string; autoTitle?: string };
        update: (sid: string, patch: Record<string, unknown>) => void;
      };
      syncDesktopStatesNow: () => Promise<void>;
      dispatchRpc: (m: string, p: Record<string, unknown>, c?: string) => Promise<unknown>;
    };

    const createdCalls: Array<Record<string, unknown>> = [];
    const updatedCalls: Array<{ id: string; ann: Record<string, unknown> }> = [];
    const sidNew = "11111111-2222-4333-8444-555555555555";
    const sidEmptyFirst = "22222222-3333-4444-8555-666666666666";
    const sidHistorical = "7f97f544-6811-4444-8555-777777777777";

    let nextCreateId = sidNew;
    const desktopConvs = new Map<string, { id: string; title?: string; summary?: string; runState: string }>([
      [sidHistorical, { id: sidHistorical, title: "", summary: "", runState: "RUN_STATE_IDLE" }]
    ]);

    priv.desktopBridge = {
      isAvailable: async () => true,
      listConversations: async () => Array.from(desktopConvs.values()),
      getConversationState: async (id) => ({
        ok: true,
        exists: desktopConvs.has(id),
        conversationId: id,
        runState: "RUN_STATE_IDLE"
      }),
      createConversation: async (inp) => {
        createdCalls.push(inp);
        const id = nextCreateId;
        desktopConvs.set(id, {
          id,
          title: typeof inp.title === "string" ? inp.title : "",
          summary: "",
          runState: "RUN_STATE_IDLE"
        });
        return { ok: true, conversationId: id, projectId: "proj-1" };
      },
      updateConversation: async (id, ann) => {
        updatedCalls.push({ id, ann });
        const cur = desktopConvs.get(id);
        if (cur && typeof ann.title === "string") {
          cur.title = ann.title;
        }
        return { ok: true };
      }
    };

    priv.codexBridge.detectStatus = () => ({ available: true });
    priv.codexBridge.runTurn = async () => ({
      threadId: "th-1",
      assistantText: "**结论：移动端布局溢出已定位并修复。**",
      thinkingText: "",
      toolCalls: [],
      modelLabel: "gpt-6.3-astra"
    });

    // Case 1: Brand-new GPT 6.3 conversation created from PWA with initial seed title
    const createRes = (await priv.dispatchRpc("session.create", {
      cwd: tmp,
      model: "codex:gpt-6.3-astra",
      title: "请帮我排查多设备同步延迟问题"
    })) as { config: { sessionId: string } };
    assert.equal(createRes.config.sessionId, sidNew);
    assert.equal(createdCalls[0]?.title, "排查多设备同步延迟问题");
    assert.equal(priv.metaStore.get(sidNew).autoTitle, "排查多设备同步延迟问题");

    // Case 2: Empty untitled Desktop conversation sent an image-only GPT 6.3 prompt -> gets media title immediately, then upgrades from assistant reply!
    nextCreateId = sidEmptyFirst;
    await priv.dispatchRpc("session.create", {
      cwd: tmp,
      model: "codex:gpt-6.3-astra"
    });
    assert.equal(desktopConvs.get(sidEmptyFirst)?.title, "");

    const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    await priv.dispatchRpc("session.prompt", {
      sessionId: sidEmptyFirst,
      text: "",
      images: [{ mimeType: "image/png", dataBase64: tinyPng }],
      cwd: tmp
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      desktopConvs.get(sidEmptyFirst)?.title,
      "移动端布局溢出已定位并修复",
      "image-only GPT 6.3 turn upgrades Desktop title from assistant summary"
    );

    // Case 3: Existing historical Desktop 'Untitled conversation' (empty title & summary) with saved Codex transcript auto-backfills on sync!
    priv.codexTranscripts.appendItems(sidHistorical, [
      {
        id: "u-1",
        role: "user",
        content: "请帮我优化首页加载首屏渲染性能",
        createdAt: "2026-12-15T06:20:00.000Z"
      },
      {
        id: "a-1",
        role: "assistant",
        content: "已完成首屏关键资源预加载优化。",
        createdAt: "2026-12-15T06:20:05.000Z"
      }
    ]);
    priv.metaStore.update(sidHistorical, {
      lastModel: "codex:gpt-6.3-astra",
      codexUpdatedAt: "2026-12-15T06:20:05.000Z"
    });

    await priv.syncDesktopStatesNow();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(desktopConvs.get(sidHistorical)?.title, "优化首页加载首屏渲染性能");
    assert.equal(
      updatedCalls.some(
        (u) => u.id === sidHistorical && u.ann.title === "优化首页加载首屏渲染性能"
      ),
      true
    );

    // Verify session.list also reflects the clean title and never overwrites customTitle
    priv.metaStore.update(sidNew, { customTitle: "手动指定标题" });
    const listRes = (await priv.dispatchRpc("session.list", {})) as {
      sessions: Array<{ sessionId: string; title: string }>;
    };
    assert.equal(
      listRes.sessions.find((s) => s.sessionId === sidNew)?.title,
      "手动指定标题"
    );
    assert.equal(
      listRes.sessions.find((s) => s.sessionId === sidHistorical)?.title,
      "优化首页加载首屏渲染性能"
    );
  } finally {
    await runtime.stop();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
