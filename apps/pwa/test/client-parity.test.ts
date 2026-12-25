import test from "node:test";
import assert from "node:assert/strict";
import {
  computeLatestArtifactResolutionMap,
  computePaletteMaxHeight,
  computeTurnArtifactResolutionMap,
  detectKeyboardViewport,
  extractActionableArtifacts,
  extractActiveComposerToken,
  formatArtifactApprovalMessage,
  formatArtifactCommentMessage,
  parseApprovalMessage,
  parseArtifactFeedbackMessage,
  replaceActiveComposerToken,
  resolveSupportedThoughtLevelsForModel
} from "../src/utils/artifact-utils.ts";
import {
  extractLiveTurnFileChanges,
  parseUnifiedGitDiff,
  unquoteGitPath
} from "../src/utils/diff-utils.ts";
import { sanitizeQueuedItems } from "../src/store/session-cache.ts";
import { hasValidParsedAnswer } from "../src/utils/question-utils.ts";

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
    resolveSupportedThoughtLevelsForModel("gemini-helium"),
    ["low", "medium", "high", "xhigh"]
  );
  // Keyboard-open viewport clamping never exceeds the visible gap above the composer bar
  // and keeps model picker spacious even when iOS scrolls the visual viewport
  assert.equal(
    computePaletteMaxHeight({
      barTop: 260,
      navBottom: 103,
      rootTop: 0,
      safeTopHeight: 59
    }),
    145
  );
  assert.equal(
    computePaletteMaxHeight({
      barTop: 312,
      navBottom: -40,
      rootTop: -140,
      safeTopHeight: 59
    }),
    241
  );
  assert.equal(
    computePaletteMaxHeight({
      barTop: 720,
      navBottom: 103,
      rootTop: 0,
      safeTopHeight: 59
    }),
    340
  );
  assert.equal(
    computePaletteMaxHeight({
      barTop: 150,
      navBottom: 103,
      rootTop: 0,
      safeTopHeight: 59
    }),
    56
  );

  // iOS keyboard detection handles innerHeight shrinking alongside visualViewport.height
  assert.equal(
    detectKeyboardViewport({
      vvHeight: 407,
      vvOffsetTop: 445,
      innerHeight: 407,
      clientHeight: 852,
      lastUnscrolledLayoutHeight: 852
    }).isKeyboardOpen,
    true
  );
  assert.equal(
    detectKeyboardViewport({
      vvHeight: 852,
      vvOffsetTop: 0,
      innerHeight: 852,
      clientHeight: 852,
      lastUnscrolledLayoutHeight: 852
    }).isKeyboardOpen,
    false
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

  const codexChanges = extractLiveTurnFileChanges(
    [
      {
        id: "cx-fc-1",
        name: "File changes",
        status: "completed",
        input: [
          { path: "src/codex-added.ts", kind: "add" },
          { path: "/repo/src/codex-updated.ts", kind: "update" },
          { path: "src/old-removed.ts", kind: "delete" }
        ]
      }
    ],
    "/repo"
  );
  assert.equal(codexChanges.length, 3);
  assert.equal(codexChanges[0]?.path, "/repo/src/codex-added.ts");
  assert.equal(codexChanges[0]?.name, "codex-added.ts");
  assert.equal(codexChanges[0]?.isNew, true);
  assert.equal(codexChanges[2]?.isDeleted, true);
});

test("sanitizeQueuedItems preserves file attachments and keeps file-only queued prompts across reload", () => {
  const items = sanitizeQueuedItems([
    {
      id: "q-file-only",
      text: "",
      images: [],
      attachments: [
        { name: "schema.sql", mimeType: "text/plain", content: "SELECT 1;", size: 9 }
      ],
      createdAt: "2026-12-12T12:00:00.000Z"
    },
    {
      id: "q-empty-invalid",
      text: "   ",
      images: [],
      attachments: [],
      createdAt: "2026-12-12T12:01:00.000Z"
    }
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.id, "q-file-only");
  assert.equal(items[0]?.attachments?.length, 1);
  assert.equal(items[0]?.attachments?.[0]?.name, "schema.sql");
  assert.equal(items[0]?.attachments?.[0]?.content, "SELECT 1;");
});

test("artifact URI encoding handles #, ?, %, relative baseCwd, and multi-round revision state scoping", () => {
  const trickyPath = "/tmp/brain/11111111-2222-4333-8444-555555555555/plan#v2?draft 100%.md";
  const msg = formatArtifactApprovalMessage(trickyPath);
  assert.match(msg, /plan%23v2%3Fdraft%20100%25\.md/);
  const parsed = parseArtifactFeedbackMessage(msg);
  assert.equal(parsed?.artifactPath, trickyPath);
  assert.equal(parsed?.approved, true);

  const relMsg = formatArtifactCommentMessage("plans/design.md", "Need retry backoff", "/Users/demo/repo");
  const parsedRel = parseArtifactFeedbackMessage(relMsg);
  assert.equal(parsedRel?.artifactPath, "/Users/demo/repo/plans/design.md");
  assert.equal(parsedRel?.approved, false);

  // Multi-round artifact feedback: Round 2 Proceed must NOT overwrite Round 1 "commented" badge
  const planPath = "/tmp/brain/11111111-2222-4333-8444-555555555555/plan.md";
  const planToolCall = {
    id: "tc-plan",
    name: "write_file",
    status: "completed" as const,
    input: {
      Path: planPath,
      Content: "# Plan",
      ArtifactMetadata: { RequestFeedback: true, Summary: "Plan summary" }
    }
  };
  const transcript = [
    { id: "m0", role: "assistant" as const, content: "Round 1", toolCalls: [planToolCall] },
    {
      id: "m1",
      role: "user" as const,
      content: formatArtifactCommentMessage(planPath, "Add rollback plan")
    },
    { id: "m2", role: "assistant" as const, content: "Round 2", toolCalls: [planToolCall] },
    { id: "m3", role: "user" as const, content: formatArtifactApprovalMessage(planPath) }
  ];
  assert.equal(computeTurnArtifactResolutionMap(transcript, 0).get(planPath), "commented");
  assert.equal(computeTurnArtifactResolutionMap(transcript, 2).get(planPath), "approved");
  assert.equal(computeLatestArtifactResolutionMap(transcript).get(planPath), "approved");

  // Relative artifact paths in toolCalls + baseCwd resolve to the same canonical key across rounds
  const relPlanCall = {
    id: "tc-rel-plan",
    name: "write_file",
    status: "completed" as const,
    input: {
      Path: "plans/design.md",
      Content: "# Design",
      ArtifactMetadata: { RequestFeedback: true, Summary: "Relative design doc" }
    }
  };
  const relTranscript = [
    { id: "r0", role: "assistant" as const, content: "Rev 1", toolCalls: [relPlanCall] },
    {
      id: "r1",
      role: "user" as const,
      content: formatArtifactCommentMessage("plans/design.md", "Revise step 2", "/Users/demo/repo")
    },
    { id: "r2", role: "assistant" as const, content: "Rev 2", toolCalls: [relPlanCall] },
    {
      id: "r3",
      role: "user" as const,
      content: formatArtifactApprovalMessage("plans/design.md", "Ship it", "/Users/demo/repo")
    },
    { id: "r4", role: "assistant" as const, content: "Rev 3", toolCalls: [relPlanCall] }
  ];
  assert.equal(
    extractActionableArtifacts([relPlanCall], "/Users/demo/repo")[0]?.path,
    "/Users/demo/repo/plans/design.md"
  );
  assert.equal(
    computeTurnArtifactResolutionMap(relTranscript, 0, "/Users/demo/repo").get(
      "/Users/demo/repo/plans/design.md"
    ),
    "commented"
  );
  assert.equal(
    computeTurnArtifactResolutionMap(relTranscript, 2, "/Users/demo/repo").get(
      "/Users/demo/repo/plans/design.md"
    ),
    "approved"
  );
  assert.equal(
    computeLatestArtifactResolutionMap(relTranscript, "/Users/demo/repo").has(
      "/Users/demo/repo/plans/design.md"
    ),
    false
  );
});

test("parseUnifiedGitDiff preserves hunk ---/+++ lines, decodes Git C-quoted UTF-8 paths, and tracks sections", () => {
  assert.equal(
    unquoteGitPath('"a/src/\\344\\270\\255\\346\\226\\207 \\"spec\\".md"'),
    'a/src/中文 "spec".md'
  );

  const trickyDiff = [
    "# Staged Changes",
    'diff --git "a/src/\\344\\270\\255\\346\\226\\207.sql" "b/src/\\344\\270\\255\\346\\226\\207.sql"',
    "index 1111111..2222222 100644",
    '--- "a/src/\\344\\270\\255\\346\\226\\207.sql"',
    '+++ "b/src/\\344\\270\\255\\346\\226\\207.sql"',
    "@@ -1,2 +1,2 @@",
    "--- old SQL comment that starts with -- ",
    "+++ new C++ increment line that starts with ++ ",
    " SELECT 1;",
    "# Unstaged Changes",
    'diff --git "a/src/\\344\\270\\255\\346\\226\\207.sql" "b/src/\\344\\270\\255\\346\\226\\207.sql"',
    "deleted file mode 100644",
    '--- "a/src/\\344\\270\\255\\346\\226\\207.sql"',
    "+++ /dev/null",
    "@@ -1,1 +0,0 @@",
    "-SELECT 1;"
  ].join("\n");

  const files = parseUnifiedGitDiff(trickyDiff, "/repo");
  assert.equal(files.length, 2);
  assert.equal(files[0]?.path, "/repo/src/中文.sql");
  assert.equal(files[0]?.section, "staged");
  assert.equal(files[0]?.removed, 1);
  assert.equal(files[0]?.added, 1);
  assert.equal(files[0]?.hunks[0]?.lines[0]?.text, "-- old SQL comment that starts with -- ");
  assert.equal(files[0]?.hunks[0]?.lines[1]?.text, "++ new C++ increment line that starts with ++ ");

  assert.equal(files[1]?.path, "/repo/src/中文.sql");
  assert.equal(files[1]?.section, "unstaged");
  assert.equal(files[1]?.isDeleted, true);

  // Rename-only diff inside a real top-level `a/` directory must preserve `a/`
  const renameDiff = [
    "diff --git a/a/old.txt b/a/new.txt",
    "similarity index 100%",
    "rename from a/old.txt",
    "rename to a/new.txt"
  ].join("\n");
  const renamed = parseUnifiedGitDiff(renameDiff, "/repo");
  assert.equal(renamed.length, 1);
  assert.equal(renamed[0]?.oldPath, "/repo/a/old.txt");
  assert.equal(renamed[0]?.path, "/repo/a/new.txt");
});

test("hasValidParsedAnswer requires all questions answered and caret-aware @ / replacement quotes spaced paths", () => {
  assert.equal(hasValidParsedAnswer("A1: Option A", 3), false);
  assert.equal(hasValidParsedAnswer("A1: Option A\nA2: \nA3: Option C", 3), false);
  assert.equal(hasValidParsedAnswer("A1: Option A\nA2: Option B\nA3: Option C", 3), true);

  const draft = "请对照 @docs/方 检查后面的实现";
  const caret = "请对照 @docs/方".length;
  const tok = extractActiveComposerToken(draft, caret);
  assert.deepEqual(tok, {
    kind: "mention",
    query: "docs/方",
    tokenStart: 4,
    tokenEnd: caret
  });

  const dirDrill = replaceActiveComposerToken(draft, caret, "mention", "docs/方案 设计", {
    isDirectory: true
  });
  assert.equal(dirDrill.text, '请对照 @"docs/方案 设计/ 检查后面的实现');
  const quotedTok = extractActiveComposerToken(dirDrill.text, dirDrill.caret);
  assert.equal(quotedTok?.kind, "mention");
  assert.equal(quotedTok?.query, "docs/方案 设计/");

  const filePick = replaceActiveComposerToken(
    dirDrill.text,
    dirDrill.caret,
    "mention",
    "docs/方案 设计/架构 v2.md"
  );
  assert.equal(filePick.text, '请对照 @"docs/方案 设计/架构 v2.md" 检查后面的实现');
});
