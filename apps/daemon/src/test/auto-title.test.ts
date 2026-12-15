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
    const sidExistingSummary = "2e886b60-a492-4518-9264-2acfc32ff860";
    const sidExistingTitled = "92fb32bc-dae7-449a-b742-b31f9c6bdccb";
    const sidOverwrittenByV59 = "5a8e3938-0bb8-492d-9ffa-a8c860b70d46";

    let nextCreateId = sidNew;
    const desktopConvs = new Map<string, { id: string; title?: string; summary?: string; runState: string }>([
      [sidHistorical, { id: sidHistorical, title: "", summary: "", runState: "RUN_STATE_IDLE" }],
      [
        sidExistingSummary,
        {
          id: sidExistingSummary,
          title: "",
          summary: "原有的历史会话主题",
          runState: "RUN_STATE_IDLE"
        }
      ],
      [
        sidExistingTitled,
        {
          id: sidExistingTitled,
          title: "十二月立项评审记录",
          summary: "",
          runState: "RUN_STATE_IDLE"
        }
      ],
      [
        sidOverwrittenByV59,
        {
          id: sidOverwrittenByV59,
          title: "顺便问个小问题",
          summary: "原有的系统架构方案",
          runState: "RUN_STATE_IDLE"
        }
      ]
    ]);

    // Write prior Brain transcripts for historical conversations
    for (const [histId, firstQuestion] of [
      [sidExistingSummary, "原有的历史会话主题详细需求"],
      [sidExistingTitled, "十二月立项评审记录整理"],
      [sidOverwrittenByV59, "原有的系统架构方案设计"]
    ] as const) {
      const logDir = path.join(tmp, "brain", histId, ".system_generated", "logs");
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(
        path.join(logDir, "transcript.jsonl"),
        JSON.stringify({
          type: "USER_INPUT",
          content: `<USER_REQUEST>${firstQuestion}</USER_REQUEST>`
        }) +
          "\n" +
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            content: "好的，已整理完成。"
          }) +
          "\n",
        "utf8"
      );
    }
    priv.metaStore.update(sidOverwrittenByV59, {
      autoTitle: "顺便问个小问题",
      lastModel: "codex:gpt-6.3-astra"
    });

    priv.desktopBridge = {
      isAvailable: async () => true,
      listConversations: async () => Array.from(desktopConvs.values()),
      getConversationState: async (id) => {
        const c = desktopConvs.get(id);
        return {
          ok: true,
          exists: Boolean(c),
          conversationId: id,
          title: c?.title || c?.summary || undefined,
          runState: c?.runState ?? "RUN_STATE_IDLE"
        };
      },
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

    // Case 4: Self-healing restores historical conversation whose Desktop title was accidentally overwritten by v59 autoTitle
    assert.equal(
      desktopConvs.get(sidOverwrittenByV59)?.title,
      "原有的系统架构方案",
      "overwritten historical Desktop title automatically self-heals to original summary"
    );
    assert.equal(priv.metaStore.get(sidOverwrittenByV59).autoTitle, undefined);

    // Case 5: Asking a follow-up question with GPT 6.3 inside an existing historical conversation MUST NEVER change its title!
    priv.metaStore.update(sidExistingSummary, {
      lastModel: "codex:gpt-6.3-astra",
      lastModelUpdatedAt: Date.now()
    });
    priv.metaStore.update(sidExistingTitled, {
      lastModel: "codex:gpt-6.3-astra",
      lastModelUpdatedAt: Date.now()
    });

    const updatesBeforeFollowUp = updatedCalls.length;
    await priv.dispatchRpc("session.prompt", {
      sessionId: sidExistingSummary,
      text: "顺便问一下这个接口为什么报错？",
      cwd: tmp
    });
    await new Promise((r) => setTimeout(r, 50));

    await priv.dispatchRpc("session.prompt", {
      sessionId: sidExistingTitled,
      text: "帮我再补充一段风险说明",
      cwd: tmp
    });
    await new Promise((r) => setTimeout(r, 50));

    // Also Case 6: Asking a 2nd follow-up question in a GPT 6.3 conversation MUST NEVER overwrite Turn 1's title
    await priv.dispatchRpc("session.prompt", {
      sessionId: sidEmptyFirst,
      text: "继续看第二个页面",
      cwd: tmp
    });
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(
      desktopConvs.get(sidExistingSummary)?.title,
      "",
      "historical session relying on Desktop summary must never get annotations.title overwritten"
    );
    assert.equal(priv.metaStore.get(sidExistingSummary).autoTitle, undefined);
    assert.equal(
      desktopConvs.get(sidExistingTitled)?.title,
      "十二月立项评审记录",
      "historical titled session must keep its original title when queried with GPT 6.3"
    );
    assert.equal(priv.metaStore.get(sidExistingTitled).autoTitle, undefined);
    assert.equal(
      desktopConvs.get(sidEmptyFirst)?.title,
      "移动端布局溢出已定位并修复",
      "second turn must not overwrite Turn 1 title"
    );
    assert.equal(
      updatedCalls.slice(updatesBeforeFollowUp).length,
      0,
      "no Desktop title updates may fire on follow-up turns in existing conversations"
    );

    // Verify session.list also reflects the clean titles and never overwrites customTitle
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
    assert.equal(
      listRes.sessions.find((s) => s.sessionId === sidExistingSummary)?.title,
      "原有的历史会话主题"
    );
    assert.equal(
      listRes.sessions.find((s) => s.sessionId === sidExistingTitled)?.title,
      "十二月立项评审记录"
    );

    // Case 7: Brand-new GPT 6.3 conversation MUST remain visible in session.list with its exact
    // projectId WHILE Turn 1 is still running (even if promptedDesktopSessions cache is empty).
    const sidInFlight = "503ea686-45c6-48d4-bf0d-a26b11903a7c";
    nextCreateId = sidInFlight;
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let codexRunningNow = false;
    priv.codexBridge.isRunning = () => codexRunningNow;
    priv.codexBridge.runTurn = async (inp) => {
      codexRunningNow = true;
      (inp.onThreadId as ((tid: string) => void) | undefined)?.("01a279c7-test");
      await turnGate;
      codexRunningNow = false;
      return {
        threadId: "01a279c7-test",
        assistantText: "已完成视频脚本生成。",
        thinkingText: "",
        toolCalls: [],
        modelLabel: "gpt-6.3-astra"
      };
    };

    await priv.dispatchRpc("session.create", {
      cwd: tmp,
      projectId: "proj-video",
      model: "codex:gpt-6.3-astra",
      title: "生成产品宣传视频分镜"
    });
    await priv.dispatchRpc("session.prompt", {
      sessionId: sidInFlight,
      text: "生成产品宣传视频分镜",
      cwd: tmp
    });
    await new Promise((r) => setTimeout(r, 20));

    // Simulate empty in-memory promptedDesktopSessions (e.g. SQLite placeholder present or daemon restart)
    (priv as unknown as { promptedDesktopSessions: Map<string, unknown> }).promptedDesktopSessions.clear();

    const midRunList = (await priv.dispatchRpc("session.list", {})) as {
      sessions: Array<{ sessionId: string; title: string; running: boolean; projectId?: string }>;
    };
    const midItem = midRunList.sessions.find((s) => s.sessionId === sidInFlight);
    assert.ok(midItem, "in-flight Turn 1 GPT 6.3 conversation must never disappear from session.list");
    assert.equal(midItem.title, "生成产品宣传视频分镜");
    assert.equal(midItem.running, true);
    assert.equal(midItem.projectId, "proj-1");

    releaseTurn();
    await new Promise((r) => setTimeout(r, 40));

    const postRunList = (await priv.dispatchRpc("session.list", {})) as {
      sessions: Array<{ sessionId: string; title: string; running: boolean; projectId?: string }>;
    };
    const postItem = postRunList.sessions.find((s) => s.sessionId === sidInFlight);
    assert.ok(postItem);
    assert.equal(postItem.projectId, "proj-1");
    assert.equal(postItem.running, false);
  } finally {
    await runtime.stop();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
