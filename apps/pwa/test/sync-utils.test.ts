import test from "node:test";
import assert from "node:assert/strict";
import {
  detectNewAssistantContent,
  mergeResyncedMessages,
  upsertBrainTranscriptItems
} from "../src/utils/sync-utils.ts";

test("upsertBrainTranscriptItems replaces live-*/turn-* without duplication and updates IDs in place", () => {
  const initial = [
    { id: "user-1", role: "user" as const, content: "检查测试" },
    { id: "turn-99", role: "assistant" as const, content: "正在处理..." }
  ];

  const firstDisk = upsertBrainTranscriptItems(initial, [
    { id: "b-12345678-brain-0", role: "user", content: "检查测试" },
    {
      id: "b-12345678-brain-1",
      role: "assistant",
      content: "第一版思考",
      toolCalls: [{ id: "tc-1", name: "run_command", status: "running" }]
    }
  ]);

  assert.equal(firstDisk.length, 2);
  assert.equal(firstDisk[0]?.id, "b-12345678-brain-0");
  assert.equal(firstDisk[1]?.id, "b-12345678-brain-1");
  assert.equal(firstDisk[1]?.toolCalls?.[0]?.status, "running");

  const finishedDisk = upsertBrainTranscriptItems(firstDisk, [
    {
      id: "b-12345678-brain-1",
      role: "assistant",
      content: "完成回答",
      toolCalls: [{ id: "tc-1", name: "run_command", status: "completed" }]
    }
  ]);

  assert.equal(finishedDisk.length, 2);
  assert.equal(finishedDisk[1]?.content, "完成回答");
  assert.equal(finishedDisk[1]?.toolCalls?.[0]?.status, "completed");

  const resetOut = upsertBrainTranscriptItems(
    finishedDisk,
    [{ id: "b-12345678-brain-fresh", role: "assistant", content: "截断重写后内容" }],
    { reset: true }
  );
  assert.equal(resetOut.length, 1);
  assert.equal(resetOut[0]?.id, "b-12345678-brain-fresh");
});

test("mergeResyncedMessages never retains stale messages from a previous session when incoming is empty", () => {
  const prevOtherSession = [
    { id: "b-aaaa-0", role: "user" as const, content: "旧会话问题" },
    { id: "b-aaaa-1", role: "assistant" as const, content: "旧会话完整长回复" }
  ];
  const merged = mergeResyncedMessages(prevOtherSession, [], false, 0);
  assert.equal(merged.messages.length, 0);
  assert.equal(merged.needsFollowUp, false);

  const mergedShorter = mergeResyncedMessages(
    prevOtherSession,
    [{ id: "b-bbbb-0", role: "user", content: "新会话短问" }],
    false,
    0
  );
  assert.equal(mergedShorter.messages.length, 1);
  assert.equal(mergedShorter.messages[0]?.id, "b-bbbb-0");
});

test("detectNewAssistantContent caps typing animation when incoming catch-up exceeds 1200 chars", () => {
  const prev = [{ id: "b-1-0", role: "user" as const, content: "长文" }];
  const bigNext = [
    ...prev,
    { id: "b-1-1", role: "assistant" as const, content: "字".repeat(1500) }
  ];
  assert.equal(detectNewAssistantContent(prev, bigNext), null);

  const smallNext = [
    ...prev,
    { id: "b-1-1", role: "assistant" as const, content: "简短增量回复" }
  ];
  assert.deepEqual(detectNewAssistantContent(prev, smallNext), {
    messageId: "b-1-1",
    fromLen: 0
  });
});

test("upsertBrainTranscriptItems and mergeResyncedMessages preserve loaded older history without cross-session leakage", () => {
  const fullHistory = [
    { id: "b-s1-0", role: "user" as const, content: "最早一轮提问" },
    { id: "b-s1-1", role: "assistant" as const, content: "最早一轮回答" },
    { id: "b-s1-2", role: "user" as const, content: "最近一轮提问" },
    { id: "b-s1-3", role: "assistant" as const, content: "最近一轮回答" }
  ];
  const recentWindow = [
    { id: "b-s1-2", role: "user" as const, content: "最近一轮提问" },
    { id: "b-s1-3", role: "assistant" as const, content: "最近一轮回答（更新）" },
    { id: "b-s1-4", role: "user" as const, content: "新增提问" }
  ];

  const resetPreserved = upsertBrainTranscriptItems(fullHistory, recentWindow, {
    reset: true
  });
  assert.deepEqual(
    resetPreserved.map((m) => m.id),
    ["b-s1-0", "b-s1-1", "b-s1-2", "b-s1-3", "b-s1-4"]
  );
  assert.equal(resetPreserved[3]?.content, "最近一轮回答（更新）");

  const resynced = mergeResyncedMessages(fullHistory, recentWindow, false, 0);
  assert.deepEqual(
    resynced.messages.map((m) => m.id),
    ["b-s1-0", "b-s1-1", "b-s1-2", "b-s1-3", "b-s1-4"]
  );

  // Disjoint session must never merge or leak older messages from another conversation
  const otherSession = [
    { id: "b-s2-0", role: "user" as const, content: "另一个会话" }
  ];
  const isolated = upsertBrainTranscriptItems(fullHistory, otherSession, { reset: true });
  assert.deepEqual(
    isolated.map((m) => m.id),
    ["b-s2-0"]
  );

  // Optimistic user + opt-turn placeholder upgrades cleanly without duplicate assistant bubbles
  const optimisticPrev = [
    ...fullHistory,
    { id: "user-100", role: "user" as const, content: "新消息" },
    { id: "opt-turn-100", role: "assistant" as const, content: "" }
  ];
  const afterUserEcho = upsertBrainTranscriptItems(optimisticPrev, [
    { id: "b-s1-4", role: "user" as const, content: "新消息" }
  ]);
  assert.deepEqual(
    afterUserEcho.map((m) => m.id),
    ["b-s1-0", "b-s1-1", "b-s1-2", "b-s1-3", "b-s1-4", "opt-turn-100"]
  );
  const afterAssistantChunk = upsertBrainTranscriptItems(afterUserEcho, [
    { id: "b-s1-5", role: "assistant" as const, content: "秒回正文" }
  ]);
  assert.deepEqual(
    afterAssistantChunk.map((m) => m.id),
    ["b-s1-0", "b-s1-1", "b-s1-2", "b-s1-3", "b-s1-4", "b-s1-5"]
  );
  assert.equal(afterAssistantChunk[5]?.content, "秒回正文");
});
