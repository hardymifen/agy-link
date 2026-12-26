import test from "node:test";
import assert from "node:assert/strict";
import {
  extractCodexUnderlyingModel,
  formatGptSlug,
  formatModelDisplayName,
  formatSystemNoticeForDisplay,
  getModelTagProfile,
  pickCodexModelSlugFromGroupModels
} from "../src/utils/model-display.ts";

test("formatGptSlug formats GPT model slugs into readable titles", () => {
  assert.equal(formatGptSlug("gpt-6-astra"), "GPT-6 Astra");
  assert.equal(formatGptSlug("gpt-5.6-sol"), "GPT-5.6 Sol");
  assert.equal(formatGptSlug("gpt-6"), "GPT-6");
  assert.equal(formatGptSlug("gpt-4o-realtime-preview"), "GPT-4o Realtime Preview");
  assert.equal(formatGptSlug("Local CLI"), "GPT");
  assert.equal(formatGptSlug("deepseek-v4-pro"), "deepseek-v4-pro");
});

test("extractCodexUnderlyingModel unwraps Codex label and prefix IDs", () => {
  assert.equal(extractCodexUnderlyingModel("codex", "Codex (gpt-6-astra)"), "gpt-6-astra");
  assert.equal(extractCodexUnderlyingModel("codex:gpt-5.6-sol", "Codex"), "gpt-5.6-sol");
  assert.equal(extractCodexUnderlyingModel("codex", "Codex (Local CLI)"), null);
  assert.equal(extractCodexUnderlyingModel("codex:local", "Codex"), null);
});

test("formatModelDisplayName maps Codex options to actual GPT names and keeps others untouched", () => {
  assert.equal(
    formatModelDisplayName({ id: "codex", name: "Codex (gpt-6-astra)" }),
    "GPT-6 Astra"
  );
  assert.equal(
    formatModelDisplayName({ id: "codex:gpt-5.6-sol", name: "Codex" }),
    "GPT-5.6 Sol"
  );
  assert.equal(
    formatModelDisplayName({ id: "codex", name: "Codex (Local CLI)" }, "gpt-6-astra"),
    "GPT-6 Astra"
  );
  assert.equal(
    formatModelDisplayName({ id: "codex", name: "Codex (Local CLI)" }),
    "GPT (Codex)"
  );
  assert.equal(formatModelDisplayName({ id: "gpt-6", name: "gpt-6" }), "GPT-6");
  assert.equal(
    formatModelDisplayName({ id: "codex:gpt-6.3-astra", name: "Codex (gpt-6.3-astra)" }),
    "GPT-6.3 Astra"
  );
  assert.equal(
    formatModelDisplayName({ id: "codex:gpt-6.2-astra", name: "Codex (gpt-6.2-astra)" }),
    "GPT-6.2 Astra"
  );
  assert.equal(
    formatModelDisplayName({ id: "codex:gpt-6.2-sol", name: "Codex (gpt-6.2-sol)" }),
    "GPT-6.2 Sol"
  );
  assert.equal(
    formatModelDisplayName({ id: "codex:gpt-6.1-terra", name: "Codex (gpt-6.1-terra)" }),
    "GPT-6.1 Terra"
  );
  assert.equal(
    formatModelDisplayName({ id: "codex:gpt-6-luna", name: "Codex (gpt-6-luna)" }),
    "GPT-6 Luna"
  );
  assert.equal(
    formatModelDisplayName({ id: "codex:gpt-6", name: "Codex (gpt-6)" }),
    "GPT-6"
  );
  assert.equal(
    formatModelDisplayName({ id: "gemini-4-neon", name: "Gemini 4 Neon" }),
    "Gemini 4 Neon"
  );
  assert.equal(
    formatModelDisplayName({ id: "gemini-helium", name: "Gemini Helium" }),
    "Gemini Helium"
  );
});

test("pickCodexModelSlugFromGroupModels extracts non-placeholder model slug", () => {
  assert.equal(pickCodexModelSlugFromGroupModels(["Local CLI", "Codex (gpt-6-astra)"]), "gpt-6-astra");
  assert.equal(pickCodexModelSlugFromGroupModels(["Local CLI", "local"]), null);
});

test("getModelTagProfile returns intuitive badges and traits for GPT-6, Gemini 4, Orchestrator, and Claude models", () => {
  assert.deepEqual(
    getModelTagProfile({ id: "codex:gpt-6.3-astra", name: "Codex (gpt-6.3-astra)" }),
    { badge: "最强旗舰", tone: "amber", traits: ["复杂规划", "重度编程"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "codex:gpt-6.2-astra", name: "Codex (gpt-6.2-astra)" }),
    { badge: "高阶旗舰", tone: "amber", traits: ["深度推理", "稳健编程"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "codex:gpt-6.4-astra", name: "Codex (gpt-6.4-astra)" }),
    { badge: "最强旗舰", tone: "amber", traits: ["复杂规划", "重度编程"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "codex:gpt-6.2-sol", name: "Codex (gpt-6.2-sol)" }),
    { badge: "均衡主力", tone: "blue", traits: ["日常研发", "高性价比"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "codex:gpt-6.1-terra", name: "Codex (gpt-6.1-terra)" }),
    { badge: "视觉办公", tone: "green", traits: ["看图读表", "界面操作"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "codex:gpt-6-luna", name: "Codex (gpt-6-luna)" }),
    { badge: "极速轻量", tone: "neutral", traits: ["快速摘要", "极省消耗"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "gemini-4-neon", name: "Gemini 4 Neon" }),
    { badge: "全能主力", tone: "blue", traits: ["代码重构", "多步执行"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "gemini-4-neon", name: "Gemini Neon" }),
    { badge: "全能主力", tone: "blue", traits: ["代码重构", "多步执行"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "gemini-4-carbon", name: "Gemini 4 Carbon" }),
    { badge: "深度思考", tone: "indigo", traits: ["复杂架构", "疑难排错"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "gemini-4-carbon", name: "Gemini Carbon" }),
    { badge: "深度思考", tone: "indigo", traits: ["复杂架构", "疑难排错"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "gemini-helium", name: "Gemini Helium" }),
    { badge: "极速主力", tone: "green", traits: ["高速执行", "精炼省额"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }),
    { badge: "极速响应", tone: "green", traits: ["日常快问", "省额度"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "gemini-4-hydrogen", name: "Gemini Hydrogen" }),
    { badge: "极速响应", tone: "green", traits: ["日常快问", "省额度"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }),
    { badge: "自动编排", tone: "indigo", traits: ["强规划快执行", "复杂协作"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" }),
    { badge: "深度编排", tone: "indigo", traits: ["顶配规划", "大型难题"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" }),
    { badge: "轻量编排", tone: "indigo", traits: ["敏捷规划", "省额度"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "claude-opus-5-5", name: "Claude Opus 5.5" }),
    { badge: "重度旗舰", tone: "amber", traits: ["长链路判断", "大规模重构"] }
  );
  assert.deepEqual(
    getModelTagProfile({ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }),
    { badge: "日常高效", tone: "blue", traits: ["常规开发", "文档写作"] }
  );
  assert.equal(getModelTagProfile({ id: "unknown-model", name: "Unknown" }), null);
});

test("formatSystemNoticeForDisplay hides false Reconnecting notices after successful replies and translates 429/overload errors", () => {
  assert.deepEqual(
    formatSystemNoticeForDisplay(
      "Codex 执行失败：Reconnecting... 1/5 (stream disconnected before completion: Our servers are currently overloaded. Please try again later.)",
      "assistant"
    ),
    { hidden: true, displayText: "", isRecoverableFailure: false }
  );

  const rateLimited = formatSystemNoticeForDisplay(
    "Codex 执行失败：exceeded retry limit, last status: 429 Too Many Requests, request id: ac58cb59",
    "assistant"
  );
  assert.equal(rateLimited.hidden, false);
  assert.equal(rateLimited.isRecoverableFailure, true);
  assert.ok(rateLimited.displayText.includes("触发限流"));
});

test("formatSystemNoticeForDisplay translates Antigravity ERROR_MESSAGE retries cleanly for running and idle states", () => {
  const oauthErr =
    '模型回复中断：API error (attempt 8): failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": Post "https://oauth2.googleapis.com/token": context deadline exceeded';

  const whileRunning = formatSystemNoticeForDisplay(oauthErr, "user", {
    isRunning: true,
    isLast: true
  });
  assert.equal(whileRunning.hidden, false);
  assert.equal(whileRunning.isRetrying, true);
  assert.equal(whileRunning.isRecoverableFailure, false);
  assert.ok(whileRunning.displayText.includes("第 8 次"));
  assert.ok(!whileRunning.displayText.includes("https://"));

  const afterStopped = formatSystemNoticeForDisplay(oauthErr, "user", {
    isRunning: false,
    isLast: true
  });
  assert.equal(afterStopped.hidden, false);
  assert.equal(afterStopped.isRecoverableFailure, true);
  assert.ok(afterStopped.displayText.includes("授权连接超时"));
  assert.ok(afterStopped.displayText.includes("8 次"));
  assert.ok(!afterStopped.displayText.includes("oauth2"));

  const idleTimeout = formatSystemNoticeForDisplay(
    "模型回复中断：API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded",
    "assistant",
    { isRunning: false, isLast: true }
  );
  assert.equal(idleTimeout.isRecoverableFailure, true);
  assert.ok(idleTimeout.displayText.includes("等待超时"));
});
