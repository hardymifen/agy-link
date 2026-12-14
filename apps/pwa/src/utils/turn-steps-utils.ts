export type StepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface PlanStep {
  title: string;
  status: StepStatus;
}

export interface TurnStepsSummary {
  done: number;
  failed: number;
  total: number;
  hasIncomplete: boolean;
  allFinishedCleanly: boolean;
  isStaleIncomplete: boolean;
  defaultCollapsed: boolean;
}

/** If a value is a JSON-encoded string ("\"x\"", "[..]", "{..}"), parse it. */
export function unwrapArg(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const t = val.trim();
  if (
    (t.startsWith('"') && t.endsWith('"')) ||
    (t.startsWith("[") && t.endsWith("]")) ||
    (t.startsWith("{") && t.endsWith("}"))
  ) {
    try {
      return JSON.parse(t);
    } catch {
      return val;
    }
  }
  return val;
}

function getInputArgs(input: unknown): Record<string, unknown> {
  const unwrapped = unwrapArg(input);
  if (unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)) {
    return unwrapped as Record<string, unknown>;
  }
  return {};
}

export function normalizeStepStatus(v: unknown): StepStatus {
  const s = typeof v === "string" ? v.toLowerCase().trim() : "";
  if (s === "done" || s === "completed" || s === "complete") return "done";
  if (s === "in_progress" || s === "running" || s === "active") return "in_progress";
  if (s === "skipped") return "skipped";
  if (s === "failed" || s === "error") return "failed";
  return "pending";
}

export function parsePlanSteps(input: unknown): PlanStep[] | null {
  const args = getInputArgs(input);
  const raw = unwrapArg(args.steps);
  if (!Array.isArray(raw)) return null;
  const out: PlanStep[] = [];
  for (const it of raw) {
    const item = unwrapArg(it);
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const title = unwrapArg(rec.title ?? rec.name ?? rec.text);
    if (typeof title !== "string" || !title.trim()) continue;
    out.push({ title: title.trim(), status: normalizeStepStatus(unwrapArg(rec.status)) });
  }
  return out.length > 0 ? out : null;
}

export function findLastSteps(
  toolCalls: ReadonlyArray<{ name: string; input?: unknown }>
): PlanStep[] | null {
  for (let i = toolCalls.length - 1; i >= 0; i--) {
    const tc = toolCalls[i];
    if (tc.name.toLowerCase().trim() !== "update_steps") continue;
    const parsed = parsePlanSteps(tc.input);
    if (parsed) return parsed;
  }
  return null;
}

export function summarizeTurnSteps(
  steps: ReadonlyArray<PlanStep>,
  isStreaming: boolean
): TurnStepsSummary {
  const done = steps.filter((s) => s.status === "done").length;
  const failed = steps.filter((s) => s.status === "failed").length;
  const total = steps.length;
  const hasIncomplete = steps.some((s) => s.status === "pending" || s.status === "in_progress");
  const allFinishedCleanly =
    !isStreaming &&
    failed === 0 &&
    steps.every((s) => s.status === "done" || s.status === "skipped");
  const isStaleIncomplete = !isStreaming && failed === 0 && hasIncomplete;
  const defaultCollapsed = allFinishedCleanly || isStaleIncomplete;
  return {
    done,
    failed,
    total,
    hasIncomplete,
    allFinishedCleanly,
    isStaleIncomplete,
    defaultCollapsed
  };
}
