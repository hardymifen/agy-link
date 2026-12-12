import type {
  ModelOption,
  SessionConfigState,
  ThoughtLevel,
  TranscriptItem
} from "@agy-link/protocol";

type ToolCalls = NonNullable<TranscriptItem["toolCalls"]>;

export function unwrapToolValue(val: unknown): unknown {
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

function getToolArgs(input: unknown): Record<string, unknown> {
  const raw = unwrapToolValue(input);
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function readArgStr(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = unwrapToolValue(args[k]);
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

export function normalizeArtifactFilePath(p: string): string {
  let out = p.trim();
  if (/^file:\/\/localhost\//i.test(out)) {
    out = out.slice("file://localhost".length);
  } else if (/^file:\/\//i.test(out)) {
    out = out.slice("file://".length);
  }
  try {
    out = decodeURIComponent(out);
  } catch {
    /* keep raw */
  }
  if (/^\/[A-Za-z]:[\\/]/.test(out)) {
    out = out.slice(1);
  }
  return out;
}

export function titleFromArtifactFilename(p: string): string {
  const name = baseName(p).replace(/\.[a-z0-9]+$/i, "");
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_\-.]+/)
    .filter(Boolean);
  if (words.length === 0) return name || p;
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

export function toFileUri(filePath: string): string {
  const clean = normalizeArtifactFilePath(filePath);
  if (/^file:\/\//i.test(clean)) return encodeURI(clean);
  if (/^[A-Za-z]:[\\/]/.test(clean)) {
    return `file:///${encodeURI(clean.replace(/\\/g, "/"))}`;
  }
  return `file://${encodeURI(clean)}`;
}

export function formatArtifactApprovalMessage(
  artifactPath: string,
  extraComment?: string
): string {
  const uri = toFileUri(artifactPath);
  const trimmedComment = (extraComment ?? "").trim();
  return trimmedComment
    ? `Comments on artifact URI: ${uri}\n${trimmedComment}\nThe user has approved this document.`
    : `Comments on artifact URI: ${uri}\nThe user has approved this document.`;
}

export function formatArtifactCommentMessage(artifactPath: string, comment: string): string {
  const uri = toFileUri(artifactPath);
  return `Comments on artifact URI: ${uri}\n${comment.trim()}`;
}

export function parseArtifactFeedbackMessage(content: string): {
  artifactPath: string;
  artifactTitle: string;
  approved: boolean;
  extraText: string;
} | null {
  if (!content) return null;
  const text = content.replace(/\r/g, "");
  const m = text.match(/^\s*Comments on artifact URI:\s*([^\n]+?)\s*\n/i);
  if (!m) return null;
  const approvalRe = /The user has approved this document\.?/i;
  const approved = approvalRe.test(text);
  const artifactPath = normalizeArtifactFilePath(m[1]);
  const extraText = text
    .slice(m[0].length)
    .replace(approvalRe, "")
    .trim();
  return {
    artifactPath,
    artifactTitle: titleFromArtifactFilename(artifactPath),
    approved,
    extraText
  };
}

export function parseApprovalMessage(
  content: string
): { artifactPath: string; artifactTitle: string; extraText: string } | null {
  const parsed = parseArtifactFeedbackMessage(content);
  if (!parsed || !parsed.approved) return null;
  return {
    artifactPath: parsed.artifactPath,
    artifactTitle: parsed.artifactTitle,
    extraText: parsed.extraText
  };
}

export interface ActionableArtifactItem {
  path: string;
  title: string;
  summary?: string;
  requestFeedback: boolean;
}

const ARTIFACT_MUTATE_TOOLS = new Set([
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content"
]);

export function extractActionableArtifacts(toolCalls: ToolCalls): ActionableArtifactItem[] {
  const seen = new Set<string>();
  const list: ActionableArtifactItem[] = [];
  const hasExitPlan = toolCalls.some(
    (tc) => tc.status !== "failed" && (tc.name || "").trim().toLowerCase() === "exit_plan_mode"
  );

  for (const tc of toolCalls) {
    const lowerName = (tc.name || "").trim().toLowerCase();
    if (!ARTIFACT_MUTATE_TOOLS.has(lowerName)) continue;
    if (tc.status === "failed" || tc.status === "running" || tc.status === "pending") continue;
    const args = getToolArgs(tc.input);
    const rawPath = readArgStr(
      args,
      "Path",
      "TargetFile",
      "AbsolutePath",
      "path",
      "file_path",
      "target_file"
    );
    if (!rawPath) continue;
    const normPath = normalizeArtifactFilePath(rawPath);
    const metaRaw = unwrapToolValue(args.ArtifactMetadata);
    const metaObj =
      metaRaw && typeof metaRaw === "object" ? (metaRaw as Record<string, unknown>) : null;
    const isBrainMd = normPath.replace(/\\/g, "/").includes("/brain/") && /\.md$/i.test(normPath);
    if (!metaObj && !isBrainMd) continue;

    const reqRaw = metaObj
      ? unwrapToolValue(metaObj.RequestFeedback ?? metaObj.requestFeedback)
      : undefined;
    const requestFeedback =
      reqRaw === true || reqRaw === "true" || (hasExitPlan && isBrainMd);
    if (!requestFeedback) continue;

    const summaryRaw = metaObj ? unwrapToolValue(metaObj.Summary ?? metaObj.summary) : undefined;
    const summary =
      typeof summaryRaw === "string" && summaryRaw.trim()
        ? summaryRaw.trim().split(/\r?\n/)[0]?.slice(0, 140)
        : undefined;

    if (seen.has(normPath)) continue;
    seen.add(normPath);
    list.push({
      path: normPath,
      title: titleFromArtifactFilename(normPath),
      summary,
      requestFeedback: true
    });
  }
  return list;
}

export function resolveSupportedThoughtLevelsForModel(
  modelId: string,
  modelOpt?: ModelOption,
  cfg?: SessionConfigState | null
): ThoughtLevel[] {
  if (modelOpt?.supportedThoughtLevels) {
    return modelOpt.supportedThoughtLevels;
  }
  const low = (modelId || "").trim().toLowerCase();
  if (low.startsWith("gemini-pro-orchestrator")) {
    return [];
  }
  if (low.startsWith("claude-") || low.startsWith("gemini-4-carbon")) {
    return ["low", "medium", "high"];
  }
  if (low === "codex" || low.startsWith("codex:") || low.startsWith("gemini-4-")) {
    return ["low", "medium", "high", "xhigh"];
  }
  if (cfg?.model === modelId && cfg.availableThoughtLevels) {
    return cfg.availableThoughtLevels.map((t) => t.id);
  }
  return ["low", "medium", "high", "xhigh"];
}
