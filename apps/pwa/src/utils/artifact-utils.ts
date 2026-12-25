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

export function normalizeArtifactFilePath(p: string, baseCwd?: string): string {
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
  if (
    baseCwd &&
    out &&
    !out.startsWith("/") &&
    !out.startsWith("~") &&
    !/^[A-Za-z]:[\\/]/.test(out)
  ) {
    const normBase = normalizeArtifactFilePath(baseCwd)
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    if (normBase) {
      out = `${normBase}/${out.replace(/^\.?\//, "")}`;
    }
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

export function toFileUri(filePath: string, baseCwd?: string): string {
  const clean = normalizeArtifactFilePath(filePath, baseCwd);
  if (/^[A-Za-z]:[\\/]/.test(clean)) {
    const [drive, ...rest] = clean.replace(/\\/g, "/").split("/");
    const encodedRest = rest.map((seg) => encodeURIComponent(seg)).join("/");
    return `file:///${drive}${encodedRest ? `/${encodedRest}` : ""}`;
  }
  const posix = clean.replace(/\\/g, "/");
  const parts = posix.split("/");
  const encodedPath = parts
    .map((seg, idx) => (idx === 0 && seg === "" ? "" : encodeURIComponent(seg)))
    .join("/");
  return encodedPath.startsWith("/") ? `file://${encodedPath}` : `file:///${encodedPath}`;
}

export function formatArtifactApprovalMessage(
  artifactPath: string,
  extraComment?: string,
  baseCwd?: string
): string {
  const uri = toFileUri(artifactPath, baseCwd);
  const trimmedComment = (extraComment ?? "").trim();
  return trimmedComment
    ? `Comments on artifact URI: ${uri}\n${trimmedComment}\nThe user has approved this document.`
    : `Comments on artifact URI: ${uri}\nThe user has approved this document.`;
}

export function formatArtifactCommentMessage(
  artifactPath: string,
  comment: string,
  baseCwd?: string
): string {
  const uri = toFileUri(artifactPath, baseCwd);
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

export function extractActionableArtifacts(
  toolCalls: ToolCalls,
  baseCwd?: string
): ActionableArtifactItem[] {
  const byPath = new Map<
    string,
    {
      path: string;
      title: string;
      summary?: string;
      requestFeedback: boolean;
    }
  >();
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
    const normPath = normalizeArtifactFilePath(rawPath, baseCwd);
    const metaRaw = unwrapToolValue(args.ArtifactMetadata);
    const metaObj =
      metaRaw && typeof metaRaw === "object" ? (metaRaw as Record<string, unknown>) : null;
    const isBrainMd = normPath.replace(/\\/g, "/").includes("/brain/") && /\.md$/i.test(normPath);
    const prev = byPath.get(normPath);
    if (!metaObj && !isBrainMd && !prev) continue;

    const reqRaw = metaObj
      ? unwrapToolValue(metaObj.RequestFeedback ?? metaObj.requestFeedback)
      : undefined;
    const explicitTrue = reqRaw === true || reqRaw === "true";
    const explicitFalse = reqRaw === false || reqRaw === "false";
    const requestFeedback =
      explicitTrue ||
      (hasExitPlan && isBrainMd) ||
      (!explicitFalse && Boolean(prev?.requestFeedback));

    const summaryRaw = metaObj ? unwrapToolValue(metaObj.Summary ?? metaObj.summary) : undefined;
    const summary =
      typeof summaryRaw === "string" && summaryRaw.trim()
        ? summaryRaw.trim().split(/\r?\n/)[0]?.slice(0, 140)
        : prev?.summary;

    byPath.set(normPath, {
      path: normPath,
      title: titleFromArtifactFilename(normPath),
      summary,
      requestFeedback
    });
  }
  return Array.from(byPath.values()).filter((item) => item.requestFeedback);
}

export function detectKeyboardViewport(params: {
  vvHeight: number;
  vvOffsetTop: number;
  innerHeight: number;
  clientHeight?: number;
  lastUnscrolledLayoutHeight?: number;
}): {
  isKeyboardOpen: boolean;
  nextUnscrolledLayoutHeight: number;
} {
  const currentLayoutH = Math.max(params.innerHeight || 0, params.clientHeight || 0);
  const vvH = params.vvHeight || currentLayoutH;
  const vvTop = params.vvOffsetTop || 0;
  let nextUnscrolled = params.lastUnscrolledLayoutHeight || currentLayoutH;
  if (vvTop <= 2 && Math.abs(vvH - currentLayoutH) < 40) {
    nextUnscrolled = currentLayoutH;
  }
  const refHeight = Math.max(currentLayoutH, nextUnscrolled);
  const isKeyboardOpen = vvH < refHeight - 140 || vvTop > 20;
  return {
    isKeyboardOpen,
    nextUnscrolledLayoutHeight: nextUnscrolled
  };
}

export function computePaletteMaxHeight(params: {
  barTop: number;
  navBottom?: number | null;
  rootTop?: number | null;
  safeTopHeight?: number | null;
  marginPx?: number;
  minPx?: number;
  maxPx?: number;
}): number {
  const rootTop =
    typeof params.rootTop === "number" && Number.isFinite(params.rootTop)
      ? params.rootTop
      : 0;
  const safeTop =
    typeof params.safeTopHeight === "number" && Number.isFinite(params.safeTopHeight)
      ? Math.max(0, params.safeTopHeight)
      : 0;
  const navBottom =
    typeof params.navBottom === "number" && Number.isFinite(params.navBottom)
      ? params.navBottom
      : rootTop + 44;
  const topBound = Math.max(navBottom, rootTop, safeTop);
  const margin = params.marginPx ?? 12;
  const minPx = params.minPx ?? 56;
  const maxPx = params.maxPx ?? 340;
  const avail = Math.floor(params.barTop - topBound - margin);
  if (!Number.isFinite(avail) || avail <= 0) return minPx;
  return Math.min(maxPx, Math.max(minPx, avail));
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
  if (
    low === "codex" ||
    low.startsWith("codex:") ||
    low.startsWith("gemini-4-") ||
    low.startsWith("gemini-helium")
  ) {
    return ["low", "medium", "high", "xhigh"];
  }
  if (cfg?.model === modelId && cfg.availableThoughtLevels) {
    return cfg.availableThoughtLevels.map((t) => t.id);
  }
  return ["low", "medium", "high", "xhigh"];
}

export interface ActiveComposerToken {
  kind: "slash" | "mention";
  query: string;
  tokenStart: number;
  tokenEnd: number;
}

export function extractActiveComposerToken(
  text: string,
  caretPos?: number
): ActiveComposerToken | null {
  const pos =
    typeof caretPos === "number"
      ? Math.max(0, Math.min(text.length, caretPos))
      : text.length;
  const prefix = text.slice(0, pos);

  const quotedAt = prefix.match(/(?:^|\s)(@"([^"\r\n]*))$/);
  if (quotedAt) {
    const token = quotedAt[1]!;
    return {
      kind: "mention",
      query: quotedAt[2] ?? "",
      tokenStart: pos - token.length,
      tokenEnd: pos
    };
  }

  const plainAt = prefix.match(/(?:^|\s)(@([^\s@"]*))$/);
  if (plainAt) {
    const token = plainAt[1]!;
    return {
      kind: "mention",
      query: plainAt[2] ?? "",
      tokenStart: pos - token.length,
      tokenEnd: pos
    };
  }

  const slash = prefix.match(/(?:^|\s)(\/([^\s/]*))$/);
  if (slash) {
    const token = slash[1]!;
    return {
      kind: "slash",
      query: slash[2] ?? "",
      tokenStart: pos - token.length,
      tokenEnd: pos
    };
  }

  return null;
}

export function replaceActiveComposerToken(
  text: string,
  caretPos: number | undefined,
  kind: "slash" | "mention",
  replacement: string,
  options?: { isDirectory?: boolean }
): { text: string; caret: number } {
  const pos =
    typeof caretPos === "number"
      ? Math.max(0, Math.min(text.length, caretPos))
      : text.length;
  let formatted: string;
  if (kind === "slash") {
    formatted = `/${replacement} `;
  } else {
    const needsQuotes = /\s/.test(replacement);
    if (options?.isDirectory) {
      const cleanDir = `${replacement.replace(/\/+$/, "")}/`;
      formatted = needsQuotes ? `@"${cleanDir}` : `@${cleanDir}`;
    } else {
      formatted = needsQuotes ? `@"${replacement}" ` : `@${replacement} `;
    }
  }

  const tok = extractActiveComposerToken(text, pos);
  if (tok && tok.kind === kind) {
    const before = text.slice(0, tok.tokenStart);
    const rawAfter = text.slice(tok.tokenEnd);
    const after =
      formatted.endsWith(" ") && rawAfter.startsWith(" ") ? rawAfter.slice(1) : rawAfter;
    return {
      text: `${before}${formatted}${after}`,
      caret: before.length + formatted.length
    };
  }

  const before = text.slice(0, pos);
  const after = text.slice(pos);
  const padBefore = before.length > 0 && !/\s$/.test(before) ? " " : "";
  const inserted = `${padBefore}${formatted}`;
  return {
    text: `${before}${inserted}${after}`,
    caret: before.length + inserted.length
  };
}

/**
 * Computes resolved ("approved" | "commented") status for actionable artifacts produced at
 * `turnIndex`, stopping per-artifact once a later assistant turn re-requests feedback on that
 * same artifact path so a Round-2 Proceed never overwrites Round-1's "commented" badge.
 */
export function computeTurnArtifactResolutionMap(
  messages: TranscriptItem[],
  turnIndex: number,
  baseCwd?: string
): Map<string, "approved" | "commented"> {
  const map = new Map<string, "approved" | "commented">();
  const superseded = new Set<string>();
  for (let i = turnIndex + 1; i < messages.length; i++) {
    const later = messages[i]!;
    if (later.role === "assistant" && later.toolCalls?.length) {
      for (const reissued of extractActionableArtifacts(later.toolCalls, baseCwd)) {
        superseded.add(reissued.path);
      }
      continue;
    }
    if (later.role !== "user") continue;
    const fb = parseArtifactFeedbackMessage(later.content);
    if (!fb) continue;
    const key = normalizeArtifactFilePath(fb.artifactPath, baseCwd);
    if (superseded.has(key)) continue;
    if (fb.approved || !map.has(key)) {
      map.set(key, fb.approved ? "approved" : "commented");
    }
  }
  return map;
}

/** Computes the latest unresolved/resolved feedback state per artifact across the conversation. */
export function computeLatestArtifactResolutionMap(
  messages: TranscriptItem[],
  baseCwd?: string
): Map<string, "approved" | "commented"> {
  const map = new Map<string, "approved" | "commented">();
  for (const m of messages) {
    if (m.role === "assistant" && m.toolCalls?.length) {
      for (const reissued of extractActionableArtifacts(m.toolCalls, baseCwd)) {
        map.delete(reissued.path);
      }
      continue;
    }
    if (m.role !== "user") continue;
    const fb = parseArtifactFeedbackMessage(m.content);
    if (!fb) continue;
    const key = normalizeArtifactFilePath(fb.artifactPath, baseCwd);
    map.set(key, fb.approved ? "approved" : "commented");
  }
  return map;
}
