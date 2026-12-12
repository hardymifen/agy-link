import test from "node:test";
import assert from "node:assert/strict";
import {
  extractCodexUnderlyingModel,
  formatGptSlug,
  formatModelDisplayName,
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
    formatModelDisplayName({ id: "gemini-4-neon", name: "Gemini 4 Neon" }),
    "Gemini 4 Neon"
  );
});

test("pickCodexModelSlugFromGroupModels extracts non-placeholder model slug", () => {
  assert.equal(pickCodexModelSlugFromGroupModels(["Local CLI", "Codex (gpt-6-astra)"]), "gpt-6-astra");
  assert.equal(pickCodexModelSlugFromGroupModels(["Local CLI", "local"]), null);
});
