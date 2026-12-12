import test from "node:test";
import assert from "node:assert/strict";
import {
  extractActionableArtifacts,
  formatArtifactApprovalMessage,
  formatArtifactCommentMessage,
  parseApprovalMessage,
  parseArtifactFeedbackMessage,
  resolveSupportedThoughtLevelsForModel
} from "../src/utils/artifact-utils.ts";
import {
  extractLiveTurnFileChanges,
  parseUnifiedGitDiff
} from "../src/utils/diff-utils.ts";

test("resolveSupportedThoughtLevelsForModel matches Antigravity per-model effort capabilities", () => {
  assert.deepEqual(
    resolveSupportedThoughtLevelsForModel("gemini-pro-orchestrator"),
    []
  );
  assert.deepEqual(
    resolveSupportedThoughtLevelsForModel("gemini-pro-orchestrator-neon"),
    []
  );
  assert.deepEqual(
    resolveSupportedThoughtLevelsForModel("claude-opus-5-5"),
    ["low", "medium", "high"]
  );
  assert.deepEqual(
    resolveSupportedThoughtLevelsForModel("claude-sonnet-5-5"),
    ["low", "medium", "high"]
  );
  assert.deepEqual(
    resolveSupportedThoughtLevelsForModel("gemini-4-carbon"),
    ["low", "medium", "high"]
  );
  assert.deepEqual(
    resolveSupportedThoughtLevelsForModel("gemini-4-neon"),
    ["low", "medium", "high", "xhigh"]
  );
  assert.deepEqual(
    resolveSupportedThoughtLevelsForModel("codex"),
    ["low", "medium", "high", "xhigh"]
  );
  assert.deepEqual(
    resolveSupportedThoughtLevelsForModel("custom-model", {
      id: "custom-model",
      name: "Custom",
      supportedThoughtLevels: ["medium", "high"]
    }),
    ["medium", "high"]
  );
});

test("formatArtifactApprovalMessage and parseArtifactFeedbackMessage roundtrip Proceed approvals and review comments", () => {
  const planPath = "/tmp/brain/11111111-2222-4333-8444-555555555555/implementation_plan.md";

  const approveMsg = formatArtifactApprovalMessage(planPath);
  const parsedApprove = parseArtifactFeedbackMessage(approveMsg);
  assert.ok(parsedApprove);
  assert.equal(parsedApprove.approved, true);
  assert.equal(parsedApprove.artifactPath, planPath);
  assert.equal(parsedApprove.artifactTitle, "Implementation Plan");
  assert.equal(parsedApprove.extraText, "");
  assert.ok(parseApprovalMessage(approveMsg));

  const commentMsg = formatArtifactCommentMessage(planPath, "请补充回滚步骤后再执行");
  const parsedComment = parseArtifactFeedbackMessage(commentMsg);
  assert.ok(parsedComment);
  assert.equal(parsedComment.approved, false);
  assert.equal(parsedComment.artifactPath, planPath);
  assert.equal(parsedComment.extraText, "请补充回滚步骤后再执行");
  // Comment-only message must NOT be mistaken for Proceed approval
  assert.equal(parseApprovalMessage(commentMsg), null);

  // Paths containing spaces and Chinese characters roundtrip cleanly via URI encoding
  const spacedPath = "/tmp/project notes/中文 目录/implementation plan.md";
  const spacedApprove = formatArtifactApprovalMessage(spacedPath);
  const parsedSpaced = parseArtifactFeedbackMessage(spacedApprove);
  assert.ok(parsedSpaced);
  assert.equal(parsedSpaced.approved, true);
  assert.equal(parsedSpaced.artifactPath, spacedPath);
});

test("extractActionableArtifacts detects RequestFeedback on write_file/edit_file and exit_plan_mode brain plans", () => {
  const planPath = "/tmp/brain/11111111-2222-4333-8444-555555555555/migration_plan.md";

  const fromMetadata = extractActionableArtifacts([
    {
      id: "tc-1",
      name: "write_file",
      status: "completed",
      input: {
        Path: planPath,
        Content: "# Plan",
        ArtifactMetadata: JSON.stringify({
          RequestFeedback: true,
          UserFacing: true,
          Summary: "分三步完成数据迁移并保持零停机"
        })
      }
    },
    {
      id: "tc-2",
      name: "write_file",
      status: "completed",
      input: {
        Path: "/tmp/repo/src/helper.ts",
        Content: "export const x = 1;"
      }
    }
  ]);
  assert.equal(fromMetadata.length, 1);
  assert.equal(fromMetadata[0]?.path, planPath);
  assert.equal(fromMetadata[0]?.summary, "分三步完成数据迁移并保持零停机");

  const fromExitPlan = extractActionableArtifacts([
    {
      id: "tc-edit",
      name: "edit_file",
      status: "completed",
      input: {
        Path: planPath,
        Target: "old",
        Replacement: "new"
      }
    },
    {
      id: "tc-exit",
      name: "exit_plan_mode",
      status: "completed",
      input: {}
    }
  ]);
  assert.equal(fromExitPlan.length, 1);
  assert.equal(fromExitPlan[0]?.path, planPath);
});

test("parseUnifiedGitDiff parses untracked new files without section boundary artifacts and extractLiveTurnFileChanges parses Codex file_change", () => {
  const combinedDiff = [
    "# Unstaged Changes",
    "diff --git a/src/app.ts b/src/app.ts",
    "index 1111111..2222222 100644",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,1 +1,1 @@",
    "-const a = 1;",
    "+const a = 2;",
    "",
    "# Untracked Files",
    "diff --git a/src/new-feature.ts b/src/new-feature.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/new-feature.ts",
    "@@ -0,0 +1,2 @@",
    "+export function feature() {",
    "+  return true;"
  ].join("\n");

  const parsed = parseUnifiedGitDiff(combinedDiff, "/repo");
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.path, "/repo/src/app.ts");
  assert.equal(parsed[0]?.added, 1);
  assert.equal(parsed[0]?.removed, 1);
  // Section separator blank line must not add a trailing context line to src/app.ts
  assert.equal(parsed[0]?.hunks[0]?.lines.length, 2);

  assert.equal(parsed[1]?.path, "/repo/src/new-feature.ts");
  assert.equal(parsed[1]?.isNew, true);
  assert.equal(parsed[1]?.added, 2);

  const codexChanges = extractLiveTurnFileChanges([
    {
      id: "cx-fc-1",
      name: "File changes",
      status: "completed",
      input: [
        { path: "/repo/src/codex-added.ts", kind: "add" },
        { path: "/repo/src/codex-updated.ts", kind: "update" }
      ]
    }
  ]);
  assert.equal(codexChanges.length, 2);
  assert.equal(codexChanges[0]?.name, "codex-added.ts");
  assert.equal(codexChanges[0]?.isNew, true);
});
