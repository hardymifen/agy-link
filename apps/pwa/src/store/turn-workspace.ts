import type { TranscriptItem, TranscriptStep } from "@agy-link/protocol";

type Calls = NonNullable<TranscriptItem["toolCalls"]>;
type Check = "测试" | "构建" | "类型检查";
type Phase = Check | "读取" | "修改" | "检索" | "协作" | "执行";
export type TimelineEntry =
  | { kind: "thought"; phase: "思考"; text: string }
  | { kind: "tool"; phase: Phase; name: string; status?: TranscriptStep["status"]; input?: unknown; output?: unknown };

const hidden = new Set(["update_steps", "update_focus", "ask_question"]);

// Only classify direct commands with real arguments. Titles can be truncated,
// and the status of a pipeline says nothing about an individual check.
function commandPhase(name: string, input: unknown): Phase {
  let raw = input;
  if (typeof raw === "string" && raw.length <= 4096 && raw.trimStart().startsWith("{")) {
    try { raw = JSON.parse(raw); } catch { return "执行"; }
  }
  const args = raw as Record<string, unknown> | null;
  const command = typeof raw === "string" ? raw : args?.CommandLine ?? args?.command ?? args?.cmd;
  if (typeof command !== "string" || command.length > 512 || /[\n\r|;&<>`$…]/.test(command)) return "执行";
  const cmd = command.trim();
  if (name !== "run_command" && name !== "command_execution" && name !== cmd.toLowerCase()) return "执行";
  if (/^(?:(?:npm|pnpm|yarn|bun) (?:run )?test|node --test|(?:python3? -m )?pytest|cargo test|go test|vitest run)(?:\s|$)/.test(cmd)) return "测试";
  if (/^(?:(?:npm|pnpm|yarn|bun) (?:run )?build|(?:\.\/node_modules\/\.bin\/)?vite build|cargo build|go build)(?:\s|$)/.test(cmd)) return "构建";
  if (/^(?:(?:npm|pnpm|yarn|bun) (?:run )?typecheck|(?:\.\/node_modules\/\.bin\/)?tsc)(?:\s|$)/.test(cmd)) return "类型检查";
  return "执行";
}

function phaseOf(name: string, input: unknown): Phase {
  if (/^(read_file|view_file|view_file_outline|view_code_item|read_url_content|list_dir)$/.test(name)) return "读取";
  if (/^(write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|file_change|file changes)$/.test(name)) return "修改";
  if (/^(search_web|find_by_name|grep_search|codebase_search)$/.test(name)) return "检索";
  if (/^(invoke_subagent|manage_subagents|send_message|swarm)$/.test(name)) return "协作";
  return commandPhase(name, input);
}

export function buildTimeline(thinking: string, tools: Calls, steps?: TranscriptStep[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  function thought(text?: string) {
    if (text?.trim()) entries.push({ kind: "thought", phase: "思考", text: text.trim() });
  }
  function action(name: string, item: TranscriptStep | Calls[number]) {
    const lower = name.trim().toLowerCase();
    if (hidden.has(lower)) return;
    const { input, output, status } = item;
    entries.push({ kind: "tool", name, phase: phaseOf(lower, input), input, output, status });
  }
  if (steps?.length) {
    for (const step of steps) {
      if (step.kind === "thought") thought(step.text);
      else action(step.toolName || "tool", step);
    }
  } else {
    thought(thinking);
    for (const tool of tools) action(tool.name, tool);
  }
  return entries;
}

export function timelineWindow(entries: TimelineEntry[], limit: number, failuresOnly: boolean) {
  const visible: Array<{ entry: TimelineEntry; index: number }> = [];
  let hidden = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (failuresOnly && (entry.kind !== "tool" || entry.status !== "failed")) continue;
    if (visible.length < limit) visible.push({ entry, index });
    else hidden++;
  }
  return { visible: visible.reverse(), hidden };
}

export function checkSummary(entries: TimelineEntry[]) {
  const checks = new Map<Check, { phase: Check; completed: number; failed: number; other: number }>();
  for (const entry of entries) {
    if (entry.kind !== "tool") continue;
    const { phase, status } = entry;
    if (phase !== "测试" && phase !== "构建" && phase !== "类型检查") continue;
    const row = checks.get(phase) ?? { phase, completed: 0, failed: 0, other: 0 };
    row[status === "failed" || status === "completed" ? status : "other"]++;
    checks.set(phase, row);
  }
  return [...checks.values()];
}

export type Receipt = { request: number; phase: "sending" | "accepted" | "unconfirmed" | "declined" };
type ReceiptEvent = { type: "clear" } | { type: "send" | "reject"; request: number } |
  { type: "ack"; request: number; started: boolean };

// One active context. A server event or context switch supersedes a late RPC.
export function reduceReceipt(state: Receipt | null, event: ReceiptEvent): Receipt | null {
  if (event.type === "clear") return null;
  if (event.type === "send") return { request: event.request, phase: "sending" };
  if (state?.request !== event.request || state.phase !== "sending") return state;
  const phase = event.type === "ack" ? (event.started ? "accepted" : "declined") : "unconfirmed";
  return { request: event.request, phase };
}

export function previousQuestion(messages: TranscriptItem[], before: number): string | null {
  for (let i = Math.min(before, messages.length) - 1; i >= 0; i--) {
    if (messages[i].role === "user") return messages[i].id;
  }
  return null;
}

export function latestAnswer(messages: TranscriptItem[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" && (m.content.replace(/<thought>[\s\S]*?<\/thought>/gi, "").trim() || m.images?.length || m.fileChanges?.length)) return m.id;
  }
  return null;
}

export type ReadingMark = { id: string; offset: number };
export function rememberPosition(marks: Map<string, ReadingMark>, key: string, mark: ReadingMark) {
  marks.delete(key);
  marks.set(key, mark);
  if (marks.size > 40) marks.delete(marks.keys().next().value!);
}
