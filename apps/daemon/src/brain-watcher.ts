import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import type {
  ArtifactItem,
  ConversationGoalItem,
  ConversationOverview,
  ConversationSideQuestionItem,
  ConversationSubagentItem,
  ConversationTaskItem,
  PromptImage,
  ThoughtLevel,
  TranscriptHistoryResult,
  TranscriptItem,
  TranscriptStep,
  TurnDiffHunk,
  TurnDiffLine,
  TurnFileChange
} from "@agy-link/protocol";
import { isInternalWorkerModel, parseModelAndThought } from "./model-utils.js";
import { isSensitivePath } from "./workspace.js";

const require = createRequire(import.meta.url);

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BrainConversationSummary {
  sessionId: string;
  title: string;
  updatedAt: string;
  model?: string;
  totalTokens: number;
  stepCount: number;
  artifactCount: number;
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  appDataDir?: string;
  isCliTemp?: boolean;
  running?: boolean;
  archived?: boolean;
  isChild?: boolean;
  isEmptyPlaceholder?: boolean;
  lastUserViewMs?: number;
  markedAsUnread?: boolean;
  annotationMtimeMs?: number;
  sideQuestions?: Array<{ conversationId: string; title: string }>;
}

export interface AnnotationMeta {
  title?: string;
  lastUserViewMs?: number;
  markedAsUnread?: boolean;
  mtimeMs?: number;
  sideQuestions?: Array<{ conversationId: string; title: string }>;
}

export function parseAnnotationText(txt: string, mtimeMs?: number): AnnotationMeta {
  const out: AnnotationMeta = { mtimeMs };
  const titleM = txt.match(/title:\s*"((?:[^"\\]|\\.)*)"/);
  if (titleM?.[1]) {
    const clean = titleM[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim();
    if (clean) out.title = clean;
  }
  const viewM = txt.match(/last_user_view_time:\s*\{([^}]*)\}/);
  if (viewM?.[1]) {
    const secM = viewM[1].match(/seconds:\s*(\d+)/);
    const nanoM = viewM[1].match(/nanos:\s*(\d+)/);
    if (secM?.[1]) {
      const sec = Number.parseInt(secM[1], 10);
      const nano = nanoM?.[1] ? Number.parseInt(nanoM[1], 10) : 0;
      if (Number.isFinite(sec) && sec > 0) {
        out.lastUserViewMs = sec * 1000 + Math.floor((Number.isFinite(nano) ? nano : 0) / 1e6);
      }
    }
  }
  const unreadM = txt.match(/marked_as_unread:\s*(true|false)/i);
  if (unreadM?.[1]) {
    out.markedAsUnread = unreadM[1].toLowerCase() === "true";
  }

  const sqTitles = new Map<string, string>();
  const sqTitleRe =
    /side_question_titles:\s*\{\s*key:\s*"([^"]+)"\s+value:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
  for (const m of txt.matchAll(sqTitleRe)) {
    const id = m[1]?.trim();
    const val = m[2]?.replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim();
    if (id && val) sqTitles.set(id, val);
  }

  const sideQuestions: Array<{ conversationId: string; title: string }> = [];
  const seenSq = new Set<string>();
  for (const m of txt.matchAll(/side_question_cascade_ids:\s*"([^"]+)"/g)) {
    const id = m[1]?.trim();
    if (!id || seenSq.has(id)) continue;
    seenSq.add(id);
    sideQuestions.push({
      conversationId: id,
      title: sqTitles.get(id) ?? ""
    });
  }
  for (const [id, title] of sqTitles.entries()) {
    if (seenSq.has(id)) continue;
    seenSq.add(id);
    sideQuestions.push({ conversationId: id, title });
  }
  if (sideQuestions.length > 0) {
    out.sideQuestions = sideQuestions;
  }

  return out;
}

export function computeUnreadState(input: {
  running?: boolean;
  updatedAtMs: number;
  lastUserViewMs?: number;
  markedAsUnread?: boolean;
  annotationMtimeMs?: number;
  pwaLastViewedAt?: string;
  pwaMarkedAsUnread?: boolean;
  pwaMarkedAsUnreadAt?: number;
  isCliTemp?: boolean;
  nowMs?: number;
}): boolean {
  if (input.running) return false;
  if (input.pwaMarkedAsUnread === true) return true;

  const pwaViewMs = input.pwaLastViewedAt ? Date.parse(input.pwaLastViewedAt) : Number.NaN;
  const pwaMarkAt = input.pwaMarkedAsUnreadAt ?? 0;

  if (input.markedAsUnread === true) {
    const desktopMarkAt = Math.max(input.annotationMtimeMs ?? 0, input.lastUserViewMs ?? 0);
    const clearedOnPwaAfterDesktop =
      input.pwaMarkedAsUnread === false &&
      Math.max(Number.isFinite(pwaViewMs) ? pwaViewMs : 0, pwaMarkAt) >= desktopMarkAt;
    if (!clearedOnPwaAfterDesktop) return true;
  }

  if (!Number.isFinite(input.updatedAtMs) || input.updatedAtMs <= 0) return false;

  const effectiveViewMs = Math.max(
    input.lastUserViewMs ?? 0,
    Number.isFinite(pwaViewMs) ? pwaViewMs : 0
  );

  if (
    input.markedAsUnread === false &&
    (input.annotationMtimeMs ?? 0) >= input.updatedAtMs - 1000
  ) {
    return false;
  }
  if (effectiveViewMs > 0) {
    return input.updatedAtMs > effectiveViewMs + 1500;
  }
  if (input.isCliTemp) return false;
  const now = input.nowMs ?? Date.now();
  return now - input.updatedAtMs < 7 * 24 * 60 * 60 * 1000;
}

interface SqliteSummaryRow {
  conversation_id: string;
  title: string;
  workspace_uris: string;
  project_id: string;
  app_data_dir: string;
  parent_conversation_id: string;
  nesting_depth: number;
  last_modified_time: string;
  status: string;
  project_name: string | null;
  archived: number | null;
}

function extractTextContent(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part) {
          return String((part as { text: unknown }).text ?? "");
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (raw && typeof raw === "object" && "text" in raw) {
    return String((raw as { text: unknown }).text ?? "");
  }
  return "";
}

export function cleanUserInput(raw: string): string {
  // Replace collision-free file attachments FIRST (before stripping <AGY_LINK_CHANNEL> or extracting
  // <USER_REQUEST>) so literal <AGY_LINK_CHANNEL> or <USER_REQUEST> strings inside attached source
  // files can never consume the attachment closing boundary or forge the user's bubble text.
  const stripChannelTags = (s: string) =>
    s
      .replace(
        /<AGY_LINK_ATTACHED_FILE\s+id="([a-z0-9]+)"\s+name="([^"\n>]+)">[\s\S]*?<\/AGY_LINK_ATTACHED_FILE_\1>/g,
        (_m, _id: string, name: string) => `[已附文件: ${name.trim()}]`
      )
      .replace(
        /<AGY_LINK_ATTACHED_FILE\s+name="([^"\n>]+)">[\s\S]*?<\/AGY_LINK_ATTACHED_FILE>/g,
        (_m, name: string) => `[已附文件: ${name.trim()}]`
      )
      .replace(/<AGY_LINK_CHANNEL>[\s\S]*?<\/AGY_LINK_CHANNEL>/g, "")
      .trim();

  const trimmed = raw.trim();
  if (!trimmed) return "";

  // Strip channel directives and file attachment payloads BEFORE matching <USER_REQUEST>
  // so attached source files containing literal <USER_REQUEST>...</USER_REQUEST> tags can never
  // truncate or forge the user's bubble text.
  const preSanitized = stripChannelTags(trimmed);
  if (!preSanitized) return "";

  // Extract inner <USER_REQUEST>...</USER_REQUEST> blocks (can appear multiple times in batched turns)
  const reqMatches = Array.from(
    preSanitized.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g)
  );
  const extracted =
    reqMatches.length > 0
      ? reqMatches
          .map((m) => m[1].trim())
          .filter(Boolean)
          .join("\n\n")
      : preSanitized;

  // Strip internal harness wrappers
  const cleaned = extracted
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();

  // Strip internal /btw Side Question context block (including optional ACP /plan prefix)
  // so user bubbles show the clean question
  if (/^(?:\/plan\s+)?\[旁路分支提问 \/ Side Question\]/.test(cleaned)) {
    const marker = "\n旁路问题：";
    const idx = cleaned.indexOf(marker);
    if (idx >= 0) {
      return cleaned.slice(idx + marker.length).trim();
    }
  }

  // If the entire message was an unclosed system/metadata block, hide it
  if (
    cleaned.startsWith("<SYSTEM_MESSAGE>") ||
    cleaned.startsWith("The following is a <SYSTEM_MESSAGE>") ||
    cleaned.startsWith("<AGY_LINK_CHANNEL>")
  ) {
    return "";
  }
  return cleaned;
}

export function extractThoughtTags(raw: string): {
  cleaned: string;
  thoughts: string[];
} {
  const thoughts: string[] = [];
  const cleaned = raw
    .replace(/<thought>([\s\S]*?)<\/thought>/gi, (_m, inner: string) => {
      const t = inner.trim();
      if (t) thoughts.push(t);
      return "";
    })
    .trim();
  return { cleaned, thoughts };
}

export function stripGenericTimestamps(raw: string): string {
  return raw
    .replace(/^Created At:\s*[^\n]*\n?/gm, "")
    .replace(/^Completed At:\s*[^\n]*\n?/gm, "")
    .trim();
}

function decodeFileUri(uri: string): string | undefined {
  if (!uri || !uri.startsWith("file://")) return undefined;
  try {
    let decoded = decodeURIComponent(uri.slice("file://".length));
    if (/^\/[A-Za-z]:\//.test(decoded)) {
      decoded = decoded.slice(1);
    }
    return decoded && decoded !== "/" ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function parseWorkspaceUris(raw: string): string | undefined {
  if (!raw) return undefined;
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return undefined;
    for (const item of arr) {
      if (typeof item !== "string") continue;
      const decoded = decodeFileUri(item);
      if (decoded) return decoded;
    }
  } catch {
    // ignore
  }
  return undefined;
}

export function isTempWorkspacePath(p?: string): boolean {
  if (!p) return true;
  const norm = p.replace(/\\/g, "/");
  return (
    norm === "/" ||
    norm.startsWith("/tmp") ||
    norm.startsWith("/var/folders") ||
    norm.startsWith("/private/var/folders")
  );
}

export function deriveProjectName(
  dbProjectName: string | null | undefined,
  projectPath: string | undefined,
  projectId: string | undefined
): string {
  if (dbProjectName && dbProjectName.trim()) return dbProjectName.trim();
  if (projectPath && !isTempWorkspacePath(projectPath)) {
    const base = path.basename(projectPath);
    if (base) return base;
  }
  if (projectId === "default-cli-project") return "CLI / 临时会话";
  return "未分类项目";
}

function parseIsoTime(raw: string | undefined): string {
  if (!raw) return new Date().toISOString();
  const normalized = raw.includes(" ") && !raw.includes("T") ? raw.replace(" ", "T") : raw;
  const dt = new Date(normalized);
  return Number.isNaN(dt.getTime()) ? new Date().toISOString() : dt.toISOString();
}

export interface ParseTranscriptOptions {
  loadImages?: boolean;
  brainDir?: string;
  convId?: string;
  markPendingToolsRunning?: boolean;
  recentFullTurns?: number;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif"
};
const MAX_SINGLE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TRANSCRIPT_IMAGE_BYTES = 600 * 1024;
const MAX_LATEST_SINGLE_IMAGE_BYTES = 1.2 * 1024 * 1024;
const MAX_IMAGES_PER_MESSAGE = 6;
const MAX_IMAGE_CACHE_ENTRIES = 48;

const transcriptImageCache = new Map<
  string,
  { key: string; mimeType: string; dataBase64: string }
>();

function defaultBrainRoot(): string {
  return path.resolve(
    process.env.AGY_BRAIN_DIR ?? path.join(os.homedir(), ".gemini", "antigravity", "brain")
  );
}

function isPathInsideDir(resolvedPath: string, rootDir: string): boolean {
  const normFile = process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
  const normRoot = process.platform === "win32" ? rootDir.toLowerCase() : rootDir;
  const sep = path.sep;
  return normFile === normRoot || normFile.startsWith(normRoot.endsWith(sep) ? normRoot : normRoot + sep);
}

function tryLoadBrainImage(
  rawPathOrUri: string,
  brainRoot: string,
  explicitMime?: string
): PromptImage | null {
  const raw = rawPathOrUri.trim();
  if (!raw) return null;
  const fsPath = /^file:\/\//i.test(raw) ? decodeFileUri(raw) : raw;
  if (!fsPath) return null;
  const resolved = path.resolve(fsPath);
  const ext = path.extname(resolved).toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT[ext] ?? (explicitMime && explicitMime.startsWith("image/") ? explicitMime : "");
  if (!mimeType || !IMAGE_MIME_BY_EXT[ext]) return null;
  if (isSensitivePath(resolved) || !isPathInsideDir(resolved, brainRoot)) {
    return null;
  }
  try {
    const st = fs.statSync(resolved);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_SINGLE_IMAGE_BYTES) {
      return null;
    }
    const cacheKey = `${resolved}|${st.mtimeMs}|${st.size}`;
    const cached = transcriptImageCache.get(resolved);
    if (cached && cached.key === cacheKey) {
      transcriptImageCache.delete(resolved);
      transcriptImageCache.set(resolved, cached);
      return {
        mimeType: cached.mimeType,
        dataBase64: cached.dataBase64,
        name: path.basename(resolved)
      };
    }
    const dataBase64 = fs.readFileSync(resolved).toString("base64");
    transcriptImageCache.set(resolved, { key: cacheKey, mimeType, dataBase64 });
    if (transcriptImageCache.size > MAX_IMAGE_CACHE_ENTRIES) {
      const oldest = transcriptImageCache.keys().next().value;
      if (oldest) transcriptImageCache.delete(oldest);
    }
    return {
      mimeType,
      dataBase64,
      name: path.basename(resolved)
    };
  } catch {
    return null;
  }
}

const USER_IMAGE_MARKER_RE =
  /\[(?:Attached image:\s*([^\]]+)|Attachment:\s*image\/[a-z0-9.+-]+\s*\(([^)]+)\))\]/gi;

export function extractUserImagesAndCleanText(
  cleanedText: string,
  rawMedia: unknown,
  options: ParseTranscriptOptions = {}
): { content: string; images?: PromptImage[]; hadImageMarker: boolean } {
  const loadImages = options.loadImages !== false;
  const brainRoot = path.resolve(options.brainDir || defaultBrainRoot());
  const images: PromptImage[] = [];
  const seenResolved = new Set<string>();
  let hadImageMarker = false;

  const normalizeCandidate = (p: string): string => {
    const t = p.trim();
    const decoded = /^file:\/\//i.test(t) ? decodeFileUri(t) : t;
    return decoded ? path.resolve(decoded) : t;
  };

  let text = cleanedText.replace(
    USER_IMAGE_MARKER_RE,
    (_full, p1: string | undefined, p2: string | undefined) => {
      hadImageMarker = true;
      const rawRef = String(p1 ?? p2 ?? "").trim();
      const name = path.basename(rawRef) || "image";
      if (!loadImages) return "";
      if (images.length >= MAX_IMAGES_PER_MESSAGE) {
        return `[已附图: ${name}]`;
      }
      const norm = normalizeCandidate(rawRef);
      if (seenResolved.has(norm)) {
        return "";
      }
      const loaded = tryLoadBrainImage(rawRef, brainRoot);
      if (loaded) {
        seenResolved.add(norm);
        images.push(loaded);
        return "";
      }
      return `[已附图: ${name}]`;
    }
  );

  if (Array.isArray(rawMedia)) {
    for (const entry of rawMedia) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const mime =
        typeof rec.mime_type === "string"
          ? rec.mime_type
          : typeof rec.mimeType === "string"
            ? rec.mimeType
            : "";
      if (mime && !mime.toLowerCase().startsWith("image/")) continue;
      const uri =
        typeof rec.uri === "string"
          ? rec.uri
          : typeof rec.path === "string"
            ? rec.path
            : "";
      if (!uri) continue;
      hadImageMarker = true;
      if (!loadImages || images.length >= MAX_IMAGES_PER_MESSAGE) continue;
      const norm = normalizeCandidate(uri);
      if (seenResolved.has(norm)) continue;
      const loaded = tryLoadBrainImage(uri, brainRoot, mime);
      if (loaded) {
        seenResolved.add(norm);
        images.push(loaded);
      }
    }
  }

  text = text.replace(/\n{3,}/g, "\n\n").trim();
  return {
    content: text,
    ...(images.length > 0 ? { images } : {}),
    hadImageMarker
  };
}

export function parseTranscriptLine(
  line: string,
  fallbackIdx: number,
  options: ParseTranscriptOptions = {}
): TranscriptItem | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  const stepIndex =
    typeof obj.step_index === "number" ? obj.step_index : fallbackIdx;
  const type = String(obj.type ?? "");
  const createdAt =
    typeof obj.created_at === "string" ? obj.created_at : undefined;
  const idPrefix = options.convId ? `b-${options.convId.slice(0, 8)}-` : "";

  if (type === "USER_INPUT") {
    const cleaned = cleanUserInput(extractTextContent(obj.content));
    const { content, images, hadImageMarker } = extractUserImagesAndCleanText(
      cleaned,
      obj.media,
      options
    );
    if (!content && (!images || images.length === 0) && !hadImageMarker) return null;
    return {
      id: `${idPrefix}brain-${stepIndex}-${fallbackIdx}`,
      role: "user",
      content,
      ...(images && images.length > 0 ? { images } : {}),
      createdAt
    };
  }

  if (type === "PLANNER_RESPONSE") {
    const rawToolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    const toolCalls = rawToolCalls.map((tc, i) => {
      const rec = (tc ?? {}) as Record<string, unknown>;
      return {
        id: String(rec.id ?? rec.call_id ?? `tc-${stepIndex}-${fallbackIdx}-${i}`),
        name: String(rec.name ?? rec.tool_name ?? "tool"),
        status: "completed" as const,
        input: rec.arguments ?? rec.args ?? rec.input,
        output: rec.result ?? rec.output
      };
    });

    const inputTokens =
      typeof obj.input_tokens === "number" ? obj.input_tokens : undefined;
    const outputTokens =
      typeof obj.output_tokens === "number" ? obj.output_tokens : undefined;
    const cachedReadTokens =
      typeof obj.cache_read_tokens === "number"
        ? obj.cache_read_tokens
        : undefined;

    const rawText = extractTextContent(obj.content);
    const { cleaned, thoughts } = extractThoughtTags(rawText);
    const thinkingParts = [
      typeof obj.thinking === "string" ? obj.thinking.trim() : "",
      ...thoughts
    ].filter(Boolean);

    return {
      id: `${idPrefix}brain-${stepIndex}-${fallbackIdx}`,
      role: "assistant",
      content: cleaned,
      thinking: thinkingParts.length > 0 ? thinkingParts.join("\n\n") : undefined,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      createdAt,
      model: typeof obj.model === "string" ? obj.model : undefined,
      usage:
        inputTokens !== undefined || outputTokens !== undefined
          ? {
              inputTokens,
              outputTokens,
              cachedReadTokens,
              totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0)
            }
          : undefined
    };
  }

  if (type === "ERROR_MESSAGE") {
    const errRaw =
      typeof obj.error === "string" && obj.error.trim()
        ? obj.error.trim()
        : extractTextContent(obj.content) ||
          (typeof obj.message === "string" ? obj.message.trim() : "");
    if (!errRaw) return null;
    const clipped = errRaw.length > 600 ? errRaw.slice(0, 600) + "..." : errRaw;
    return {
      id: `${idPrefix}brain-err-${stepIndex}-${fallbackIdx}`,
      role: "system",
      content: `模型回复中断：${clipped}`,
      createdAt
    };
  }

  if (type === "SYSTEM_MESSAGE") {
    return null;
  }

  const text = stripGenericTimestamps(extractTextContent(obj.content));
  if (!text) return null;
  return {
    id: `${idPrefix}brain-${stepIndex}-${fallbackIdx}`,
    role: "system",
    content: text.length > 1200 ? text.slice(0, 1200) + "\n... [truncated]" : text,
    createdAt
  };
}

export function unwrapToolArg(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

export function computeLineDiffHunk(
  targetText: string,
  replacementText: string,
  startLineHint = 1
): { hunk: TurnDiffHunk; added: number; removed: number } {
  const oldLines = targetText.split(/\r?\n/);
  const newLines = replacementText.split(/\r?\n/);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ctxBefore = Math.max(0, prefix - 3);
  const ctxAfter = Math.min(oldLines.length, oldLines.length - suffix + 3);
  const newEndIdx = Math.min(newLines.length, newLines.length - suffix + 3);

  const lines: TurnDiffLine[] = [];
  for (let i = ctxBefore; i < prefix; i++) {
    lines.push({
      type: "context",
      oldLine: startLineHint + i,
      newLine: startLineHint + i,
      text: oldLines[i]
    });
  }

  let removed = 0;
  for (let i = prefix; i < oldLines.length - suffix; i++) {
    lines.push({
      type: "del",
      oldLine: startLineHint + i,
      text: oldLines[i]
    });
    removed++;
  }

  let added = 0;
  for (let i = prefix; i < newLines.length - suffix; i++) {
    lines.push({
      type: "add",
      newLine: startLineHint + i,
      text: newLines[i]
    });
    added++;
  }

  const oldMidEnd = oldLines.length - suffix;
  const newMidEnd = newLines.length - suffix;
  const afterCount = Math.min(3, suffix, ctxAfter - oldMidEnd, newEndIdx - newMidEnd);
  for (let k = 0; k < afterCount; k++) {
    lines.push({
      type: "context",
      oldLine: startLineHint + oldMidEnd + k,
      newLine: startLineHint + newMidEnd + k,
      text: oldLines[oldMidEnd + k]
    });
  }

  const baseLine = startLineHint + ctxBefore;
  return {
    hunk: {
      oldStart: baseLine,
      newStart: baseLine,
      lines: lines.slice(0, 400)
    },
    added,
    removed
  };
}

function shortenDir(filePath: string): string {
  const dir = path.dirname(filePath);
  const home = os.homedir();
  if (dir === home || dir.startsWith(home + path.sep)) {
    return "~" + dir.slice(home.length);
  }
  return dir;
}

const FILE_EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file"
]);

function readSafeFileText(
  filePath: string,
  cache: Map<string, string | null>
): string | null {
  if (cache.has(filePath)) return cache.get(filePath) ?? null;
  try {
    if (isSensitivePath(filePath) || !fs.existsSync(filePath)) {
      cache.set(filePath, null);
      return null;
    }
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 512 * 1024) {
      cache.set(filePath, null);
      return null;
    }
    const text = fs.readFileSync(filePath, "utf8");
    cache.set(filePath, text);
    return text;
  } catch {
    cache.set(filePath, null);
    return null;
  }
}

function findLineInFile(
  fileText: string | null,
  replacementText: string,
  targetText: string,
  fallbackLine: number,
  searchFrom = 0
): { line: number; nextOffset: number } {
  if (!fileText) return { line: fallbackLine, nextOffset: searchFrom };

  const candidates = [replacementText, targetText]
    .map((s) => s.replace(/\r\n/g, "\n"))
    .filter((s) => s.trim().length > 0);

  const normalizedFile = fileText.replace(/\r\n/g, "\n");
  for (const needle of candidates) {
    let idx = normalizedFile.indexOf(needle, searchFrom);
    if (idx < 0 && searchFrom > 0) {
      idx = normalizedFile.indexOf(needle, 0);
    }
    if (idx >= 0) {
      const line = normalizedFile.slice(0, idx).split("\n").length;
      return { line, nextOffset: idx + needle.length };
    }
  }
  return { line: fallbackLine, nextOffset: searchFrom };
}

export function extractTurnFileChanges(
  toolCalls: NonNullable<TranscriptItem["toolCalls"]>
): TurnFileChange[] {
  const byPath = new Map<string, TurnFileChange>();
  const diskCache = new Map<string, string | null>();
  const searchOffsets = new Map<string, number>();

  const ensureEntry = (filePath: string, isNew?: boolean): TurnFileChange => {
    const existing = byPath.get(filePath);
    if (existing) {
      if (isNew) existing.isNew = true;
      return existing;
    }
    const created: TurnFileChange = {
      path: filePath,
      name: path.basename(filePath),
      relativeDir: shortenDir(filePath),
      added: 0,
      removed: 0,
      isNew,
      hunks: []
    };
    byPath.set(filePath, created);
    return created;
  };

  for (const tc of toolCalls) {
    const toolName = tc.name.toLowerCase();
    if (!FILE_EDIT_TOOL_NAMES.has(toolName)) continue;

    const outputStr = typeof tc.output === "string" ? tc.output : "";
    if (
      tc.status === "failed" ||
      tc.status === "running" ||
      tc.status === "pending" ||
      /^Encountered error/i.test(outputStr.trim())
    ) {
      continue;
    }

    const rawInput = unwrapToolArg(tc.input);
    if (!rawInput || typeof rawInput !== "object") continue;
    const args = rawInput as Record<string, unknown>;

    const rawPath = unwrapToolArg(
      args.Path ?? args.TargetFile ?? args.path ?? args.target_file
    );
    const filePath = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!filePath) continue;

    const startMatch = outputStr.match(/starting at line (\d+)/i);
    const startHint = startMatch ? Number.parseInt(startMatch[1], 10) : 1;

    if (toolName === "write_file" || toolName === "write_to_file") {
      const rawContent = unwrapToolArg(
        args.Content ?? args.CodeContent ?? args.content
      );
      const contentStr = typeof rawContent === "string" ? rawContent : "";
      const overwriteVal = unwrapToolArg(args.Overwrite);
      const isNew =
        outputStr.includes("Created") || overwriteVal !== true;
      const linesRaw = contentStr.split(/\r?\n/);
      const hunkLines: TurnDiffLine[] = linesRaw
        .slice(0, 400)
        .map((lineText, idx) => ({
          type: "add",
          newLine: idx + 1,
          text: lineText
        }));
      const entry = ensureEntry(filePath, isNew);
      entry.added += linesRaw.length;
      entry.hunks.push({
        oldStart: 1,
        newStart: 1,
        lines: hunkLines
      });
      continue;
    }

    const rawEdits = unwrapToolArg(args.Edits ?? args.ReplacementChunks);
    const editsList: Array<Record<string, unknown>> = [];
    if (Array.isArray(rawEdits)) {
      for (const item of rawEdits) {
        if (item && typeof item === "object") {
          editsList.push(item as Record<string, unknown>);
        }
      }
    } else {
      editsList.push(args);
    }

    const entry = ensureEntry(filePath);
    const fileText = readSafeFileText(filePath, diskCache);
    for (let idx = 0; idx < editsList.length; idx++) {
      const ed = editsList[idx];
      const targetVal = unwrapToolArg(
        ed.Target ?? ed.TargetContent ?? ed.target ?? ""
      );
      const replaceVal = unwrapToolArg(
        ed.Replacement ?? ed.ReplacementContent ?? ed.replacement ?? ""
      );
      const targetText = typeof targetVal === "string" ? targetVal : "";
      const replacementText = typeof replaceVal === "string" ? replaceVal : "";
      const fallbackStart =
        typeof ed.StartLine === "number"
          ? ed.StartLine
          : idx === 0
            ? startHint
            : 1;
      const prevOffset = searchOffsets.get(filePath) ?? 0;
      const anchored = findLineInFile(
        fileText,
        replacementText,
        targetText,
        fallbackStart,
        prevOffset
      );
      searchOffsets.set(filePath, anchored.nextOffset);

      const { hunk, added, removed } = computeLineDiffHunk(
        targetText,
        replacementText,
        anchored.line
      );
      entry.added += added;
      entry.removed += removed;
      if (hunk.lines.length > 0) {
        entry.hunks.push(hunk);
      }
    }

    if (entry.added === 0 && entry.removed === 0 && outputStr) {
      const m = outputStr.match(/\(\+(\d+)\/-(\d+)/);
      if (m) {
        entry.added = Number.parseInt(m[1], 10);
        entry.removed = Number.parseInt(m[2], 10);
      }
    }
  }

  const out = Array.from(byPath.values());
  for (const item of out) {
    if (item.hunks.length > 1) {
      item.hunks.sort((a, b) => a.newStart - b.newStart);
    }
  }
  return out;
}

const STRUCTURED_UI_TOOLS = new Set([
  "ask_question",
  "update_steps",
  "update_focus"
]);

function enforceTranscriptImageBudget(items: TranscriptItem[]): void {
  let usedBytes = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item.images || item.images.length === 0) continue;
    const kept: PromptImage[] = [];
    const droppedNames: string[] = [];
    for (const img of item.images) {
      const approxBytes = Math.ceil((img.dataBase64.length * 3) / 4);
      if (
        usedBytes + approxBytes <= MAX_TRANSCRIPT_IMAGE_BYTES ||
        (usedBytes === 0 && approxBytes <= MAX_LATEST_SINGLE_IMAGE_BYTES)
      ) {
        usedBytes += approxBytes;
        kept.push(img);
      } else {
        droppedNames.push(img.name || "image");
      }
    }
    if (droppedNames.length > 0) {
      item.images = kept.length > 0 ? kept : undefined;
      const notes = droppedNames.map((n) => `[历史图片: ${n}]`).join(" ");
      item.content = item.content ? `${item.content}\n\n${notes}` : notes;
    }
  }
}

/**
 * Aggregate raw JSONL transcript steps into clean conversational turns:
 * - Groups consecutive PLANNER_RESPONSE + GENERIC steps between USER_INPUTs
 *   into a single assistant message with consolidated `thinking` & `toolCalls`.
 * - Attaches GENERIC tool outputs onto the matching tool call instead of spamming system bubbles.
 */
export function aggregateTranscriptLines(
  lines: string[],
  startStepIdx = 0,
  options: ParseTranscriptOptions = {}
): TranscriptItem[] {
  const result: TranscriptItem[] = [];
  let activeAssistant: TranscriptItem | null = null;
  let pendingError: {
    id: string;
    count: number;
    latestContent: string;
    createdAt?: string;
  } | null = null;
  let nextToolOutputIdx = 0;
  let lastUserPrompt = "";

  const flushPendingError = () => {
    if (!pendingError) return;
    const rawBody = pendingError.latestContent.replace(/^模型回复中断[：:]\s*/, "").trim();
    const retryPrefix =
      pendingError.count > 1 && !/\battempt\s+\d+\b/i.test(rawBody)
        ? `（已自动重试 ${pendingError.count} 次）`
        : "";
    result.push({
      id: pendingError.id,
      role: "system",
      content: `模型回复中断：${retryPrefix}${rawBody}`,
      createdAt: pendingError.createdAt
    });
    pendingError = null;
  };

  const compactVal = (v: unknown, maxLen = 2000) => {
    if (typeof v === "string" && v.length > maxLen) {
      return v.slice(0, maxLen) + "\n... [truncated]";
    }
    if (v && typeof v === "object") {
      const s = JSON.stringify(v);
      if (s.length > maxLen) return s.slice(0, maxLen) + "... [truncated]";
    }
    return v;
  };

  const slimToolInput = (toolName: string | undefined, input: unknown, maxLen: number): unknown => {
    const lower = (toolName ?? "").trim().toLowerCase();
    if (STRUCTURED_UI_TOOLS.has(lower)) {
      return input;
    }
    const unwrapped = unwrapToolArg(input);
    if (unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)) {
      const obj = unwrapped as Record<string, unknown>;
      if (lower === "invoke_subagent" || lower === "send_message") {
        const slimSub: Record<string, unknown> = {};
        for (const k of ["TypeName", "Role", "Model", "Workspace", "Recipient"]) {
          if (obj[k] !== undefined) slimSub[k] = obj[k];
        }
        if (typeof obj.Prompt === "string") {
          slimSub.Prompt = obj.Prompt.length > 480 ? obj.Prompt.slice(0, 480) + "..." : obj.Prompt;
        }
        if (typeof obj.Message === "string") {
          slimSub.Message = obj.Message.length > 480 ? obj.Message.slice(0, 480) + "..." : obj.Message;
        }
        return slimSub;
      }
      if (FILE_EDIT_TOOL_NAMES.has(lower)) {
        const slimFile: Record<string, unknown> = {};
        for (const k of [
          "Path",
          "TargetFile",
          "path",
          "target_file",
          "StartLine",
          "EndLine",
          "Overwrite",
          "ArtifactMetadata"
        ]) {
          if (obj[k] !== undefined) slimFile[k] = obj[k];
        }
        if (Object.keys(slimFile).length > 0) return slimFile;
      }
    }
    return compactVal(input, maxLen);
  };

  const slimSubagentOutput = (toolName: string | undefined, output: unknown, maxLen: number): unknown => {
    const lower = (toolName ?? "").trim().toLowerCase();
    if (lower === "invoke_subagent" && typeof output === "string") {
      const idMatch = output.match(/"conversationId"\s*:\s*"([0-9a-f-]{36})"/i);
      if (idMatch?.[1] && output.length > maxLen) {
        return JSON.stringify({ conversationId: idMatch[1] });
      }
    }
    return compactVal(output, maxLen);
  };

  const flushAssistant = () => {
    if (!activeAssistant) return;
    if (options.markPendingToolsRunning && activeAssistant.toolCalls) {
      let seenToolIdx = 0;
      const pendingIndices = new Set<number>();
      for (let i = nextToolOutputIdx; i < activeAssistant.toolCalls.length; i++) {
        const tc = activeAssistant.toolCalls[i];
        if (tc.output === undefined && tc.status === "completed") {
          tc.status = "running";
          pendingIndices.add(i);
        }
      }
      if (pendingIndices.size > 0 && activeAssistant.steps) {
        for (const st of activeAssistant.steps) {
          if (st.kind === "tool") {
            if (pendingIndices.has(seenToolIdx)) {
              st.status = "running";
            }
            seenToolIdx++;
          }
        }
      }
    }
    if (
      activeAssistant.content ||
      activeAssistant.thinking ||
      (activeAssistant.toolCalls && activeAssistant.toolCalls.length > 0)
    ) {
      if (lastUserPrompt) {
        activeAssistant.promptPreview = lastUserPrompt;
      }
      if (activeAssistant.toolCalls && activeAssistant.toolCalls.length > 0) {
        const changes = extractTurnFileChanges(activeAssistant.toolCalls);
        if (changes.length > 0) {
          activeAssistant.fileChanges = changes;
        }
        // Keep tool call & step inspector payloads compact after extracting full diffs,
        // while preserving full structured inputs for interactive UI cards.
        activeAssistant.toolCalls = activeAssistant.toolCalls.map((tc) => ({
          ...tc,
          input: STRUCTURED_UI_TOOLS.has(tc.name.toLowerCase())
            ? tc.input
            : compactVal(tc.input),
          output: compactVal(tc.output)
        }));
      }
      if (activeAssistant.steps && activeAssistant.steps.length > 0) {
        activeAssistant.steps = activeAssistant.steps.map((st) =>
          st.kind === "tool"
            ? {
                ...st,
                input: STRUCTURED_UI_TOOLS.has((st.toolName ?? "").toLowerCase())
                  ? st.input
                  : compactVal(st.input),
                output: compactVal(st.output)
              }
            : st
        );
      }
      result.push(activeAssistant);
    }
    activeAssistant = null;
    nextToolOutputIdx = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const parsed = parseTranscriptLine(lines[i], startStepIdx + i, options);
    if (!parsed) continue;

    if (parsed.role === "user") {
      flushAssistant();
      flushPendingError();
      const firstLine = parsed.content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      lastUserPrompt = firstLine
        ? firstLine.slice(0, 60)
        : parsed.images && parsed.images.length > 0
          ? "图片"
          : "";
      result.push(parsed);
      continue;
    }

    if (parsed.role === "assistant") {
      pendingError = null;
      const stepAdditions: TranscriptStep[] = [];
      if (parsed.thinking) {
        stepAdditions.push({ kind: "thought", text: parsed.thinking });
      }
      if (parsed.toolCalls && parsed.toolCalls.length > 0) {
        for (const tc of parsed.toolCalls) {
          stepAdditions.push({
            kind: "tool",
            toolName: tc.name,
            status: tc.status,
            input: tc.input,
            output: tc.output
          });
        }
      }

      if (!activeAssistant) {
        activeAssistant = {
          id: parsed.id,
          role: "assistant",
          content: parsed.content,
          thinking: parsed.thinking,
          toolCalls: parsed.toolCalls ? [...parsed.toolCalls] : undefined,
          steps: stepAdditions.length > 0 ? stepAdditions : undefined,
          createdAt: parsed.createdAt,
          model: parsed.model,
          usage: parsed.usage ? { ...parsed.usage } : undefined
        };
      } else {
        if (parsed.thinking) {
          activeAssistant.thinking = activeAssistant.thinking
            ? `${activeAssistant.thinking}\n\n${parsed.thinking}`
            : parsed.thinking;
        }
        if (parsed.toolCalls && parsed.toolCalls.length > 0) {
          activeAssistant.toolCalls = [
            ...(activeAssistant.toolCalls ?? []),
            ...parsed.toolCalls
          ];
        }
        if (stepAdditions.length > 0) {
          activeAssistant.steps = [
            ...(activeAssistant.steps ?? []),
            ...stepAdditions
          ];
        }
        if (parsed.content) {
          activeAssistant.content = activeAssistant.content
            ? `${activeAssistant.content}\n\n${parsed.content}`
            : parsed.content;
        }
        if (parsed.model) activeAssistant.model = parsed.model;
        if (parsed.createdAt) activeAssistant.createdAt = parsed.createdAt;
        if (parsed.usage) {
          const prev = activeAssistant.usage ?? {};
          activeAssistant.usage = {
            inputTokens: parsed.usage.inputTokens ?? prev.inputTokens,
            outputTokens:
              (prev.outputTokens ?? 0) + (parsed.usage.outputTokens ?? 0),
            cachedReadTokens:
              parsed.usage.cachedReadTokens ?? prev.cachedReadTokens,
            totalTokens:
              (prev.totalTokens ?? 0) + (parsed.usage.totalTokens ?? 0)
          };
        }
      }
      continue;
    }

    // role === "system": collapse consecutive Antigravity ERROR_MESSAGE retries
    // into one deterministic notice, cleared automatically if a PLANNER_RESPONSE recovers.
    if (parsed.id.includes("brain-err-")) {
      if (!pendingError) {
        pendingError = {
          id: parsed.id,
          count: 1,
          latestContent: parsed.content,
          createdAt: parsed.createdAt
        };
      } else {
        pendingError.count += 1;
        pendingError.latestContent = parsed.content;
        if (parsed.createdAt) pendingError.createdAt = parsed.createdAt;
      }
      continue;
    }

    // role === "system" (GENERIC tool result)
    if (activeAssistant?.toolCalls && nextToolOutputIdx < activeAssistant.toolCalls.length) {
      const target = activeAssistant.toolCalls[nextToolOutputIdx];
      if (target.output === undefined) {
        target.output = parsed.content;
      }
      if (/^Encountered error/i.test(parsed.content.trim())) {
        target.status = "failed";
      }
      // Mirror onto the Nth tool step in chronological `steps`
      if (activeAssistant.steps) {
        let seenTools = 0;
        for (const st of activeAssistant.steps) {
          if (st.kind === "tool") {
            if (seenTools === nextToolOutputIdx) {
              if (st.output === undefined) st.output = parsed.content;
              if (target.status === "failed") st.status = "failed";
              break;
            }
            seenTools++;
          }
        }
      }
      nextToolOutputIdx++;
    }
    // Suppress standalone system noise bubbles when no pending tool call
  }

  flushAssistant();
  flushPendingError();
  const recentFullTurns = options.recentFullTurns ?? 1;
  if (recentFullTurns >= 0) {
    const assistantIndices: number[] = [];
    for (let i = 0; i < result.length; i++) {
      if (result[i].role === "assistant") assistantIndices.push(i);
    }
    if (assistantIndices.length > recentFullTurns) {
      const cutoff = assistantIndices[assistantIndices.length - recentFullTurns];
      const diffKeepIdx = assistantIndices[Math.max(0, assistantIndices.length - 2)];
      for (const idx of assistantIndices) {
        if (idx >= cutoff) break;
        const item = result[idx];
        if (item.thinking && item.thinking.length > 600) {
          item.thinking = item.thinking.slice(0, 600) + "\n... [earlier thoughts omitted]";
        }
        if (item.toolCalls && item.toolCalls.length > 0) {
          item.toolCalls = item.toolCalls.map((tc) => ({
            ...tc,
            input: slimToolInput(tc.name, tc.input, 120),
            output: slimSubagentOutput(tc.name, tc.output, 80)
          }));
        }
        if (item.steps && item.steps.length > 0) {
          // Older turns fall back cleanly to compacted `thinking` + `toolCalls` in TurnProcess.
          item.steps = undefined;
        }
        if (item.fileChanges && item.fileChanges.length > 0) {
          const keepDiffs = idx >= diffKeepIdx;
          item.fileChanges = item.fileChanges.map((fc) => ({
            ...fc,
            hunks: keepDiffs
              ? fc.hunks.slice(0, 2).map((h) => ({
                  ...h,
                  lines: h.lines.length > 12 ? h.lines.slice(0, 12) : h.lines
                }))
              : fc.hunks.slice(0, 1).map((h) => ({
                  ...h,
                  lines: h.lines.length > 6 ? h.lines.slice(0, 6) : h.lines
                }))
          }));
        }
      }
    }
  }
  if (options.loadImages !== false) {
    enforceTranscriptImageBudget(result);
  }
  return result;
}

/**
 * Prevents emitting a newly written PLANNER_RESPONSE that has pending tool_calls
 * before its corresponding GENERIC tool result lines arrive in the next write.
 */
export function splitCompleteTranscriptBatch(
  rawLines: string[],
  mtimeMs: number,
  nowMs = Date.now()
): { readyLines: string[]; holdBackCount: number } {
  if (rawLines.length === 0) return { readyLines: [], holdBackCount: 0 };
  if (nowMs - mtimeMs >= 3500) {
    return { readyLines: rawLines, holdBackCount: 0 };
  }

  let trailingGenericCount = 0;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(rawLines[i]) as Record<string, unknown>;
      const type = String(obj.type ?? "");
      if (type === "PLANNER_RESPONSE") {
        const expectedTools = Array.isArray(obj.tool_calls)
          ? obj.tool_calls.length
          : 0;
        if (expectedTools > trailingGenericCount) {
          return {
            readyLines: rawLines.slice(0, i),
            holdBackCount: rawLines.length - i
          };
        }
        break;
      }
      if (type === "USER_INPUT" || type === "SYSTEM_MESSAGE" || type === "ERROR_MESSAGE") {
        break;
      }
      trailingGenericCount++;
    } catch {
      break;
    }
  }
  return { readyLines: rawLines, holdBackCount: 0 };
}

export interface ProjectConfigInfo {
  projectId: string;
  projectName: string;
  projectPath: string;
  paths: string[];
}

export interface TranscriptWatchBatchMeta {
  upsert?: boolean;
  reset?: boolean;
  overviewDirty?: boolean;
}

export type TranscriptWatchListener = (
  items: TranscriptItem[],
  meta?: TranscriptWatchBatchMeta
) => void;

interface ScannedTranscriptLine {
  text: string;
  byteStart: number;
  byteEnd: number;
}

/**
 * Opening a conversation and every "load older" page used to read and re-scan the whole
 * transcript file. The scan result is now kept for the few most recently used transcripts and
 * reused for as long as the file is unchanged (same size and mtime), so paging back through a
 * long conversation costs one read instead of one per page.
 */
const SCAN_CACHE_MAX_ENTRIES = 3;
const SCAN_CACHE_MAX_FILE_BYTES = 48 * 1024 * 1024;
const transcriptScanCache = new Map<
  string,
  { size: number; mtimeMs: number; scanned: ReturnType<typeof scanCompleteTranscriptBuffer> }
>();

function readScannedTranscript(tPath: string): ReturnType<typeof scanCompleteTranscriptBuffer> {
  const st = fs.statSync(tPath);
  const hit = transcriptScanCache.get(tPath);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
    // refresh LRU position
    transcriptScanCache.delete(tPath);
    transcriptScanCache.set(tPath, hit);
    return hit.scanned;
  }
  const scanned = scanCompleteTranscriptBuffer(fs.readFileSync(tPath));
  transcriptScanCache.delete(tPath);
  if (st.size <= SCAN_CACHE_MAX_FILE_BYTES) {
    // Re-stat: if the file grew while we were reading, do not pin a result under stale stats.
    let after: fs.Stats | null = null;
    try {
      after = fs.statSync(tPath);
    } catch {
      after = null;
    }
    if (after && after.size === st.size && after.mtimeMs === st.mtimeMs) {
      transcriptScanCache.set(tPath, { size: st.size, mtimeMs: st.mtimeMs, scanned });
      while (transcriptScanCache.size > SCAN_CACHE_MAX_ENTRIES) {
        const oldest = transcriptScanCache.keys().next().value;
        if (oldest === undefined) break;
        transcriptScanCache.delete(oldest);
      }
    }
  }
  return scanned;
}

function scanCompleteTranscriptBuffer(buf: Buffer): {
  completeBytes: number;
  lines: ScannedTranscriptLine[];
} {
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < 0) return { completeBytes: 0, lines: [] };
  const completeBytes = lastNl + 1;
  const lines: ScannedTranscriptLine[] = [];
  let pos = 0;
  while (pos < completeBytes) {
    const nl = buf.indexOf(0x0a, pos);
    const lineEnd = nl >= 0 && nl < completeBytes ? nl : completeBytes;
    const raw = buf
      .subarray(pos, lineEnd)
      .toString("utf8")
      .replace(/\r$/, "");
    if (raw.trim().length > 0) {
      lines.push({
        text: raw,
        byteStart: pos,
        byteEnd: nl >= 0 && nl < completeBytes ? nl + 1 : completeBytes
      });
    }
    pos = lineEnd + 1;
  }
  return { completeBytes, lines };
}

function computeActiveTurnAnchor(lines: ScannedTranscriptLine[], completeBytes: number): {
  turnAnchorOffset: number;
  turnAnchorLineIdx: number;
  lastUserPrompt: string;
} {
  let lastUserIdx = -1;
  let lastUserPrompt = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const ln = lines[i].text;
    if (!ln.includes('"USER_INPUT"')) continue;
    try {
      const obj = JSON.parse(ln) as Record<string, unknown>;
      if (obj.type === "USER_INPUT") {
        lastUserIdx = i;
        const cleaned = cleanUserInput(extractTextContent(obj.content));
        const first = cleaned
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find(Boolean);
        lastUserPrompt = first ? first.slice(0, 60) : "";
        break;
      }
    } catch {
      // ignore malformed line
    }
  }
  if (lastUserIdx === lines.length - 1) {
    return {
      turnAnchorOffset: completeBytes,
      turnAnchorLineIdx: lines.length,
      lastUserPrompt
    };
  }
  if (lastUserIdx >= 0) {
    return {
      turnAnchorOffset: lines[lastUserIdx + 1].byteStart,
      turnAnchorLineIdx: lastUserIdx + 1,
      lastUserPrompt
    };
  }
  return {
    turnAnchorOffset: lines[0]?.byteStart ?? 0,
    turnAnchorLineIdx: 0,
    lastUserPrompt: ""
  };
}

function alignStartIdxToTurnBoundary(
  lines: ScannedTranscriptLine[],
  rawStartIdx: number
): number {
  const clamped = Math.max(0, Math.min(rawStartIdx, lines.length));
  if (clamped === 0 || clamped >= lines.length) return clamped;
  const minScanIdx = Math.max(0, clamped - 2500);
  for (let i = clamped; i >= minScanIdx; i--) {
    const raw = lines[i].text;
    if (!raw.includes('"USER_INPUT"')) continue;
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      if (obj.type === "USER_INPUT") {
        return i;
      }
    } catch {
      // ignore malformed line
    }
  }
  return minScanIdx === 0 ? 0 : clamped;
}

function sha256Slice(buf: Buffer, start: number, end: number): string {
  const s = Math.max(0, Math.min(start, buf.length));
  const e = Math.max(s, Math.min(end, buf.length));
  if (e <= s) return "";
  return crypto.createHash("sha256").update(buf.subarray(s, e)).digest("hex").slice(0, 16);
}

function computeCommittedHashes(
  buf: Buffer,
  committedOffset: number
): { headHash: string; tailHash: string } {
  if (committedOffset <= 0 || buf.length < committedOffset) {
    return { headHash: "", tailHash: "" };
  }
  return {
    headHash: sha256Slice(buf, 0, Math.min(2048, committedOffset)),
    tailHash: sha256Slice(buf, Math.max(0, committedOffset - 512), committedOffset)
  };
}

function computeCommittedHashesFromFd(
  fd: number,
  committedOffset: number,
  fileSize: number
): { headHash: string; tailHash: string } {
  if (committedOffset <= 0 || fileSize < committedOffset) {
    return { headHash: "", tailHash: "" };
  }
  const headLen = Math.min(2048, committedOffset);
  const headBuf = Buffer.alloc(headLen);
  const headRead = fs.readSync(fd, headBuf, 0, headLen, 0);
  const tailStart = Math.max(0, committedOffset - 512);
  const tailLen = committedOffset - tailStart;
  const tailBuf = Buffer.alloc(tailLen);
  const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, tailStart);
  return {
    headHash: crypto
      .createHash("sha256")
      .update(headBuf.subarray(0, headRead))
      .digest("hex")
      .slice(0, 16),
    tailHash: crypto
      .createHash("sha256")
      .update(tailBuf.subarray(0, tailRead))
      .digest("hex")
      .slice(0, 16)
  };
}

function findTurnWindowStartIdx(
  lines: ScannedTranscriptLine[],
  endLineExclusive: number,
  maxTurns: number
): { startIdx: number; totalTurns: number } {
  const end = Math.max(0, Math.min(endLineExclusive, lines.length));
  if (end === 0) return { startIdx: 0, totalTurns: 0 };
  const capTurns = Math.max(1, maxTurns);
  const userTurnStarts: number[] = [];
  for (let i = 0; i < end; i++) {
    const raw = lines[i].text;
    if (!raw.includes('"USER_INPUT"')) continue;
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      if (obj.type === "USER_INPUT") {
        userTurnStarts.push(i);
      }
    } catch {
      // ignore malformed line
    }
  }
  const totalTurns = userTurnStarts.length;
  if (totalTurns === 0) {
    return { startIdx: end > 3000 ? Math.max(0, end - 1500) : 0, totalTurns: 0 };
  }
  let targetPos = Math.max(0, totalTurns - capTurns);
  let startIdx = userTurnStarts[targetPos];
  // Guard against extreme payload bloat if a slice spans thousands of step lines across many turns
  const MAX_WINDOW_LINES = 3600;
  while (end - startIdx > MAX_WINDOW_LINES && targetPos < totalTurns - 1) {
    targetPos++;
    startIdx = userTurnStarts[targetPos];
  }
  return { startIdx, totalTurns };
}

export class BrainWatcher {
  private readonly brainDir: string;
  private readonly antigravityRoot: string;
  private readonly projectsDir: string;
  private sqliteGeneration = 0;
  private sqliteCache: {
    sig: string;
    checkedAt: number;
    data: {
      summaries: Map<string, BrainConversationSummary>;
      childIds: Set<string>;
      activeSubagentsByParent: Map<string, number>;
      childStatusById: Map<string, string>;
      projectByPath: Map<string, { projectId?: string; projectName: string }>;
    };
  } | null = null;
  private enrichCache = new Map<
    string,
    { sig: string; summary: BrainConversationSummary }
  >();
  private taskTranscriptCache = new Map<
    string,
    {
      sig: string;
      tasks: Map<
        string,
        {
          title?: string;
          startedAtMs: number;
          finishedAtMs?: number;
          isTimer: boolean;
          isCron: boolean;
          timerDurationMs?: number;
        }
      >;
    }
  >();
  private subagentTranscriptCache = new Map<
    string,
    {
      sig: string;
      subagents: Map<
        string,
        {
          role?: string;
          typeName?: string;
          spawnStepIndex?: number;
          dispatchedAtMs: number;
          repliedAtMs?: number;
          awaitingReply: boolean;
        }
      >;
    }
  >();
  private activeWatches = new Map<
    string,
    {
      convId: string;
      watcher: fs.FSWatcher | null;
      dirWatcher: fs.FSWatcher | null;
      sysWatcher: fs.FSWatcher | null;
      tasksWatcher: fs.FSWatcher | null;
      subagentsWatcher: fs.FSWatcher | null;
      watchedDirPath: string;
      watchedSysPath: string;
      watchedTasksPath: string;
      watchedSubagentsPath: string;
      pollTimer: NodeJS.Timeout;
      debounceTimer: NodeJS.Timeout | null;
      overviewDebounceTimer: NodeJS.Timeout | null;
      lastOverviewSig: string;
      currentPath: string;
      turnAnchorOffset: number;
      turnAnchorLineIdx: number;
      committedOffset: number;
      lineIdx: number;
      fileIno: number;
      headHash: string;
      tailHash: string;
      lastUserPrompt: string;
      fast: boolean;
      listeners: Map<symbol, TranscriptWatchListener>;
      readNew: () => void;
    }
  >();
  private prewarming = false;
  private readonly isIsolatedRoot: boolean;

  constructor(brainDir?: string, projectsDir?: string) {
    const customBrainDir = brainDir ?? process.env.AGY_BRAIN_DIR;
    const customProjectsDir = projectsDir ?? process.env.AGY_PROJECTS_DIR;
    this.isIsolatedRoot = Boolean(customBrainDir || customProjectsDir);
    this.brainDir =
      customBrainDir ??
      path.join(os.homedir(), ".gemini", "antigravity", "brain");
    this.antigravityRoot = path.dirname(this.brainDir);
    this.projectsDir =
      customProjectsDir ??
      (customBrainDir
        ? path.join(path.dirname(this.antigravityRoot), "config", "projects")
        : path.join(os.homedir(), ".gemini", "config", "projects"));
  }

  getBrainDir(): string {
    return this.brainDir;
  }

  listProjects(): ProjectConfigInfo[] {
    if (!fs.existsSync(this.projectsDir)) return [];
    let files: string[];
    try {
      files = fs.readdirSync(this.projectsDir).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }

    const projects: ProjectConfigInfo[] = [];
    for (const f of files) {
      try {
        const raw = JSON.parse(
          fs.readFileSync(path.join(this.projectsDir, f), "utf8")
        ) as {
          id?: unknown;
          name?: unknown;
          projectResources?: {
            resources?: Array<{
              folderUri?: unknown;
              gitFolder?: { folderUri?: unknown };
            }>;
          };
        };
        const projectId = typeof raw.id === "string" ? raw.id.trim() : "";
        if (!projectId || projectId === "default-cli-project") continue;
        const resources = Array.isArray(raw.projectResources?.resources)
          ? raw.projectResources!.resources
          : [];
        const paths: string[] = [];
        for (const r of resources) {
          const uri =
            typeof r?.folderUri === "string"
              ? r.folderUri
              : typeof r?.gitFolder?.folderUri === "string"
                ? r.gitFolder.folderUri
                : "";
          const decoded = decodeFileUri(uri);
          if (decoded && (this.isIsolatedRoot || !isTempWorkspacePath(decoded))) {
            paths.push(path.resolve(decoded));
          }
        }
        if (paths.length === 0) continue;
        const projectName =
          typeof raw.name === "string" && raw.name.trim()
            ? raw.name.trim()
            : path.basename(paths[0]) || "未分类项目";
        projects.push({
          projectId,
          projectName,
          projectPath: paths[0],
          paths
        });
      } catch {
        // skip malformed project config
      }
    }
    return projects;
  }

  getProjectForPath(cwd: string): ProjectConfigInfo | null {
    if (!cwd || (!this.isIsolatedRoot && isTempWorkspacePath(cwd))) return null;
    const resolved = path.resolve(cwd);
    let realResolved = resolved;
    try {
      if (fs.existsSync(resolved)) {
        realResolved = fs.realpathSync(resolved);
      }
    } catch {
      realResolved = resolved;
    }
    const norm = (p: string) =>
      process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
    const targetNorm = norm(resolved);
    const targetRealNorm = norm(realResolved);
    const matchesTarget = (cand: string) => {
      const cNorm = norm(cand);
      return cNorm === targetNorm || cNorm === targetRealNorm;
    };
    const isParentOfTarget = (cand: string) => {
      const cNorm = norm(cand);
      return (
        targetNorm.startsWith(cNorm + path.sep) ||
        targetRealNorm.startsWith(cNorm + path.sep)
      );
    };
    const configs = this.listProjects();
    for (const p of configs) {
      if (p.paths.some((cand) => matchesTarget(cand))) {
        return p;
      }
    }
    // Match nested subdirectory inside a registered project root (prefer deepest match)
    let bestNested: { proj: ProjectConfigInfo; len: number } | null = null;
    for (const p of configs) {
      for (const cand of p.paths) {
        const candRes = path.resolve(cand);
        if (
          isParentOfTarget(candRes) &&
          (!bestNested || candRes.length > bestNested.len)
        ) {
          bestNested = { proj: p, len: candRes.length };
        }
      }
    }
    if (bestNested) {
      return bestNested.proj;
    }

    const { projectByPath } = this.readSqliteSnapshot();
    const fromDb = projectByPath.get(resolved) ?? projectByPath.get(realResolved);
    if (fromDb?.projectId) {
      return {
        projectId: fromDb.projectId,
        projectName: fromDb.projectName,
        projectPath: resolved,
        paths: [resolved]
      };
    }
    let bestDb: { pathKey: string; entry: { projectId?: string; projectName: string } } | null =
      null;
    for (const [pKey, entry] of projectByPath.entries()) {
      const candRes = path.resolve(pKey);
      if (
        entry.projectId &&
        isParentOfTarget(candRes) &&
        (!bestDb || candRes.length > bestDb.pathKey.length)
      ) {
        bestDb = { pathKey: candRes, entry };
      }
    }
    if (bestDb?.entry.projectId) {
      return {
        projectId: bestDb.entry.projectId,
        projectName: bestDb.entry.projectName,
        projectPath: bestDb.pathKey,
        paths: [bestDb.pathKey]
      };
    }
    return null;
  }

  registerProjectConfig(projectPath: string, projectName?: string): ProjectConfigInfo {
    const resolved = fs.existsSync(projectPath)
      ? fs.realpathSync(path.resolve(projectPath))
      : path.resolve(projectPath);
    const norm = (p: string) =>
      process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
    const targetNorm = norm(resolved);
    for (const existing of this.listProjects()) {
      if (existing.paths.some((cand) => norm(cand) === targetNorm)) {
        return existing;
      }
    }

    fs.mkdirSync(this.projectsDir, { recursive: true });
    const id = crypto.randomUUID();
    const cleanName = (projectName ?? "").trim() || path.basename(resolved) || "新项目";
    const record = {
      id,
      name: cleanName,
      projectResources: {
        resources: [
          {
            folderUri: pathToFileURL(resolved).toString()
          }
        ]
      },
      settings: {},
      updatedAt: new Date().toISOString(),
      isWorkspaceOnly: false
    };
    fs.writeFileSync(
      path.join(this.projectsDir, `${id}.json`),
      JSON.stringify(record, null, 2),
      "utf8"
    );
    return {
      projectId: id,
      projectName: cleanName,
      projectPath: resolved,
      paths: [resolved]
    };
  }

  private getConversationBrainDir(convId: string): string {
    const baseId = path.basename(convId);
    const primaryLogs = path.join(this.brainDir, baseId, ".system_generated", "logs");
    if (
      fs.existsSync(path.join(primaryLogs, "transcript_full.jsonl")) ||
      fs.existsSync(path.join(primaryLogs, "transcript.jsonl"))
    ) {
      return this.brainDir;
    }
    if (!this.isIsolatedRoot || path.basename(this.antigravityRoot) === "antigravity") {
      const cliBrainDir = path.join(
        path.dirname(this.antigravityRoot),
        "antigravity-cli",
        "brain"
      );
      const cliLogs = path.join(cliBrainDir, baseId, ".system_generated", "logs");
      if (
        cliBrainDir !== this.brainDir &&
        (fs.existsSync(path.join(cliLogs, "transcript_full.jsonl")) ||
          fs.existsSync(path.join(cliLogs, "transcript.jsonl")))
      ) {
        return cliBrainDir;
      }
    }
    return this.brainDir;
  }

  getTranscriptPath(convId: string): string {
    const baseBrainDir = this.getConversationBrainDir(convId);
    const logsDir = path.join(
      baseBrainDir,
      path.basename(convId),
      ".system_generated",
      "logs"
    );
    const fullPath = path.join(logsDir, "transcript_full.jsonl");
    if (fs.existsSync(fullPath)) return fullPath;
    return path.join(logsDir, "transcript.jsonl");
  }

  private getCompactTranscriptPath(convId: string): string {
    const baseBrainDir = this.getConversationBrainDir(convId);
    const logsDir = path.join(
      baseBrainDir,
      path.basename(convId),
      ".system_generated",
      "logs"
    );
    const compactPath = path.join(logsDir, "transcript.jsonl");
    if (fs.existsSync(compactPath)) return compactPath;
    return path.join(logsDir, "transcript_full.jsonl");
  }

  readAnnotationMeta(convId: string): AnnotationMeta {
    const annPath = path.join(
      this.antigravityRoot,
      "annotations",
      `${path.basename(convId)}.pbtxt`
    );
    if (!fs.existsSync(annPath)) return {};
    try {
      const st = fs.statSync(annPath);
      const txt = fs.readFileSync(annPath, "utf8");
      return parseAnnotationText(txt, st.mtimeMs);
    } catch {
      return {};
    }
  }

  getConversationModelState(convId: string): {
    model?: string;
    thoughtLevel?: ThoughtLevel;
    observedAtMs?: number;
  } {
    const tPath = this.getTranscriptPath(convId);
    if (!fs.existsSync(tPath)) return {};
    try {
      const st = fs.statSync(tPath);
      const maxRead = 128 * 1024;
      const start = Math.max(0, st.size - maxRead);
      const len = st.size - start;
      if (len <= 0) return {};
      const fd = fs.openSync(tPath, "r");
      let text = "";
      try {
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, start);
        text = buf.toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
      const lines = text.split("\n");
      if (start > 0) lines.shift(); // drop possibly truncated first line

      let model: string | undefined;
      let thoughtLevel: ThoughtLevel | undefined;
      let observedAtMs: number | undefined;

      for (const ln of lines) {
        const trimmed = ln.trim();
        if (!trimmed) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }
        const createdMs =
          typeof obj.created_at === "string" ? Date.parse(obj.created_at) : Number.NaN;
        if (obj.type === "USER_INPUT") {
          const content = extractTextContent(obj.content);
          const scMatches = Array.from(
            content.matchAll(/<USER_SETTINGS_CHANGE>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/g)
          );
          for (const sc of scMatches) {
            const backtickMatch = sc[1].match(
              /changed setting\s+`Model Selection`\s+from\s+(?:`[^`\n]+`|[^\n]+?)\s+to\s+`([^`\n]+)`/i
            );
            const plainMatch = !backtickMatch
              ? sc[1].match(
                  /changed setting\s+`Model Selection`\s+from\s+[^\n]+?\s+to\s+([^\n<]+?)(?:\.(?=\s|$|\n|<)|\n|<|$)/i
                )
              : null;
            const rawTarget = (backtickMatch?.[1] ?? plainMatch?.[1] ?? "").trim();
            if (rawTarget) {
              const parsed = parseModelAndThought(rawTarget);
              if (parsed) {
                const prevModel = model;
                model = parsed.model;
                if (parsed.thoughtLevel) {
                  thoughtLevel = parsed.thoughtLevel;
                } else if (
                  parsed.model.startsWith("gemini-pro-orchestrator") ||
                  parsed.model !== prevModel
                ) {
                  thoughtLevel = undefined;
                }
                if (Number.isFinite(createdMs)) observedAtMs = createdMs;
              }
            }
          }
        } else if (
          obj.type === "PLANNER_RESPONSE" &&
          typeof obj.model === "string" &&
          !isInternalWorkerModel(obj.model)
        ) {
          const parsed = parseModelAndThought(obj.model);
          if (parsed) {
            const prevModel = model;
            model = parsed.model;
            if (parsed.thoughtLevel) {
              thoughtLevel = parsed.thoughtLevel;
            } else if (
              parsed.model.startsWith("gemini-pro-orchestrator") ||
              parsed.model !== prevModel
            ) {
              thoughtLevel = undefined;
            }
            if (Number.isFinite(createdMs)) observedAtMs = createdMs;
          }
        }
      }
      return { model, thoughtLevel, observedAtMs };
    } catch {
      return {};
    }
  }

  invalidateSummariesCache(): void {
    this.sqliteGeneration++;
    this.sqliteCache = null;
  }

  /**
   * Full-text search across Antigravity `conversations_fts` (with FTS5 MATCH + LIKE fallback)
   * and disk brain transcripts when SQLite is absent. Returns map of `sessionId -> snippet`.
   */
  searchConversations(rawQuery: string, limit = 80): Map<string, string> {
    const out = new Map<string, string>();
    const trimmed = rawQuery.trim();
    if (!trimmed) return out;

    const cleanSnippet = (raw: string | null | undefined, needle: string): string => {
      const compact = String(raw ?? "")
        .replace(/<[A-Z_]+>/g, " ")
        .replace(/<\/[A-Z_]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (!compact) return "";
      const low = compact.toLowerCase();
      const idx = low.indexOf(needle.toLowerCase());
      if (idx < 0) return compact.slice(0, 120);
      const start = Math.max(0, idx - 32);
      const end = Math.min(compact.length, idx + needle.length + 72);
      return `${start > 0 ? "…" : ""}${compact.slice(start, end)}${end < compact.length ? "…" : ""}`;
    };

    const dbPath = path.join(this.antigravityRoot, "conversation_summaries.db");
    if (fs.existsSync(dbPath)) {
      try {
        const sqlite = require("node:sqlite") as {
          DatabaseSync: new (
            p: string,
            opts?: { readOnly?: boolean }
          ) => {
            prepare: (sql: string) => { all: (...params: unknown[]) => unknown[] };
            exec: (sql: string) => void;
            close: () => void;
          };
        };
        const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          db.exec("PRAGMA busy_timeout = 1200;");
          const tokens = trimmed
            .split(/\s+/)
            .map((t) => t.replace(/"/g, '""').trim())
            .filter(Boolean);
          if (tokens.length > 0) {
            const ftsExpr = tokens.map((t) => `"${t}"`).join(" AND ");
            try {
              const idRows = db
                .prepare(
                  `SELECT conversation_id, MAX(rowid) AS rid
                   FROM conversations_fts
                   WHERE conversations_fts MATCH ?
                   GROUP BY conversation_id
                   ORDER BY rid DESC
                   LIMIT ?`
                )
                .all(ftsExpr, Math.max(limit * 2, 40)) as Array<{
                conversation_id: string;
                rid: number;
              }>;
              const validIdRows = idRows.filter(
                (r) =>
                  r.conversation_id &&
                  UUID_RE.test(r.conversation_id) &&
                  typeof r.rid === "number"
              );
              if (validIdRows.length > 0) {
                const placeholders = validIdRows.map(() => "?").join(",");
                const snipRows = db
                  .prepare(
                    `SELECT rowid AS rid,
                            conversation_id,
                            snippet(conversations_fts, -1, '', '', ' … ', 18) AS hit_snippet
                     FROM conversations_fts
                     WHERE conversations_fts MATCH ? AND rowid IN (${placeholders})`
                  )
                  .all(ftsExpr, ...validIdRows.map((r) => r.rid)) as Array<{
                  rid: number;
                  conversation_id: string;
                  hit_snippet: string | null;
                }>;
                const snipByRid = new Map<number, string | null>();
                for (const sr of snipRows) {
                  snipByRid.set(sr.rid, sr.hit_snippet);
                }
                for (const r of validIdRows) {
                  if (out.size >= limit) break;
                  if (!out.has(r.conversation_id)) {
                    out.set(
                      r.conversation_id,
                      cleanSnippet(snipByRid.get(r.rid) ?? null, tokens[0]!)
                    );
                  }
                }
              }
            } catch {
              // Fall back to LIKE below
            }
          }

          if (out.size < Math.min(limit, 20)) {
            const escaped = trimmed.replace(/[\\%_]/g, "\\$&");
            const pat = `%${escaped}%`;
            try {
              const likeRows = db
                .prepare(
                  `SELECT conversation_id, title, user_body, agent_body, MAX(rowid) AS rid
                   FROM conversations_fts
                   WHERE title LIKE ? ESCAPE '\\'
                      OR project LIKE ? ESCAPE '\\'
                      OR workspace LIKE ? ESCAPE '\\'
                      OR user_body LIKE ? ESCAPE '\\'
                      OR agent_body LIKE ? ESCAPE '\\'
                   GROUP BY conversation_id
                   ORDER BY rid DESC
                   LIMIT ?`
                )
                .all(pat, pat, pat, pat, pat, Math.max(limit * 2, 40)) as Array<{
                conversation_id: string;
                title: string | null;
                user_body: string | null;
                agent_body: string | null;
              }>;
              for (const r of likeRows) {
                if (out.size >= limit) break;
                if (!r.conversation_id || !UUID_RE.test(r.conversation_id) || out.has(r.conversation_id)) {
                  continue;
                }
                const sourceText =
                  (r.user_body && r.user_body.toLowerCase().includes(trimmed.toLowerCase())
                    ? r.user_body
                    : r.agent_body && r.agent_body.toLowerCase().includes(trimmed.toLowerCase())
                      ? r.agent_body
                      : r.title) ?? "";
                out.set(r.conversation_id, cleanSnippet(sourceText, trimmed));
              }
            } catch {
              // ignore if table absent
            }
          }
        } finally {
          db.close();
        }
      } catch {
        // ignore sqlite failure and fall through to brainDir scan
      }
    }

    // Also scan recent brain transcript files when out has room (covers CLI/tests or unindexed recent turns)
    if (out.size < limit && fs.existsSync(this.brainDir)) {
      try {
        const needleLow = trimmed.toLowerCase();
        const dirs: Array<{ id: string; mtimeMs: number; tPath: string }> = [];
        for (const ent of fs.readdirSync(this.brainDir, { withFileTypes: true })) {
          if (!ent.isDirectory() || !UUID_RE.test(ent.name) || out.has(ent.name)) continue;
          const tPath = this.getTranscriptPath(ent.name);
          if (!fs.existsSync(tPath)) continue;
          try {
            dirs.push({ id: ent.name, mtimeMs: fs.statSync(tPath).mtimeMs, tPath });
          } catch {
            // skip
          }
        }
        dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const d of dirs.slice(0, 200)) {
          if (out.size >= limit) break;
          try {
            const st = fs.statSync(d.tPath);
            if (st.size <= 0) continue;
            const headBytes = 64 * 1024;
            const tailBytes = 128 * 1024;
            const fd = fs.openSync(d.tPath, "r");
            let chunk = "";
            try {
              if (st.size <= headBytes + tailBytes) {
                const buf = Buffer.alloc(st.size);
                fs.readSync(fd, buf, 0, st.size, 0);
                chunk = buf.toString("utf8");
              } else {
                const headBuf = Buffer.alloc(headBytes);
                fs.readSync(fd, headBuf, 0, headBytes, 0);
                const tailOffset = st.size - tailBytes;
                const tailBuf = Buffer.alloc(tailBytes);
                fs.readSync(fd, tailBuf, 0, tailBytes, tailOffset);
                chunk = `${headBuf.toString("utf8")}\n${tailBuf.toString("utf8")}`;
              }
            } finally {
              fs.closeSync(fd);
            }
            if (!chunk.toLowerCase().includes(needleLow)) continue;
            for (const ln of chunk.split("\n")) {
              if (!ln.toLowerCase().includes(needleLow)) continue;
              try {
                const obj = JSON.parse(ln) as Record<string, unknown>;
                const body =
                  obj.type === "USER_INPUT"
                    ? cleanUserInput(extractTextContent(obj.content))
                    : typeof obj.content === "string"
                      ? obj.content
                      : typeof obj.response === "string"
                        ? obj.response
                        : "";
                if (body && body.toLowerCase().includes(needleLow)) {
                  out.set(d.id, cleanSnippet(body, trimmed));
                  break;
                }
              } catch {
                // ignore malformed jsonl line
              }
            }
          } catch {
            // ignore unreadable transcript
          }
        }
      } catch {
        // ignore directory scan error
      }
    }

    return out;
  }

  private readSqliteSnapshot(): {
    summaries: Map<string, BrainConversationSummary>;
    childIds: Set<string>;
    activeSubagentsByParent: Map<string, number>;
    childStatusById: Map<string, string>;
    projectByPath: Map<string, { projectId?: string; projectName: string }>;
  } {
    const dbPath = path.join(this.antigravityRoot, "conversation_summaries.db");
    const walPath = `${dbPath}-wal`;
    const annDir = path.join(this.antigravityRoot, "annotations");
    let dbSig = `${this.sqliteGeneration}:missing`;
    if (fs.existsSync(dbPath)) {
      try {
        const st1 = fs.statSync(dbPath);
        const st2 = fs.existsSync(walPath) ? fs.statSync(walPath) : null;
        const st3 = fs.existsSync(annDir) ? fs.statSync(annDir) : null;
        dbSig = `${this.sqliteGeneration}:${st1.mtimeMs}:${st1.size}:${st2?.mtimeMs ?? 0}:${st2?.size ?? 0}:${st3?.mtimeMs ?? 0}`;
      } catch {
        dbSig = `${this.sqliteGeneration}:err:${Date.now()}`;
      }
    }
    const nowMs = Date.now();
    if (
      this.sqliteCache &&
      this.sqliteCache.sig === dbSig &&
      nowMs - this.sqliteCache.checkedAt < 400
    ) {
      return this.sqliteCache.data;
    }

    const summaries = new Map<string, BrainConversationSummary>();
    const childIds = new Set<string>();
    const activeSubagentsByParent = new Map<string, number>();
    const childStatusById = new Map<string, string>();
    const projectByPath = new Map<string, { projectId?: string; projectName: string }>();
    if (!fs.existsSync(dbPath)) {
      const empty = {
        summaries,
        childIds,
        activeSubagentsByParent,
        childStatusById,
        projectByPath
      };
      this.sqliteCache = { sig: dbSig, checkedAt: nowMs, data: empty };
      return empty;
    }

    try {
      const sqlite = require("node:sqlite") as {
        DatabaseSync: new (
          path: string,
          opts?: { readOnly?: boolean }
        ) => {
          prepare: (sql: string) => { all: () => unknown[] };
          exec: (sql: string) => void;
          close: () => void;
        };
      };
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 1500;");

        try {
          const parentRows = db
            .prepare("SELECT conversation_id FROM conversation_parents")
            .all() as Array<{ conversation_id: string }>;
          for (const pr of parentRows) {
            if (pr.conversation_id) childIds.add(pr.conversation_id);
          }
        } catch {
          // ignore if table absent
        }

        const ftsMeta = new Map<string, { project: string | null; archived: number | null }>();
        try {
          const ftsRows = db
            .prepare(
              `SELECT conversation_id, project, archived
               FROM conversations_fts
               WHERE chunk_index = -1`
            )
            .all() as Array<{
              conversation_id: string;
              project: string | null;
              archived: number | null;
            }>;
          for (const fr of ftsRows) {
            if (fr.conversation_id && !ftsMeta.has(fr.conversation_id)) {
              ftsMeta.set(fr.conversation_id, {
                project: fr.project,
                archived: fr.archived
              });
            }
          }
        } catch {
          // ignore if conversations_fts table is absent
        }

        const rows = db
          .prepare(
            `SELECT cs.conversation_id, cs.title, cs.workspace_uris, cs.project_id,
                    cs.app_data_dir, cs.parent_conversation_id, cs.nesting_depth,
                    cs.agent_name, cs.last_modified_time, cs.status
             FROM conversation_summaries cs
             ORDER BY cs.last_modified_time DESC`
          )
          .all() as Array<
            Omit<SqliteSummaryRow, "project_name" | "archived"> & { agent_name?: string }
          >;

        for (const r of rows) {
          const fts = ftsMeta.get(r.conversation_id);
          const isChild =
            Boolean(r.parent_conversation_id) ||
            (r.nesting_depth ?? 0) > 0 ||
            Boolean(r.agent_name?.trim()) ||
            childIds.has(r.conversation_id);
          if (isChild) childIds.add(r.conversation_id);
          if (r.status) {
            childStatusById.set(r.conversation_id, r.status);
          }
          if (
            r.parent_conversation_id &&
            r.status === "CASCADE_RUN_STATUS_RUNNING"
          ) {
            activeSubagentsByParent.set(
              r.parent_conversation_id,
              (activeSubagentsByParent.get(r.parent_conversation_id) ?? 0) + 1
            );
          }

          const projectPath = parseWorkspaceUris(r.workspace_uris);
          const annMeta = this.readAnnotationMeta(r.conversation_id);
          const cleanTitle = annMeta.title || (r.title ? r.title.trim() : "");
          const isEmptyPlaceholder =
            !r.last_modified_time ||
            r.last_modified_time.startsWith("0001-01-01") ||
            (!r.project_id && !cleanTitle);

          const isCliTemp =
            r.project_id === "default-cli-project" ||
            !r.project_id ||
            isTempWorkspacePath(projectPath);

          const projectName = isCliTemp
            ? "CLI / 临时会话"
            : deriveProjectName(fts?.project ?? null, projectPath, r.project_id);

          if (!isChild && !isEmptyPlaceholder && !isCliTemp && projectPath) {
            projectByPath.set(path.resolve(projectPath), {
              projectId: r.project_id || undefined,
              projectName
            });
          }

          summaries.set(r.conversation_id, {
            sessionId: r.conversation_id,
            title: cleanTitle || r.conversation_id.slice(0, 8),
            updatedAt: parseIsoTime(r.last_modified_time),
            totalTokens: 0,
            stepCount: 0,
            artifactCount: 0,
            projectId: r.project_id || undefined,
            projectName,
            projectPath,
            appDataDir: r.app_data_dir || "antigravity",
            isCliTemp,
            running: r.status === "CASCADE_RUN_STATUS_RUNNING",
            archived: Boolean(fts?.archived),
            isChild,
            isEmptyPlaceholder,
            lastUserViewMs: annMeta.lastUserViewMs,
            markedAsUnread: annMeta.markedAsUnread,
            annotationMtimeMs: annMeta.mtimeMs,
            sideQuestions: annMeta.sideQuestions
          });
        }
      } finally {
        db.close();
      }
    } catch {
      // Fallback gracefully when node:sqlite is unavailable or DB cannot be opened
    }
    for (const p of this.listProjects()) {
      for (const candidate of p.paths) {
        if (!projectByPath.has(candidate)) {
          projectByPath.set(candidate, {
            projectId: p.projectId,
            projectName: p.projectName
          });
        }
      }
    }
    const result = {
      summaries,
      childIds,
      activeSubagentsByParent,
      childStatusById,
      projectByPath
    };
    this.sqliteCache = { sig: dbSig, checkedAt: Date.now(), data: result };
    return result;
  }

  getSqliteSnapshot() {
    return this.readSqliteSnapshot();
  }

  getSqliteIndex(): Map<string, BrainConversationSummary> {
    return this.readSqliteSnapshot().summaries;
  }

  private isSafeAutoProjectPath(candidate: string): string | null {
    if (!candidate || isTempWorkspacePath(candidate)) return null;
    const resolved = path.resolve(candidate);
    if (isSensitivePath(resolved) || !fs.existsSync(resolved)) return null;
    let realPath = resolved;
    try {
      if (!fs.statSync(resolved).isDirectory()) return null;
      realPath = fs.realpathSync(resolved);
    } catch {
      return null;
    }
    if (isSensitivePath(realPath)) return null;
    const root = path.parse(realPath).root;
    if (realPath === root) return null;

    if (process.platform === "win32") {
      if (!/^[A-Za-z]:\\/.test(realPath)) return null;
      const lower = realPath.toLowerCase();
      const driveRoot = root.toLowerCase();
      const blockedPrefixes = [
        `${driveRoot}windows`,
        `${driveRoot}program files`,
        `${driveRoot}program files (x86)`,
        `${driveRoot}programdata`,
        `${driveRoot}$recycle.bin`,
        `${driveRoot}system volume information`
      ];
      for (const envDir of [process.env.SystemRoot, process.env.WINDIR]) {
        if (envDir) blockedPrefixes.push(path.resolve(envDir).toLowerCase());
      }
      if (blockedPrefixes.some((p) => lower === p || lower.startsWith(p + "\\"))) {
        return null;
      }
      return realPath;
    }

    const home = os.homedir();
    if (realPath === home || realPath.startsWith(home + path.sep)) {
      return realPath;
    }
    return null;
  }

  getKnownProjectPaths(): string[] {
    const { summaries } = this.readSqliteSnapshot();
    const byKey = new Map<string, string>();
    const addCandidate = (candidate?: string) => {
      if (!candidate) return;
      const safe = this.isSafeAutoProjectPath(candidate);
      if (!safe) return;
      const key = process.platform === "win32" ? safe.toLowerCase() : safe;
      if (!byKey.has(key)) byKey.set(key, safe);
    };
    for (const p of this.listProjects()) {
      for (const candidate of p.paths) {
        addCandidate(candidate);
      }
    }
    for (const s of summaries.values()) {
      if (s.isChild || s.isEmptyPlaceholder || s.isCliTemp) continue;
      addCandidate(s.projectPath);
    }
    return Array.from(byKey.values());
  }

  private enrichFromBrainFiles(
    id: string,
    sqlMeta?: BrainConversationSummary,
    fallbackMtimeMs?: number
  ): BrainConversationSummary {
    const tPath = this.getCompactTranscriptPath(id);
    let fileMtime = 0;
    let fileSize = 0;
    if (fs.existsSync(tPath)) {
      try {
        const st = fs.statSync(tPath);
        fileMtime = st.mtimeMs;
        fileSize = st.size;
      } catch {
        // ignore
      }
    }
    const convBrainDir = this.getConversationBrainDir(id);
    const convRoot = path.join(convBrainDir, path.basename(id));
    let dirMtime = 0;
    try {
      if (fs.existsSync(convRoot)) {
        dirMtime = fs.statSync(convRoot).mtimeMs;
        // Include immediate artifact subdirectories so nested artifact updates bust cacheSig
        for (const sub of fs.readdirSync(convRoot, { withFileTypes: true })) {
          if (!sub.isDirectory() || sub.name === ".user_uploaded") continue;
          const subPath = path.join(convRoot, sub.name);
          try {
            const subM = fs.statSync(subPath).mtimeMs;
            if (subM > dirMtime) dirMtime = subM;
            if (sub.name === ".system_generated") {
              for (const nested of fs.readdirSync(subPath, { withFileTypes: true })) {
                if (!nested.isDirectory() || nested.name === "logs") continue;
                try {
                  const nM = fs.statSync(path.join(subPath, nested.name)).mtimeMs;
                  if (nM > dirMtime) dirMtime = nM;
                } catch {
                  // ignore
                }
              }
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
    const cacheSig = `${tPath}|${fileMtime}|${fileSize}|${dirMtime}`;
    const cached = this.enrichCache.get(id);
    if (cached && cached.sig === cacheSig) {
      return {
        ...cached.summary,
        title:
          sqlMeta?.title && sqlMeta.title !== id.slice(0, 8)
            ? sqlMeta.title
            : cached.summary.title,
        updatedAt:
          sqlMeta?.updatedAt ??
          (fallbackMtimeMs ? new Date(fallbackMtimeMs).toISOString() : cached.summary.updatedAt),
        projectId: sqlMeta?.projectId ?? cached.summary.projectId,
        projectName: sqlMeta?.projectName ?? cached.summary.projectName,
        projectPath: sqlMeta?.projectPath ?? cached.summary.projectPath,
        appDataDir: sqlMeta?.appDataDir ?? cached.summary.appDataDir,
        isCliTemp: sqlMeta?.isCliTemp ?? cached.summary.isCliTemp,
        running: sqlMeta?.running ?? cached.summary.running,
        archived: sqlMeta?.archived ?? cached.summary.archived,
        lastUserViewMs: sqlMeta?.lastUserViewMs,
        markedAsUnread: sqlMeta?.markedAsUnread,
        annotationMtimeMs: sqlMeta?.annotationMtimeMs,
        sideQuestions: sqlMeta?.sideQuestions ?? cached.summary.sideQuestions
      };
    }

    let fallbackTitle = id.slice(0, 8);
    let model: string | undefined;
    let totalTokens = 0;
    let stepCount = 0;

    if (fs.existsSync(tPath)) {
      try {
        const raw = fs.readFileSync(tPath, "utf8");
        const lines = raw.split("\n");
        stepCount = lines.length;
        const needTitle = !sqlMeta?.title || sqlMeta.title === id.slice(0, 8);
        for (let i = 0; i < lines.length; i++) {
          const ln = lines[i];
          if (!ln.trim()) continue;
          if (needTitle && ln.includes('"USER_INPUT"') && fallbackTitle === id.slice(0, 8)) {
            const p = parseTranscriptLine(ln, i, {
              loadImages: false,
              brainDir: convBrainDir
            });
            if (p?.role === "user") {
              fallbackTitle = p.content
                ? p.content.replace(/\s+/g, " ").trim().slice(0, 64)
                : "图片对话";
            }
          }
          if (ln.includes('"PLANNER_RESPONSE"')) {
            try {
              const o = JSON.parse(ln) as Record<string, unknown>;
              if (typeof o.model === "string") model = o.model;
              const inp = typeof o.input_tokens === "number" ? o.input_tokens : 0;
              const out = typeof o.output_tokens === "number" ? o.output_tokens : 0;
              totalTokens += inp + out;
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore
      }
    }

    const artifacts = this.listArtifacts(id);
    const title =
      sqlMeta?.title && sqlMeta.title !== id.slice(0, 8)
        ? sqlMeta.title
        : fallbackTitle;

    const built: BrainConversationSummary = {
      sessionId: id,
      title,
      updatedAt:
        sqlMeta?.updatedAt ??
        new Date(fallbackMtimeMs ?? Date.now()).toISOString(),
      model,
      totalTokens,
      stepCount,
      artifactCount: artifacts.length,
      projectId: sqlMeta?.projectId,
      projectName: sqlMeta?.projectName ?? "未分类项目",
      projectPath: sqlMeta?.projectPath,
      appDataDir: sqlMeta?.appDataDir ?? "antigravity",
      isCliTemp: sqlMeta?.isCliTemp ?? false,
      running: sqlMeta?.running ?? false,
      archived: sqlMeta?.archived ?? false,
      lastUserViewMs: sqlMeta?.lastUserViewMs,
      markedAsUnread: sqlMeta?.markedAsUnread,
      annotationMtimeMs: sqlMeta?.annotationMtimeMs,
      sideQuestions: sqlMeta?.sideQuestions
    };
    this.enrichCache.set(id, { sig: cacheSig, summary: built });
    if (this.enrichCache.size > 400) {
      const oldest = this.enrichCache.keys().next().value;
      if (oldest !== undefined) this.enrichCache.delete(oldest);
    }
    return built;
  }

  prewarmEnrichCache(limit = 200): void {
    if (this.prewarming) return;
    this.prewarming = true;
    try {
      const { summaries } = this.readSqliteSnapshot();
      if (summaries.size === 0) {
        this.prewarming = false;
        return;
      }
      const queue = Array.from(summaries.values())
        .filter(
          (s) =>
            !s.isChild &&
            !s.isEmptyPlaceholder &&
            UUID_RE.test(s.sessionId)
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);
      let idx = 0;
      const step = () => {
        const end = Math.min(idx + 8, queue.length);
        for (; idx < end; idx++) {
          const s = queue[idx];
          this.enrichFromBrainFiles(s.sessionId, s);
        }
        if (idx < queue.length) {
          const t = setTimeout(step, 15);
          t.unref();
        } else {
          this.prewarming = false;
        }
      };
      const t = setTimeout(step, 0);
      t.unref();
    } catch {
      this.prewarming = false;
    }
  }

  listConversations(
    limit = 200,
    preloadedSummaries?: Map<string, BrainConversationSummary>
  ): BrainConversationSummary[] {
    const summaries = preloadedSummaries ?? this.readSqliteSnapshot().summaries;

    // Primary truth source: Antigravity conversation_summaries.db
    if (summaries.size > 0) {
      const valid = Array.from(summaries.values())
        .filter(
          (s) =>
            !s.isChild &&
            !s.isEmptyPlaceholder &&
            UUID_RE.test(s.sessionId)
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);

      return valid.map((s) => this.enrichFromBrainFiles(s.sessionId, s));
    }

    // Fallback when conversation_summaries.db doesn't exist (e.g. pure CLI / tests)
    if (!fs.existsSync(this.brainDir)) return [];

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.brainDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const dirs: Array<{ id: string; mtimeMs: number }> = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (!UUID_RE.test(ent.name)) continue;
      const dir = path.join(this.brainDir, ent.name);
      const tPath = this.getTranscriptPath(ent.name);
      try {
        const st = fs.existsSync(tPath) ? fs.statSync(tPath) : fs.statSync(dir);
        dirs.push({ id: ent.name, mtimeMs: st.mtimeMs });
      } catch {
        // skip
      }
    }

    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return dirs
      .slice(0, limit)
      .map((d) => this.enrichFromBrainFiles(d.id, undefined, d.mtimeMs));
  }

  readTranscript(
    convId: string,
    maxTurns = 15,
    options: { loadImages?: boolean } = {}
  ): {
    items: TranscriptItem[];
    byteOffset: number;
    lineCount: number;
    turnAnchorOffset: number;
    turnAnchorLineIdx: number;
    lastUserPrompt: string;
    oldestLineIdx: number;
    hasMoreHistory: boolean;
    totalTurns: number;
  } {
    const tPath = this.getTranscriptPath(convId);
    if (!fs.existsSync(tPath)) {
      return {
        items: [],
        byteOffset: 0,
        lineCount: 0,
        turnAnchorOffset: 0,
        turnAnchorLineIdx: 0,
        lastUserPrompt: "",
        oldestLineIdx: 0,
        hasMoreHistory: false,
        totalTurns: 0
      };
    }
    try {
      const scanned = readScannedTranscript(tPath);
      const effectiveTurns = maxTurns === 250 ? 15 : maxTurns;
      const { startIdx, totalTurns } = findTurnWindowStartIdx(
        scanned.lines,
        scanned.lines.length,
        effectiveTurns
      );
      const slice = scanned.lines.slice(startIdx);
      const items = aggregateTranscriptLines(
        slice.map((l) => l.text),
        startIdx,
        {
          loadImages: options.loadImages !== false,
          brainDir: this.getConversationBrainDir(convId),
          convId,
          markPendingToolsRunning: true
        }
      );
      const anchor = computeActiveTurnAnchor(slice, scanned.completeBytes);
      return {
        items,
        byteOffset: scanned.completeBytes,
        lineCount: scanned.lines.length,
        turnAnchorOffset: anchor.turnAnchorOffset,
        turnAnchorLineIdx: startIdx + anchor.turnAnchorLineIdx,
        lastUserPrompt: anchor.lastUserPrompt,
        oldestLineIdx: startIdx,
        hasMoreHistory: startIdx > 0,
        totalTurns
      };
    } catch {
      return {
        items: [],
        byteOffset: 0,
        lineCount: 0,
        turnAnchorOffset: 0,
        turnAnchorLineIdx: 0,
        lastUserPrompt: "",
        oldestLineIdx: 0,
        hasMoreHistory: false,
        totalTurns: 0
      };
    }
  }

  readTranscriptHistory(
    convId: string,
    beforeLineIdx: number,
    maxTurns = 25
  ): TranscriptHistoryResult {
    const tPath = this.getTranscriptPath(convId);
    if (!fs.existsSync(tPath)) {
      return { items: [], hasMoreHistory: false, oldestLineIdx: 0, totalTurns: 0 };
    }
    try {
      const scanned = readScannedTranscript(tPath);
      const endIdx = Math.max(0, Math.min(beforeLineIdx, scanned.lines.length));
      if (endIdx === 0) {
        return { items: [], hasMoreHistory: false, oldestLineIdx: 0, totalTurns: 0 };
      }
      const { startIdx, totalTurns } = findTurnWindowStartIdx(
        scanned.lines,
        endIdx,
        maxTurns
      );
      const slice = scanned.lines.slice(startIdx, endIdx);
      const items = aggregateTranscriptLines(
        slice.map((l) => l.text),
        startIdx,
        {
          loadImages: true,
          brainDir: this.getConversationBrainDir(convId),
          convId,
          markPendingToolsRunning: false,
          recentFullTurns: 0
        }
      );
      return {
        items,
        hasMoreHistory: startIdx > 0,
        oldestLineIdx: startIdx,
        totalTurns
      };
    } catch {
      return { items: [], hasMoreHistory: false, oldestLineIdx: 0, totalTurns: 0 };
    }
  }

  private summariesWatcher: {
    watcher: fs.FSWatcher | null;
    annWatcher: fs.FSWatcher | null;
    pollTimer: NodeJS.Timeout;
    debounceTimer: NodeJS.Timeout | null;
    lastSig: string;
  } | null = null;

  private readTranscriptOffset(convId: string): {
    byteOffset: number;
    lineCount: number;
    turnAnchorOffset: number;
    turnAnchorLineIdx: number;
    lastUserPrompt: string;
  } {
    const tPath = this.getTranscriptPath(convId);
    if (!fs.existsSync(tPath)) {
      return {
        byteOffset: 0,
        lineCount: 0,
        turnAnchorOffset: 0,
        turnAnchorLineIdx: 0,
        lastUserPrompt: ""
      };
    }
    try {
      const scanned = readScannedTranscript(tPath);
      const anchor = computeActiveTurnAnchor(scanned.lines, scanned.completeBytes);
      return {
        byteOffset: scanned.completeBytes,
        lineCount: scanned.lines.length,
        turnAnchorOffset: anchor.turnAnchorOffset,
        turnAnchorLineIdx: anchor.turnAnchorLineIdx,
        lastUserPrompt: anchor.lastUserPrompt
      };
    } catch {
      return {
        byteOffset: 0,
        lineCount: 0,
        turnAnchorOffset: 0,
        turnAnchorLineIdx: 0,
        lastUserPrompt: ""
      };
    }
  }

  syncOffset(convId: string): void {
    const existing = this.activeWatches.get(convId);
    if (!existing) return;
    const { byteOffset, lineCount, turnAnchorOffset, turnAnchorLineIdx, lastUserPrompt } =
      this.readTranscriptOffset(convId);
    existing.committedOffset = byteOffset;
    existing.lineIdx = lineCount;
    existing.turnAnchorOffset = byteOffset;
    existing.turnAnchorLineIdx = lineCount;
    void turnAnchorOffset;
    void turnAnchorLineIdx;
    if (lastUserPrompt) existing.lastUserPrompt = lastUserPrompt;
  }

  watchSummaries(onChange: () => void): () => void {
    this.unwatchSummaries();
    const dbPath = path.join(this.antigravityRoot, "conversation_summaries.db");
    const walPath = `${dbPath}-wal`;
    const annDir = path.join(this.antigravityRoot, "annotations");

    const getSig = () => {
      const s1 = fs.existsSync(dbPath) ? fs.statSync(dbPath).mtimeMs : 0;
      const st2 = fs.existsSync(walPath) ? fs.statSync(walPath) : null;
      const s2 = st2 ? `${st2.mtimeMs}:${st2.size}` : "0:0";
      const s3 = fs.existsSync(annDir) ? fs.statSync(annDir).mtimeMs : 0;
      return `${s1}:${s2}:${s3}`;
    };

    const state = {
      watcher: null as fs.FSWatcher | null,
      annWatcher: null as fs.FSWatcher | null,
      pollTimer: setInterval(() => checkChange(), 1200),
      debounceTimer: null as NodeJS.Timeout | null,
      lastSig: getSig()
    };
    state.pollTimer.unref();

    const trigger = () => {
      if (state.debounceTimer) clearTimeout(state.debounceTimer);
      state.debounceTimer = setTimeout(() => {
        state.debounceTimer = null;
        onChange();
      }, 150);
      state.debounceTimer.unref();
    };

    const checkChange = (force = false) => {
      try {
        const sig = getSig();
        if (force || sig !== state.lastSig) {
          state.lastSig = sig;
          trigger();
        }
      } catch {
        // ignore transient stat error
      }
    };

    try {
      if (fs.existsSync(this.antigravityRoot)) {
        state.watcher = fs.watch(this.antigravityRoot, (_evt, filename) => {
          if (filename && filename.includes("conversation_summaries.db")) {
            this.invalidateSummariesCache();
            checkChange(true);
          }
        });
      }
    } catch {
      // poll fallback handles it
    }

    try {
      if (fs.existsSync(annDir)) {
        state.annWatcher = fs.watch(annDir, (_evt, filename) => {
          if (filename && filename.endsWith(".pbtxt")) {
            this.invalidateSummariesCache();
            checkChange(true);
          }
        });
      }
    } catch {
      // poll fallback handles it
    }

    this.summariesWatcher = state;
    return () => this.unwatchSummaries();
  }

  unwatchSummaries(): void {
    if (!this.summariesWatcher) return;
    if (this.summariesWatcher.watcher) this.summariesWatcher.watcher.close();
    if (this.summariesWatcher.annWatcher) this.summariesWatcher.annWatcher.close();
    clearInterval(this.summariesWatcher.pollTimer);
    if (this.summariesWatcher.debounceTimer) {
      clearTimeout(this.summariesWatcher.debounceTimer);
    }
    this.summariesWatcher = null;
  }

  isWatching(convId: string): boolean {
    const st = this.activeWatches.get(convId);
    return Boolean(st && st.listeners.size > 0);
  }

  setFastPoll(convId: string, fast: boolean): void {
    const state = this.activeWatches.get(convId);
    if (!state || state.fast === fast) return;
    state.fast = fast;
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => state.readNew(), fast ? 100 : 200);
    state.pollTimer.unref();
  }

  flush(convId: string): void {
    const state = this.activeWatches.get(convId);
    if (!state) return;
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
    }
    state.readNew();
  }

  private emitCatchUpFromOffset(
    convId: string,
    tPath: string,
    fromOffset: number,
    onItems: TranscriptWatchListener
  ): void {
    if (!fs.existsSync(tPath)) return;
    try {
      const scanned = readScannedTranscript(tPath);
      if (scanned.completeBytes <= fromOffset) return;
      let startIdx = scanned.lines.findIndex((l) => l.byteStart >= fromOffset);
      if (startIdx < 0) return;
      // If resume landed mid-assistant block, back up to start of that turn so
      // GENERIC lines attach deterministically to the same assistant item ID.
      let userPromptHint = "";
      for (let i = startIdx; i >= 0; i--) {
        const raw = scanned.lines[i].text;
        if (raw.includes('"USER_INPUT"')) {
          try {
            const obj = JSON.parse(raw) as Record<string, unknown>;
            if (obj.type === "USER_INPUT") {
              const first = cleanUserInput(extractTextContent(obj.content))
                .split(/\r?\n/)
                .map((s) => s.trim())
                .find(Boolean);
              userPromptHint = first ? first.slice(0, 60) : "";
              break;
            }
          } catch {
            // ignore
          }
        }
        startIdx = i;
      }
      const slice = scanned.lines.slice(startIdx);
      const items = aggregateTranscriptLines(
        slice.map((l) => l.text),
        startIdx,
        {
          loadImages: true,
          brainDir: this.getConversationBrainDir(convId),
          convId,
          markPendingToolsRunning: true
        }
      );
      if (userPromptHint) {
        for (const it of items) {
          if (it.role === "assistant" && !it.promptPreview) {
            it.promptPreview = userPromptHint;
          }
        }
      }
      if (items.length > 0) {
        onItems(items, { upsert: true });
      }
    } catch {
      // ignore transient catch-up error
    }
  }

  watch(
    convId: string,
    onItems: TranscriptWatchListener,
    options: {
      skipInitial?: boolean;
      afterOffset?: number;
      afterLineIdx?: number;
      afterTurnAnchorOffset?: number;
      afterTurnAnchorLineIdx?: number;
      lastUserPrompt?: string;
      maxTurns?: number;
    } = {}
  ): {
    initial: TranscriptItem[];
    byteOffset: number;
    lineCount: number;
    oldestLineIdx: number;
    hasMoreHistory: boolean;
    unsubscribe: () => void;
  } {
    const listenerToken = Symbol(convId);
    const existing = this.activeWatches.get(convId);

    const initialTurns =
      typeof options.maxTurns === "number" && Number.isFinite(options.maxTurns) && options.maxTurns >= 1
        ? Math.min(50, Math.floor(options.maxTurns))
        : 15;

    if (existing) {
      existing.listeners.set(listenerToken, onItems);
      const initialData = options.skipInitial
        ? {
            items: [] as TranscriptItem[],
            byteOffset: existing.committedOffset,
            lineCount: existing.lineIdx,
            oldestLineIdx: 0,
            hasMoreHistory: false
          }
        : this.readTranscript(convId, initialTurns);

      if (
        options.skipInitial &&
        options.afterOffset !== undefined &&
        options.afterOffset < existing.committedOffset
      ) {
        const catchFrom = Math.min(
          options.afterTurnAnchorOffset ?? options.afterOffset,
          existing.turnAnchorOffset
        );
        this.emitCatchUpFromOffset(convId, existing.currentPath, catchFrom, onItems);
      }

      return {
        initial: initialData.items,
        byteOffset: initialData.byteOffset,
        lineCount: initialData.lineCount,
        oldestLineIdx: initialData.oldestLineIdx,
        hasMoreHistory: initialData.hasMoreHistory,
        unsubscribe: () => this.removeWatchListener(convId, listenerToken)
      };
    }

    const initialPath = this.getTranscriptPath(convId);
    const useProvidedCursor =
      Boolean(options.skipInitial) && options.afterOffset !== undefined;
    const initialData = useProvidedCursor
      ? {
          items: [] as TranscriptItem[],
          byteOffset: options.afterOffset ?? 0,
          lineCount: options.afterLineIdx ?? 0,
          turnAnchorOffset: options.afterTurnAnchorOffset ?? options.afterOffset ?? 0,
          turnAnchorLineIdx: options.afterTurnAnchorLineIdx ?? options.afterLineIdx ?? 0,
          lastUserPrompt: options.lastUserPrompt ?? "",
          oldestLineIdx: 0,
          hasMoreHistory: false
        }
      : options.skipInitial
        ? {
            items: [] as TranscriptItem[],
            ...this.readTranscriptOffset(convId),
            oldestLineIdx: 0,
            hasMoreHistory: false
          }
        : this.readTranscript(convId, initialTurns);

    let initialIno = 0;
    let initialHeadHash = "";
    let initialTailHash = "";
    if (fs.existsSync(initialPath)) {
      try {
        const fd = fs.openSync(initialPath, "r");
        try {
          const st = fs.fstatSync(fd);
          initialIno = Number(st.ino || 0);
          if (initialData.byteOffset > 0) {
            const hashes = computeCommittedHashesFromFd(
              fd,
              initialData.byteOffset,
              st.size
            );
            initialHeadHash = hashes.headHash;
            initialTailHash = hashes.tailHash;
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // ignore transient initial hash error
      }
    }

    const state = {
      convId,
      watcher: null as fs.FSWatcher | null,
      dirWatcher: null as fs.FSWatcher | null,
      sysWatcher: null as fs.FSWatcher | null,
      tasksWatcher: null as fs.FSWatcher | null,
      subagentsWatcher: null as fs.FSWatcher | null,
      watchedDirPath: "",
      watchedSysPath: "",
      watchedTasksPath: "",
      watchedSubagentsPath: "",
      pollTimer: setInterval(() => readNew(), 200),
      debounceTimer: null as NodeJS.Timeout | null,
      overviewDebounceTimer: null as NodeJS.Timeout | null,
      lastOverviewSig: this.computeOverviewDirSig(convId),
      currentPath: initialPath,
      turnAnchorOffset: initialData.turnAnchorOffset,
      turnAnchorLineIdx: initialData.turnAnchorLineIdx,
      committedOffset: initialData.byteOffset,
      lineIdx: initialData.lineCount,
      fileIno: initialIno,
      headHash: initialHeadHash,
      tailHash: initialTailHash,
      lastUserPrompt: initialData.lastUserPrompt,
      fast: false,
      listeners: new Map<symbol, TranscriptWatchListener>([[listenerToken, onItems]]),
      readNew: () => undefined as unknown as void
    };
    state.pollTimer.unref();

    const emitToAll = (items: TranscriptItem[], meta?: TranscriptWatchBatchMeta) => {
      for (const listener of Array.from(state.listeners.values())) {
        try {
          listener(items, meta);
        } catch {
          // Isolate listener errors
        }
      }
    };

    const scheduleOverviewDirty = () => {
      if (state.overviewDebounceTimer) clearTimeout(state.overviewDebounceTimer);
      state.overviewDebounceTimer = setTimeout(() => {
        state.overviewDebounceTimer = null;
        attachWatchers();
        const nextSig = this.computeOverviewDirSig(convId);
        if (nextSig !== state.lastOverviewSig) {
          state.lastOverviewSig = nextSig;
          emitToAll([], { overviewDirty: true });
        }
      }, 90);
      state.overviewDebounceTimer.unref();
    };

    const scheduleDebouncedRead = () => {
      if (state.debounceTimer) clearTimeout(state.debounceTimer);
      state.debounceTimer = setTimeout(() => {
        state.debounceTimer = null;
        readNew();
      }, 16);
      state.debounceTimer.unref();
    };

    const findBestExistingWatchDir = (): string => {
      const baseBrainDir = this.getConversationBrainDir(convId);
      const logsDir = path.join(
        baseBrainDir,
        path.basename(convId),
        ".system_generated",
        "logs"
      );
      const sysDir = path.dirname(logsDir);
      const convRoot = path.join(baseBrainDir, path.basename(convId));
      for (const cand of [logsDir, sysDir, convRoot, baseBrainDir]) {
        if (fs.existsSync(cand)) return cand;
      }
      return "";
    };

    const attachSubdirWatcher = (
      dirPath: string,
      currentWatcher: fs.FSWatcher | null,
      currentPath: string,
      onEvt: () => void
    ): { watcher: fs.FSWatcher | null; watchedPath: string } => {
      if (!fs.existsSync(dirPath)) {
        if (currentWatcher) {
          currentWatcher.close();
        }
        return { watcher: null, watchedPath: "" };
      }
      if (currentWatcher && currentPath === dirPath) {
        return { watcher: currentWatcher, watchedPath: currentPath };
      }
      if (currentWatcher) currentWatcher.close();
      try {
        return {
          watcher: fs.watch(dirPath, () => onEvt()),
          watchedPath: dirPath
        };
      } catch {
        return { watcher: null, watchedPath: "" };
      }
    };

    const attachWatchers = () => {
      const bestDir = findBestExistingWatchDir();
      if (bestDir && bestDir !== state.watchedDirPath) {
        if (state.dirWatcher) {
          state.dirWatcher.close();
          state.dirWatcher = null;
        }
        try {
          state.dirWatcher = fs.watch(bestDir, () => scheduleDebouncedRead());
          state.watchedDirPath = bestDir;
        } catch {
          // poll fallback handles it
        }
      }
      if (!state.watcher && fs.existsSync(state.currentPath)) {
        try {
          state.watcher = fs.watch(state.currentPath, () => scheduleDebouncedRead());
        } catch {
          // poll fallback handles it
        }
      }
      const sysRoot = path.join(
        this.getConversationBrainDir(convId),
        path.basename(convId),
        ".system_generated"
      );
      const sysRes = attachSubdirWatcher(
        sysRoot,
        state.sysWatcher,
        state.watchedSysPath,
        scheduleOverviewDirty
      );
      state.sysWatcher = sysRes.watcher;
      state.watchedSysPath = sysRes.watchedPath;

      const tasksRes = attachSubdirWatcher(
        path.join(sysRoot, "tasks"),
        state.tasksWatcher,
        state.watchedTasksPath,
        scheduleOverviewDirty
      );
      state.tasksWatcher = tasksRes.watcher;
      state.watchedTasksPath = tasksRes.watchedPath;

      const subRes = attachSubdirWatcher(
        path.join(sysRoot, "subagents"),
        state.subagentsWatcher,
        state.watchedSubagentsPath,
        scheduleOverviewDirty
      );
      state.subagentsWatcher = subRes.watcher;
      state.watchedSubagentsPath = subRes.watchedPath;
    };

    const readNew = () => {
      if (state.listeners.size === 0) return;

      const latestPath = this.getTranscriptPath(convId);
      if (latestPath !== state.currentPath) {
        if (!fs.existsSync(state.currentPath) || state.committedOffset === 0) {
          if (state.watcher) {
            state.watcher.close();
            state.watcher = null;
          }
          state.currentPath = latestPath;
          state.fileIno = 0;
          state.headHash = "";
          state.tailHash = "";
        } else if (latestPath.endsWith("transcript_full.jsonl") && fs.existsSync(latestPath)) {
          try {
            const fullStat = fs.statSync(latestPath);
            const fullBuf = fs.readFileSync(latestPath);
            const fullScanned = scanCompleteTranscriptBuffer(fullBuf);
            if (fullScanned.lines.length >= state.lineIdx) {
              if (state.watcher) {
                state.watcher.close();
                state.watcher = null;
              }
              state.currentPath = latestPath;
              state.committedOffset =
                state.lineIdx > 0
                  ? (fullScanned.lines[state.lineIdx - 1]?.byteEnd ?? 0)
                  : 0;
              const safeAnchorIdx = Math.min(state.turnAnchorLineIdx, state.lineIdx);
              state.turnAnchorOffset =
                safeAnchorIdx < fullScanned.lines.length
                  ? fullScanned.lines[safeAnchorIdx].byteStart
                  : state.committedOffset;
              state.turnAnchorLineIdx = safeAnchorIdx;
              state.fileIno = Number(fullStat.ino || 0);
              const hashes = computeCommittedHashes(fullBuf, state.committedOffset);
              state.headHash = hashes.headHash;
              state.tailHash = hashes.tailHash;
            }
          } catch {
            // keep current path if full file is mid-create
          }
        }
      }

      attachWatchers();

      const nextOverviewSig = this.computeOverviewDirSig(convId);
      if (nextOverviewSig !== state.lastOverviewSig) {
        state.lastOverviewSig = nextOverviewSig;
        emitToAll([], { overviewDirty: true });
      }

      const tPath = state.currentPath;
      if (!fs.existsSync(tPath)) return;

      try {
        const fd = fs.openSync(tPath, "r");
        try {
          const tStat = fs.fstatSync(fd);
          const currentIno = Number(tStat.ino || 0);
          const fileSize = tStat.size;

          let generationMismatch = false;
          if (state.committedOffset > 0) {
            if (fileSize < state.committedOffset) {
              generationMismatch = true;
            } else if (state.fileIno > 0 && currentIno > 0 && currentIno !== state.fileIno) {
              generationMismatch = true;
            } else {
              const curHashes = computeCommittedHashesFromFd(
                fd,
                state.committedOffset,
                fileSize
              );
              if (
                (state.headHash && curHashes.headHash !== state.headHash) ||
                (state.tailHash && curHashes.tailHash !== state.tailHash)
              ) {
                generationMismatch = true;
              }
            }
          }

          // File truncation, atomic rewrite, equal-length or growing replacement recovery
          if (generationMismatch) {
            const fileBuf = fs.readFileSync(fd);
            const fresh = scanCompleteTranscriptBuffer(fileBuf);
            const win = findTurnWindowStartIdx(fresh.lines, fresh.lines.length, 15);
            const slice = fresh.lines.slice(win.startIdx);
            const resetItems = aggregateTranscriptLines(
              slice.map((l) => l.text),
              win.startIdx,
              {
                loadImages: true,
                brainDir: this.getConversationBrainDir(convId),
                convId,
                markPendingToolsRunning: true,
                recentFullTurns: 1
              }
            );
            const anchor = computeActiveTurnAnchor(slice, fresh.completeBytes);
            state.committedOffset = fresh.completeBytes;
            state.lineIdx = fresh.lines.length;
            state.turnAnchorOffset = anchor.turnAnchorOffset;
            state.turnAnchorLineIdx = win.startIdx + anchor.turnAnchorLineIdx;
            state.lastUserPrompt = anchor.lastUserPrompt || "";
            state.fileIno = currentIno;
            const resetHashes = computeCommittedHashes(fileBuf, fresh.completeBytes);
            state.headHash = resetHashes.headHash;
            state.tailHash = resetHashes.tailHash;
            emitToAll(resetItems, { upsert: true, reset: true });
            return;
          }

          if (fileSize <= state.committedOffset) return;

          const useAnchor =
            state.turnAnchorOffset >= 0 &&
            state.turnAnchorOffset <= fileSize &&
            state.turnAnchorOffset <= state.committedOffset;
          const readFrom = useAnchor ? state.turnAnchorOffset : state.committedOffset;
          const readFromLineIdx = useAnchor ? state.turnAnchorLineIdx : state.lineIdx;
          const readLen = fileSize - readFrom;
          if (readLen <= 0) return;

          const sliceBuf = Buffer.allocUnsafe(readLen);
          let totalRead = 0;
          while (totalRead < readLen) {
            const n = fs.readSync(
              fd,
              sliceBuf,
              totalRead,
              readLen - totalRead,
              readFrom + totalRead
            );
            if (n <= 0) break;
            totalRead += n;
          }
          if (totalRead <= 0) return;
          const effectiveBuf = totalRead === readLen ? sliceBuf : sliceBuf.subarray(0, totalRead);
          const relScanned = scanCompleteTranscriptBuffer(effectiveBuf);
          const completeBytes = readFrom + relScanned.completeBytes;
          if (completeBytes <= state.committedOffset) return;

          const windowLines = relScanned.lines;
          if (windowLines.length === 0) return;

          const out = aggregateTranscriptLines(
            windowLines.map((l) => l.text),
            readFromLineIdx,
            {
              loadImages: true,
              brainDir: this.getConversationBrainDir(convId),
              convId,
              markPendingToolsRunning: true,
              recentFullTurns: 1
            }
          );

          let curUserPrompt = state.lastUserPrompt;
          let hasSubagentSignal = false;
          for (let i = 0; i < windowLines.length; i++) {
            const txt = windowLines[i].text;
            if (
              txt.includes("invoke_subagent") ||
              txt.includes("Created the following subagent") ||
              txt.includes("manage_subagents") ||
              txt.includes("send_message") ||
              txt.includes("sender=")
            ) {
              hasSubagentSignal = true;
            }
            if (!txt.includes('"USER_INPUT"')) continue;
            try {
              const obj = JSON.parse(txt) as Record<string, unknown>;
              if (obj.type === "USER_INPUT") {
                const first = cleanUserInput(extractTextContent(obj.content))
                  .split(/\r?\n/)
                  .map((s) => s.trim())
                  .find(Boolean);
                if (first) curUserPrompt = first.slice(0, 60);
              }
            } catch {
              // ignore
            }
          }
          state.lastUserPrompt = curUserPrompt;
          if (curUserPrompt) {
            for (const it of out) {
              if (it.role === "assistant" && !it.promptPreview) {
                it.promptPreview = curUserPrompt;
              }
            }
          }

          state.committedOffset = completeBytes;
          state.lineIdx = readFromLineIdx + windowLines.length;
          state.fileIno = currentIno;
          const nextHashes = computeCommittedHashesFromFd(fd, completeBytes, fileSize);
          state.headHash = nextHashes.headHash;
          state.tailHash = nextHashes.tailHash;

          // Advance turnAnchor past the latest finalized USER_INPUT so completed
          // earlier turns are not re-aggregated on future ticks.
          let lastUserRelIdx = -1;
          for (let i = windowLines.length - 1; i >= 0; i--) {
            const txt = windowLines[i].text;
            if (!txt.includes('"USER_INPUT"')) continue;
            try {
              const obj = JSON.parse(txt) as Record<string, unknown>;
              if (obj.type === "USER_INPUT") {
                lastUserRelIdx = i;
                break;
              }
            } catch {
              // ignore
            }
          }
          if (lastUserRelIdx === windowLines.length - 1) {
            state.turnAnchorOffset = completeBytes;
            state.turnAnchorLineIdx = readFromLineIdx + windowLines.length;
          } else if (lastUserRelIdx >= 0) {
            state.turnAnchorOffset = readFrom + windowLines[lastUserRelIdx + 1].byteStart;
            state.turnAnchorLineIdx = readFromLineIdx + lastUserRelIdx + 1;
          }

          if (out.length > 0 || hasSubagentSignal) {
            emitToAll(out, {
              upsert: out.length > 0,
              ...(hasSubagentSignal ? { overviewDirty: true } : {})
            });
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // ignore transient read error
      }
    };

    state.readNew = readNew;
    attachWatchers();
    this.activeWatches.set(convId, state);

    if (useProvidedCursor) {
      const catchTimer = setTimeout(() => readNew(), 0);
      catchTimer.unref();
    }

    return {
      initial: initialData.items,
      byteOffset: initialData.byteOffset,
      lineCount: initialData.lineCount,
      oldestLineIdx: initialData.oldestLineIdx,
      hasMoreHistory: initialData.hasMoreHistory,
      unsubscribe: () => this.removeWatchListener(convId, listenerToken)
    };
  }

  private removeWatchListener(convId: string, token: symbol): void {
    const existing = this.activeWatches.get(convId);
    if (!existing) return;
    existing.listeners.delete(token);
    if (existing.listeners.size === 0) {
      this.unwatch(convId);
    }
  }

  unwatch(convId: string): void {
    const existing = this.activeWatches.get(convId);
    if (!existing) return;
    existing.listeners.clear();
    if (existing.debounceTimer) {
      clearTimeout(existing.debounceTimer);
      existing.debounceTimer = null;
    }
    if (existing.overviewDebounceTimer) {
      clearTimeout(existing.overviewDebounceTimer);
      existing.overviewDebounceTimer = null;
    }
    if (existing.watcher) existing.watcher.close();
    if (existing.dirWatcher) existing.dirWatcher.close();
    if (existing.sysWatcher) existing.sysWatcher.close();
    if (existing.tasksWatcher) existing.tasksWatcher.close();
    if (existing.subagentsWatcher) existing.subagentsWatcher.close();
    clearInterval(existing.pollTimer);
    this.activeWatches.delete(convId);
  }

  unwatchAll(): void {
    this.unwatchSummaries();
    for (const id of Array.from(this.activeWatches.keys())) {
      this.unwatch(id);
    }
  }

  listArtifacts(convId: string, overrideBrainDir?: string): ArtifactItem[] {
    const convRoot = path.join(
      overrideBrainDir || this.getConversationBrainDir(convId),
      path.basename(convId)
    );
    if (!fs.existsSync(convRoot)) return [];
    const results: ArtifactItem[] = [];

    const walk = (dir: string) => {
      let ents: fs.Dirent[];
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of ents) {
        if (ent.name === ".system_generated" || ent.name.startsWith(".")) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full);
          continue;
        }
        if (!ent.isFile()) continue;
        const ext = path.extname(ent.name).toLowerCase();
        let kind: ArtifactItem["kind"] | null = null;
        if (ext === ".md") kind = "markdown";
        else if (ext === ".html" || ext === ".htm") kind = "html";
        else if ([".png", ".jpg", ".jpeg", ".webp", ".svg"].includes(ext)) {
          kind = "image";
        } else if ([".txt", ".json", ".log", ".csv"].includes(ext)) {
          kind = "text";
        }
        if (!kind) continue;
        try {
          const st = fs.statSync(full);
          results.push({
            name: ent.name,
            relativePath: path.relative(convRoot, full).split(path.sep).join("/"),
            path: full,
            kind,
            size: st.size,
            updatedAt: st.mtime.toISOString()
          });
        } catch {
          // skip
        }
      }
    };

    walk(convRoot);
    return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  readArtifact(convId: string, relativePath: string): {
    relativePath: string;
    kind: ArtifactItem["kind"];
    mimeType: string;
    content: string;
    isBase64: boolean;
  } {
    const convRoot = fs.realpathSync(
      path.join(this.getConversationBrainDir(convId), path.basename(convId))
    );
    const target = fs.realpathSync(path.resolve(convRoot, relativePath));
    if (target !== convRoot && !target.startsWith(convRoot + path.sep)) {
      throw new Error("Access denied: artifact path escapes conversation directory");
    }
    const ext = path.extname(target).toLowerCase();
    const mimeMap: Record<string, string> = {
      ".md": "text/markdown; charset=utf-8",
      ".html": "text/html; charset=utf-8",
      ".htm": "text/html; charset=utf-8",
      ".txt": "text/plain; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".svg": "image/svg+xml"
    };
    const isImage = [".png", ".jpg", ".jpeg", ".webp", ".svg"].includes(ext);
    const kind: ArtifactItem["kind"] =
      ext === ".md"
        ? "markdown"
        : ext === ".html" || ext === ".htm"
          ? "html"
          : isImage
            ? "image"
            : "text";

    const buf = fs.readFileSync(target);
    if (isImage) {
      return {
        relativePath,
        kind,
        mimeType: mimeMap[ext] ?? "application/octet-stream",
        content: buf.toString("base64"),
        isBase64: true
      };
    }
    return {
      relativePath,
      kind,
      mimeType: mimeMap[ext] ?? "text/plain; charset=utf-8",
      content: buf.toString("utf8").slice(0, 512 * 1024),
      isBase64: false
    };
  }

  private openSqliteDb() {
    const dbPath = path.join(this.antigravityRoot, "conversation_summaries.db");
    if (!fs.existsSync(dbPath)) return null;
    try {
      const sqlite = require("node:sqlite") as {
        DatabaseSync: new (
          path: string,
          opts?: { readOnly?: boolean }
        ) => {
          prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] };
          exec: (sql: string) => void;
          close: () => void;
        };
      };
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 1500;");
      return db;
    } catch {
      return null;
    }
  }

  private readLogMtimeIso(convId: string): string | undefined {
    const p = this.getTranscriptPath(convId);
    if (!fs.existsSync(p)) return undefined;
    try {
      return fs.statSync(p).mtime.toISOString();
    } catch {
      return undefined;
    }
  }

  readFirstUserPreview(convId: string, maxChars = 48): string | undefined {
    const p = this.getTranscriptPath(convId);
    if (!fs.existsSync(p)) return undefined;
    try {
      const fd = fs.openSync(p, "r");
      try {
        const buf = Buffer.alloc(64 * 1024);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        const text = buf.subarray(0, bytesRead).toString("utf8");
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const obj = JSON.parse(line) as { type?: string; content?: unknown };
            if (obj.type !== "USER_INPUT") continue;
            const cleaned = cleanUserInput(extractTextContent(obj.content))
              .replace(/\s+/g, " ")
              .trim();
            if (cleaned) return cleaned.slice(0, maxChars);
          } catch {
            // partial JSON line
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  hasTranscriptMessages(convId: string): boolean {
    const p = this.getTranscriptPath(convId);
    if (!fs.existsSync(p)) return false;
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size <= 2) return false;
      const fd = fs.openSync(p, "r");
      try {
        const buf = Buffer.alloc(Math.min(64 * 1024, st.size));
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        const text = buf.subarray(0, bytesRead).toString("utf8");
        return text.includes('"USER_INPUT"') || text.includes('"PLANNER_RESPONSE"');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return false;
    }
  }

  private readLogMtimeMs(convId: string): number | undefined {
    const tPath = this.getTranscriptPath(convId);
    if (!fs.existsSync(tPath)) return undefined;
    try {
      return fs.statSync(tPath).mtimeMs;
    } catch {
      return undefined;
    }
  }

  private readFileTailPreview(filePath: string): string | undefined {
    try {
      const st = fs.statSync(filePath);
      if (st.size <= 0) return undefined;
      const fd = fs.openSync(filePath, "r");
      try {
        const readLen = Math.min(st.size, 2048);
        const startOffset = Math.max(0, st.size - readLen);
        const buf = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, startOffset);
        if (bytesRead <= 0) return undefined;
        let raw = buf.subarray(0, bytesRead).toString("utf8");
        if (startOffset > 0) {
          const firstNl = raw.indexOf("\n");
          if (firstNl >= 0 && firstNl < raw.length - 1) {
            raw = raw.slice(firstNl + 1);
          }
        }
        const lines = raw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (lines.length === 0) return undefined;
        return lines.slice(-2).join(" | ").slice(-140);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return undefined;
    }
  }

  private computeOverviewDirSig(convId: string): string {
    const cleanId = path.basename(convId);
    const sysRoot = path.join(this.getConversationBrainDir(cleanId), cleanId, ".system_generated");
    const sigPart = (dirPath: string): string => {
      if (!fs.existsSync(dirPath)) return "missing";
      try {
        const ents = fs.readdirSync(dirPath, { withFileTypes: true });
        let maxMtime = 0;
        let totalSize = 0;
        let count = 0;
        for (const ent of ents) {
          if (!ent.isFile()) continue;
          count++;
          try {
            const st = fs.statSync(path.join(dirPath, ent.name));
            if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
            totalSize += st.size;
          } catch {
            // ignore transient stat error
          }
        }
        return `${count}:${Math.round(maxMtime)}:${totalSize}`;
      } catch {
        return "err";
      }
    };
    const subDir = path.join(sysRoot, "subagents");
    let subLogSig = "none";
    if (fs.existsSync(subDir)) {
      try {
        let logMaxMtime = 0;
        let logTotalSize = 0;
        let logCount = 0;
        for (const ent of fs.readdirSync(subDir, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
          const sid = ent.name.slice(0, -5);
          const logPath = path.join(
            this.getConversationBrainDir(sid),
            path.basename(sid),
            ".system_generated",
            "logs",
            "transcript.jsonl"
          );
          if (fs.existsSync(logPath)) {
            logCount++;
            try {
              const st = fs.statSync(logPath);
              if (st.mtimeMs > logMaxMtime) logMaxMtime = st.mtimeMs;
              logTotalSize += st.size;
            } catch {
              // ignore transient stat error
            }
          }
        }
        subLogSig = `${logCount}:${Math.round(logMaxMtime)}:${logTotalSize}`;
      } catch {
        subLogSig = "err";
      }
    }
    return `${sigPart(path.join(sysRoot, "tasks"))}|${sigPart(subDir)}|${subLogSig}`;
  }

  private readTaskTranscriptMeta(convId: string) {
    const cleanId = path.basename(convId);
    const tPath = this.getTranscriptPath(cleanId);
    type ParsedTaskMeta = {
      title?: string;
      startedAtMs: number;
      finishedAtMs?: number;
      isTimer: boolean;
      isCron: boolean;
      timerDurationMs?: number;
    };
    if (!fs.existsSync(tPath)) {
      return new Map<string, ParsedTaskMeta>();
    }
    let sig = "";
    try {
      const st = fs.statSync(tPath);
      sig = `${tPath}:${st.size}:${st.mtimeMs}`;
    } catch {
      return new Map<string, ParsedTaskMeta>();
    }
    const cached = this.taskTranscriptCache.get(cleanId);
    if (cached && cached.sig === sig) {
      return cached.tasks;
    }

    const tasks = new Map<string, ParsedTaskMeta>();
    const cmdSummaries: Array<{ cmd: string; summary: string }> = [];

    const cleanTaskTitle = (
      rawDesc: string
    ): {
      title?: string;
      isTimer: boolean;
      isCron: boolean;
      timerDurationMs?: number;
    } => {
      const desc = rawDesc.replace(/\s+/g, " ").trim();
      if (!desc) return { isTimer: false, isCron: false };
      const timerM = desc.match(/^Timer:\s*(\d+)\s*([smhd])\b(?:,\s*Prompt:\s*(.*))?/i);
      if (timerM) {
        const val = Number.parseInt(timerM[1], 10);
        const unit = timerM[2].toLowerCase();
        const mult =
          unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
        const durationMs = Number.isFinite(val) ? val * mult : undefined;
        const promptPart = (timerM[3] ?? "").trim();
        const title = promptPart
          ? `定时 ${timerM[1]}${unit} · ${promptPart}`.slice(0, 64)
          : `定时器 ${timerM[1]}${unit}`;
        return { title, isTimer: true, isCron: false, timerDurationMs: durationMs };
      }
      if (/^Cron:/i.test(desc)) {
        const promptM = desc.match(/Prompt:\s*(.*)$/i);
        const pTxt = promptM?.[1]?.trim() || desc;
        return {
          title: `周期任务 · ${pTxt}`.slice(0, 64),
          isTimer: false,
          isCron: true
        };
      }
      const matched = cmdSummaries.find(
        (c) => c.summary && (c.cmd === desc || desc.startsWith(c.cmd.slice(0, 48)))
      );
      if (matched) {
        return {
          title: matched.summary.slice(0, 64),
          isTimer: false,
          isCron: false
        };
      }
      const noCd = desc.replace(/^cd\s+[^\s;&|]+\s*&&\s*/i, "").trim();
      return {
        title: (noCd || desc).slice(0, 72),
        isTimer: false,
        isCron: false
      };
    };

    try {
      const raw = fs.readFileSync(tPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        if (
          !line.includes("toolSummary") &&
          !line.includes("task id:") &&
          !line.includes("sender=") &&
          !line.includes("cancelled") &&
          !line.includes("canceled") &&
          !line.includes("cannot kill task") &&
          !line.includes("finished with result:")
        ) {
          continue;
        }
        try {
          const obj = JSON.parse(line) as {
            type?: string;
            created_at?: string;
            content?: unknown;
            error?: unknown;
            tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
          };
          const parsedDate =
            typeof obj.created_at === "string" ? Date.parse(obj.created_at) : Number.NaN;
          const createdMs = Number.isFinite(parsedDate) ? parsedDate : 0;

          if (obj.type === "PLANNER_RESPONSE" && Array.isArray(obj.tool_calls)) {
            for (const tc of obj.tool_calls) {
              if (
                tc.name === "run_command" &&
                tc.args &&
                typeof tc.args.toolSummary === "string" &&
                typeof tc.args.CommandLine === "string"
              ) {
                cmdSummaries.push({
                  cmd: tc.args.CommandLine.replace(/\s+/g, " ").trim(),
                  summary: tc.args.toolSummary.trim()
                });
                if (cmdSummaries.length > 40) cmdSummaries.shift();
              }
            }
          }

          const contentStr = typeof obj.content === "string" ? obj.content : "";
          const errorStr = typeof obj.error === "string" ? obj.error : "";
          const text = contentStr || errorStr;
          if (!text) continue;

          const startM = text.match(
            /background task with task id:\s*(?:[^\s/]+\/)?([A-Za-z0-9_-]+)/i
          );
          if (startM?.[1]) {
            const taskId = startM[1];
            const descM = text.match(
              /Task Description:\s*([\s\S]*?)(?:\nTask logs are available at:|\nYOU MUST TAKE|$)/i
            );
            const parsed = cleanTaskTitle(descM?.[1] ?? "");
            tasks.set(taskId, {
              title: parsed.title,
              startedAtMs: createdMs || Date.now(),
              isTimer: parsed.isTimer,
              isCron: parsed.isCron,
              timerDurationMs: parsed.timerDurationMs
            });
          }

          const senderM = text.match(
            /sender=(?:[^\s/]+\/)?(task-[A-Za-z0-9_-]+|[A-Za-z0-9_-]+)\b/
          );
          if (senderM?.[1]) {
            const tid = senderM[1];
            const entry = tasks.get(tid);
            const isExplicitDone =
              text.includes("finished with result:") ||
              text.includes("was canceled") ||
              text.includes("cancelled");
            const isTimerFire = Boolean(entry && entry.isTimer && !entry.isCron);
            if (isExplicitDone || isTimerFire) {
              if (entry) {
                entry.finishedAtMs = createdMs || Math.max(entry.startedAtMs + 1, Date.now());
              } else {
                tasks.set(tid, {
                  startedAtMs: createdMs || 0,
                  finishedAtMs: createdMs || Date.now(),
                  isTimer: false,
                  isCron: false
                });
              }
            }
          }

          const cancelM = text.match(
            /(?:Task\s+"(?:[^"/]+\/)?([A-Za-z0-9_-]+)"\s+(?:cancelled|canceled|completed)|cannot kill task\s+"(?:[^"/]+\/)?([A-Za-z0-9_-]+)":\s*task is not running)/i
          );
          const doneId = cancelM?.[1] || cancelM?.[2];
          if (doneId) {
            const entry = tasks.get(doneId);
            if (entry) {
              entry.finishedAtMs = createdMs || Math.max(entry.startedAtMs + 1, Date.now());
            } else {
              tasks.set(doneId, {
                startedAtMs: createdMs || 0,
                finishedAtMs: createdMs || Date.now(),
                isTimer: false,
                isCron: false
              });
            }
          }
        } catch {
          // skip malformed line
        }
      }
    } catch {
      // ignore transient read error
    }

    this.taskTranscriptCache.set(cleanId, { sig, tasks });
    return tasks;
  }

  private resolveTaskRuntimeState(
    mtimeMs: number,
    meta:
      | {
          title?: string;
          startedAtMs: number;
          finishedAtMs?: number;
          isTimer: boolean;
          isCron: boolean;
          timerDurationMs?: number;
        }
      | undefined,
    parentRunningHint: boolean | undefined,
    nowMs: number
  ): { running: boolean; status: "running" | "done" | "idle" } {
    if (meta) {
      if (meta.finishedAtMs !== undefined && meta.finishedAtMs >= meta.startedAtMs) {
        return { running: false, status: "done" };
      }
      if (meta.isTimer && !meta.isCron && meta.timerDurationMs && meta.startedAtMs > 0) {
        if (nowMs > meta.startedAtMs + meta.timerDurationMs + 5_000) {
          return { running: false, status: "done" };
        }
        if (parentRunningHint || nowMs - meta.startedAtMs <= meta.timerDurationMs) {
          return { running: true, status: "running" };
        }
        return { running: false, status: "idle" };
      }
      if (nowMs - mtimeMs <= 30_000) {
        return { running: true, status: "running" };
      }
      const latestActivity = Math.max(mtimeMs, meta.startedAtMs);
      if (parentRunningHint === true && nowMs - latestActivity <= 30 * 60_000) {
        return { running: true, status: "running" };
      }
      if (parentRunningHint === undefined && nowMs - latestActivity <= 2 * 60_000) {
        return { running: true, status: "running" };
      }
      return { running: false, status: "idle" };
    }
    if (nowMs - mtimeMs <= 60_000) {
      return { running: true, status: "running" };
    }
    return { running: false, status: "idle" };
  }

  getActiveTaskCount(convId: string, parentRunningHint?: boolean): number {
    const cleanId = path.basename(convId);
    const tasksDir = path.join(
      this.getConversationBrainDir(cleanId),
      cleanId,
      ".system_generated",
      "tasks"
    );
    if (!fs.existsSync(tasksDir)) return 0;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(tasksDir, { withFileTypes: true });
    } catch {
      return 0;
    }
    const logEnts = ents.filter((e) => e.isFile());
    if (logEnts.length === 0) return 0;
    const taskMetaMap = this.readTaskTranscriptMeta(cleanId);
    const nowMs = Date.now();
    let count = 0;
    for (const ent of logEnts) {
      const taskId = ent.name.replace(/\.log$/i, "");
      try {
        const st = fs.statSync(path.join(tasksDir, ent.name));
        const meta = taskMetaMap.get(taskId);
        if (this.resolveTaskRuntimeState(st.mtimeMs, meta, parentRunningHint, nowMs).running) {
          count++;
        }
      } catch {
        // skip
      }
    }
    return count;
  }

  private readSubagentTranscriptMeta(convId: string): Map<
    string,
    {
      role?: string;
      typeName?: string;
      spawnStepIndex?: number;
      dispatchedAtMs: number;
      repliedAtMs?: number;
      awaitingReply: boolean;
      killed?: boolean;
    }
  > {
    const cleanId = path.basename(convId);
    const tPath = this.getTranscriptPath(cleanId);
    type ParsedSubMeta = {
      role?: string;
      typeName?: string;
      spawnStepIndex?: number;
      dispatchedAtMs: number;
      repliedAtMs?: number;
      awaitingReply: boolean;
      killed?: boolean;
    };
    if (!fs.existsSync(tPath)) {
      return new Map<string, ParsedSubMeta>();
    }
    let sig = "";
    try {
      const st = fs.statSync(tPath);
      sig = `${tPath}:${st.size}:${st.mtimeMs}`;
    } catch {
      return new Map<string, ParsedSubMeta>();
    }
    const cached = this.subagentTranscriptCache.get(cleanId);
    if (cached && cached.sig === sig) {
      return cached.subagents as Map<string, ParsedSubMeta>;
    }

    const subagents = new Map<string, ParsedSubMeta>();
    const pendingInvokes: Array<{ role?: string; typeName?: string; dispatchedAtMs: number }> = [];
    try {
      const raw = fs.readFileSync(tPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        if (!line) continue;
        if (
          !line.includes("invoke_subagent") &&
          !line.includes("Created the following subagent") &&
          !line.includes("send_message") &&
          !line.includes("manage_subagents") &&
          !line.includes("sender=") &&
          !line.includes("Terminated")
        ) {
          continue;
        }
        try {
          const obj = JSON.parse(line) as {
            type?: string;
            created_at?: string;
            content?: unknown;
            error?: unknown;
            tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
          };
          const parsedDate =
            typeof obj.created_at === "string" ? Date.parse(obj.created_at) : Number.NaN;
          const createdMs = Number.isFinite(parsedDate) ? parsedDate : Date.now();

          if (obj.type === "PLANNER_RESPONSE" && Array.isArray(obj.tool_calls)) {
            for (const tc of obj.tool_calls) {
              if (tc.name === "invoke_subagent") {
                pendingInvokes.push({
                  role: typeof tc.args?.Role === "string" ? tc.args.Role.trim() : undefined,
                  typeName: typeof tc.args?.TypeName === "string" ? tc.args.TypeName.trim() : undefined,
                  dispatchedAtMs: createdMs
                });
                if (pendingInvokes.length > 20) pendingInvokes.shift();
              } else if (tc.name === "send_message") {
                const rid = typeof tc.args?.Recipient === "string" ? tc.args.Recipient.trim() : "";
                if (/^[0-9a-f]{8}-[0-9a-f-]{12,}$/i.test(rid)) {
                  const prev = subagents.get(rid);
                  subagents.set(rid, {
                    ...(prev ?? {}),
                    dispatchedAtMs: createdMs,
                    awaitingReply: true,
                    killed: false
                  });
                }
              } else if (tc.name === "manage_subagents") {
                const act = typeof tc.args?.Action === "string" ? tc.args.Action.trim() : "";
                if (act === "kill_all") {
                  for (const entry of subagents.values()) {
                    entry.awaitingReply = false;
                    entry.killed = true;
                    entry.repliedAtMs = createdMs;
                  }
                } else if (act === "kill" && Array.isArray(tc.args?.ConversationIds)) {
                  for (const rawId of tc.args.ConversationIds) {
                    const sid = typeof rawId === "string" ? rawId.trim() : "";
                    if (!sid) continue;
                    const prev = subagents.get(sid);
                    if (prev) {
                      prev.awaitingReply = false;
                      prev.killed = true;
                      prev.repliedAtMs = createdMs;
                    }
                  }
                }
              }
            }
          }

          const contentStr = typeof obj.content === "string" ? obj.content : "";
          const errorStr = typeof obj.error === "string" ? obj.error : "";
          const text = contentStr || errorStr;
          if (!text) continue;

          if (text.includes("Created the following subagent:")) {
            const jsonStart = text.indexOf("{");
            const jsonEnd = text.lastIndexOf("}");
            if (jsonStart >= 0 && jsonEnd > jsonStart) {
              try {
                const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1)) as {
                  spec?: { typeName?: string; role?: string };
                  result?: { conversationId?: string };
                };
                const sid = parsed.result?.conversationId?.trim();
                const hint = pendingInvokes.shift();
                if (sid) {
                  subagents.set(sid, {
                    role: parsed.spec?.role?.trim() || hint?.role,
                    typeName: parsed.spec?.typeName?.trim() || hint?.typeName,
                    dispatchedAtMs: createdMs || hint?.dispatchedAtMs || Date.now(),
                    awaitingReply: true,
                    killed: false
                  });
                }
              } catch {
                // ignore malformed subagent creation JSON
              }
            }
          }

          if (text.includes("Terminated subagent")) {
            const matches = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi);
            if (matches) {
              for (const sid of matches) {
                const prev = subagents.get(sid);
                if (prev) {
                  prev.awaitingReply = false;
                  prev.killed = true;
                  prev.repliedAtMs = createdMs;
                }
              }
            }
          }

          const senderM = text.match(
            /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
          );
          if (senderM?.[1]) {
            const sid = senderM[1];
            const prev = subagents.get(sid);
            if (prev) {
              prev.awaitingReply = false;
              prev.repliedAtMs = createdMs;
            }
          }
        } catch {
          // skip malformed line
        }
      }
    } catch {
      // ignore transient read error
    }

    this.subagentTranscriptCache.set(cleanId, { sig, subagents });
    return subagents;
  }

  private readSubagentLatestActivity(subId: string): string | undefined {
    const tPath = this.getTranscriptPath(subId);
    if (!fs.existsSync(tPath)) return undefined;
    try {
      const fd = fs.openSync(tPath, "r");
      try {
        const st = fs.fstatSync(fd);
        if (st.size <= 0) return undefined;
        const tailSize = Math.min(st.size, 12 * 1024);
        const startOffset = st.size - tailSize;
        const buf = Buffer.allocUnsafe(tailSize);
        let total = 0;
        while (total < tailSize) {
          const n = fs.readSync(fd, buf, total, tailSize - total, startOffset + total);
          if (n <= 0) break;
          total += n;
        }
        const raw = buf.subarray(0, total).toString("utf8");
        const lines = raw.split(/\r?\n/);
        if (startOffset > 0 && lines.length > 0) lines.shift();

        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i].trim();
          if (!line) continue;
          try {
            const obj = JSON.parse(line) as {
              type?: string;
              content?: unknown;
              tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
            };
            if (obj.type === "PLANNER_RESPONSE") {
              if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
                const tc = obj.tool_calls[obj.tool_calls.length - 1];
                const summary =
                  typeof tc.args?.toolSummary === "string" ? tc.args.toolSummary.trim() : "";
                if (summary) return summary.slice(0, 72);
                const tName = tc.name || "";
                const targetPath =
                  typeof tc.args?.Path === "string"
                    ? path.basename(tc.args.Path)
                    : typeof tc.args?.AbsolutePath === "string"
                      ? path.basename(tc.args.AbsolutePath)
                      : "";
                if (tName === "read_file" || tName === "view_file") {
                  return targetPath ? `读取 ${targetPath}` : "正在读取文件";
                }
                if (tName === "edit_file" || tName === "write_file") {
                  return targetPath ? `编辑 ${targetPath}` : "正在修改文件";
                }
                if (tName === "run_command") {
                  return "正在执行命令";
                }
                if (tName === "search_web") {
                  return "正在联网搜索";
                }
                if (tName === "task_boundary") {
                  const stText =
                    typeof tc.args?.TaskStatus === "string" ? tc.args.TaskStatus.trim() : "";
                  if (stText) return stText.slice(0, 72);
                }
                if (tName) return `正在执行 ${tName}`.slice(0, 72);
              }
              const txt = extractTextContent(obj.content).replace(/\s+/g, " ").trim();
              if (txt) return txt.slice(0, 72);
            }
          } catch {
            // skip malformed tail line
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // ignore transient read error
    }
    return undefined;
  }

  getActiveSubagentCount(convId: string, parentRunningHint?: boolean): number {
    const cleanId = path.basename(convId);
    const subDir = path.join(
      this.getConversationBrainDir(cleanId),
      cleanId,
      ".system_generated",
      "subagents"
    );
    let ents: fs.Dirent[] = [];
    if (fs.existsSync(subDir)) {
      try {
        ents = fs.readdirSync(subDir, { withFileTypes: true });
      } catch {
        ents = [];
      }
    }
    const jsonEnts = ents.filter((e) => e.isFile() && e.name.endsWith(".json"));
    const txMetaMap = this.readSubagentTranscriptMeta(cleanId);
    if (jsonEnts.length === 0 && txMetaMap.size === 0) return 0;

    const nowMs = Date.now();
    const sqlSnapshot = this.readSqliteSnapshot();
    const seenIds = new Set<string>();
    let count = 0;

    for (const ent of jsonEnts) {
      try {
        const jsonPath = path.join(subDir, ent.name);
        const st = fs.statSync(jsonPath);
        const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as {
          conversationId?: string;
          state?: string;
        };
        const sid = raw.conversationId?.trim();
        if (!sid) continue;
        seenIds.add(sid);
        const upperRaw = (raw.state?.trim() || "UNKNOWN").toUpperCase();
        const txMeta = txMetaMap.get(sid);
        const sqlStatus = sqlSnapshot.childStatusById.get(sid);
        const logMtimeMs = this.readLogMtimeMs(sid);
        if (txMeta?.killed || upperRaw.includes("KILLED")) continue;
        if (
          sqlStatus === "CASCADE_RUN_STATUS_RUNNING" ||
          upperRaw.includes("RUNNING") ||
          (logMtimeMs && nowMs - logMtimeMs <= 15_000) ||
          (txMeta?.awaitingReply &&
            !txMeta.killed &&
            (nowMs - txMeta.dispatchedAtMs <= 20_000 ||
              (parentRunningHint && (!logMtimeMs || nowMs - logMtimeMs <= 60_000)))) ||
          (upperRaw === "SUBAGENT_STATE_ALIVE" &&
            !logMtimeMs &&
            !sqlStatus &&
            parentRunningHint &&
            nowMs - st.mtimeMs <= 15_000)
        ) {
          count++;
        }
      } catch {
        // skip
      }
    }

    for (const [sid, txMeta] of txMetaMap.entries()) {
      if (seenIds.has(sid) || txMeta.killed) continue;
      const sqlStatus = sqlSnapshot.childStatusById.get(sid);
      const logMtimeMs = this.readLogMtimeMs(sid);
      if (
        sqlStatus === "CASCADE_RUN_STATUS_RUNNING" ||
        (logMtimeMs && nowMs - logMtimeMs <= 15_000) ||
        (txMeta.awaitingReply &&
          (nowMs - txMeta.dispatchedAtMs <= 20_000 ||
            (parentRunningHint && (!logMtimeMs || nowMs - logMtimeMs <= 60_000))))
      ) {
        count++;
      }
    }
    return count;
  }

  getConversationOverview(
    convId: string,
    parentRunningHint?: boolean
  ): ConversationOverview {
    const cleanId = path.basename(convId);
    const convRoot = path.join(this.getConversationBrainDir(cleanId), cleanId);
    const nowMs = Date.now();
    const txSubMeta = this.readSubagentTranscriptMeta(cleanId);

    // 1) Subagents (.system_generated/subagents/*.json + SQLite children + parent transcript dispatch)
    const subagentMeta = new Map<
      string,
      { item: ConversationSubagentItem; rawState: string; jsonMtimeMs: number }
    >();
    const subDir = path.join(convRoot, ".system_generated", "subagents");
    if (fs.existsSync(subDir)) {
      try {
        for (const ent of fs.readdirSync(subDir, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
          const jsonPath = path.join(subDir, ent.name);
          try {
            const jsonStat = fs.statSync(jsonPath);
            const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as {
              conversationId?: string;
              subagentDescriptor?: { typeName?: string; role?: string };
              state?: string;
              spawnStepIndex?: number;
            };
            const sid = raw.conversationId?.trim();
            if (!sid) continue;
            const tx = txSubMeta.get(sid);
            const rawState = raw.state?.trim() || "UNKNOWN";
            subagentMeta.set(sid, {
              rawState,
              jsonMtimeMs: jsonStat.mtimeMs,
              item: {
                conversationId: sid,
                typeName: raw.subagentDescriptor?.typeName?.trim() || tx?.typeName || "subagent",
                role:
                  raw.subagentDescriptor?.role?.trim() ||
                  tx?.role ||
                  raw.subagentDescriptor?.typeName?.trim() ||
                  sid.slice(0, 8),
                state: rawState,
                spawnStepIndex:
                  typeof raw.spawnStepIndex === "number" ? raw.spawnStepIndex : undefined,
                updatedAt: this.readLogMtimeIso(sid),
                startedAt:
                  tx && tx.dispatchedAtMs > 0
                    ? new Date(tx.dispatchedAtMs).toISOString()
                    : undefined,
                latestActivity: this.readSubagentLatestActivity(sid)
              }
            });
          } catch {
            // skip malformed subagent json
          }
        }
      } catch {
        // ignore
      }
    }

    // Merge parent transcript subagent dispatches if disk metadata json hasn't flushed yet
    for (const [sid, tx] of txSubMeta.entries()) {
      const existing = subagentMeta.get(sid);
      if (!existing) {
        subagentMeta.set(sid, {
          rawState: tx.killed ? "KILLED" : tx.awaitingReply ? "SUBAGENT_STATE_ALIVE" : "DONE",
          jsonMtimeMs: tx.dispatchedAtMs,
          item: {
            conversationId: sid,
            typeName: tx.typeName || "subagent",
            role: tx.role || tx.typeName || sid.slice(0, 8),
            state: tx.killed ? "DONE" : tx.awaitingReply ? "RUNNING" : "DONE",
            updatedAt: this.readLogMtimeIso(sid),
            startedAt:
              tx.dispatchedAtMs > 0 ? new Date(tx.dispatchedAtMs).toISOString() : undefined,
            latestActivity: this.readSubagentLatestActivity(sid)
          }
        });
      }
    }

    const sqlSnapshot = this.readSqliteSnapshot();
    const seenSqliteStatus = new Map<string, string>();
    const sqlDb = this.openSqliteDb();
    if (sqlDb) {
      try {
        const rows = sqlDb
          .prepare(
            `SELECT conversation_id, agent_name, status, last_modified_time
             FROM conversation_summaries
             WHERE parent_conversation_id = ?
             ORDER BY last_modified_time DESC`
          )
          .all(cleanId) as Array<{
          conversation_id: string;
          agent_name?: string;
          status?: string;
          last_modified_time?: string;
        }>;
        for (const r of rows) {
          if (!r.conversation_id) continue;
          if (r.status) seenSqliteStatus.set(r.conversation_id, r.status);
          const existing = subagentMeta.get(r.conversation_id);
          if (existing) {
            if (!existing.item.updatedAt && r.last_modified_time) {
              existing.item.updatedAt = r.last_modified_time;
            }
          } else {
            const st = r.status || "IDLE";
            const tx = txSubMeta.get(r.conversation_id);
            subagentMeta.set(r.conversation_id, {
              rawState: st,
              jsonMtimeMs: 0,
              item: {
                conversationId: r.conversation_id,
                typeName: r.agent_name?.trim() || tx?.typeName || "subagent",
                role: r.agent_name?.trim() || tx?.role || r.conversation_id.slice(0, 8),
                state: st,
                updatedAt: r.last_modified_time || this.readLogMtimeIso(r.conversation_id),
                startedAt:
                  tx && tx.dispatchedAtMs > 0
                    ? new Date(tx.dispatchedAtMs).toISOString()
                    : undefined,
                latestActivity: this.readSubagentLatestActivity(r.conversation_id)
              }
            });
          }
        }
      } catch {
        // ignore sqlite errors
      } finally {
        try {
          sqlDb.close();
        } catch {
          // ignore
        }
      }
    }

    const subagents: ConversationSubagentItem[] = [];
    for (const [sid, meta] of subagentMeta.entries()) {
      const sqlStatus = seenSqliteStatus.get(sid) ?? sqlSnapshot.childStatusById.get(sid);
      const upperRaw = meta.rawState.toUpperCase();
      const tx = txSubMeta.get(sid);
      const logMtimeMs = this.readLogMtimeMs(sid);
      let isRunning = false;
      let normalizedState = meta.rawState;
      if (tx?.killed || upperRaw.includes("KILLED")) {
        isRunning = false;
        normalizedState = "DONE";
      } else if (sqlStatus === "CASCADE_RUN_STATUS_RUNNING" || upperRaw.includes("RUNNING")) {
        isRunning = true;
        normalizedState = "RUNNING";
      } else if (logMtimeMs && nowMs - logMtimeMs <= 15_000) {
        isRunning = true;
        normalizedState = "RUNNING";
      } else if (
        tx?.awaitingReply &&
        !tx.killed &&
        (nowMs - tx.dispatchedAtMs <= 20_000 ||
          (parentRunningHint && (!logMtimeMs || nowMs - logMtimeMs <= 60_000)))
      ) {
        isRunning = true;
        normalizedState = "RUNNING";
      } else if (sqlStatus) {
        isRunning = false;
        normalizedState = "DONE";
      } else if (
        upperRaw === "SUBAGENT_STATE_ALIVE" &&
        !logMtimeMs &&
        parentRunningHint &&
        meta.jsonMtimeMs > 0 &&
        nowMs - meta.jsonMtimeMs <= 15_000
      ) {
        isRunning = true;
        normalizedState = "RUNNING";
      } else if (upperRaw === "SUBAGENT_STATE_ALIVE") {
        isRunning = false;
        normalizedState = "DONE";
      }
      subagents.push({
        ...meta.item,
        running: isRunning,
        state: normalizedState
      });
    }

    subagents.sort((a, b) => {
      const runDiff = Number(Boolean(b.running)) - Number(Boolean(a.running));
      if (runDiff !== 0) return runDiff;
      if (a.spawnStepIndex !== undefined && b.spawnStepIndex !== undefined) {
        return b.spawnStepIndex - a.spawnStepIndex;
      }
      return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
    });

    // 2) Side Questions from annotations/<convId>.pbtxt
    const annMeta = this.readAnnotationMeta(cleanId);
    const sideQuestions: ConversationSideQuestionItem[] = (annMeta.sideQuestions ?? []).map(
      (sq) => {
        const sqAnn = this.readAnnotationMeta(sq.conversationId);
        const title =
          sq.title ||
          sqAnn.title ||
          this.readFirstUserPreview(sq.conversationId) ||
          sq.conversationId.slice(0, 8);
        return {
          conversationId: sq.conversationId,
          title,
          updatedAt: this.readLogMtimeIso(sq.conversationId)
        };
      }
    );
    sideQuestions.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));

    // 3) Background Tasks (.system_generated/tasks/*.log)
    const tasksDir = path.join(convRoot, ".system_generated", "tasks");
    const taskStats: Array<{
      taskId: string;
      fileName: string;
      filePath: string;
      size: number;
      mtimeMs: number;
      updatedAt: string;
    }> = [];
    if (fs.existsSync(tasksDir)) {
      try {
        for (const ent of fs.readdirSync(tasksDir, { withFileTypes: true })) {
          if (!ent.isFile()) continue;
          const filePath = path.join(tasksDir, ent.name);
          try {
            const st = fs.statSync(filePath);
            taskStats.push({
              taskId: ent.name.replace(/\.log$/i, ""),
              fileName: ent.name,
              filePath,
              size: st.size,
              mtimeMs: st.mtimeMs,
              updatedAt: st.mtime.toISOString()
            });
          } catch {
            // skip unreadable task file
          }
        }
      } catch {
        // ignore
      }
    }
    const taskTranscriptMeta =
      taskStats.length > 0 ? this.readTaskTranscriptMeta(cleanId) : new Map();
    const enrichedTasks = taskStats.map((t) => {
      const tMeta = taskTranscriptMeta.get(t.taskId);
      const stateInfo = this.resolveTaskRuntimeState(
        t.mtimeMs,
        tMeta,
        parentRunningHint,
        nowMs
      );
      return {
        ...t,
        title: tMeta?.title,
        running: stateInfo.running,
        status: stateInfo.status
      };
    });
    enrichedTasks.sort((a, b) => {
      const runDiff = Number(b.running) - Number(a.running);
      if (runDiff !== 0) return runDiff;
      return b.mtimeMs - a.mtimeMs;
    });
    const backgroundTasks: ConversationTaskItem[] = enrichedTasks.slice(0, 100).map((t) => ({
      taskId: t.taskId,
      fileName: t.fileName,
      filePath: t.filePath,
      size: t.size,
      updatedAt: t.updatedAt,
      title: t.title,
      running: t.running,
      status: t.status,
      preview: this.readFileTailPreview(t.filePath)
    }));

    // 4) Goals (/goal commands inside transcript.jsonl)
    const goals: ConversationGoalItem[] = [];
    const tPath = this.getTranscriptPath(cleanId);
    if (fs.existsSync(tPath)) {
      try {
        const raw = fs.readFileSync(tPath, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim() || !line.includes("USER_INPUT") || !line.includes("/goal")) {
            continue;
          }
          try {
            const obj = JSON.parse(line) as {
              step_index?: number;
              type?: string;
              created_at?: string;
              content?: unknown;
            };
            if (obj.type !== "USER_INPUT") continue;
            const cleaned = cleanUserInput(extractTextContent(obj.content));
            if (!/(?:^|\s)\/goal(?:\s|$)/.test(cleaned)) continue;
            const goalText = cleaned.replace(/(?:^|\s)\/goal(?:\s|$)/g, " ").trim();
            if (!goalText) continue;
            goals.push({
              stepIndex: typeof obj.step_index === "number" ? obj.step_index : goals.length,
              text: goalText,
              createdAt: typeof obj.created_at === "string" ? obj.created_at : undefined
            });
          } catch {
            // skip malformed JSONL line
          }
        }
      } catch {
        // ignore
      }
    }
    goals.reverse();

    return {
      sessionId: cleanId,
      subagents,
      sideQuestions,
      backgroundTasks,
      goals
    };
  }
}
