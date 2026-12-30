import { memo, useMemo, useState, type JSX } from "react";
import type {
  ConversationOverview,
  TranscriptItem,
  TranscriptStep
} from "@agy-link/protocol";
import {
  Bot,
  Check,
  ChevronRight,
  CircleCheck,
  FileText,
  Loader2,
  MessageSquarePlus,
  Minus,
  X
} from "lucide-react";
import { buildTimeline, timelineWindow, type TimelineEntry as Entry } from "../store/turn-workspace";
import { IOSButton, ThinkingDots, cx } from "./ios";
import { parseAskQuestionInput, type AskQuestionItem } from "./QuestionCard";
import {
  extractActionableArtifacts,
  formatArtifactApprovalMessage,
  formatArtifactCommentMessage,
  parseApprovalMessage,
  parseArtifactFeedbackMessage,
  toFileUri,
  type ActionableArtifactItem
} from "../utils/artifact-utils";
import {
  findLastSteps,
  summarizeTurnSteps,
  unwrapArg,
  type StepStatus
} from "../utils/turn-steps-utils";

export {
  extractActionableArtifacts,
  formatArtifactApprovalMessage,
  formatArtifactCommentMessage,
  parseApprovalMessage,
  parseArtifactFeedbackMessage,
  toFileUri,
  unwrapArg,
  type ActionableArtifactItem
};

/* ============================================================
 * TurnProcess & friends — desktop-like process visualisation
 * for one assistant turn (thinking + tool timeline, task steps
 * card, live focus line, artifact chips, approval chip).
 * ============================================================ */

type ToolCalls = NonNullable<TranscriptItem["toolCalls"]>;
type ToolStatus = "pending" | "running" | "completed" | "failed";

/* ---------------- Pure helpers ---------------- */

function getArgs(input: unknown): Record<string, unknown> {
  const raw = unwrapArg(input);
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function argStr(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = unwrapArg(args[k]);
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number") return String(v);
  }
  return undefined;
}

function baseName(p: string): string {
  const clean = p.replace(/\\/g, "/").replace(/\/+$/, "");
  const i = clean.lastIndexOf("/");
  return i >= 0 ? clean.slice(i + 1) : clean;
}

function normalizeFilePath(p: string): string {
  let out = p.trim();
  if (/^file:\/\//i.test(out)) {
    out = out.replace(/^file:\/\//i, "");
    try {
      out = decodeURIComponent(out);
    } catch {
      /* keep raw */
    }
  }
  return out;
}

/** "pwa_ios-redesign.plan.md" → "Pwa Ios Redesign Plan" */
function titleFromFilename(p: string): string {
  const name = baseName(p).replace(/\.[a-z0-9]+$/i, "");
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_\-.]+/)
    .filter(Boolean);
  if (words.length === 0) return name || p;
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function toolNameLower(name: string | undefined): string {
  return (name || "").trim().toLowerCase();
}


const READ_TOOLS = new Set(["read_file", "view_file", "view_file_outline", "view_code_item"]);
const WRITE_TOOLS = new Set(["write_file", "write_to_file"]);
const EDIT_TOOLS = new Set(["edit_file", "replace_file_content", "multi_replace_file_content"]);

const FRIENDLY_NAMES: Record<string, string> = {
  run_command: "终端命令",
  read_file: "读取文件",
  view_file: "读取文件",
  write_file: "创建文件",
  write_to_file: "创建文件",
  edit_file: "修改文件",
  replace_file_content: "修改文件",
  multi_replace_file_content: "修改文件",
  search_web: "网页搜索",
  read_url_content: "网页读取",
  invoke_subagent: "派出助手",
  define_subagent: "定义助手",
  manage_subagents: "助手管理",
  send_message: "发送消息",
  call_mcp_tool: "MCP 工具",
  list_resources: "资源列表",
  read_resource: "读取资源",
  ask_question: "提问",
  exit_plan_mode: "提交方案",
  update_focus: "进度更新",
  update_steps: "任务清单",
  manage_task: "后台任务",
  schedule: "定时提醒",
  run_workflow: "工作流",
  search_marketplace: "插件市场搜索",
  list_plugin_accounts: "账号查询",
  list_dir: "目录浏览",
  grep_search: "代码搜索",
  find_by_name: "文件查找",
  codebase_search: "代码库搜索",
  generate_image: "图片生成",
  browser_subagent: "浏览器助手",
  swarm: "协作团队",
  command_status: "命令状态",
  send_command_input: "命令输入"
};

/** Friendly (Chinese where known) display name for a raw tool name. */
export function humanizeToolName(name: string): string {
  const lower = toolNameLower(name);
  if (!lower) return "工具";
  if (FRIENDLY_NAMES[lower]) return FRIENDLY_NAMES[lower];
  if (lower.startsWith("browser_")) return "浏览器操作";
  const cleaned = name
    .replace(/^mcp[_:]+/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_\-.:/]+/)
    .filter(Boolean);
  if (cleaned.length === 0) return name;
  return cleaned.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function shortCommand(cmd: string, max = 42): string {
  const one = cmd.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

interface ActionInfo {
  label: string;
  filePath?: string;
  lineRange?: string;
  command?: string;
  query?: string;
}

function describeAction(name: string, input: unknown): ActionInfo {
  const lower = toolNameLower(name);
  const args = getArgs(input);
  const rawPath = argStr(args, "Path", "AbsolutePath", "TargetFile", "path", "file_path", "target_file");
  const filePath = rawPath ? normalizeFilePath(rawPath) : undefined;
  const base = filePath ? baseName(filePath) : undefined;

  if (lower === "run_command") {
    const summary = argStr(args, "toolSummary", "Description", "description");
    const cmd = argStr(args, "CommandLine", "command", "cmd");
    return {
      label: `执行了 ${summary || (cmd ? shortCommand(cmd) : "命令")}`,
      command: cmd
    };
  }
  if (READ_TOOLS.has(lower)) {
    const skillMatch = filePath?.match(/\/skills\/([^/]+)\/SKILL\.md$/i);
    if (skillMatch) {
      return {
        label: `加载了技能 · /${skillMatch[1]}`,
        filePath
      };
    }
    const s = argStr(args, "StartLine", "start_line");
    const e = argStr(args, "EndLine", "end_line");
    const lineRange = s && e ? `L${s}-L${e}` : s ? `L${s}` : undefined;
    return { label: `读取了 ${base || "文件"}`, filePath, lineRange };
  }
  if (WRITE_TOOLS.has(lower)) return { label: `创建了 ${base || "文件"}`, filePath };
  if (EDIT_TOOLS.has(lower)) return { label: `修改了 ${base || "文件"}`, filePath };
  if (lower === "search_web") {
    const query = argStr(args, "query", "Query", "q");
    return { label: `搜索了 ${query || "网页"}`, query };
  }
  if (lower === "read_url_content") {
    const url = argStr(args, "Url", "url");
    return { label: `读取了 ${url ? shortCommand(url, 48) : "网页"}` };
  }
  if (lower === "invoke_subagent") {
    const role = argStr(args, "Role", "role", "TypeName");
    return { label: `派出助手 · ${role || "子任务"}` };
  }
  if (lower === "call_mcp_tool") {
    const tool = argStr(args, "ToolName", "tool_name", "name");
    return { label: `调用了 ${tool ? humanizeToolName(tool) : "MCP 工具"}` };
  }
  if (lower === "exit_plan_mode") return { label: "提交了方案，等待批准" };
  return { label: `调用了 ${humanizeToolName(name)}`, filePath };
}

/** "执行了 Typecheck PWA" → "正在执行 Typecheck PWA"; "派出助手 · X" → "正在派出助手 · X" */
function toLiveLabel(label: string): string {
  const m = label.match(/^(\S{1,4}?)了\s*(.*)$/);
  return m ? `正在${m[1]} ${m[2]}`.trim() : `正在${label}`;
}

function stringifyValue(v: unknown): string {
  const u = unwrapArg(v);
  if (u === undefined || u === null) return "";
  if (typeof u === "string") return u;
  try {
    return JSON.stringify(u, null, 2);
  } catch {
    return String(u);
  }
}

function prettyArgs(input: unknown): string {
  const args = getArgs(input);
  const keys = Object.keys(args);
  if (keys.length === 0) return stringifyValue(input);
  const clean: Record<string, unknown> = {};
  for (const k of keys) {
    if (k === "toolSummary" || k === "toolAction") continue;
    clean[k] = unwrapArg(args[k]);
  }
  try {
    return JSON.stringify(clean, null, 2);
  } catch {
    return stringifyValue(input);
  }
}

/* ---------------- Steps (update_steps) ---------------- */

function findLastFocus(toolCalls: ToolCalls): string | null {
  for (let i = toolCalls.length - 1; i >= 0; i--) {
    const tc = toolCalls[i];
    if (toolNameLower(tc.name) !== "update_focus") continue;
    const focus = argStr(getArgs(tc.input), "focus", "Focus");
    if (focus) return focus;
  }
  return null;
}

/* ---------------- ask_question extraction ---------------- */

function outputToText(output: unknown): string | null {
  if (output === undefined || output === null) return null;
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const parts = output
      .map((p) =>
        typeof p === "string"
          ? p
          : p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string"
            ? ((p as Record<string, unknown>).text as string)
            : ""
      )
      .filter(Boolean);
    return parts.length ? parts.join("\n") : null;
  }
  if (typeof output === "object") {
    const rec = output as Record<string, unknown>;
    for (const k of ["text", "output", "content", "result"]) {
      if (typeof rec[k] === "string") return rec[k] as string;
    }
    try {
      return JSON.stringify(output);
    } catch {
      return null;
    }
  }
  return String(output);
}

export function getAskQuestionCalls(
  toolCalls: ToolCalls
): Array<{ toolCallId: string; questions: AskQuestionItem[]; answerText: string | null }> {
  const out: Array<{ toolCallId: string; questions: AskQuestionItem[]; answerText: string | null }> = [];
  toolCalls.forEach((tc, i) => {
    if (toolNameLower(tc.name) !== "ask_question") return;
    const questions = parseAskQuestionInput(tc.input);
    if (questions.length === 0) return;
    const text = outputToText(tc.output);
    const answerText = text && /^\s*A\d+\s*[:：]/m.test(text) ? text : null;
    out.push({ toolCallId: tc.id || `ask-${i}`, questions, answerText });
  });
  return out;
}

/* ---------------- Approval message ---------------- */

export function ApprovalChip({
  artifactPath,
  artifactTitle,
  onOpenFile
}: {
  artifactPath: string;
  artifactTitle: string;
  onOpenFile?: (filePath: string) => void;
}): JSX.Element {
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 min-h-[32px] pl-2.5 pr-3 py-1 rounded-full bg-[var(--fill-4)] text-[15px] leading-[20px]">
      <CircleCheck className="w-[17px] h-[17px] shrink-0 text-[var(--ios-green)]" strokeWidth={2.2} aria-hidden />
      <span className="shrink-0 text-[var(--label-2)]">已批准执行 ·</span>
      {onOpenFile ? (
        <button
          type="button"
          onClick={() => onOpenFile(artifactPath)}
          className="ios-press min-w-0 truncate font-medium text-[var(--ios-blue)] text-left"
          title={artifactPath}
        >
          {artifactTitle}
        </button>
      ) : (
        <span className="min-w-0 truncate font-medium text-[var(--ios-blue)]" title={artifactPath}>
          {artifactTitle}
        </span>
      )}
    </span>
  );
}

/* ---------------- Artifact chips ---------------- */

export function ArtifactReviewCards({
  toolCalls,
  baseCwd,
  resolvedStates,
  disabled,
  onOpenFile,
  onApprove,
  onComment
}: {
  toolCalls: ToolCalls;
  baseCwd?: string;
  resolvedStates?: ReadonlyMap<string, "approved" | "commented">;
  disabled?: boolean;
  onOpenFile?: (filePath: string) => void;
  onApprove: (artifactPath: string) => Promise<void>;
  onComment: (artifactPath: string, comment: string) => Promise<void>;
}): JSX.Element | null {
  const items = useMemo(
    () => extractActionableArtifacts(toolCalls, baseCwd),
    [toolCalls, baseCwd]
  );
  const [commentOpenByPath, setCommentOpenByPath] = useState<Record<string, boolean>>({});
  const [commentDraftByPath, setCommentDraftByPath] = useState<Record<string, string>>({});
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [localDoneByPath, setLocalDoneByPath] = useState<Record<string, "approved" | "commented">>({});

  if (items.length === 0) return null;

  return (
    <div className="flex flex-col gap-2 my-1.5">
      {items.map((item) => {
        const doneState =
          localDoneByPath[item.path] ?? resolvedStates?.get(item.path) ?? null;
        const alreadyResolved = doneState !== null;
        const commentOpen = Boolean(commentOpenByPath[item.path]);
        const commentText = commentDraftByPath[item.path] ?? "";
        const isBusy = busyPath === item.path;

        if (alreadyResolved) {
          return (
            <div
              key={item.path}
              className="rounded-[14px] bg-[var(--fill-4)] px-3.5 py-2.5 flex items-center justify-between gap-2"
            >
              <span className="flex items-center gap-2 min-w-0">
                <CircleCheck className="w-4 h-4 shrink-0 text-[var(--ios-green)]" strokeWidth={2.2} />
                <span className="ios-subhead text-[var(--label-2)] shrink-0">
                  {doneState === "commented" ? "已提交批注 ·" : "已批准执行 ·"}
                </span>
                <span className="ios-subhead font-medium text-[var(--label)] truncate">
                  {item.title}
                </span>
              </span>
              {onOpenFile && (
                <button
                  type="button"
                  onClick={() => onOpenFile(item.path)}
                  className="ios-press ios-footnote font-medium text-[var(--ios-blue)] shrink-0"
                >
                  查看文档
                </button>
              )}
            </div>
          );
        }

        return (
          <div
            key={item.path}
            data-artifact-review={item.path}
            className="rounded-[14px] bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--separator)] shadow-[0_1px_3px_rgba(0,0,0,0.06)] p-3.5 space-y-2.5"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="text-[12px] font-semibold text-[var(--ios-blue)] mb-0.5">
                  等待你审阅方案 / 产物
                </div>
                <div className="flex items-center gap-1.5 min-w-0">
                  <FileText className="w-4 h-4 shrink-0 text-[var(--ios-blue)]" strokeWidth={2} />
                  <span className="ios-headline text-[var(--label)] truncate">{item.title}</span>
                </div>
                {item.summary && (
                  <div className="ios-footnote text-[var(--label-2)] mt-1 line-clamp-2">
                    {item.summary}
                  </div>
                )}
              </div>
              {onOpenFile && (
                <IOSButton
                  variant="tinted"
                  size="sm"
                  onClick={() => onOpenFile(item.path)}
                  className="shrink-0"
                >
                  打开审阅
                </IOSButton>
              )}
            </div>

            {commentOpen && (
              <div className="space-y-2 pt-0.5">
                <textarea
                  rows={2}
                  value={commentText}
                  onChange={(e) =>
                    setCommentDraftByPath((prev) => ({ ...prev, [item.path]: e.target.value }))
                  }
                  placeholder="输入修改意见，AI 将按批注修订此文档…"
                  className="w-full rounded-[10px] bg-[var(--fill-4)] px-3 py-2 text-[14.5px] leading-[20px] text-[var(--label)] placeholder:text-[var(--label-3)] resize-none focus:outline-none ring-[0.5px] ring-inset ring-[var(--separator)]"
                />
                <div className="flex items-center justify-end gap-2">
                  <IOSButton
                    variant="gray"
                    size="sm"
                    disabled={isBusy}
                    onClick={() =>
                      setCommentOpenByPath((prev) => ({ ...prev, [item.path]: false }))
                    }
                  >
                    取消
                  </IOSButton>
                  <IOSButton
                    variant="filled"
                    size="sm"
                    disabled={disabled || isBusy || !commentText.trim()}
                    onClick={async () => {
                      if (!commentText.trim() || isBusy) return;
                      setBusyPath(item.path);
                      try {
                        await onComment(item.path, commentText.trim());
                        setLocalDoneByPath((prev) => ({ ...prev, [item.path]: "commented" }));
                        setCommentOpenByPath((prev) => ({ ...prev, [item.path]: false }));
                      } catch {
                        // Error toast surfaced by caller; keep draft intact
                      } finally {
                        setBusyPath(null);
                      }
                    }}
                  >
                    {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    发送意见
                  </IOSButton>
                </div>
              </div>
            )}

            {!commentOpen && (
              <div className="flex items-center justify-end gap-2 pt-0.5">
                <IOSButton
                  variant="gray"
                  size="sm"
                  disabled={disabled || isBusy}
                  onClick={() =>
                    setCommentOpenByPath((prev) => ({ ...prev, [item.path]: true }))
                  }
                >
                  <MessageSquarePlus className="w-4 h-4" strokeWidth={2} />
                  修改意见
                </IOSButton>
                <IOSButton
                  variant="filled"
                  size="sm"
                  disabled={disabled || isBusy}
                  onClick={async () => {
                    if (isBusy) return;
                    setBusyPath(item.path);
                    try {
                      await onApprove(item.path);
                      setLocalDoneByPath((prev) => ({ ...prev, [item.path]: "approved" }));
                    } catch {
                      // Error toast surfaced by caller; keep button active for retry
                    } finally {
                      setBusyPath(null);
                    }
                  }}
                >
                  {isBusy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Check className="w-4 h-4" strokeWidth={2.4} />
                  )}
                  批准执行 (Proceed)
                </IOSButton>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ArtifactChips({
  toolCalls,
  baseCwd,
  excludePaths,
  onOpenFile
}: {
  toolCalls: ToolCalls;
  baseCwd?: string;
  excludePaths?: ReadonlySet<string>;
  onOpenFile?: (filePath: string, lineRange?: string) => void;
}): JSX.Element | null {
  const artifacts = useMemo(() => collectArtifactChips(toolCalls, baseCwd, excludePaths), [toolCalls, baseCwd, excludePaths]);
  return <ArtifactLinks artifacts={artifacts} onOpenFile={onOpenFile} />;
}

export function collectArtifactChips(toolCalls: ToolCalls, baseCwd?: string, excludePaths?: ReadonlySet<string>) {
  const seen = new Set<string>();
  const list: Array<{ path: string; title: string }> = [];
  for (const tc of toolCalls) {
    const lower = toolNameLower(tc.name);
    if (!WRITE_TOOLS.has(lower) && !EDIT_TOOLS.has(lower)) continue;
    if (tc.status !== "completed") continue;
    const args = getArgs(tc.input);
    const rawPath = argStr(args, "Path", "TargetFile", "AbsolutePath", "path", "file_path", "target_file");
    if (!rawPath) continue;
    const normRaw = normalizeFilePath(rawPath);
    const path =
      baseCwd &&
      normRaw &&
      !normRaw.startsWith("/") &&
      !normRaw.startsWith("~") &&
      !/^[A-Za-z]:[\\/]/.test(normRaw)
        ? `${normalizeFilePath(baseCwd).replace(/\\/g, "/").replace(/\/+$/, "")}/${normRaw.replace(/^\.?\//, "")}`
        : normRaw;
    if (excludePaths?.has(path)) continue;
    const hasMeta = args.ArtifactMetadata !== undefined && args.ArtifactMetadata !== null;
    const isBrainMd = path.replace(/\\/g, "/").includes("/brain/") && /\.md$/i.test(path);
    if (!hasMeta && !isBrainMd) continue;
    if (seen.has(path)) continue;
    seen.add(path);
    list.push({ path, title: titleFromFilename(path) });
  }
  return list;
}

export function ArtifactLinks({artifacts, onOpenFile}: {
  artifacts: Array<{path: string; title: string}>;
  onOpenFile?: (filePath: string, lineRange?: string) => void;
}) {
  if (artifacts.length === 0) return null;

  return (
    <div className="flex flex-wrap gap-2 my-2">
      {artifacts.map((a) => (
        <button
          key={a.path}
          type="button"
          disabled={!onOpenFile}
          onClick={() => onOpenFile?.(a.path)}
          title={a.path}
          className="ios-press inline-flex max-w-full items-center gap-1.5 min-h-[44px] pl-3 pr-3.5 rounded-full bg-[var(--fill-4)] text-[15px] font-medium text-[var(--label)] disabled:opacity-100"
        >
          <FileText className="w-4 h-4 shrink-0 text-[var(--ios-blue)]" strokeWidth={2} aria-hidden />
          <span className="min-w-0 truncate">{a.title}</span>
          {onOpenFile && (
            <ChevronRight className="w-3.5 h-3.5 shrink-0 text-[var(--label-3)]" strokeWidth={2.4} aria-hidden />
          )}
        </button>
      ))}
    </div>
  );
}

/* ---------------- Steps card ---------------- */

function StepGlyph({ status, live }: { status: StepStatus; live: boolean }) {
  const box = "shrink-0 w-[20px] h-[20px] rounded-full flex items-center justify-center";
  switch (status) {
    case "done":
      return (
        <span className={cx(box, "bg-[var(--ios-blue)] text-white")} aria-label="已完成">
          <Check className="w-3 h-3" strokeWidth={3.2} />
        </span>
      );
    case "in_progress":
      return live ? (
        <span className={cx(box, "text-[var(--ios-blue)]")} aria-label="进行中">
          <ThinkingDots size={4} />
        </span>
      ) : (
        <span className={cx(box, "border-[1.5px] border-[var(--ios-blue)]")} aria-label="进行中" />
      );
    case "skipped":
      return (
        <span className={cx(box, "border-[1.5px] border-[var(--label-3)] text-[var(--label-3)]")} aria-label="已跳过">
          <Minus className="w-3 h-3" strokeWidth={3} />
        </span>
      );
    case "failed":
      return (
        <span className={cx(box, "bg-[var(--ios-red)] text-white")} aria-label="失败">
          <X className="w-3 h-3" strokeWidth={3.2} />
        </span>
      );
    default:
      return <span className={cx(box, "border-[1.5px] border-[var(--label-3)]")} aria-label="待开始" />;
  }
}

export function TurnStepsCard({
  toolCalls,
  isStreaming
}: {
  toolCalls: ToolCalls;
  isStreaming: boolean;
}): JSX.Element | null {
  const steps = useMemo(() => findLastSteps(toolCalls), [toolCalls]);
  const [expandedWhenDone, setExpandedWhenDone] = useState(false);
  if (!steps) return null;
  const summary = summarizeTurnSteps(steps, isStreaming);
  const { done, total, allFinishedCleanly, defaultCollapsed } = summary;

  if (defaultCollapsed && !expandedWhenDone) {
    return (
      <button
        type="button"
        onClick={() => setExpandedWhenDone(true)}
        aria-expanded={false}
        className="ios-press my-1 w-full min-h-[34px] rounded-[11px] bg-[var(--fill-4)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] px-3 py-1.5 flex items-center justify-between gap-2 text-left"
      >
        <span className="flex items-center gap-2 min-w-0">
          {allFinishedCleanly ? (
            <CircleCheck className="w-4 h-4 shrink-0 text-[var(--ios-green)]" strokeWidth={2.3} />
          ) : (
            <span className="w-4 h-4 rounded-full bg-[var(--fill-3)] text-[var(--label-3)] flex items-center justify-center shrink-0">
              <Minus className="w-2.5 h-2.5" strokeWidth={2.8} />
            </span>
          )}
          <span className="text-[13px] font-medium text-[var(--label-2)] truncate tabular-nums">
            {allFinishedCleanly
              ? `已完成全部 ${done}/${total} 项任务步骤`
              : `任务进度（已停止 · ${done}/${total}）`}
          </span>
        </span>
        <span className="shrink-0 inline-flex items-center gap-0.5 text-[12px] font-medium text-[var(--ios-blue)]">
          展开
          <ChevronRight className="w-3.5 h-3.5" strokeWidth={2.3} />
        </span>
      </button>
    );
  }

  return (
    <div className="my-1.5 rounded-[13px] bg-[var(--fill-4)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] px-3.5 pt-2.5 pb-2">
      <div className="flex items-center justify-between pb-1">
        <span className="text-[12.5px] font-semibold text-[var(--label-2)]">任务进度</span>
        <span className="flex items-center gap-2">
          <span className="text-[12.5px] tabular-nums text-[var(--label-2)]">
            {done}/{total}
          </span>
          {defaultCollapsed && (
            <button
              type="button"
              onClick={() => setExpandedWhenDone(false)}
              className="ios-press text-[12px] font-medium text-[var(--ios-blue)]"
            >
              收起
            </button>
          )}
        </span>
      </div>
      <ol>
        {steps.map((s, i) => (
          <li key={`${i}-${s.title}`} className="flex items-start gap-2.5 py-[5px]">
            <span className="pt-[1px]">
              <StepGlyph status={s.status} live={isStreaming} />
            </span>
            <span
              className={cx(
                "flex-1 min-w-0 text-[14px] leading-[20px] break-words",
                s.status === "done" && "text-[var(--label)]",
                s.status === "in_progress" && "text-[var(--label)] font-medium",
                s.status === "pending" && "text-[var(--label-2)]",
                s.status === "skipped" && "text-[var(--label-3)] line-through",
                s.status === "failed" && "text-[var(--ios-red)] font-medium"
              )}
            >
              {s.title}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/* ---------------- Focus line ---------------- */

export function TurnFocusLine({
  toolCalls,
  isStreaming
}: {
  toolCalls: ToolCalls;
  isStreaming: boolean;
}): JSX.Element | null {
  const focus = useMemo(() => findLastFocus(toolCalls), [toolCalls]);
  if (!isStreaming || !focus) return null;
  return (
    <div className="my-2 flex items-center gap-2 text-[15px] leading-[20px] text-[var(--label-2)] ios-anim-fade" aria-live="polite">
      <ThinkingDots size={5} className="shrink-0 text-[var(--label-3)]" />
      <span className="min-w-0 truncate">{focus}</span>
    </div>
  );
}

/* ---------------- Turn process timeline ---------------- */

const OUTPUT_PREVIEW_CHARS = 900;
const OUTPUT_PREVIEW_LINES = 10;

function MonoBlock({ text, tone = "normal" }: { text: string; tone?: "normal" | "muted" }) {
  const [full, setFull] = useState(false);
  const lines = useMemo(() => text.split("\n"), [text]);
  const long = text.length > OUTPUT_PREVIEW_CHARS || lines.length > OUTPUT_PREVIEW_LINES;
  const shown = useMemo(() => {
    if (!long || full) return text;
    const byLines =
      lines.length > OUTPUT_PREVIEW_LINES
        ? lines.slice(0, OUTPUT_PREVIEW_LINES).join("\n")
        : text;
    const clipped =
      byLines.length > OUTPUT_PREVIEW_CHARS
        ? byLines.slice(0, OUTPUT_PREVIEW_CHARS)
        : byLines;
    return `${clipped}…`;
  }, [full, lines, long, text]);
  return (
    <div className="rounded-[10px] bg-[var(--fill-4)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] overflow-hidden">
      <pre
        className={cx(
          "px-3 py-2 text-[12px] leading-[17px] whitespace-pre-wrap break-words overflow-x-auto",
          full ? "max-h-[60vh] overflow-y-auto" : "max-h-56 overflow-y-hidden",
          tone === "muted" ? "text-[var(--label-2)]" : "text-[var(--label)]"
        )}
        style={{ fontFamily: "var(--font-mono)" }}
      >
        {shown}
      </pre>
      {long && (
        <button
          type="button"
          onClick={() => setFull((v) => !v)}
          className="w-full h-8 text-[12.5px] font-medium text-[var(--ios-blue)] border-t-[0.5px] border-[var(--separator)]"
        >
          {full ? "收起" : "显示更多"}
        </button>
      )}
    </div>
  );
}

function ThoughtBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 160 || text.split("\n").length > 4;
  return (
    <div className="py-1">
      <p
        className={cx(
          "text-[13.5px] leading-[20px] text-[var(--label-2)] whitespace-pre-wrap break-words",
          long && !open && "line-clamp-4"
        )}
      >
        {text}
      </p>
      {long && (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="mt-0.5 text-[12.5px] font-medium text-[var(--ios-blue)]"
        >
          {open ? "收起" : "展开"}
        </button>
      )}
    </div>
  );
}

function ActionRow({
  entry,
  onOpenFile,
  live
}: {
  live: boolean;
  entry: Extract<Entry, { kind: "tool" }>;
  onOpenFile?: (filePath: string, lineRange?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const info = useMemo(() => describeAction(entry.name, entry.input), [entry.name, entry.input]);
  const running = live && (entry.status === "running" || entry.status === "pending");
  const failed = entry.status === "failed";
  const outputText = useMemo(() => open ? stringifyValue(entry.output).trim() : "", [open, entry.output]);
  const lower = toolNameLower(entry.name);
  const isFileTool = READ_TOOLS.has(lower) || WRITE_TOOLS.has(lower) || EDIT_TOOLS.has(lower);

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="ios-row-press -mx-1 px-1 w-[calc(100%+0.5rem)] min-h-[44px] py-1 rounded-[8px] flex items-center gap-2 text-left"
      >
        <span className="text-[11px] text-[var(--label-2)] font-medium shrink-0">{entry.phase}</span>
        {running && <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin text-[var(--label-3)]" aria-label="运行中" />}
        {failed && (
          <span className="shrink-0 w-[14px] h-[14px] rounded-full bg-[var(--ios-red)] text-white flex items-center justify-center" aria-label="失败">
            <X className="w-2.5 h-2.5" strokeWidth={3.4} />
          </span>
        )}
        <span
          className={cx(
            "flex-1 min-w-0 truncate text-[13.5px] leading-[19px]",
            failed ? "text-[var(--ios-red)] font-medium" : "text-[var(--label-2)]"
          )}
        >
          {info.label}
          {info.lineRange && (
            <span className="ml-1 text-[12px] text-[var(--label-3)] tabular-nums">
              {info.lineRange.replace(/L/g, "")}
            </span>
          )}
        </span>
        <ChevronRight
          className={cx(
            "w-3.5 h-3.5 shrink-0 text-[var(--label-3)] transition-transform duration-200",
            open && "rotate-90"
          )}
          strokeWidth={2.2}
          aria-hidden
        />
      </button>

      {open && (
        <div className="pb-2 pt-0.5 space-y-1.5 ios-anim-fade">
          {info.filePath && (
            onOpenFile ? (
              <button
                type="button"
                onClick={() => onOpenFile(info.filePath!, info.lineRange)}
                className="ios-press max-w-full text-left text-[13px] leading-[18px] text-[var(--ios-blue)] break-all"
                style={{ fontFamily: "var(--font-mono)" }}
              >
                {info.filePath}
                {info.lineRange ? `#${info.lineRange}` : ""}
              </button>
            ) : (
              <div
                className="text-[13px] leading-[18px] text-[var(--label-2)] break-all"
                style={{ fontFamily: "var(--font-mono)" }}
              >
                {info.filePath}
              </div>
            )
          )}
          {info.command && <MonoBlock text={`$ ${info.command}`} />}
          {info.query && !info.command && (
            <div className="text-[13px] text-[var(--label-2)]">关键词：{info.query}</div>
          )}
          {!info.command && !info.query && !isFileTool && entry.input !== undefined && (
            <MonoBlock text={prettyArgs(entry.input)} tone="muted" />
          )}
          {outputText && <MonoBlock text={outputText} tone="muted" />}
          {!outputText && running && (
            <div className="text-[13px] text-[var(--label-3)]">正在执行…</div>
          )}
        </div>
      )}
    </div>
  );
}

export function TurnProcess({
  thinking,
  toolCalls,
  steps,
  isStreaming,
  onOpenFile
}: {
  thinking: string;
  toolCalls: ToolCalls;
  steps?: TranscriptStep[];
  isStreaming: boolean;
  onOpenFile?: (filePath: string, lineRange?: string) => void;
}): JSX.Element | null {
  const entries = useMemo(() => buildTimeline(thinking, toolCalls, steps), [steps, thinking, toolCalls]);
  return <TurnTimeline entries={entries} isStreaming={isStreaming} onOpenFile={onOpenFile} />;
}

const timelinePageSize = 12;

export const TurnTimeline = memo(function TurnTimeline({ entries, isStreaming, onOpenFile }: {
  entries: Entry[];
  isStreaming: boolean;
  onOpenFile?: (filePath: string, lineRange?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [limit, setLimit] = useState(timelinePageSize);
  function collapse() {
    setOpen(false);
    setLimit(timelinePageSize);
    setFailuresOnly(false);
  }

  if (entries.length === 0) return null;

  const actionCount = entries.filter((e) => e.kind === "tool").length;
  const failedCount = entries.filter((e) => e.kind === "tool" && e.status === "failed").length;
  const hasThought = entries.some((e) => e.kind === "thought");
  const last = entries[entries.length - 1];

  let summary: string;
  if (isStreaming) {
    summary =
      last.kind === "tool" && (last.status === "running" || last.status === "pending")
        ? toLiveLabel(describeAction(last.name, last.input).label)
        : "正在思考…";
  } else if (failedCount > 0) {
    summary =
      actionCount > 0 ? `执行了 ${actionCount} 个步骤 · ${failedCount} 步异常` : "思考完成";
  } else {
    const parts: string[] = [];
    if (hasThought) parts.push("已思考");
    if (actionCount > 0) parts.push(`执行了 ${actionCount} 个步骤`);
    summary = parts.join(" · ");
  }

  const hasFailure = !isStreaming && failedCount > 0;
  const incomplete = !isStreaming && entries.some(e => e.kind === "tool" && e.status !== "completed" && e.status !== "failed");
  const filtered = failuresOnly && failedCount > 0;
  const page = open ? timelineWindow(entries, limit, filtered) : null;

  return (
    <div className="mb-0.5">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`执行时间线：${summary}`}
        onClick={() => open ? collapse() : setOpen(true)}
        className={cx(
          "ios-press min-h-[44px] max-w-full px-3 py-1 rounded-full inline-flex items-center gap-1.5 text-left text-[13px] leading-[18px] transition-colors",
          hasFailure
            ? "bg-[rgba(220,38,38,0.08)] text-[var(--ios-red)] ring-[0.5px] ring-inset ring-[rgba(220,38,38,0.22)]"
            : "bg-[var(--fill-4)] text-[var(--label-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)]"
        )}
      >
        {isStreaming ? (
          <ThinkingDots size={4.5} className="shrink-0 text-[var(--ios-blue)]" />
        ) : hasFailure ? (
          <span
            className="shrink-0 w-3.5 h-3.5 rounded-full bg-[var(--ios-red)] text-white inline-flex items-center justify-center"
            aria-hidden
          >
            <X className="w-2.5 h-2.5" strokeWidth={3.2} />
          </span>
        ) : incomplete ? (
          <Minus className="w-3.5 h-3.5 shrink-0" aria-label="部分步骤状态待确认" />
        ) : (
          <Check className="w-3.5 h-3.5 shrink-0 text-[var(--ios-green)]" strokeWidth={2.6} aria-hidden />
        )}
        <span className="min-w-0 truncate font-medium">{summary}</span>
        {isStreaming && actionCount > 0 && (
          <span className="shrink-0 text-[12px] text-[var(--label-3)] tabular-nums">· {actionCount} 步</span>
        )}
        <ChevronRight
          className={cx(
            "w-3.5 h-3.5 shrink-0 text-[var(--label-3)] transition-transform duration-200",
            open && "rotate-90"
          )}
          strokeWidth={2.2}
          aria-hidden
        />
      </button>

      {page && (
        <section aria-label="执行时间线" className="mt-1.5 px-3 rounded-[14px] bg-[var(--fill-4)] ios-anim-fade">
          <div className="flex items-center justify-between gap-2 min-h-[44px] text-[12px] font-medium">
            <span className="text-[var(--label-2)]">执行时间线 · {entries.length} 条记录</span>
            {failedCount > 0 && (
              <button type="button" aria-pressed={filtered}
                onClick={() => { setFailuresOnly(!filtered); setLimit(timelinePageSize); }}
                className="min-h-[44px] text-[var(--ios-red)]">
                {filtered ? "显示全部" : `只看异常 (${failedCount})`}
              </button>
            )}
          </div>
          {page.hidden > 0 && (
            <button type="button" onClick={() => setLimit(n => n + timelinePageSize)}
              className="w-full min-h-[44px] text-[13px] text-[var(--ios-blue)]">
              展开更早记录 · 还有 {page.hidden} 条
            </button>
          )}
          <ol className="ml-1 border-l border-[var(--separator)]">
            {page.visible.map(({entry, index}) => (
              <li key={`${entry.kind}-${index}`} className="relative pl-3">
                <span aria-hidden className={cx("absolute -left-[4px] top-[18px] w-[7px] h-[7px] rounded-full",
                  entry.kind === "thought" ? "bg-[var(--ios-gray)]" : entry.status === "failed" ? "bg-[var(--ios-red)]" :
                  entry.status === "completed" ? "bg-[var(--ios-green)]" : "bg-[var(--ios-blue)]")} />
                {entry.kind === "thought" ? (
                  <div className="pt-3"><span className="text-[11px] text-[var(--label-2)]">思考</span><ThoughtBlock text={entry.text} /></div>
                ) : <ActionRow entry={entry} live={isStreaming} onOpenFile={onOpenFile} />}
              </li>
            ))}
          </ol>
          <button type="button" onClick={collapse} className="w-full min-h-[44px] text-[13px] text-[var(--ios-blue)]">收起时间线</button>
        </section>
      )}
    </div>
  );
});

function extractSubagentIdFromOutput(output: unknown): string | undefined {
  const raw = typeof output === "string" ? output : output !== undefined ? JSON.stringify(output) : "";
  if (!raw) return undefined;
  const m = raw.match(/"conversationId"\s*:\s*"([0-9a-f-]{16,})"/i);
  return m?.[1];
}

export function SubagentCalloutCards({
  toolCalls,
  steps,
  activeOverview,
  onOpenSubsessionTab,
  onOpenOverviewTab
}: {
  toolCalls: ToolCalls;
  steps?: TranscriptStep[];
  activeOverview?: ConversationOverview | null;
  onOpenSubsessionTab?: (
    sessionId: string,
    title: string,
    sessionKind: "subagent" | "side_question",
    subtitle?: string
  ) => void;
  onOpenOverviewTab?: () => void;
}): JSX.Element | null {
  const cards = useMemo(() => {
    const rawEntries: Array<{
      name: string;
      status: ToolStatus;
      input?: unknown;
      output?: unknown;
    }> = [];

    if (toolCalls.length > 0) {
      for (const tc of toolCalls) {
        if (toolNameLower(tc.name) === "invoke_subagent") {
          rawEntries.push({
            name: tc.name,
            status: tc.status,
            input: tc.input,
            output: tc.output
          });
        }
      }
    } else if (steps && steps.length > 0) {
      for (const st of steps) {
        if (st.kind === "tool" && toolNameLower(st.toolName) === "invoke_subagent") {
          rawEntries.push({
            name: st.toolName || "invoke_subagent",
            status: st.status ?? "completed",
            input: st.input,
            output: st.output
          });
        }
      }
    }

    if (rawEntries.length === 0) return [];

    const overviewById = new Map(
      (activeOverview?.subagents ?? []).map((sa) => [sa.conversationId, sa] as const)
    );

    const out: Array<{
      key: string;
      conversationId?: string;
      role: string;
      typeName: string;
      prompt: string;
      running: boolean;
      failed: boolean;
      latestActivity?: string;
    }> = [];
    const seen = new Set<string>();

    for (let i = 0; i < rawEntries.length; i++) {
      const entry = rawEntries[i];
      const args = getArgs(entry.input);
      const role =
        String(args.Role ?? args.role ?? args.TypeName ?? args.typeName ?? "子代理").trim() ||
        "子代理";
      const typeName = String(args.TypeName ?? args.typeName ?? "subagent").trim();
      const prompt = String(args.Prompt ?? args.prompt ?? "")
        .replace(/\s+/g, " ")
        .trim();
      const conversationId = extractSubagentIdFromOutput(entry.output);
      const liveSa = conversationId ? overviewById.get(conversationId) : undefined;
      const upperState = liveSa ? liveSa.state.toUpperCase() : "";
      const running = liveSa
        ? Boolean(liveSa.running || upperState.includes("RUNNING"))
        : entry.status === "running" || entry.status === "pending";
      const failed = liveSa
        ? upperState.includes("FAIL") || upperState.includes("ERROR")
        : entry.status === "failed";
      const key = conversationId || `${i}-${role}-${typeName}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        conversationId,
        role: liveSa?.role || role,
        typeName: liveSa?.typeName || typeName,
        prompt,
        running,
        failed,
        latestActivity: liveSa?.latestActivity
      });
    }
    return out;
  }, [toolCalls, steps, activeOverview]);

  if (cards.length === 0) return null;

  return (
    <div className="my-1 flex flex-col gap-1.5">
      {cards.map((card) => {
        const clickable = Boolean(
          (card.conversationId && onOpenSubsessionTab) || onOpenOverviewTab
        );
        const handleOpen = () => {
          if (card.conversationId && onOpenSubsessionTab) {
            onOpenSubsessionTab(
              card.conversationId,
              card.role,
              "subagent",
              card.typeName
            );
          } else {
            onOpenOverviewTab?.();
          }
        };

        if (!card.running && !card.failed) {
          return (
            <button
              key={card.key}
              type="button"
              disabled={!clickable}
              onClick={handleOpen}
              data-testid="done-subagent-card"
              className="w-full min-h-[34px] text-left rounded-[11px] px-3 py-1.5 bg-[var(--fill-4)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] ios-press flex items-center justify-between gap-2"
            >
              <span className="flex items-center gap-2 min-w-0">
                <CircleCheck className="w-4 h-4 shrink-0 text-[var(--ios-green)]" strokeWidth={2.3} />
                <span className="text-[13px] font-medium text-[var(--label-2)] truncate">
                  子助手「{card.role}」已完成
                </span>
                <span className="px-1.5 py-0.5 rounded-full bg-[var(--fill-3)] text-[10px] leading-none font-mono text-[var(--label-3)] shrink-0">
                  {card.typeName}
                </span>
              </span>
              {clickable && (
                <span className="shrink-0 inline-flex items-center gap-0.5 text-[12px] font-medium text-[var(--ios-blue)]">
                  查看记录
                  <ChevronRight className="w-3.5 h-3.5" strokeWidth={2.3} />
                </span>
              )}
            </button>
          );
        }

        return (
          <button
            key={card.key}
            type="button"
            disabled={!clickable}
            onClick={handleOpen}
            data-testid={card.running ? "running-subagent-card" : "done-subagent-card"}
            className={cx(
              "w-full text-left rounded-[13px] px-3.5 py-2.5 transition-colors ios-press flex items-center gap-3",
              card.running
                ? "bg-[rgba(79,70,229,0.08)] dark:bg-[rgba(99,102,241,0.18)] ring-1 ring-inset ring-[rgba(79,70,229,0.28)]"
                : "bg-[rgba(220,38,38,0.08)] ring-1 ring-inset ring-[rgba(220,38,38,0.25)]"
            )}
          >
            <span
              className={cx(
                "w-8 h-8 rounded-[10px] flex items-center justify-center shrink-0 text-white",
                card.running ? "bg-[var(--ios-indigo)]" : "bg-[var(--ios-red)]"
              )}
            >
              {card.running ? (
                <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2.4} />
              ) : (
                <Bot className="w-4 h-4" strokeWidth={2.1} />
              )}
            </span>

            <span className="flex-1 min-w-0">
              <span className="flex items-center gap-1.5 min-w-0">
                <span className="text-[14px] font-semibold text-[var(--label)] truncate">
                  {card.role}
                </span>
                <span className="px-1.5 py-0.5 rounded-full bg-[var(--fill-3)] text-[10.5px] leading-none font-mono text-[var(--label-2)] shrink-0">
                  {card.typeName}
                </span>
              </span>
              {(card.latestActivity || card.prompt) && (
                <span className="block text-[12.5px] text-[var(--label-2)] truncate mt-0.5">
                  {card.latestActivity ? `实时：${card.latestActivity}` : card.prompt}
                </span>
              )}
            </span>

            <span className="shrink-0 flex items-center gap-1">
              {card.running ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[rgba(22,163,74,0.14)] text-[var(--ios-green)] text-[11px] font-semibold">
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--ios-green)] animate-pulse" />
                  运行中
                </span>
              ) : (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-[rgba(220,38,38,0.14)] text-[var(--ios-red)] text-[11px] font-semibold">
                  执行异常
                </span>
              )}
              {clickable && (
                <ChevronRight className="w-3.5 h-3.5 text-[var(--label-3)]" strokeWidth={2.3} />
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export type { AskQuestionItem };
