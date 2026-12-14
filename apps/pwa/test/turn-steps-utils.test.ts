import assert from "node:assert/strict";
import test from "node:test";
import { findLastSteps, summarizeTurnSteps, type PlanStep } from "../src/utils/turn-steps-utils.ts";

test("findLastSteps returns latest valid update_steps payload", () => {
  const steps = findLastSteps([
    {
      name: "update_steps",
      input: {
        steps: [
          { title: "Step 1", status: "in_progress" },
          { title: "Step 2", status: "pending" }
        ]
      }
    },
    { name: "read_file", input: { Path: "foo.md" } },
    {
      name: "update_steps",
      input: JSON.stringify({
        steps: [
          { title: "Step 1", status: "done" },
          { title: "Step 2", status: "in_progress" }
        ]
      })
    }
  ]);

  assert.deepEqual(steps, [
    { title: "Step 1", status: "done" },
    { title: "Step 2", status: "in_progress" }
  ]);
});

test("summarizeTurnSteps keeps live streaming checklists expanded", () => {
  const steps: PlanStep[] = [
    { title: "A", status: "done" },
    { title: "B", status: "in_progress" },
    { title: "C", status: "pending" }
  ];

  assert.deepEqual(summarizeTurnSteps(steps, true), {
    done: 1,
    failed: 0,
    total: 3,
    hasIncomplete: true,
    allFinishedCleanly: false,
    isStaleIncomplete: false,
    defaultCollapsed: false
  });
});

test("summarizeTurnSteps collapses stopped incomplete checklists cleanly", () => {
  const steps: PlanStep[] = [
    { title: "A", status: "done" },
    { title: "B", status: "done" },
    { title: "C", status: "in_progress" },
    { title: "D", status: "pending" },
    { title: "E", status: "pending" }
  ];

  assert.deepEqual(summarizeTurnSteps(steps, false), {
    done: 2,
    failed: 0,
    total: 5,
    hasIncomplete: true,
    allFinishedCleanly: false,
    isStaleIncomplete: true,
    defaultCollapsed: true
  });
});

test("summarizeTurnSteps collapses stopped all-done/skipped checklists", () => {
  const steps: PlanStep[] = [
    { title: "A", status: "done" },
    { title: "B", status: "skipped" }
  ];

  assert.deepEqual(summarizeTurnSteps(steps, false), {
    done: 1,
    failed: 0,
    total: 2,
    hasIncomplete: false,
    allFinishedCleanly: true,
    isStaleIncomplete: false,
    defaultCollapsed: true
  });
});

test("summarizeTurnSteps keeps stopped checklists with failed steps expanded", () => {
  const steps: PlanStep[] = [
    { title: "A", status: "done" },
    { title: "B", status: "failed" },
    { title: "C", status: "pending" }
  ];

  assert.deepEqual(summarizeTurnSteps(steps, false), {
    done: 1,
    failed: 1,
    total: 3,
    hasIncomplete: true,
    allFinishedCleanly: false,
    isStaleIncomplete: false,
    defaultCollapsed: false
  });
});
