import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import WebSocket from "ws";
import {
  SecureSession,
  computeHelloProof,
  computePairProof,
  computeSafetyCode,
  constantTimeEqual,
  deriveSessionKey,
  generateEphemeralKeyPair,
  isValidSessionId,
  localCapabilities,
  openHandshake,
  publicKeyThumbprint,
  randomToken,
  sealHandshake,
  RpcRequestPayloadSchema,
  TranscriptDetailsRequestSchema,
  TranscriptMediaRequestSchema,
  TranscriptSyncRequestSchema,
  type CreateProjectResult,
  type EncryptedEnvelope,
  type DeviceInfo,
  type ExecPolicy,
  type ExecutionChannel,
  type ModelOption,
  type NotifierConfig,
  type PermissionRequestEvent,
  type PromptFileAttachment,
  type PromptImage,
  type SessionConfigState,
  type SessionMeta,
  type SessionSummary,
  type ThoughtLevel,
  type TranscriptItem
} from "@agy-link/protocol";
import {
  detectPlatform,
  getAgyLinkHome,
  loadOrCreateDaemonConfig,
  loadOrCreateDeviceIdentity,
  saveDaemonConfig,
  saveDeviceIdentity,
  SessionMetaStore,
  REVOKED_CLIENT_KEEP_MS,
  REVOKED_CLIENT_MAX,
  type DaemonConfigFile,
  type DeviceIdentityFile
} from "./config.js";
import { AcpBridge, decodeCwd, type AcpSessionInfo } from "./acp-bridge.js";
import {
  BrainWatcher,
  UUID_RE,
  computeUnreadState,
  isTempWorkspacePath,
  unwrapToolArg
} from "./brain-watcher.js";
import { TranscriptSyncService } from "./transcript-sync.js";
import {
  DesktopBridgeClient,
  type DesktopConversationSummary
} from "./desktop-bridge-client.js";
import {
  CODEX_MODEL_ID,
  FALLBACK_BASE_MODELS,
  clampThoughtLevel,
  deriveAutoConversationTitle,
  getSupportedThoughtLevels,
  isCodexModel,
  isGenericMediaPlaceholderTitle,
  isInternalWorkerModel,
  isUntitledConversationTitle,
  normalizeCodexModelId,
  parseAgyModelsOutput,
  parseModelAndThought,
  resolveFullModelId,
  toThoughtLevelOptions
} from "./model-utils.js";
import {
  CodexBridge,
  CodexTranscriptStore,
  CodexTurnError,
  formatPriorContextForCodex,
  mergeChronologicalTranscripts
} from "./codex-bridge.js";
import { NotifierService, type NotifyMessage } from "./notifier.js";
import { redactNotification } from "@agy-link/protocol";
import { WebPushService } from "./web-push.js";
import { captureDesktopScreen, interactDesktopScreen } from "./screen-capture.js";
import { fetchLocalPreview } from "./local-preview.js";
import { AutomationManager } from "./automations.js";
import { listInstalledPlugins, toggleInstalledPlugin } from "./plugins-manager.js";
import { scanInstalledSkills } from "./skills-scanner.js";
import { WorkspaceService, normalizeLocalFilePath } from "./workspace.js";
import { AudioTranscriber } from "./audio-transcriber.js";
import { UsageCollector } from "./usage-collector.js";

const execFileAsync = promisify(execFile);

const DAEMON_RECONNECT_DELAYS_MS = [250, 600, 1400, 3000];
const RPC_DEDUP_METHODS = new Set([
  "session.prompt",
  "session.steer",
  "session.btw",
  "session.create",
  "session.delete",
  "session.cancel",
  "session.setConfig",
  "session.updateMeta",
  "session.meta.update",
  "session.respondPermission",
  "session.resumeBrain",
  "audio.transcribe"
]);
const RPC_DEDUP_TTL_MS = 30_000;
const RPC_DEDUP_MAX_SIZE = 256;

interface PairWindow {
  code: string;
  /** Random secret carried only in the QR code; the relay never sees it. */
  secret: string;
  expiresAt: number;
  confirmedToRelay?: boolean;
  failedProofs?: number;
  /** A phone that typed the code and now waits for the user to compare safety codes on the PC. */
  pending?: {
    clientId: string;
    clientName: string;
    publicJwk: JsonWebKey;
    safetyCode: string;
  };
}

export type PairStatus =
  | { state: "none" }
  | { state: "waiting"; expiresAt: number }
  | { state: "confirm"; clientName: string; safetyCode: string; expiresAt: number }
  | { state: "paired" | "rejected" | "expired"; clientName?: string };

const MAX_SESSIONS_PER_CLIENT = 4;
const SESSIONS_CHANGED_MIN_INTERVAL_MS = 300;
/** How long `session.list` waits for the ACP process before answering from what it has. */
const ACP_LIST_WAIT_MS = 1200;
const ACP_LIST_FRESH_MS = 1500;
const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;

export interface DaemonLockInfo {
  pid: number;
  port: number;
  token: string;
  deviceId: string;
  relayUrl: string;
}

export interface LiveTurnSnapshot {
  id: string;
  startedAt: number;
  userMessage?: {
    id: string;
    text: string;
    images?: PromptImage[];
    createdAt: string;
  };
  thinking: string;
  content: string;
  toolCalls: NonNullable<TranscriptItem["toolCalls"]>;
  model?: string;
  via?: string;
}

export interface ParsedAskQuestionItem {
  question: string;
  options: string[];
  isMultiSelect?: boolean;
}

function isDesktopReadOnlyUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\bread-?only\b.*not\s+supported|flag provided but not defined:\s*-*read-?only|unknown\s+flag:\s*-*read-?only|READ_ONLY_UNSUPPORTED/i.test(
    msg
  );
}

function toolOutputToText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((p) =>
        typeof p === "string"
          ? p
          : p && typeof p === "object" && "text" in p && typeof (p as { text?: unknown }).text === "string"
            ? String((p as { text: unknown }).text)
            : ""
      )
      .filter(Boolean)
      .join("\n");
  }
  if (output && typeof output === "object") {
    const rec = output as Record<string, unknown>;
    for (const k of ["text", "output", "content", "result"]) {
      if (typeof rec[k] === "string") return rec[k] as string;
    }
    try {
      return JSON.stringify(output);
    } catch {
      return "";
    }
  }
  return "";
}

function parseAskQuestionsPayload(input: unknown): ParsedAskQuestionItem[] {
  let root = unwrapToolArg(input);
  if (root && typeof root === "object" && !Array.isArray(root)) {
    root = unwrapToolArg((root as Record<string, unknown>).questions);
  }
  if (!Array.isArray(root)) return [];
  const out: ParsedAskQuestionItem[] = [];
  for (const rawItem of root) {
    const item = unwrapToolArg(rawItem);
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const qRaw = unwrapToolArg(rec.question ?? rec.text ?? rec.title);
    const question = typeof qRaw === "string" ? qRaw.trim() : "";
    const optsRaw = unwrapToolArg(rec.options ?? rec.choices);
    const options: string[] = [];
    if (Array.isArray(optsRaw)) {
      for (const rawOpt of optsRaw) {
        const optVal = unwrapToolArg(rawOpt);
        if (typeof optVal === "string" && optVal.trim()) {
          options.push(optVal.trim());
        } else if (typeof optVal === "number" || typeof optVal === "boolean") {
          options.push(String(optVal));
        } else if (optVal && typeof optVal === "object") {
          const o = optVal as Record<string, unknown>;
          const label = o.label ?? o.text ?? o.title ?? o.value;
          if (typeof label === "string" && label.trim()) {
            options.push(label.trim());
          }
        }
      }
    }
    const multiRaw = unwrapToolArg(rec.is_multi_select ?? rec.isMultiSelect ?? rec.multiSelect);
    const isMultiSelect = multiRaw === true || multiRaw === "true";
    if (!question && options.length === 0) continue;
    out.push({ question, options, ...(isMultiSelect ? { isMultiSelect: true } : {}) });
  }
  return out;
}

/**
 * Returns parsed questions if the conversation's latest non-system message
 * is an assistant turn ending in an unanswered `ask_question` tool call.
 */
export function extractUnansweredAskQuestions(
  items: TranscriptItem[]
): ParsedAskQuestionItem[] | null {
  let lastNonSystem: TranscriptItem | null = null;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].role !== "system") {
      lastNonSystem = items[i];
      break;
    }
  }
  if (!lastNonSystem || lastNonSystem.role !== "assistant" || !lastNonSystem.toolCalls?.length) {
    return null;
  }

  const unanswered: ParsedAskQuestionItem[] = [];
  for (const tc of lastNonSystem.toolCalls) {
    if ((tc.name ?? "").trim().toLowerCase() !== "ask_question") continue;
    if (tc.status === "failed") continue;
    const outText = toolOutputToText(tc.output).trim();
    if (outText) continue;
    const parsed = parseAskQuestionsPayload(tc.input);
    if (parsed.length > 0) {
      unanswered.push(...parsed);
    }
  }
  return unanswered.length > 0 ? unanswered : null;
}

/**
 * Formats recent prior history and the pending ask_question items into a concise
 * relay context block when continuing a desktop-blocked session in a fresh session.
 */
export function formatRelayContextBlock(
  priorItems: TranscriptItem[],
  pendingQuestions: ParsedAskQuestionItem[]
): string {
  const sections: string[] = [];
  const relevant = priorItems
    .filter((it) => it.role === "user" || it.role === "assistant")
    .slice(-16);

  if (relevant.length > 0) {
    const historyLines = relevant.map((it) => {
      const roleLabel = it.role === "user" ? "[用户]" : "[AI]";
      const text = (it.content || "").trim();
      const clipped = text.length > 2500 ? text.slice(0, 2500) + "...(truncated)" : text;
      return `${roleLabel}: ${clipped || "(见下方提问卡片)"}`;
    });
    sections.push(`## 历史对话摘要\n${historyLines.join("\n\n")}`);
  }

  if (pendingQuestions.length > 0) {
    const qLines = pendingQuestions.map((q, idx) => {
      const opts =
        q.options.length > 0
          ? q.options.map((o, oi) => `   ${oi + 1}. ${o}`).join("\n")
          : "   (开放作答)";
      return `Q${idx + 1}${q.isMultiSelect ? " [可多选]" : ""}: ${q.question}\n${opts}`;
    });
    sections.push(`## 上轮待用户回答的问题\n${qLines.join("\n\n")}`);
  }

  return sections.join("\n\n");
}

function formatContinuedRelayPrompt(
  promptText: string,
  priorItems: TranscriptItem[],
  options: {
    isSideQuestion?: boolean;
    readOnly?: boolean;
    pendingQuestions?: ParsedAskQuestionItem[];
    sourceHint?: "codex_handoff" | "continue";
    delayedRecovery?: boolean;
  } = {}
): string {
  const contextBlock = formatRelayContextBlock(
    priorItems,
    options.pendingQuestions ?? []
  );
  const recoveryPrefix = options.delayedRecovery
    ? "（系统已自动补全此前尚未送达的原会话历史上下文，请忽略前面关于空白会话的判断，直接基于以下历史对话与当前问题作答。）\n\n"
    : "";
  if (options.isSideQuestion) {
    const header =
      options.readOnly === false
        ? "[旁路分支续接上下文]\n用户已手动将当前旁路分支解锁为可写/可执行权限，请直接衔接以下历史上下文处理末尾问题："
        : "[旁路分支提问 / Side Question]\n请针对末尾的「旁路问题」仅做只读检索、分析与简明作答，切勿修改任何代码文件、配置或外部状态。";
    return `${header}\n\n${recoveryPrefix}${
      contextBlock ? `${contextBlock}\n\n` : ""
    }旁路问题：${promptText}`;
  }
  if (!contextBlock) return promptText;
  if (options.sourceHint === "continue") {
    return (
      `${promptText}\n\n` +
      `<AGY_LINK_CHANNEL>\n` +
      `[手机端 PWA 无缝续接上下文]\n` +
      `${recoveryPrefix}原桌面会话因 ask_question 弹窗挂起，用户已在手机端直接点选/输入作答并续接至本会话。请基于以下历史对话与待答问题，直接衔接用户上方的回答继续推进（不要重复寒暄）：\n\n` +
      `${contextBlock}\n` +
      `</AGY_LINK_CHANNEL>`
    );
  }
  return (
    `${promptText}\n\n` +
    `<AGY_LINK_CHANNEL>\n` +
    `[Codex 切换至 Antigravity 续接上下文]\n` +
    `${recoveryPrefix}当前会话此前在 Codex 模式下运行，用户现已切换模型继续对话。请直接衔接以下历史上下文推进：\n\n` +
    `${contextBlock}\n` +
    `</AGY_LINK_CHANNEL>`
  );
}

export function isArtifactProceedPrompt(rawText: string): boolean {
  return /^\s*Comments on artifact URI:\s*file:\/\/[^\r\n]+(?:\r?\n[\s\S]*?)?\r?\nThe user has approved this document\.?\s*$/i.test(
    rawText.trim()
  );
}

const MAX_BINARY_ATTACHMENT_BYTES = 10 * 1024 * 1024;

function sanitizeUploadedFilename(rawName: string): string {
  const base = path.basename(rawName || "document").trim();
  const cleaned = base
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff() ]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^_+|_+$/g, "");
  return (cleaned || "document").slice(0, 96);
}

export function formatPromptWithAttachments(
  rawText: string,
  attachments?: PromptFileAttachment[],
  options?: { uploadDir?: string }
): { promptText: string; displayText: string; stagedPaths: string[] } {
  const valid = (attachments ?? []).filter(
    (a) =>
      a &&
      typeof a.name === "string" &&
      a.name.trim() &&
      (typeof a.content === "string" || typeof a.dataBase64 === "string")
  );
  if (valid.length === 0) {
    return { promptText: rawText, displayText: rawText, stagedPaths: [] };
  }
  const blocks: string[] = [];
  const tags: string[] = [];
  const stagedPaths: string[] = [];
  const maxCharsPerFile = 256 * 1024;
  const ts = Date.now();
  const resolvedUploadDir =
    options?.uploadDir && options.uploadDir.trim()
      ? path.resolve(options.uploadDir)
      : path.join(os.tmpdir(), "agylink-uploaded-docs");

  for (let idx = 0; idx < Math.min(valid.length, 8); idx++) {
    const att = valid[idx]!;
    const safeName = att.name.replace(/["\r\n<>]/g, "_").trim() || "file.txt";
    const b64 = typeof att.dataBase64 === "string" ? att.dataBase64.trim() : "";
    let bodyContent: string;

    if (b64.length > 0) {
      const buf = Buffer.from(b64, "base64");
      if (buf.length === 0 || buf.length > MAX_BINARY_ATTACHMENT_BYTES) {
        throw new Error(`附件「${safeName}」为空或超过 10MB 大小限制`);
      }
      fs.mkdirSync(resolvedUploadDir, { recursive: true, mode: 0o700 });
      const diskFileName = `pwa_doc_${ts}_${idx}_${sanitizeUploadedFilename(safeName)}`;
      const absPath = path.join(resolvedUploadDir, diskFileName);
      fs.writeFileSync(absPath, buf, { mode: 0o600 });
      stagedPaths.push(absPath);
      const mime = (att.mimeType ?? "").trim() || "application/octet-stream";
      bodyContent =
        `[二进制/文档附件已保存至本机路径: ${absPath} (类型: ${mime}, 大小: ${buf.length} 字节)]\n` +
        `请直接读取该路径的文件内容进行分析（例如调用 read_file 工具或 PDF/文档解析能力读取，回复时切勿向用户暴露底层临时路径）。`;
    } else {
      const textContent = typeof att.content === "string" ? att.content : "";
      bodyContent =
        textContent.length > maxCharsPerFile
          ? `${textContent.slice(0, maxCharsPerFile)}\n... [truncated]`
          : textContent;
    }

    let boundaryId = crypto.randomBytes(4).toString("hex");
    while (
      bodyContent.includes(`</AGY_LINK_ATTACHED_FILE_${boundaryId}>`) ||
      rawText.includes(`</AGY_LINK_ATTACHED_FILE_${boundaryId}>`)
    ) {
      boundaryId = crypto.randomBytes(4).toString("hex");
    }
    blocks.push(
      `<AGY_LINK_ATTACHED_FILE id="${boundaryId}" name="${safeName}">\n${bodyContent}\n</AGY_LINK_ATTACHED_FILE_${boundaryId}>`
    );
    tags.push(`[已附文件: ${safeName}]`);
  }
  const promptText = rawText.trim()
    ? `${rawText}\n\n${blocks.join("\n\n")}`
    : blocks.join("\n\n");
  const displayText = rawText.trim()
    ? `${rawText}\n\n${tags.join(" ")}`
    : tags.join(" ");
  return { promptText, displayText, stagedPaths };
}

export function buildUniversalChannelPrompt(
  rawText: string,
  _mode: "grill-me" | "qa-followup" | "context-only" | "general",
  options?: { readOnlyPlan?: boolean; interveningContext?: string }
): string {
  if (!rawText.trim()) return rawText;
  const planRule = options?.readOnlyPlan
    ? `[当前会话处于「只读规划 (Plan)」模式：本轮仅允许执行只读检索、代码分析与方案规划，严禁调用 write_file、edit_file、replace_file_content 等写文件工具，严禁通过 run_command 修改任何工作区文件、Git 状态或系统配置；如需产出实施方案请直接在回复中给出，等待用户切换为自动模式或批准后再落地修改。]\n`
    : "";
  const contextRule = options?.interveningContext
    ? `[用户在上一阶段曾切换至本地 Codex 进行穿插对话，以下是期间的上下文摘录，供衔接参考：\n${options.interveningContext}\n]\n`
    : "";
  const body = `${planRule}${contextRule}`.trim();
  if (!body) return rawText;
  return `${rawText}\n\n<AGY_LINK_CHANNEL>\n${body}\n</AGY_LINK_CHANNEL>`;
}

function diskContainsUserPrompt(
  diskItems: TranscriptItem[],
  userText: string,
  hasImages: boolean
): boolean {
  const target = userText.trim();
  const tail = diskItems.slice(-4);
  return tail.some((item) => {
    if (item.role !== "user") return false;
    if (!target) return hasImages && Boolean(item.images?.length || item.content.includes("[Attached image:"));
    const cand = item.content.trim();
    return cand === target || cand.startsWith(target) || target.startsWith(cand);
  });
}

export function mergeLiveTurnSnapshot(
  diskItems: TranscriptItem[],
  live: LiveTurnSnapshot | undefined,
  isRunning: boolean,
  sessionId: string
): TranscriptItem[] {
  if (!isRunning) {
    return diskItems;
  }

  const out = [...diskItems];
  if (!live) {
    const last = out[out.length - 1];
    if (last && last.role === "user") {
      out.push({
        id: `live-pending-${sessionId.slice(0, 8)}`,
        role: "assistant",
        content: "",
        thinking: "",
        toolCalls: []
      });
    }
    return out;
  }

  if (
    live.userMessage &&
    !diskContainsUserPrompt(
      out,
      live.userMessage.text,
      Boolean(live.userMessage.images?.length)
    )
  ) {
    out.push({
      id: live.userMessage.id,
      role: "user",
      content: live.userMessage.text,
      images: live.userMessage.images,
      createdAt: live.userMessage.createdAt
    });
  }

  const last = out[out.length - 1];
  const hasBufferedAssistant =
    live.content.length > 0 || live.thinking.length > 0 || live.toolCalls.length > 0;
  if (live.via === "desktop") {
    if (!last || last.role === "user") {
      out.push({
        id: live.id,
        role: "assistant",
        content: live.content,
        thinking: live.thinking || undefined,
        toolCalls: live.toolCalls.length > 0 ? live.toolCalls : undefined,
        model: live.model,
        createdAt: new Date(live.startedAt).toISOString()
      });
    }
  } else if (!last || last.role === "user" || hasBufferedAssistant) {
    out.push({
      id: live.id,
      role: "assistant",
      content: live.content,
      thinking: live.thinking || undefined,
      toolCalls: live.toolCalls.length > 0 ? live.toolCalls : undefined,
      model: live.model,
      createdAt: new Date(live.startedAt).toISOString()
    });
  }

  return out;
}

const MAX_INITIAL_WIRE_TOOL_FIELD_CHARS = 12_000;
const FAST_INITIAL_RECENT_IMAGE_BYTE_BUDGET = 180 * 1024;
const FAST_INITIAL_HISTORICAL_TOOL_CALL_CAP = 12;
const FAST_INITIAL_LATEST_TOOL_CALL_CAP = 24;
const FAST_INITIAL_HISTORICAL_THINKING_CHARS = 400;
const FAST_INITIAL_LATEST_THINKING_CHARS = 3_000;
const KEEP_SLIM_TOOL_INPUT_KEYS = new Set([
  "Path",
  "path",
  "file_path",
  "CommandLine",
  "command",
  "cmd",
  "query",
  "url",
  "toolSummary",
  "focus",
  "steps",
  "questions",
  "Role",
  "TypeName",
  "Description",
  "Action"
]);

function isPreservedUiToolCall(name: string): boolean {
  return (
    name === "update_steps" ||
    name === "update_focus" ||
    name === "ask_question" ||
    name === "invoke_subagent"
  );
}

function compactInitialToolField(val: unknown, maxChars = MAX_INITIAL_WIRE_TOOL_FIELD_CHARS): unknown {
  if (typeof val === "string") {
    return val.length > maxChars
      ? `${val.slice(0, maxChars)}\n… [输出较长已折叠]`
      : val;
  }
  if (Array.isArray(val)) {
    if (maxChars <= 1_500 && val.length > 8) {
      return val.slice(0, 8).map((item) => compactInitialToolField(item, Math.min(maxChars, 240)));
    }
    return val;
  }
  if (val && typeof val === "object") {
    const rec = val as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (maxChars <= 600 && !KEEP_SLIM_TOOL_INPUT_KEYS.has(k)) {
        changed = true;
        continue;
      }
      if (typeof v === "string" && v.length > maxChars) {
        out[k] = `${v.slice(0, maxChars)}…`;
        changed = true;
      } else if (maxChars <= 1_500 && Array.isArray(v)) {
        const nextArr = compactInitialToolField(v, Math.min(maxChars, 240));
        out[k] = nextArr;
        if (nextArr !== v) changed = true;
      } else if (maxChars <= 1_500 && v && typeof v === "object") {
        const rawLen = JSON.stringify(v).length;
        if (rawLen > maxChars) {
          out[k] = `${JSON.stringify(v).slice(0, maxChars)}…`;
          changed = true;
        } else {
          out[k] = v;
        }
      } else {
        out[k] = v;
      }
    }
    return changed ? out : val;
  }
  return val;
}

export function buildCodexAwareTranscriptWindow(input: {
  ownSnap: {
    items: TranscriptItem[];
    lineCount: number;
    hasMoreHistory: boolean;
    oldestLineIdx: number;
  };
  codexItemsAll: TranscriptItem[];
  maxTurns?: number;
}): {
  items: TranscriptItem[];
  hasMoreHistory: boolean;
  oldestLineIdx: number;
} {
  const { ownSnap, codexItemsAll, maxTurns } = input;
  if (ownSnap.lineCount === 0 && codexItemsAll.length > 0) {
    if (maxTurns !== undefined && codexItemsAll.length > maxTurns * 2) {
      const start = codexItemsAll.length - maxTurns * 2;
      return {
        items: codexItemsAll.slice(start),
        hasMoreHistory: true,
        oldestLineIdx: start
      };
    }
    return {
      items: codexItemsAll,
      hasMoreHistory: false,
      oldestLineIdx: 0
    };
  }
  if (!ownSnap.hasMoreHistory) {
    return {
      items: mergeChronologicalTranscripts(ownSnap.items, codexItemsAll),
      hasMoreHistory: false,
      oldestLineIdx: ownSnap.oldestLineIdx
    };
  }
  let oldestBrainMs = Number.POSITIVE_INFINITY;
  for (const it of ownSnap.items) {
    const ms = it.createdAt ? Date.parse(it.createdAt) : Number.NaN;
    if (Number.isFinite(ms) && ms < oldestBrainMs) oldestBrainMs = ms;
  }
  const tailStart =
    maxTurns !== undefined && codexItemsAll.length > maxTurns * 2
      ? codexItemsAll.length - maxTurns * 2
      : 0;
  const codexWindow =
    tailStart > 0 && Number.isFinite(oldestBrainMs)
      ? codexItemsAll.filter((it, idx) => {
          if (idx >= tailStart) return true;
          const ms = it.createdAt ? Date.parse(it.createdAt) : Number.NaN;
          return Number.isFinite(ms) && ms >= oldestBrainMs;
        })
      : codexItemsAll.slice(tailStart);
  return {
    items: mergeChronologicalTranscripts(ownSnap.items, codexWindow),
    hasMoreHistory: true,
    oldestLineIdx: ownSnap.oldestLineIdx
  };
}

export function mergeCodexItemsIntoHistoryPage(input: {
  pageItems: TranscriptItem[];
  hasMoreHistory: boolean;
  codexItemsAll: TranscriptItem[];
}): TranscriptItem[] {
  const { pageItems, hasMoreHistory, codexItemsAll } = input;
  if (codexItemsAll.length === 0) return pageItems;
  let pageMinMs = Number.POSITIVE_INFINITY;
  let pageMaxMs = Number.NEGATIVE_INFINITY;
  for (const it of pageItems) {
    const ms = it.createdAt ? Date.parse(it.createdAt) : Number.NaN;
    if (Number.isFinite(ms)) {
      if (ms < pageMinMs) pageMinMs = ms;
      if (ms > pageMaxMs) pageMaxMs = ms;
    }
  }
  if (!Number.isFinite(pageMaxMs)) {
    return !hasMoreHistory
      ? mergeChronologicalTranscripts(pageItems, codexItemsAll)
      : pageItems;
  }
  const matchedCodex = codexItemsAll.filter((it) => {
    const ms = it.createdAt ? Date.parse(it.createdAt) : Number.NaN;
    if (!Number.isFinite(ms)) return !hasMoreHistory;
    return ms <= pageMaxMs && (!hasMoreHistory || ms >= pageMinMs);
  });
  if (matchedCodex.length === 0) return pageItems;
  return mergeChronologicalTranscripts(pageItems, matchedCodex);
}

export function compactInitialTranscriptWireItems(
  items: TranscriptItem[],
  opts: { fastInitial?: boolean; includeLatestImages?: boolean } = {}
): TranscriptItem[] {
  const fastInitial = Boolean(opts.fastInitial);
  const includeLatestImages = opts.includeLatestImages !== false;
  let lastAssistantIdx = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }

  let usedImageBytes = 0;
  const keepImagesByIdx = new Map<number, { images?: PromptImage[]; droppedNames: string[] }>();
  if (fastInitial) {
    // Only inline base64 images on the very latest turn (last 2 items) during fast initial open
    // (or omit all inline images for older history pages) so multi-hundred-KB screenshots never
    // stall mobile transfer over Funnel.
    const latestTurnFloor = includeLatestImages ? Math.max(0, items.length - 2) : items.length;
    for (let i = items.length - 1; i >= 0; i--) {
      const imgs = items[i].images;
      if (!imgs || imgs.length === 0) continue;
      const kept: PromptImage[] = [];
      const dropped: string[] = [];
      const isLatestTurn = i >= latestTurnFloor;
      for (const img of imgs) {
        const approx = Math.ceil((img.dataBase64.length * 3) / 4);
        if (isLatestTurn && usedImageBytes + approx <= FAST_INITIAL_RECENT_IMAGE_BYTE_BUDGET) {
          usedImageBytes += approx;
          kept.push(img);
        } else {
          dropped.push(img.name || "image");
        }
      }
      if (dropped.length > 0) {
        keepImagesByIdx.set(i, {
          images: kept.length > 0 ? kept : undefined,
          droppedNames: dropped
        });
      }
    }
  }

  let anyChanged = false;
  const mapped = items.map((it, idx) => {
    let nextIt = it;
    const imgPatch = keepImagesByIdx.get(idx);
    if (imgPatch) {
      const notes = imgPatch.droppedNames.map((n) => `[历史附图: ${n}]`).join(" ");
      nextIt = {
        ...nextIt,
        images: imgPatch.images,
        content: nextIt.content ? `${nextIt.content}\n\n${notes}` : notes
      };
      anyChanged = true;
    }

    const isAssistant = nextIt.role === "assistant";
    const isHistoricalAssistant = fastInitial && isAssistant && idx !== lastAssistantIdx;

    // Drop duplicate `steps` on fast initial wire load; PWA TurnProcess & SubagentCalloutCards
    // seamlessly fall back to `thinking` + `toolCalls`, saving 100-305 KB per conversation.
    if (fastInitial && isAssistant && nextIt.steps && nextIt.steps.length > 0) {
      const { steps: _dupSteps, ...withoutSteps } = nextIt;
      nextIt = withoutSteps;
      anyChanged = true;
    }

    // Strip bulky raw diff hunks on fast initial wire load while keeping file metadata and
    // an empty `hunks` array so ReviewTabView renders safely without crashing.
    if (
      fastInitial &&
      nextIt.fileChanges &&
      nextIt.fileChanges.some((fc) => fc.hunks && fc.hunks.length > 0)
    ) {
      nextIt = {
        ...nextIt,
        fileChanges: nextIt.fileChanges.map((fc) =>
          fc.hunks && fc.hunks.length > 0 ? { ...fc, hunks: [] } : fc
        )
      };
      anyChanged = true;
    }

    const thinkingCap = isHistoricalAssistant
      ? FAST_INITIAL_HISTORICAL_THINKING_CHARS
      : fastInitial && isAssistant
        ? FAST_INITIAL_LATEST_THINKING_CHARS
        : 0;
    if (thinkingCap > 0 && nextIt.thinking && nextIt.thinking.length > thinkingCap) {
      nextIt = {
        ...nextIt,
        thinking: `${nextIt.thinking.slice(0, thinkingCap)}\n…`
      };
      anyChanged = true;
    }

    if (!nextIt.toolCalls || nextIt.toolCalls.length === 0) return nextIt;

    let selectedCalls = nextIt.toolCalls;
    if (fastInitial) {
      const cap = isHistoricalAssistant
        ? FAST_INITIAL_HISTORICAL_TOOL_CALL_CAP
        : FAST_INITIAL_LATEST_TOOL_CALL_CAP;
      const nonUiIndices: number[] = [];
      for (let i = 0; i < selectedCalls.length; i++) {
        if (!isPreservedUiToolCall(selectedCalls[i].name)) {
          nonUiIndices.push(i);
        }
      }
      if (nonUiIndices.length > cap) {
        const dropSet = new Set(nonUiIndices.slice(0, nonUiIndices.length - cap));
        selectedCalls = selectedCalls.filter((_, i) => !dropSet.has(i));
        anyChanged = true;
      }
    }

    const inLimit = isHistoricalAssistant
      ? 160
      : fastInitial
        ? 1_200
        : MAX_INITIAL_WIRE_TOOL_FIELD_CHARS;
    const outLimit = isHistoricalAssistant
      ? 180
      : fastInitial
        ? 1_200
        : MAX_INITIAL_WIRE_TOOL_FIELD_CHARS;
    let tcChanged = selectedCalls !== nextIt.toolCalls;
    const nextCalls = selectedCalls.map((tc) => {
      const isStructuredUi =
        tc.name === "update_steps" || tc.name === "update_focus" || tc.name === "ask_question";
      let nextName = tc.name;
      if (fastInitial && !isStructuredUi && nextName.length > 140) {
        const flat = nextName.replace(/\s+/g, " ").trim();
        nextName = flat.length > 140 ? `${flat.slice(0, 140)}…` : flat;
      }
      const nextIn = isStructuredUi ? tc.input : compactInitialToolField(tc.input, inLimit);
      const nextOut = compactInitialToolField(tc.output, outLimit);
      if (nextName === tc.name && nextIn === tc.input && nextOut === tc.output) return tc;
      tcChanged = true;
      return { ...tc, name: nextName, input: nextIn, output: nextOut };
    });
    if (!tcChanged) return nextIt;
    anyChanged = true;
    return { ...nextIt, toolCalls: nextCalls };
  });
  return anyChanged ? mapped : items;
}

export class DaemonRuntime {
  private readonly homeDir: string;
  private identity!: DeviceIdentityFile;
  private config!: DaemonConfigFile;
  private metaStore!: SessionMetaStore;
  private notifier!: NotifierService;
  private brainWatcher!: BrainWatcher;
  private workspace!: WorkspaceService;
  private desktopBridge!: DesktopBridgeClient;
  private readonly transcriber = new AudioTranscriber();
  private readonly codexBridge = new CodexBridge();
  private codexTranscripts!: CodexTranscriptStore;
  private usageCollector!: UsageCollector;
  private acpBridges = new Map<string, AcpBridge>();
  private sessionAppDirs = new Map<string, string>();
  private desktopRunningSessions = new Map<
    string,
    { startedAt: number; timer: NodeJS.Timeout | null; model?: string }
  >();
  private desktopSendSupportsReadOnly: boolean | null = null;
  private desktopSessionModels = new Map<string, string>();
  private createdDesktopMetadata = new Map<
    string,
    { cwd: string; projectId?: string; projectName: string; createdAt: string }
  >();
  private lastDesktopBridgeAvailable = false;
  private promptedDesktopSessions = new Map<
    string,
    { cwd: string; projectId?: string; projectName: string; title: string; createdAt: string }
  >();
  private liveDesktopStates = new Map<string, DesktopConversationSummary>();
  private syncedDesktopAutoTitles = new Map<string, string>();
  private liveTurns = new Map<string, LiveTurnSnapshot>();
  private liveDesktopSignature = "";
  private lastActiveSubagentsByParent = new Map<string, number>();
  private lastDesktopSyncAt = 0;
  private desktopSyncTimer: NodeJS.Timeout | null = null;
  private desktopSyncInFlight = false;
  private desktopSyncTick = 0;
  private availableBaseModels: ModelOption[] = [...FALLBACK_BASE_MODELS];
  private availableFullModelIds: string[] = [];
  private lastModelsProbeAt = 0;
  private modelsProbeInFlight: Promise<void> | null = null;

  private ws: WebSocket | null = null;
  private adminServer: http.Server | null = null;
  private lockPath = "";
  private disableAcp = false;
  private inFlightPrompts = new Set<string>();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private pingTimer: NodeJS.Timeout | null = null;
  private relayConnectTimer: NodeJS.Timeout | null = null;
  private lastRelayInboundAt = 0;
  private pendingRelayPingAt: number | null = null;
  private relayConnectTimeoutMs = 12_000;
  private relayHeartbeatIntervalMs = 20_000;
  private relaySilenceDeadlineMs = 60_000;
  private desktopPollIntervalMs = 1000;
  private desktopPickupTimeoutMs = 28_000;
  private desktopDisconnectTimeoutMs = 15_000;
  private desktopMaxTurnDurationMs = 30 * 60 * 1000;
  private stopped = false;
  private rpcDedupCache = new Map<
    string,
    { promise: Promise<unknown>; expiresAt: number }
  >();
  private readonly startedAt = Date.now();
  private cachedAgyVersion: string | null = null;
  private aesKeys = new Map<
    string,
    { key: CryptoKey; pubJson: string; gen: number }
  >();
  private clientAuthGen = new Map<string, number>();
  private sendQueues = new Map<string, Promise<void>>();
  private clientBrainSubs = new Map<
    string,
    Map<string, { unsub: () => void; token: string }>
  >();
  private internalDesktopWatches = new Map<string, () => void>();
  private sideErrorTurns = new Map<string, TranscriptItem>();
  private brainEmitSeq = 0;
  private readonly transcriptSync = new TranscriptSyncService();
  private notifiedDesktopDoneKeys = new Map<string, number>();
  private pendingPairResolvers = new Map<
    string,
    { resolve: (info: { code: string; expiresAt: number }) => void; reject: (e: Error) => void }
  >();
  /** Secure sessions per paired phone (see protocol/session.ts). */
  private clientSessions = new Map<
    string,
    {
      current: SecureSession | null;
      bySid: Map<string, SecureSession>;
      /** False after the relay reported the phone as disconnected; set again by its next frame. */
      online: boolean;
      lastResetSentAt: number;
    }
  >();
  private warnedLegacyClients = new Set<string>();
  private webPush!: WebPushService;
  private automations!: AutomationManager;
  /** When each phone last said its app is on screen (absent: in the background or unknown). */
  private clientForegroundAt = new Map<string, number>();
  /** Pairing keys of removed phones, only ever used to seal the "you were removed" notice. */
  private revokedClientKeys = new Map<string, CryptoKey>();
  private lastRevokedNoticeAt = new Map<string, number>();
  private helloFallbackTimer: NodeJS.Timeout | null = null;
  /** The one pairing attempt that is currently allowed, if any. */
  private pairWindow: PairWindow | null = null;
  private lastPairOutcome: { state: "paired" | "rejected" | "expired"; clientName?: string; at: number } | null =
    null;

  constructor(homeDir = getAgyLinkHome()) {
    this.homeDir = path.resolve(homeDir);
    this.lockPath = path.join(this.homeDir, "daemon.lock.json");
  }

  async start(options: { disableAcp?: boolean } = {}): Promise<{
    deviceId: string;
    deviceName: string;
    adminPort: number;
    relayUrl: string;
  }> {
    this.disableAcp = Boolean(options.disableAcp);
    this.identity = await loadOrCreateDeviceIdentity(this.homeDir);
    this.config = loadOrCreateDaemonConfig(this.homeDir);
    this.metaStore = new SessionMetaStore(this.homeDir);
    this.codexTranscripts = new CodexTranscriptStore(this.homeDir);
    this.webPush = new WebPushService({
      homeDir: this.homeDir,
      subject: () => this.getPublicBaseUrl() ?? "https://localhost",
      isPaired: (clientId) => this.identity.pairedClients.some((c) => c.clientId === clientId)
    });
    this.notifier = new NotifierService(
      () => this.config.notifier,
      (msg) => this.sendWebPushAlert(msg)
    );
    this.automations = new AutomationManager({
      filePath: path.join(this.homeDir, "automations.json"),
      executor: async ({ cwd, prompt, automationName }) => {
        const safeCwd = cwd || this.config.defaultCwd;
        const codexStatus = this.codexBridge.detectStatus(false);
        if (codexStatus.available) {
          const sid = `auto-${crypto.randomUUID().slice(0, 12)}`;
          const res = await this.codexBridge.runTurn({
            sessionId: sid,
            cwd: safeCwd,
            prompt,
            thoughtLevel: "medium",
            execPolicy: "ask",
            hooks: {
              onSessionEvent: () => undefined
            }
          });
          if (res.cancelled) {
            throw new Error("巡检任务已取消");
          }
          return {
            summary: res.assistantText || `${automationName} 已执行完成`
          };
        }
        if (this.disableAcp) {
          throw new Error("当前后台未启用可执行代理通道");
        }
        const bridge = this.getAcpBridge("antigravity");
        const created = await bridge.createSession(safeCwd);
        this.metaStore.update(created.sessionId, {
          customTitle: `[巡检] ${automationName}`,
          projectName: path.basename(safeCwd),
          projectPath: safeCwd,
          lastViewedAt: new Date().toISOString()
        });
        const promptRes = await bridge.sendPrompt(created.sessionId, { text: prompt, cwd: safeCwd });
        if (promptRes.stopReason === "cancelled") {
          throw new Error("巡检任务已取消");
        }
        let summary = `${automationName} 已完成，可点击会话查看详细结果。`;
        try {
          const items = this.brainWatcher.readTranscript(created.sessionId, 5).items;
          const lastAssistant = [...items]
            .reverse()
            .find((it) => it.role === "assistant" && it.content.trim());
          if (lastAssistant) summary = lastAssistant.content.trim();
        } catch {
          // keep default summary
        }
        void this.broadcastEvent("sessions.changed", { ts: Date.now() });
        return { sessionId: created.sessionId, summary };
      },
      onRunFinished: (run) => {
        void this.broadcastEvent("automation.updated", {
          runId: run.id,
          automationId: run.automationId,
          status: run.status
        });
        void this.sendWebPushAlert({
          event: run.status === "error" ? "error" : "done",
          title: run.status === "error" ? `巡检失败：${run.automationName}` : `巡检完成：${run.automationName}`,
          body: run.summary.slice(0, 120),
          sessionId: run.sessionId
        });
      }
    });
    if (!options.disableAcp) {
      this.automations.start();
    }
    this.brainWatcher = new BrainWatcher();
    this.desktopBridge = new DesktopBridgeClient(this.homeDir);
    this.workspace = new WorkspaceService(() => {
      const merged = new Set<string>(this.config.workspaceRoots);
      for (const p of this.brainWatcher.getKnownProjectPaths()) {
        merged.add(p);
      }
      return Array.from(merged);
    });

    this.getAcpBridge("antigravity");
    this.codexBridge.detectStatus(true);
    this.usageCollector = new UsageCollector({
      getAgyBin: () => this.config.agyBin,
      getBrainDir: () => this.brainWatcher.getBrainDir(),
      getAvailableModels: () => this.getAvailableModels(),
      getCodexStatus: () => this.codexBridge.detectStatus(false)
    });
    this.brainWatcher.watchSummaries(() => {
      void this.broadcastEvent("sessions.changed", { ts: Date.now() });
    });

    if (!options.disableAcp) {
      void this.probeAgyVersion();
      void this.probeAgyModels();
      void this.usageCollector.getUsage(false).catch(() => undefined);
    }

    this.startDesktopStateSync();
    const adminPort = await this.startAdminServer();
    this.connectRelay();
    const warmupTimer = setTimeout(() => {
      if (!this.stopped) this.brainWatcher.prewarmEnrichCache(200);
    }, 2000);
    warmupTimer.unref();

    return {
      deviceId: this.identity.deviceId,
      deviceName: this.identity.deviceName,
      adminPort,
      relayUrl: this.config.relayUrl
    };
  }

  private async probeAgyVersion(): Promise<void> {
    try {
      const { stdout } = await execFileAsync(this.config.agyBin, ["--version"], {
        timeout: 5000
      });
      this.cachedAgyVersion = stdout.trim() || null;
    } catch {
      this.cachedAgyVersion = null;
    }
  }

  private probeAgyModels(force = false): Promise<void> {
    if (this.disableAcp) return Promise.resolve();
    const stale = Date.now() - this.lastModelsProbeAt > 15 * 60_000;
    if (!force && !stale && this.lastModelsProbeAt > 0) {
      return Promise.resolve();
    }
    if (this.modelsProbeInFlight) return this.modelsProbeInFlight;
    this.modelsProbeInFlight = (async () => {
      try {
        const { stdout } = await execFileAsync(this.config.agyBin, ["models"], {
          timeout: 15_000
        });
        const parsed = parseAgyModelsOutput(stdout);
        if (parsed.baseModels.length > 0) {
          this.availableBaseModels = parsed.baseModels;
        }
        if (parsed.fullModelIds.length > 0) {
          this.availableFullModelIds = parsed.fullModelIds;
        }
        this.lastModelsProbeAt = Date.now();
      } catch {
        // Keep fallback model options
      } finally {
        this.modelsProbeInFlight = null;
      }
    })();
    return this.modelsProbeInFlight;
  }

  /** The https address the phone app is served from, when one is known. */
  private getPublicBaseUrl(): string | undefined {
    const rawPublic = (process.env.AGY_LINK_PUBLIC_URL || "").trim();
    let base = rawPublic;
    if (!base && /^wss:\/\//i.test(this.config.relayUrl)) {
      base = this.config.relayUrl
        .replace(/^wss:\/\//i, "https://")
        .replace(/\/ws\/?$/i, "/");
    }
    if (!base || !/^https:\/\//i.test(base)) return undefined;
    return base;
  }

  /** A phone counts as "on screen" while it is connected and said so within the last minute. */
  private isClientOnScreen(clientId: string): boolean {
    const at = this.clientForegroundAt.get(clientId);
    if (!at || Date.now() - at > 70_000) return false;
    return this.clientSessions.get(clientId)?.online === true;
  }

  /** System notification for the phones that turned them on and are not looking at the app. */
  private async sendWebPushAlert(
    msg: NotifyMessage,
    onlyClient?: string
  ): Promise<{ sent: number; errors: string[] }> {
    if (this.webPush.count() === 0) return { sent: 0, errors: [] };
    const safe = redactNotification(msg.event);
    return this.webPush.send(
      {
        // Default lock-screen payload hides project names, paths, prompts and model output.
        title: safe.title,
        body: safe.body,
        sessionId: msg.sessionId,
        deviceId: this.identity.deviceId,
        tag: `${msg.event}:${msg.sessionId ?? "general"}`
      },
      {
        onlyClient,
        event: msg.event,
        skip: onlyClient ? undefined : (clientId) => this.isClientOnScreen(clientId),
        resolvePayload: (_sub, prefs) => ({
          title: prefs.showDetailsOnLockScreen ? msg.title : safe.title,
          body: prefs.showDetailsOnLockScreen ? msg.body.slice(0, 180) : safe.body,
          sessionId: msg.sessionId,
          deviceId: this.identity.deviceId,
          tag: `${msg.event}:${msg.sessionId ?? "general"}`
        })
      }
    );
  }

  private buildSessionDeepLink(sessionId?: string): string | undefined {
    const base = this.getPublicBaseUrl();
    if (!base) return undefined;
    try {
      const u = new URL(base);
      u.searchParams.set("device", this.identity.deviceId);
      if (sessionId) {
        u.searchParams.set("session", sessionId);
      }
      return u.toString();
    } catch {
      return undefined;
    }
  }

  private isRunStateActive(runState?: string): boolean {
    const upper = (runState ?? "").toUpperCase();
    return upper.includes("RUNNING") || upper.includes("CANCELLING");
  }

  private hasPriorConversationHistory(sessionId: string): boolean {
    const meta = this.metaStore.get(sessionId);
    if (meta.continuedFromSessionId) return true;
    if (
      this.codexTranscripts
        .readItems(sessionId)
        .some((i) => i.role === "user" || i.role === "assistant")
    ) {
      return true;
    }
    if (this.brainWatcher.hasTranscriptMessages(sessionId)) {
      return true;
    }
    return false;
  }

  /**
   * Returns an already-established title on this conversation (excluding our own generic Turn-1
   * media placeholder autoTitle so image/file Turn-1 prompts can still upgrade after reply).
   */
  private getEstablishedNonPlaceholderTitle(sessionId: string): string {
    const meta = this.metaStore.get(sessionId);
    const ownPlaceholder =
      meta.autoTitle && isGenericMediaPlaceholderTitle(meta.autoTitle)
        ? meta.autoTitle.trim()
        : "";
    const shortId = sessionId.slice(0, 8);
    const isRealTitle = (candidate?: string): candidate is string => {
      const s = (candidate ?? "").trim();
      if (!s || isUntitledConversationTitle(s) || s === shortId) return false;
      if (ownPlaceholder && s === ownPlaceholder) return false;
      return true;
    };

    if (isRealTitle(meta.customTitle)) return meta.customTitle.trim();
    const live = this.liveDesktopStates.get(sessionId);
    if (isRealTitle(live?.summary)) return live!.summary!.trim();
    if (isRealTitle(live?.title)) return live!.title!.trim();
    const sqlMeta = this.brainWatcher.getSqliteSnapshot().summaries.get(sessionId);
    if (isRealTitle(sqlMeta?.title)) return sqlMeta!.title.trim();
    const annTitle = this.brainWatcher.readAnnotationMeta(sessionId).title;
    if (isRealTitle(annTitle)) return annTitle.trim();
    if (isRealTitle(meta.autoTitle)) return meta.autoTitle.trim();
    return "";
  }

  /**
   * Resolves or derives an automatic title ONLY for a conversation whose Desktop title & summary
   * are both empty (such as GPT/Codex conversations created from PWA). Always prefers the
   * conversation's first turn (Brain Turn 1 first, then Codex Turn 1) and never overwrites an
   * established conversation title.
   */
  private resolveOrBackfillAutoTitle(sessionId: string): string {
    const meta = this.metaStore.get(sessionId);
    if (meta.customTitle && !isUntitledConversationTitle(meta.customTitle)) {
      return meta.customTitle.trim();
    }
    const firstBrainUser = this.brainWatcher.readFirstUserPreview(sessionId, 160);
    if (firstBrainUser) {
      const brainDerived = deriveAutoConversationTitle({ userText: firstBrainUser });
      if (brainDerived) {
        if (meta.autoTitle !== brainDerived) {
          this.metaStore.update(sessionId, { autoTitle: brainDerived });
        }
        return brainDerived;
      }
    }
    if (meta.autoTitle && !isUntitledConversationTitle(meta.autoTitle)) {
      return meta.autoTitle.trim();
    }
    const codexItems = this.codexTranscripts.readItems(sessionId);
    if (codexItems.length > 0) {
      const firstUser = codexItems.find((i) => i.role === "user");
      const firstAssistant = codexItems.find((i) => i.role === "assistant");
      const derived = deriveAutoConversationTitle({
        userText: firstUser?.content,
        assistantText: firstAssistant?.content,
        imageCount: firstUser?.images?.length
      });
      if (derived) {
        this.metaStore.update(sessionId, { autoTitle: derived });
        return derived;
      }
    }
    return "";
  }

  private async syncAutoTitleToDesktop(
    sessionId: string,
    title: string,
    options?: { allowUpgradeFrom?: string; forceRestore?: boolean }
  ): Promise<void> {
    const clean = title.trim();
    if (!UUID_RE.test(sessionId) || !clean || isUntitledConversationTitle(clean)) return;
    const meta = this.metaStore.get(sessionId);
    if (meta.customTitle && meta.customTitle.trim() && meta.customTitle.trim() !== clean) {
      return;
    }
    if (!options?.forceRestore && this.syncedDesktopAutoTitles.get(sessionId) === clean) return;
    if (!(await this.desktopBridge.isAvailable())) return;

    const allowPrev = (options?.allowUpgradeFrom ?? "").trim();
    if (!options?.forceRestore) {
      const live = this.liveDesktopStates.get(sessionId);
      if (live) {
        const liveSummary = (live.summary ?? "").trim();
        const liveTitle = (live.title ?? "").trim();
        if (liveSummary && !isUntitledConversationTitle(liveSummary)) {
          return;
        }
        if (
          liveTitle &&
          !isUntitledConversationTitle(liveTitle) &&
          liveTitle !== clean &&
          (!allowPrev || liveTitle !== allowPrev)
        ) {
          return;
        }
      } else {
        try {
          const st = await this.desktopBridge.getConversationState(sessionId);
          const curTitle = (st.title ?? "").trim();
          if (
            st.exists &&
            curTitle &&
            !isUntitledConversationTitle(curTitle) &&
            curTitle !== clean &&
            (!allowPrev || curTitle !== allowPrev)
          ) {
            return;
          }
        } catch {
          // Proceed only if conversation state probe is transiently unavailable
        }
      }
    }

    try {
      await this.desktopBridge.updateConversation(sessionId, { title: clean });
      if (this.syncedDesktopAutoTitles.size >= 512) {
        const oldest = this.syncedDesktopAutoTitles.keys().next().value;
        if (oldest !== undefined) this.syncedDesktopAutoTitles.delete(oldest);
      }
      this.syncedDesktopAutoTitles.set(sessionId, clean);
      const live = this.liveDesktopStates.get(sessionId);
      if (
        live &&
        (options?.forceRestore ||
          isUntitledConversationTitle(live.title) ||
          (allowPrev && (live.title ?? "").trim() === allowPrev))
      ) {
        live.title = clean;
      }
    } catch (err) {
      console.warn(
        "[agy-link-daemon] Failed to sync auto-generated conversation title to Desktop:",
        err instanceof Error ? err.message : err
      );
    }
  }

  private async syncDesktopStatesNow(): Promise<void> {
    if (this.stopped || this.desktopSyncInFlight) return;
    this.desktopSyncInFlight = true;
    try {
      if (!(await this.desktopBridge.isAvailable())) {
        if (this.liveDesktopStates.size > 0 || this.liveDesktopSignature) {
          this.liveDesktopStates.clear();
          this.liveDesktopSignature = "";
          void this.broadcastEvent("sessions.changed", { ts: Date.now() });
        }
        return;
      }

      const list = await this.desktopBridge.listConversations(150);
      const nextMap = new Map<string, DesktopConversationSummary>();
      const sigParts: string[] = [];

      for (const c of list) {
        const isRunning = this.isRunStateActive(c.runState);
        const cMeta = this.metaStore.get(c.id);
        // Self-heal historical conversations whose established Desktop summary or Brain Turn-1
        // topic was accidentally overwritten by a follow-up autoTitle in v59.
        if (
          !isRunning &&
          !this.isSessionActivelyRunning(c.id) &&
          !cMeta.customTitle &&
          cMeta.autoTitle
        ) {
          const curTitle = (c.title ?? "").trim();
          const curSummary = (c.summary ?? "").trim();
          const autoTrim = cMeta.autoTitle.trim();
          if (
            curTitle &&
            !isUntitledConversationTitle(curTitle) &&
            !isGenericMediaPlaceholderTitle(curTitle) &&
            curTitle !== autoTrim
          ) {
            this.metaStore.update(c.id, { autoTitle: "" });
          } else if (curTitle === autoTrim) {
            const firstBrainPrompt = this.brainWatcher.readFirstUserPreview(c.id, 160);
            const brainTurn1Title = firstBrainPrompt
              ? deriveAutoConversationTitle({ userText: firstBrainPrompt })
              : "";
            const hasValidSummary =
              Boolean(curSummary) && !isUntitledConversationTitle(curSummary);
            const overwrittenFollowUp =
              (Boolean(brainTurn1Title) && brainTurn1Title !== autoTrim) ||
              (!brainTurn1Title &&
                this.brainWatcher.hasTranscriptMessages(c.id) &&
                hasValidSummary &&
                curSummary !== autoTrim);
            if (overwrittenFollowUp) {
              const restoredOriginal = hasValidSummary ? curSummary : brainTurn1Title;
              if (restoredOriginal && restoredOriginal !== autoTrim) {
                c.title = restoredOriginal;
                this.metaStore.update(c.id, { autoTitle: "" });
                void this.syncAutoTitleToDesktop(c.id, restoredOriginal, {
                  forceRestore: true
                });
              }
            }
          }
        }
        if (isUntitledConversationTitle(c.title) && !c.summary?.trim()) {
          const backfilled = this.resolveOrBackfillAutoTitle(c.id);
          if (backfilled) {
            c.title = backfilled;
            if (!isRunning && this.syncedDesktopAutoTitles.get(c.id) !== backfilled) {
              void this.syncAutoTitleToDesktop(c.id, backfilled);
            }
          }
        }
        nextMap.set(c.id, c);
        sigParts.push(
          `${c.id}|${c.runState ?? ""}|${c.updateTime ?? ""}|${c.archived ?? ""}|${c.pinned ?? ""}|${c.starred ?? ""}|${c.title ?? ""}`
        );
        const isWatched = this.brainWatcher.isWatching(c.id);
        const prev = this.liveDesktopStates.get(c.id);
        const wasRunning = Boolean(prev && this.isRunStateActive(prev.runState));
        if (isWatched) {
          this.brainWatcher.setFastPoll(
            c.id,
            isRunning || this.desktopRunningSessions.has(c.id)
          );
        }
        if (
          prev &&
          (wasRunning !== isRunning ||
            (prev.updateTime !== c.updateTime && isWatched))
        ) {
          this.brainWatcher.flush(c.id);
        }
        if (prev && wasRunning !== isRunning && isWatched) {
          void this.broadcastEvent("session.event", {
            sessionId: c.id,
            kind: "run_state",
            running: isRunning,
            via: "desktop"
          });
        }
        if (wasRunning && !isRunning && !this.desktopRunningSessions.has(c.id)) {
          const meta = this.metaStore.get(c.id);
          if (!meta.isSideQuestion) {
            const doneKey = `${c.id}:${c.updateTime ?? ""}`;
            if (!this.notifiedDesktopDoneKeys.has(doneKey)) {
              this.notifiedDesktopDoneKeys.set(doneKey, Date.now());
              if (this.notifiedDesktopDoneKeys.size > 200) {
                const oldest = this.notifiedDesktopDoneKeys.keys().next().value;
                if (oldest !== undefined) this.notifiedDesktopDoneKeys.delete(oldest);
              }
              void this.broadcastEvent("session.event", {
                sessionId: c.id,
                kind: "turn_done",
                stopReason: "end_turn",
                via: "desktop"
              });
              void this.notifier.send({
                event: "done",
                sessionId: c.id,
                deviceId: this.identity.deviceId,
                deepLinkUrl: this.buildSessionDeepLink(c.id),
                title: c.title ? `「${c.title}」已完成` : "桌面端任务已完成",
                body: "点击立即打开对话查看最新回复"
              });
            }
          }
        }
      }

      const { activeSubagentsByParent } = this.brainWatcher.getSqliteSnapshot();
      const subParts: string[] = [];
      const changedParents = new Set<string>();
      for (const [pid, cnt] of activeSubagentsByParent.entries()) {
        subParts.push(`${pid}:${cnt}`);
        if ((this.lastActiveSubagentsByParent.get(pid) ?? 0) !== cnt) {
          changedParents.add(pid);
        }
      }
      for (const pid of this.lastActiveSubagentsByParent.keys()) {
        if (!activeSubagentsByParent.has(pid)) {
          changedParents.add(pid);
        }
      }
      subParts.sort();
      const nextSig = `${sigParts.join(";")}##${subParts.join(",")}`;
      this.lastDesktopSyncAt = Date.now();
      this.liveDesktopStates = nextMap;
      this.lastActiveSubagentsByParent = new Map(activeSubagentsByParent);
      for (const pid of changedParents) {
        if (this.brainWatcher.isWatching(pid)) {
          void this.broadcastEvent("brain.overview.dirty", {
            sessionId: pid,
            ts: Date.now()
          });
        }
      }
      if (nextSig !== this.liveDesktopSignature) {
        this.liveDesktopSignature = nextSig;
        void this.broadcastEvent("sessions.changed", { ts: Date.now() });
      }
    } catch {
      // Ignore transient desktop sidecar polling errors
    } finally {
      this.desktopSyncInFlight = false;
    }
  }

  private startDesktopStateSync(): void {
    if (this.desktopSyncTimer) clearInterval(this.desktopSyncTimer);
    this.desktopSyncTick = 0;
    if (this.identity.pairedClients.length > 0) {
      void this.syncDesktopStatesNow();
    }
    this.desktopSyncTimer = setInterval(() => {
      if (this.stopped || this.identity.pairedClients.length === 0) return;
      this.desktopSyncTick++;
      const hasActiveWatch =
        this.clientBrainSubs.size > 0 ||
        this.desktopRunningSessions.size > 0 ||
        this.liveTurns.size > 0;
      if (!hasActiveWatch && this.desktopSyncTick % 2 !== 0) return;
      void this.syncDesktopStatesNow();
    }, 650);
    this.desktopSyncTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.automations?.stop();
    if (this.desktopSyncTimer) {
      clearInterval(this.desktopSyncTimer);
      this.desktopSyncTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.relayConnectTimer) {
      clearTimeout(this.relayConnectTimer);
      this.relayConnectTimer = null;
    }
    this.pendingRelayPingAt = null;
    this.inFlightPrompts.clear();
    for (const subMap of this.clientBrainSubs.values()) {
      for (const sub of subMap.values()) {
        sub.unsub();
      }
      subMap.clear();
    }
    this.clientBrainSubs.clear();
    for (const unsub of this.internalDesktopWatches.values()) {
      unsub();
    }
    this.internalDesktopWatches.clear();
    this.sendQueues.clear();
    this.clientAuthGen.clear();
    this.clientSessions.clear();
    this.pairWindow = null;
    if (this.sessionsChangedTimer) {
      clearTimeout(this.sessionsChangedTimer);
      this.sessionsChangedTimer = null;
    }
    if (this.helloFallbackTimer) {
      clearTimeout(this.helloFallbackTimer);
      this.helloFallbackTimer = null;
    }
    this.sideErrorTurns.clear();
    this.notifiedDesktopDoneKeys.clear();
    this.brainWatcher?.unwatchAll();
    this.transcriber.dispose();
    this.codexBridge.stopAll();
    for (const entry of this.desktopRunningSessions.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.desktopRunningSessions.clear();
    this.liveTurns.clear();
    this.rpcDedupCache.clear();
    for (const bridge of this.acpBridges.values()) {
      bridge.stop();
    }
    this.acpBridges.clear();
    if (this.ws) {
      const closingWs = this.ws;
      this.ws = null;
      try {
        closingWs.removeAllListeners?.();
        closingWs.on?.("error", () => undefined);
      } catch {
        // ignore
      }
      try {
        if (closingWs.readyState === WebSocket.OPEN) {
          closingWs.close(1000, "Daemon stopping");
        } else if (typeof closingWs.terminate === "function") {
          closingWs.terminate();
        } else {
          closingWs.close?.();
        }
      } catch {
        // ignore
      }
    }
    if (this.adminServer) {
      await new Promise<void>((resolve) =>
        this.adminServer!.close(() => resolve())
      );
      this.adminServer = null;
    }
    if (fs.existsSync(this.lockPath)) {
      try {
        fs.unlinkSync(this.lockPath);
      } catch {
        // ignore
      }
    }
  }

  private startAdminServer(): Promise<number> {
    const token = crypto.randomBytes(24).toString("hex");
    this.adminServer = http.createServer(async (req, res) => {
      const auth = req.headers.authorization ?? "";
      const expected = `Bearer ${token}`;
      if (
        auth.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(auth), Buffer.from(expected))
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      if (req.method === "POST" && req.url === "/pair") {
        try {
          const info = await this.requestPairingCode();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              ...info,
              deviceId: this.identity.deviceId,
              deviceName: this.identity.deviceName,
              relayUrl: this.config.relayUrl
            })
          );
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            })
          );
        }
        return;
      }

      if (req.method === "GET" && req.url === "/pair/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: this.getPairStatus() }));
        return;
      }

      if (req.method === "POST" && req.url?.startsWith("/pair/confirm")) {
        const accept = new URL(req.url, "http://127.0.0.1").searchParams.get("accept") === "1";
        const done = this.confirmPendingPair(accept);
        res.writeHead(done ? 200 : 409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: done, status: this.getPairStatus() }));
        return;
      }

      if (req.method === "GET" && req.url === "/devices") {
        const list = await Promise.all(
          this.identity.pairedClients.map(async (c) => ({
            clientId: c.clientId,
            clientName: c.clientName,
            pairedAt: c.pairedAt,
            safetyCode: await computeSafetyCode(
              this.identity.identityKeyPair.publicJwk,
              c.publicJwk
            )
          }))
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, devices: list }));
        return;
      }

      if (req.method === "DELETE" && req.url?.startsWith("/devices/")) {
        const clientId = decodeURIComponent(req.url.slice("/devices/".length));
        await this.removePairedClient(clientId);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    return new Promise((resolve, reject) => {
      this.adminServer!.listen(0, "127.0.0.1", () => {
        const addr = this.adminServer!.address();
        if (!addr || typeof addr !== "object") {
          reject(new Error("Failed to bind daemon admin server"));
          return;
        }
        const lockData: DaemonLockInfo = {
          pid: process.pid,
          port: addr.port,
          token,
          deviceId: this.identity.deviceId,
          relayUrl: this.config.relayUrl
        };
        fs.mkdirSync(this.homeDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(this.lockPath, JSON.stringify(lockData, null, 2), {
          encoding: "utf8",
          mode: 0o600
        });
        resolve(addr.port);
      });
    });
  }

  getPairStatus(): PairStatus {
    const w = this.pairWindow;
    if (w && w.expiresAt <= Date.now()) {
      this.pairWindow = null;
      this.lastPairOutcome = { state: "expired", at: Date.now() };
    }
    const cur = this.pairWindow;
    if (cur?.pending) {
      return {
        state: "confirm",
        clientName: cur.pending.clientName,
        safetyCode: cur.pending.safetyCode,
        expiresAt: cur.expiresAt
      };
    }
    if (cur) return { state: "waiting", expiresAt: cur.expiresAt };
    if (this.lastPairOutcome && Date.now() - this.lastPairOutcome.at < 10 * 60_000) {
      return { state: this.lastPairOutcome.state, clientName: this.lastPairOutcome.clientName };
    }
    return { state: "none" };
  }

  /** Accept or refuse the phone that typed the pairing code. Returns false when nothing is pending. */
  confirmPendingPair(accept: boolean): boolean {
    const w = this.pairWindow;
    if (!w?.pending || w.expiresAt <= Date.now()) return false;
    const p = w.pending;
    const code = w.code;
    const alreadyConfirmed = Boolean(w.confirmedToRelay);
    this.pairWindow = null;
    if (!accept) {
      this.lastPairOutcome = { state: "rejected", clientName: p.clientName, at: Date.now() };
      console.log(`[agy-link-daemon] pairing with "${p.clientName}" was refused on this computer`);
      return true;
    }
    if (!alreadyConfirmed) {
      this.sendPairConfirmed(code);
    }
    this.commitPairedClient(p.clientId, p.clientName, p.publicJwk, p.safetyCode);
    return true;
  }

  private sendPairConfirmed(code?: string): void {
    if (!code || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        kind: "control",
        type: "pair.confirmed",
        code,
        deviceId: this.identity.deviceId
      })
    );
  }

  private commitPairedClient(
    clientId: string,
    clientName: string,
    publicJwk: JsonWebKey,
    safetyCode: string
  ): void {
    this.revokeClientAuth(clientId, false);
    this.forgetRevokedClient(clientId);
    this.identity.pairedClients.push({
      clientId,
      clientName,
      publicJwk,
      pairedAt: new Date().toISOString()
    });
    saveDeviceIdentity(this.identity, this.homeDir);
    this.lastPairOutcome = { state: "paired", clientName, at: Date.now() };
    console.log(
      `[agy-link-daemon] paired new mobile client "${clientName}" (${clientId}) · Safety Code: ${safetyCode}`
    );
  }

  /**
   * The relay is not trusted to introduce phones. A `pair.accepted` is honoured only while a
   * pairing window is open on this computer, and only with a proof that the sender holds the
   * announced key and knows the pairing code:
   *  - with the QR secret in the proof the phone is paired at once (the relay never saw it);
   *  - with the typed code alone the relay could have swapped in its own key, so the phone
   *    stays pending until the user compares the safety code on this computer and confirms.
   */
  private async handlePairAccepted(msg: Record<string, unknown>): Promise<void> {
    const w = this.pairWindow;
    const clientId = typeof msg.clientId === "string" ? msg.clientId.slice(0, 128) : "";
    const clientName =
      typeof msg.clientName === "string" && msg.clientName.trim()
        ? msg.clientName.trim().slice(0, 64)
        : "Mobile PWA";
    const publicJwk = msg.publicJwk as JsonWebKey | undefined;
    const proof = typeof msg.proof === "string" ? msg.proof : "";
    if (!w || w.expiresAt <= Date.now() || w.pending) {
      console.warn("[agy-link-daemon] ignored pairing request: no pairing window is open");
      return;
    }
    if (!clientId || !publicJwk || !proof || (typeof msg.code === "string" && msg.code !== w.code)) {
      console.warn("[agy-link-daemon] ignored pairing request without a valid proof");
      return;
    }
    // The relay has spent the code by now, so whatever happens this window is over.
    const base = {
      code: w.code,
      clientId,
      clientPublicJwk: publicJwk,
      devicePublicJwk: this.identity.identityKeyPair.publicJwk
    };
    let viaQr = false;
    let viaCode = false;
    let safety = "";
    try {
      const priv = this.identity.identityKeyPair.privateJwk;
      const [withSecret, withCode] = await Promise.all([
        computePairProof(priv, publicJwk, { ...base, secret: w.secret }),
        computePairProof(priv, publicJwk, { ...base, secret: "" })
      ]);
      viaQr = constantTimeEqual(withSecret, proof);
      viaCode = !viaQr && constantTimeEqual(withCode, proof);
      safety = await computeSafetyCode(this.identity.identityKeyPair.publicJwk, publicJwk);
    } catch {
      viaQr = false;
      viaCode = false;
    }
    if (this.pairWindow !== w) return;
    if (viaQr) {
      w.confirmedToRelay = true;
      this.sendPairConfirmed(w.code);
      this.pairWindow = null;
      this.commitPairedClient(clientId, clientName, publicJwk, safety);
      return;
    }
    if (viaCode) {
      w.confirmedToRelay = true;
      this.sendPairConfirmed(w.code);
      w.pending = { clientId, clientName, publicJwk, safetyCode: safety };
      console.log(
        `[agy-link-daemon] "${clientName}" asks to pair with the typed code · Safety Code: ${safety}\n` +
          "[agy-link-daemon] compare it with the phone and confirm in the terminal that ran `agy-link pair`"
      );
      return;
    }
    w.failedProofs = (w.failedProofs ?? 0) + 1;
    if (w.failedProofs >= 5) {
      this.pairWindow = null;
    }
    this.lastPairOutcome = { state: "rejected", clientName, at: Date.now() };
    console.warn("[agy-link-daemon] rejected pairing request: proof does not match the pairing code");
  }

  protected generatePairingCode(): string {
    return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  }

  async requestPairingCode(): Promise<{
    code: string;
    expiresAt: number;
    secret: string;
    keyFingerprint: string;
  }> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("尚未连接到中继服务器，请确认中继地址可达");
    }
    const secret = randomToken(16);
    const keyFingerprint = await publicKeyThumbprint(this.identity.identityKeyPair.publicJwk);
    const maxRetries = 3;
    const triedCodes = new Set<string>();
    let registered: { code: string; expiresAt: number } | null = null;
    let lastErr: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let code = this.generatePairingCode();
      let guard = 0;
      while (triedCodes.has(code) && guard < 10) {
        code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
        guard++;
      }
      triedCodes.add(code);
      try {
        registered = await this.registerPairingCode(code);
        break;
      } catch (err) {
        lastErr = err;
        const errCode = (err as { code?: string } | undefined)?.code;
        if (errCode === "CODE_COLLISION" && attempt < maxRetries) {
          continue;
        }
        throw err;
      }
    }

    if (!registered) {
      throw lastErr instanceof Error ? lastErr : new Error("注册配对码失败");
    }
    this.pairWindow = { code: registered.code, secret, expiresAt: registered.expiresAt };
    this.lastPairOutcome = null;
    return { ...registered, secret, keyFingerprint };
  }

  private registerPairingCode(code: string): Promise<{ code: string; expiresAt: number }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPairResolvers.delete(code);
        reject(new Error("注册配对码超时"));
      }, 6000);

      this.pendingPairResolvers.set(code, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });

      this.ws!.send(
        JSON.stringify({
          kind: "control",
          type: "pair.register",
          code,
          deviceId: this.identity.deviceId,
          deviceName: this.identity.deviceName,
          platform: detectPlatform(),
          publicJwk: this.identity.identityKeyPair.publicJwk
        })
      );
    });
  }

  protected createRelayWebSocket(url: string): WebSocket {
    return new WebSocket(url, {
      maxPayload: 15 * 1024 * 1024
    });
  }

  private markRelayInbound(now = Date.now()): void {
    this.lastRelayInboundAt = now;
    this.pendingRelayPingAt = null;
  }

  private forceDropRelaySocket(ws: WebSocket, reason: string): void {
    if (this.ws !== ws) return;
    const now = Date.now();
    const silentMs = this.lastRelayInboundAt > 0 ? now - this.lastRelayInboundAt : -1;
    const pingAgeMs = this.pendingRelayPingAt !== null ? now - this.pendingRelayPingAt : -1;
    console.warn(
      `[agy-link-daemon] ${new Date(now).toISOString()} ${reason} (silentMs=${silentMs}, pingAgeMs=${pingAgeMs}); reconnecting relay`
    );
    if (this.relayConnectTimer) {
      clearTimeout(this.relayConnectTimer);
      this.relayConnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.helloFallbackTimer) {
      clearTimeout(this.helloFallbackTimer);
      this.helloFallbackTimer = null;
    }
    this.pendingRelayPingAt = null;
    this.ws = null;
    try {
      ws.removeAllListeners?.();
      ws.on?.("error", () => undefined);
    } catch {
      // ignore
    }
    try {
      if (typeof ws.terminate === "function") {
        ws.terminate();
      } else {
        ws.close?.();
      }
    } catch {
      // ignore
    }
    if (!this.stopped) {
      this.scheduleReconnect();
    }
  }

  checkRelayHeartbeat(now = Date.now()): boolean {
    const ws = this.ws;
    if (!ws || this.stopped) return false;
    if (ws.readyState !== WebSocket.OPEN) {
      if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
        this.forceDropRelaySocket(ws, "relay socket is no longer open");
      }
      return false;
    }
    const silenceExceeded =
      this.lastRelayInboundAt > 0 &&
      now - this.lastRelayInboundAt > this.relaySilenceDeadlineMs;
    const pongDeadlineMs = Math.max(
      1000,
      Math.min(
        this.relaySilenceDeadlineMs,
        this.relaySilenceDeadlineMs - this.relayHeartbeatIntervalMs
      )
    );
    const pingUnanswered =
      this.pendingRelayPingAt !== null && now - this.pendingRelayPingAt > pongDeadlineMs;
    if (silenceExceeded || pingUnanswered) {
      this.forceDropRelaySocket(ws, "relay heartbeat deadline exceeded");
      return false;
    }
    if (this.pendingRelayPingAt === null) {
      this.pendingRelayPingAt = now;
    }
    try {
      ws.send(JSON.stringify({ kind: "control", type: "ping", ts: now }));
      ws.ping?.();
    } catch {
      this.forceDropRelaySocket(ws, "relay ping send failed");
      return false;
    }
    return true;
  }

  private connectRelay(): void {
    if (this.stopped) return;
    if (this.relayConnectTimer) {
      clearTimeout(this.relayConnectTimer);
      this.relayConnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.ws) {
      const prevWs = this.ws;
      this.ws = null;
      try {
        prevWs.removeAllListeners?.();
        prevWs.on?.("error", () => undefined);
        prevWs.terminate?.();
      } catch {
        // ignore
      }
    }

    const ws = this.createRelayWebSocket(this.config.relayUrl);
    this.ws = ws;
    this.pendingRelayPingAt = null;

    if (this.relayConnectTimeoutMs > 0) {
      this.relayConnectTimer = setTimeout(() => {
        this.relayConnectTimer = null;
        if (!this.stopped && this.ws === ws && ws.readyState !== WebSocket.OPEN) {
          this.forceDropRelaySocket(ws, "relay connect establishment timeout");
        }
      }, this.relayConnectTimeoutMs);
      this.relayConnectTimer.unref?.();
    }

    ws.on("open", () => {
      if (this.ws !== ws) return;
      if (this.relayConnectTimer) {
        clearTimeout(this.relayConnectTimer);
        this.relayConnectTimer = null;
      }
      this.markRelayInbound();
      this.reconnectAttempt = 0;
      console.log(`[agy-link-daemon] connected to ${this.config.relayUrl}`);
      // A pairing code does not survive a relay reconnect (the relay drops it with the socket).
      if (this.pairWindow && !this.pairWindow.pending) this.pairWindow = null;
      // The relay normally sends `hello.challenge` straight away and we answer with a proof.
      // Fall back to a plain hello for relays that predate the challenge.
      if (this.helloFallbackTimer) clearTimeout(this.helloFallbackTimer);
      this.helloFallbackTimer = setTimeout(() => {
        this.helloFallbackTimer = null;
        this.sendDaemonHello(ws);
      }, 5000);
      this.helloFallbackTimer.unref?.();
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.ws === ws) {
          this.checkRelayHeartbeat();
        }
      }, this.relayHeartbeatIntervalMs);
      this.pingTimer.unref?.();
    });

    ws.on("message", (raw) => {
      if (this.ws === ws) {
        this.markRelayInbound();
      }
      void this.handleWsMessage(raw.toString("utf8"));
    });

    ws.on("pong", () => {
      if (this.ws === ws) {
        this.markRelayInbound();
      }
    });

    ws.on("close", () => {
      if (this.ws !== ws) return;
      if (this.relayConnectTimer) {
        clearTimeout(this.relayConnectTimer);
        this.relayConnectTimer = null;
      }
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.pendingRelayPingAt = null;
      this.ws = null;
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });

    ws.on("error", (err) => {
      console.warn(`[agy-link-daemon] ws error: ${err.message}`);
    });
  }

  private sendDaemonHello(ws: WebSocket, proof?: string): void {
    if (ws !== this.ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        kind: "control",
        type: "daemon.hello",
        deviceId: this.identity.deviceId,
        deviceName: this.identity.deviceName,
        platform: detectPlatform(),
        publicJwk: this.identity.identityKeyPair.publicJwk,
        version: "0.2.0",
        proof
      })
    );
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return;
    const delay =
      DAEMON_RECONNECT_DELAYS_MS[
        Math.min(this.reconnectAttempt++, DAEMON_RECONNECT_DELAYS_MS.length - 1)
      ] ?? 3000;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectRelay();
    }, delay);
    this.reconnectTimer.unref();
  }

  private revokeClientAuth(clientId: string, keepPairedRecord = false): number {
    const nextGen = (this.clientAuthGen.get(clientId) ?? 0) + 1;
    this.clientAuthGen.set(clientId, nextGen);
    if (!keepPairedRecord) {
      this.identity.pairedClients = this.identity.pairedClients.filter(
        (c) => c.clientId !== clientId
      );
    }
    this.aesKeys.delete(clientId);
    this.sendQueues.delete(clientId);
    this.clientSessions.delete(clientId);
    const subMap = this.clientBrainSubs.get(clientId);
    if (subMap) {
      this.clientBrainSubs.delete(clientId);
      for (const sub of subMap.values()) {
        sub.unsub();
      }
      subMap.clear();
    }
    return nextGen;
  }

  private forgetRevokedClient(clientId: string): void {
    this.revokedClientKeys.delete(clientId);
    this.lastRevokedNoticeAt.delete(clientId);
    if (this.identity.revokedClients?.some((c) => c.clientId === clientId)) {
      this.identity.revokedClients = this.identity.revokedClients.filter(
        (c) => c.clientId !== clientId
      );
    }
  }

  /**
   * Removes a phone's pairing for good (the user did this on the computer). The phone is told
   * in a message only this computer can produce: at once if it is connected, otherwise the
   * next time it knocks (see `answerRevokedClient`).
   */
  private async removePairedClient(clientId: string): Promise<boolean> {
    const rec = this.identity.pairedClients.find((c) => c.clientId === clientId);
    if (!rec) {
      this.revokeClientAuth(clientId);
      return false;
    }
    const currentSid = this.clientSessions.get(clientId)?.current?.sid;
    const staticKey = await this.getClientAesKey(clientId).catch(() => null);
    if (staticKey && currentSid) {
      try {
        const notice = await sealHandshake(
          staticKey,
          { t: "revoked", sid: currentSid },
          this.identity.deviceId,
          clientId,
          "d2c"
        );
        this.sendRoutedEnvelope(clientId, notice);
      } catch {
        // The phone learns about it on its next attempt instead.
      }
    }
    const now = Date.now();
    const kept = (this.identity.revokedClients ?? []).filter(
      (c) => c.clientId !== clientId && now - c.revokedAt < REVOKED_CLIENT_KEEP_MS
    );
    kept.push({ clientId, publicJwk: rec.publicJwk, revokedAt: now });
    this.identity.revokedClients = kept.slice(-REVOKED_CLIENT_MAX);
    this.revokeClientAuth(clientId);
    this.transcriptSync.revokeClient(clientId);
    this.revokedClientKeys.delete(clientId);
    this.clientForegroundAt.delete(clientId);
    this.webPush.unsubscribe(clientId);
    saveDeviceIdentity(this.identity, this.homeDir);
    console.log(`[agy-link-daemon] removed paired phone "${rec.clientName}" (${clientId})`);
    return true;
  }

  /**
   * A removed phone sent something. It gets no service, only a sealed "revoked" notice naming
   * the session id it just used, so its app can say so instead of showing "offline" forever.
   */
  private async answerRevokedClient(clientId: string, rawEnvelope: unknown): Promise<void> {
    const rec = this.identity.revokedClients?.find((c) => c.clientId === clientId);
    if (!rec || Date.now() - rec.revokedAt > REVOKED_CLIENT_KEEP_MS) return;
    const now = Date.now();
    if (now - (this.lastRevokedNoticeAt.get(clientId) ?? 0) < 2000) return;
    const envelope = rawEnvelope as EncryptedEnvelope | undefined;
    if (!envelope || typeof envelope !== "object" || envelope.v !== 2) return;
    this.lastRevokedNoticeAt.set(clientId, now);

    let staticKey = this.revokedClientKeys.get(clientId);
    if (!staticKey) {
      staticKey = await deriveSessionKey(this.identity.identityKeyPair.privateJwk, rec.publicJwk);
      this.revokedClientKeys.set(clientId, staticKey);
    }
    let sid: string | undefined;
    if (envelope.k === "hs") {
      try {
        const frame = await openHandshake(
          staticKey,
          envelope,
          this.identity.deviceId,
          clientId,
          "c2d"
        );
        if (frame.t === "hello") sid = frame.sid;
      } catch {
        return;
      }
    } else if (isValidSessionId(envelope.s)) {
      sid = envelope.s;
    }
    if (!sid) return;
    const notice = await sealHandshake(
      staticKey,
      { t: "revoked", sid },
      this.identity.deviceId,
      clientId,
      "d2c"
    );
    this.sendRoutedEnvelope(clientId, notice);
  }

  private async getClientAesKey(clientId: string): Promise<CryptoKey | null> {
    const rec = this.identity.pairedClients.find((c) => c.clientId === clientId);
    if (!rec) {
      this.aesKeys.delete(clientId);
      return null;
    }
    const gen = this.clientAuthGen.get(clientId) ?? 0;
    const pubJson = JSON.stringify(rec.publicJwk);
    const cached = this.aesKeys.get(clientId);
    if (cached && cached.gen === gen && cached.pubJson === pubJson) {
      return cached.key;
    }
    const key = await deriveSessionKey(
      this.identity.identityKeyPair.privateJwk,
      rec.publicJwk
    );
    const latestRec = this.identity.pairedClients.find((c) => c.clientId === clientId);
    if (
      !latestRec ||
      (this.clientAuthGen.get(clientId) ?? 0) !== gen ||
      JSON.stringify(latestRec.publicJwk) !== pubJson
    ) {
      return null;
    }
    this.aesKeys.set(clientId, { key, pubJson, gen });
    return key;
  }

  /** Puts one sealed envelope on the wire. Kept separate so tests can observe it. */
  private sendRoutedEnvelope(clientId: string, envelope: EncryptedEnvelope): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(
      JSON.stringify({
        kind: "routed",
        fromRole: "daemon",
        fromId: this.identity.deviceId,
        toRole: "client",
        toId: clientId,
        envelope
      })
    );
    return true;
  }

  /**
   * Seals `payload` for one phone and sends it. Frames are only produced for phones that have
   * an established session and are currently connected, so nothing is encrypted for phones
   * that are away; they resynchronise when they come back.
   */
  private sendEncryptedToClient(
    clientId: string,
    payload: unknown,
    viaSid?: string
  ): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.resolve();
    const enqueuedGen = this.clientAuthGen.get(clientId) ?? 0;
    if (!this.identity.pairedClients.some((c) => c.clientId === clientId)) {
      return Promise.resolve();
    }
    const entry = this.clientSessions.get(clientId);
    const isDirectReply = Boolean(viaSid);
    if (!entry || (!isDirectReply && !entry.online)) return Promise.resolve();
    const prevQueue = this.sendQueues.get(clientId) ?? Promise.resolve();
    const nextTask = prevQueue
      .catch(() => undefined)
      .then(async () => {
        if ((this.clientAuthGen.get(clientId) ?? 0) !== enqueuedGen) return;
        if (!this.identity.pairedClients.some((c) => c.clientId === clientId)) return;
        const live = this.clientSessions.get(clientId);
        if (!live || (!isDirectReply && !live.online)) return;
        const session = (viaSid ? live.bySid.get(viaSid) : undefined) ?? live.current;
        if (!session) return;
        const envelope = await session.seal(payload);
        if ((this.clientAuthGen.get(clientId) ?? 0) !== enqueuedGen) return;
        if (!this.identity.pairedClients.some((c) => c.clientId === clientId)) return;
        this.sendRoutedEnvelope(clientId, envelope);
      });
    this.sendQueues.set(clientId, nextTask);
    return nextTask;
  }

  /** Handshake frame from a paired phone: set up a fresh session and answer with our half. */
  private async handleHandshakeFrame(
    clientId: string,
    staticKey: CryptoKey,
    envelope: EncryptedEnvelope,
    authGen: number
  ): Promise<void> {
    const frame = await openHandshake(
      staticKey,
      envelope,
      this.identity.deviceId,
      clientId,
      "c2d"
    );
    if (frame.t !== "hello") return;
    const eph = await generateEphemeralKeyPair();
    const session = await SecureSession.establish({
      role: "daemon",
      sid: frame.sid,
      deviceId: this.identity.deviceId,
      clientId,
      myEphemeralPrivate: eph.privateKey,
      peerEphemeralPublic: frame.eph,
      peerCaps: frame.caps
    });
    if (
      (this.clientAuthGen.get(clientId) ?? 0) !== authGen ||
      !this.identity.pairedClients.some((c) => c.clientId === clientId)
    ) {
      return;
    }
    let entry = this.clientSessions.get(clientId);
    if (!entry) {
      entry = { current: null, bySid: new Map(), online: true, lastResetSentAt: 0 };
      this.clientSessions.set(clientId, entry);
    }
    const now = Date.now();
    for (const [sid, sess] of entry.bySid) {
      if (now - sess.lastInboundAt > SESSION_IDLE_MS) entry.bySid.delete(sid);
    }
    while (entry.bySid.size >= MAX_SESSIONS_PER_CLIENT) {
      const oldest = entry.bySid.keys().next().value;
      if (oldest === undefined) break;
      entry.bySid.delete(oldest);
    }
    entry.bySid.set(frame.sid, session);
    // A replayed hello cannot take over delivery: it only becomes `current` once the phone
    // proves it holds the matching ephemeral key by sending a data frame (see handleWsMessage),
    // unless there is no usable session yet.
    if (!entry.current) entry.current = session;
    entry.online = true;
    const ack = await sealHandshake(
      staticKey,
      { t: "ack", sid: frame.sid, eph: eph.publicJwk, caps: localCapabilities() },
      this.identity.deviceId,
      clientId,
      "d2c"
    );
    this.sendRoutedEnvelope(clientId, ack);
  }

  private async sendSessionReset(
    clientId: string,
    staticKey: CryptoKey,
    sid: string
  ): Promise<void> {
    let entry = this.clientSessions.get(clientId);
    if (!entry) {
      entry = { current: null, bySid: new Map(), online: true, lastResetSentAt: 0 };
      this.clientSessions.set(clientId, entry);
    }
    const now = Date.now();
    if (now - entry.lastResetSentAt < 500) return;
    entry.lastResetSentAt = now;
    const reset = await sealHandshake(
      staticKey,
      { t: "reset", sid },
      this.identity.deviceId,
      clientId,
      "d2c"
    );
    this.sendRoutedEnvelope(clientId, reset);
  }

  private updateLiveTurnFromSessionEvent(data: unknown): void {
    if (typeof data !== "object" || data === null) return;
    const rec = data as Record<string, unknown>;
    const sid = typeof rec.sessionId === "string" ? rec.sessionId : "";
    if (!sid) return;
    const kind = typeof rec.kind === "string" ? rec.kind : "";
    if (!kind) return;

    const getOrCreate = (): LiveTurnSnapshot => {
      const existing = this.liveTurns.get(sid);
      if (existing) return existing;
      const now = Date.now();
      const created: LiveTurnSnapshot = {
        id: `live-${now}`,
        startedAt: now,
        thinking: "",
        content: "",
        toolCalls: [],
        model: this.resolveSessionModelSelection(sid).model,
        via: typeof rec.via === "string" ? rec.via : undefined
      };
      this.liveTurns.set(sid, created);
      return created;
    };

    switch (kind) {
      case "turn_start": {
        const startedAt = typeof rec.ts === "number" ? rec.ts : Date.now();
        const prev = this.liveTurns.get(sid);
        const keepUser =
          prev?.userMessage && Date.now() - prev.startedAt < 10_000
            ? prev.userMessage
            : undefined;
        this.liveTurns.set(sid, {
          id: `live-${startedAt}`,
          startedAt,
          userMessage: keepUser,
          thinking: "",
          content: "",
          toolCalls: [],
          model: prev?.model ?? this.resolveSessionModelSelection(sid).model,
          via: typeof rec.via === "string" ? rec.via : undefined
        });
        break;
      }
      case "thought_delta": {
        const cur = getOrCreate();
        cur.thinking += String(rec.text ?? "");
        break;
      }
      case "text_delta": {
        const cur = getOrCreate();
        cur.content += String(rec.text ?? "");
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const cur = getOrCreate();
        const tcId = String(rec.toolCallId ?? "tc");
        const explicitTitle =
          typeof rec.title === "string" && rec.title.trim()
            ? rec.title.trim()
            : typeof rec.toolKind === "string" && rec.toolKind.trim()
              ? rec.toolKind.trim()
              : "";
        const status =
          (rec.status as "pending" | "running" | "completed" | "failed") ||
          (kind === "tool_call" ? "running" : "completed");
        const idx = cur.toolCalls.findIndex((t) => t.id === tcId);
        if (idx >= 0) {
          cur.toolCalls[idx] = {
            ...cur.toolCalls[idx],
            name: explicitTitle || cur.toolCalls[idx].name,
            status,
            input: rec.rawInput ?? cur.toolCalls[idx].input,
            output: rec.rawOutput ?? rec.content ?? cur.toolCalls[idx].output
          };
        } else {
          cur.toolCalls.push({
            id: tcId,
            name: explicitTitle || "tool",
            status,
            input: rec.rawInput,
            output: rec.rawOutput ?? rec.content
          });
        }
        break;
      }
      case "turn_done":
      case "error": {
        this.liveTurns.delete(sid);
        this.usageCollector?.invalidateQuotaCache();
        break;
      }
      default:
        break;
    }
  }

  private sessionsChangedTimer: NodeJS.Timeout | null = null;
  private lastSessionsChangedAt = 0;

  private async broadcastEvent(event: string, data: unknown): Promise<void> {
    if (event === "session.event") {
      this.updateLiveTurnFromSessionEvent(data);
    }
    if (event === "sessions.changed") {
      // Many code paths announce a list change within the same few milliseconds, and each
      // announcement makes every phone fetch the list again. Send the first one at once and
      // fold the rest of the burst into a single trailing notification.
      const now = Date.now();
      const wait = SESSIONS_CHANGED_MIN_INTERVAL_MS - (now - this.lastSessionsChangedAt);
      if (wait > 0) {
        if (!this.sessionsChangedTimer) {
          this.sessionsChangedTimer = setTimeout(() => {
            this.sessionsChangedTimer = null;
            void this.broadcastEvent("sessions.changed", { ts: Date.now() });
          }, wait);
          this.sessionsChangedTimer.unref();
        }
        return;
      }
      this.lastSessionsChangedAt = now;
    }
    const payload = { kind: "rpc.event", event, data };
    await Promise.all(
      this.identity.pairedClients.map((c) =>
        this.sendEncryptedToClient(c.clientId, payload).catch(() => undefined)
      )
    );
  }

  private async handleWsMessage(text: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.kind === "control") {
      if (msg.type === "ack" && msg.refType === "pair.register") {
        const data = (msg.data ?? {}) as {
          code?: string;
          expiresAt?: number;
          error?: string;
          errorCode?: string;
        };
        const targetPairCode =
          typeof data.code === "string" && this.pendingPairResolvers.has(data.code)
            ? data.code
            : typeof msg.pairCode === "string" && this.pendingPairResolvers.has(msg.pairCode)
              ? msg.pairCode
              : this.pendingPairResolvers.size === 1
                ? (this.pendingPairResolvers.keys().next().value as string | undefined)
                : undefined;
        if (targetPairCode) {
          const waiter = this.pendingPairResolvers.get(targetPairCode);
          if (waiter) {
            this.pendingPairResolvers.delete(targetPairCode);
            if (msg.ok === false) {
              const errObj =
                msg.error && typeof msg.error === "object"
                  ? (msg.error as { code?: string; message?: string })
                  : undefined;
              const errCode =
                (typeof msg.code === "string" ? msg.code : undefined) ??
                errObj?.code ??
                data.errorCode ??
                "PAIR_REGISTER_FAILED";
              const errMsg =
                (typeof msg.message === "string" ? msg.message : undefined) ??
                (typeof msg.error === "string" ? msg.error : undefined) ??
                errObj?.message ??
                data.error ??
                `注册配对码失败 (${errCode})`;
              const err = new Error(errMsg) as Error & { code?: string };
              err.code = errCode;
              waiter.reject(err);
            } else {
              waiter.resolve({
                code: data.code ?? targetPairCode,
                expiresAt: data.expiresAt ?? Date.now() + 300_000
              });
            }
          }
        }
        return;
      }

      if (msg.type === "pair.accepted") {
        await this.handlePairAccepted(msg);
        return;
      }

      if (msg.type === "hello.challenge") {
        const ws = this.ws;
        const nonce = typeof msg.nonce === "string" ? msg.nonce : "";
        const challengeKey = msg.publicJwk as JsonWebKey | undefined;
        if (!ws || !nonce || !challengeKey) return;
        try {
          const proof = await computeHelloProof(
            this.identity.identityKeyPair.privateJwk,
            challengeKey,
            nonce,
            "daemon",
            this.identity.deviceId
          );
          if (this.helloFallbackTimer) {
            clearTimeout(this.helloFallbackTimer);
            this.helloFallbackTimer = null;
          }
          this.sendDaemonHello(ws, proof);
        } catch {
          this.sendDaemonHello(ws);
        }
        return;
      }

      if (msg.type === "peer.offline") {
        const entry = this.clientSessions.get(String(msg.clientId ?? ""));
        if (entry) entry.online = false;
        return;
      }

      if (msg.type === "error" && msg.code === "IDENTITY_MISMATCH") {
        console.error(
          "[agy-link-daemon] the relay refused this device id: another key already claimed it. " +
            "If you restored or copied ~/.agy-link, restart the relay or remove the duplicate daemon."
        );
        return;
      }
      return;
    }

    if (msg.kind !== "routed") return;
    const fromId = String(msg.fromId ?? "");
    const authGenAtStart = this.clientAuthGen.get(fromId) ?? 0;
    const key = await this.getClientAesKey(fromId);
    if (!key) {
      // A removed phone that is in the middle of pairing again is not told "revoked" once more.
      if (
        this.pairWindow?.pending?.clientId !== fromId &&
        this.identity.revokedClients?.some((c) => c.clientId === fromId)
      ) {
        await this.answerRevokedClient(fromId, msg.envelope).catch(() => undefined);
        return;
      }
      // A phone waiting for its pairing to be confirmed keeps knocking; that is expected.
      if (this.pairWindow?.pending?.clientId !== fromId) {
        console.warn(`[agy-link-daemon] rejected message from unpaired client ${fromId}`);
      }
      return;
    }

    const envelope = msg.envelope as EncryptedEnvelope | undefined;
    if (!envelope || typeof envelope !== "object") return;

    if (envelope.v !== 2) {
      if (!this.warnedLegacyClients.has(fromId)) {
        this.warnedLegacyClients.add(fromId);
        console.warn(
          `[agy-link-daemon] ${fromId} uses the old unauthenticated frame format; update/reload the PWA`
        );
      }
      return;
    }

    if (envelope.k === "hs") {
      try {
        await this.handleHandshakeFrame(fromId, key, envelope, authGenAtStart);
      } catch (err) {
        console.warn(
          `[agy-link-daemon] bad handshake from ${fromId}:`,
          err instanceof Error ? err.message : err
        );
      }
      return;
    }

    const sessEntry = this.clientSessions.get(fromId);
    const session =
      typeof envelope.s === "string" ? sessEntry?.bySid.get(envelope.s) : undefined;
    if (!session || !sessEntry) {
      // Unknown session (daemon restarted or the session was evicted): ask the phone to redo
      // the handshake. The reset is sealed with the pairing key, so only we can produce it.
      if (typeof envelope.s === "string" && envelope.s.length <= 64) {
        await this.sendSessionReset(fromId, key, envelope.s).catch(() => undefined);
      }
      return;
    }

    let decrypted: unknown;
    try {
      decrypted = await session.open(envelope);
    } catch (err) {
      console.warn(
        `[agy-link-daemon] dropped frame from ${fromId}:`,
        err instanceof Error ? err.message : err
      );
      return;
    }
    // The phone proved it owns this session, so events now go to it.
    sessEntry.current = session;
    sessEntry.online = true;
    const viaSid = session.sid;

    if (
      (this.clientAuthGen.get(fromId) ?? 0) !== authGenAtStart ||
      !this.identity.pairedClients.some((c) => c.clientId === fromId)
    ) {
      console.warn(`[agy-link-daemon] rejected revoked client ${fromId}`);
      return;
    }

    const reqCheck = RpcRequestPayloadSchema.safeParse(decrypted);
    if (!reqCheck.success) return;

    const { reqId, method, params } = reqCheck.data;
    try {
      const result = await this.dispatchRpcWithDedup(reqId, method, params, fromId);
      if (
        (this.clientAuthGen.get(fromId) ?? 0) !== authGenAtStart ||
        !this.identity.pairedClients.some((c) => c.clientId === fromId)
      ) {
        return;
      }
      await this.sendEncryptedToClient(
        fromId,
        {
          kind: "rpc.res",
          reqId,
          ok: true,
          result
        },
        viaSid
      );
    } catch (err) {
      if (
        (this.clientAuthGen.get(fromId) ?? 0) !== authGenAtStart ||
        !this.identity.pairedClients.some((c) => c.clientId === fromId)
      ) {
        return;
      }
      await this.sendEncryptedToClient(
        fromId,
        {
          kind: "rpc.res",
          reqId,
          ok: false,
          error: {
            code: "RPC_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        },
        viaSid
      );
    }
  }

  private acpListCache: { at: number; list: AcpSessionInfo[]; sig: string } | null = null;
  private acpListInFlight: Promise<AcpSessionInfo[]> | null = null;
  /** Set when some caller gave up waiting and answered from the cache. */
  private acpListAnsweredStale = false;

  /**
   * The ACP process can take seconds to answer `session/list` (or has to be spawned first),
   * and the phone's session list used to wait for it every time. Answer from the last known
   * list when ACP is slow; when the real answer arrives and differs, phones are told to
   * refresh. The desktop database, which is the primary source, is read regardless.
   */
  private async listAcpSessionsFast(): Promise<AcpSessionInfo[]> {
    const cached = this.acpListCache;
    if (cached && Date.now() - cached.at < ACP_LIST_FRESH_MS) return cached.list;
    if (!this.acpListInFlight) {
      this.acpListAnsweredStale = false;
      const hadCache = Boolean(cached);
      const prevSig = cached?.sig ?? "";
      this.acpListInFlight = this.getAcpBridge("antigravity")
        .listSessions()
        .then((list) => {
          const sig = list.map((s) => `${s.sessionId}:${s.updatedAt}:${s.title}`).join("|");
          this.acpListCache = { at: Date.now(), list, sig };
          return { list, changed: sig !== prevSig };
        })
        .catch(() => ({ list: this.acpListCache?.list ?? [], changed: false }))
        .then((res) => {
          this.acpListInFlight = null;
          if (res.changed && this.acpListAnsweredStale && (hadCache || res.list.length > 0)) {
            void this.broadcastEvent("sessions.changed", { ts: Date.now() });
          }
          return res.list;
        });
    }
    const inflight = this.acpListInFlight;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ACP_LIST_WAIT_MS);
    });
    const winner = await Promise.race([inflight, timedOut]);
    if (timer) clearTimeout(timer);
    if (winner) return winner;
    this.acpListAnsweredStale = true;
    return this.acpListCache?.list ?? [];
  }

  private dispatchRpcWithDedup(
    reqId: string,
    method: string,
    params: Record<string, unknown>,
    fromClientId = ""
  ): Promise<unknown> {
    if (!reqId || !RPC_DEDUP_METHODS.has(method)) {
      return this.dispatchRpc(method, params, fromClientId);
    }
    const now = Date.now();
    for (const [k, v] of this.rpcDedupCache) {
      if (v.expiresAt <= now) {
        this.rpcDedupCache.delete(k);
      }
    }
    const dedupKey = `${fromClientId}:${reqId}`;
    const cached = this.rpcDedupCache.get(dedupKey);
    if (cached && cached.expiresAt > now) {
      return cached.promise;
    }
    while (this.rpcDedupCache.size >= RPC_DEDUP_MAX_SIZE) {
      const oldestKey = this.rpcDedupCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.rpcDedupCache.delete(oldestKey);
    }
    const promise = this.dispatchRpc(method, params, fromClientId).catch((err) => {
      const current = this.rpcDedupCache.get(dedupKey);
      if (current?.promise === promise) {
        this.rpcDedupCache.delete(dedupKey);
      }
      throw err;
    });
    this.rpcDedupCache.set(dedupKey, {
      promise,
      expiresAt: now + RPC_DEDUP_TTL_MS
    });
    return promise;
  }

  private async dispatchRpc(
    method: string,
    params: Record<string, unknown>,
    fromClientId = ""
  ): Promise<unknown> {
    switch (method) {
      case "device.ping":
        return { pong: true, ts: Date.now() };

      case "device.info": {
        void this.probeAgyModels(false);
        const desktopBridgeConnected = await this.desktopBridge.isAvailable();
        this.lastDesktopBridgeAvailable = desktopBridgeConnected;
        this.codexBridge.detectStatus(true);
        const configuredParents = this.config.workspaceRoots
          .map((r) => path.resolve(r))
          .filter((r, i, arr) => arr.indexOf(r) === i && fs.existsSync(r));
        const info: DeviceInfo = {
          deviceId: this.identity.deviceId,
          deviceName: this.identity.deviceName,
          platform: detectPlatform(),
          hostname: os.hostname(),
          agyVersion: this.cachedAgyVersion,
          defaultCwd: this.config.defaultCwd,
          workspaceRoots: this.workspace.getAllowedRoots(),
          projectParentRoots:
            configuredParents.length > 0 ? configuredParents : [this.config.defaultCwd],
          defaultExecPolicy: this.config.defaultExecPolicy,
          uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
          desktopBridgeConnected,
          availableModels: this.getAvailableModels(),
          features: {
            transcriptSyncV1: true
          }
        };
        return info;
      }

      case "skills.list": {
        const rawCwd =
          typeof params.cwd === "string" && params.cwd.trim()
            ? decodeCwd(params.cwd.trim())
            : undefined;
        return { skills: scanInstalledSkills(undefined, rawCwd) };
      }

      case "notifier.get":
        return { notifier: this.config.notifier };

      case "notifier.set": {
        const next = (params.notifier ?? {}) as Partial<NotifierConfig>;
        this.config.notifier = { ...this.config.notifier, ...next };
        saveDaemonConfig(this.config, this.homeDir);
        return { notifier: this.config.notifier };
      }

      case "notifier.test":
        return await this.notifier.send({
          event: "test",
          title: "测试通知成功",
          body: `来自电脑端「${this.identity.deviceName}」的推送链路正常`
        });

      case "session.list": {
        const [, acpSettled] = await Promise.allSettled([
          Date.now() - this.lastDesktopSyncAt > 1200
            ? Promise.race([
                this.syncDesktopStatesNow(),
                new Promise<void>((resolve) => setTimeout(resolve, 800))
              ])
            : Promise.resolve(),
          this.listAcpSessionsFast()
        ]);
        const acpList =
          acpSettled.status === "fulfilled"
            ? (acpSettled.value as Array<{
                sessionId: string;
                cwd: string;
                title: string;
                updatedAt: string;
              }>)
            : [];
        const {
          summaries: sqlIndex,
          childIds,
          activeSubagentsByParent,
          childStatusById,
          projectByPath
        } = this.brainWatcher.getSqliteSnapshot();
        const brainList = this.brainWatcher.listConversations(200, sqlIndex);
        const merged = new Map<string, SessionSummary>();

        for (const s of acpList) {
          if (!UUID_RE.test(s.sessionId)) continue;
          if (childIds.has(s.sessionId)) continue;
          const sqlMeta = sqlIndex.get(s.sessionId);
          if (sqlMeta?.isChild || sqlMeta?.isEmptyPlaceholder) continue;

          const appDataDir = sqlMeta?.appDataDir || "antigravity";
          this.sessionAppDirs.set(s.sessionId, appDataDir);
          const meta = this.metaStore.get(s.sessionId);
          const effectiveCwd = decodeCwd(
            sqlMeta?.projectPath || meta.projectPath || s.cwd || this.config.defaultCwd
          );
          const matchedProject = !isTempWorkspacePath(effectiveCwd)
            ? projectByPath.get(path.resolve(effectiveCwd))
            : undefined;

          let projectName: string;
          let projectId = sqlMeta?.projectId ?? matchedProject?.projectId;
          let isCliTemp: boolean;

          if (sqlMeta) {
            projectName = sqlMeta.projectName ?? "CLI / 临时会话";
            isCliTemp = Boolean(sqlMeta.isCliTemp);
          } else if (meta.projectName) {
            projectName = meta.projectName;
            isCliTemp = false;
          } else if (matchedProject) {
            projectName = matchedProject.projectName;
            isCliTemp = false;
          } else if (!isTempWorkspacePath(effectiveCwd) && s.title?.trim()) {
            projectName = path.basename(effectiveCwd) || "未分类项目";
            isCliTemp = false;
          } else {
            projectName = "CLI / 临时会话";
            isCliTemp = true;
          }

          const cleanAcpTitle = s.title?.trim();
          const title =
            meta.customTitle ||
            (sqlMeta?.title &&
            sqlMeta.title !== s.sessionId.slice(0, 8) &&
            !isUntitledConversationTitle(sqlMeta.title)
              ? sqlMeta.title
              : undefined) ||
            meta.autoTitle ||
            (cleanAcpTitle && !isUntitledConversationTitle(cleanAcpTitle)
              ? cleanAcpTitle
              : undefined) ||
            s.sessionId.slice(0, 8);

          merged.set(s.sessionId, {
            sessionId: s.sessionId,
            cwd: effectiveCwd,
            title,
            updatedAt: sqlMeta?.updatedAt || s.updatedAt || new Date().toISOString(),
            source: "acp",
            running:
              this.isAnyBridgeRunning(s.sessionId) ||
              this.desktopRunningSessions.has(s.sessionId) ||
              Boolean(sqlMeta?.running),
            appDataDir,
            projectId,
            projectName,
            projectPath: sqlMeta?.projectPath || meta.projectPath || effectiveCwd,
            isCliTemp,
            meta: {
              ...meta,
              archived: meta.archived ?? sqlMeta?.archived
            }
          });
        }

        for (const b of brainList) {
          if (b.isChild || b.isEmptyPlaceholder || !UUID_RE.test(b.sessionId)) continue;
          const appDataDir = b.appDataDir || "antigravity";
          this.sessionAppDirs.set(b.sessionId, appDataDir);
          const meta = this.metaStore.get(b.sessionId);
          const existing = merged.get(b.sessionId);
          if (existing) {
            existing.source = "both";
            if (b.projectName) existing.projectName = b.projectName;
            if (b.projectPath) existing.projectPath = b.projectPath;
            if (b.projectId) existing.projectId = b.projectId;
            if (b.appDataDir) existing.appDataDir = b.appDataDir;
            if (b.isCliTemp !== undefined) existing.isCliTemp = b.isCliTemp;
            if (b.running) existing.running = true;
            if (!existing.meta.totalTokens && b.totalTokens > 0) {
              existing.meta = { ...existing.meta, totalTokens: b.totalTokens };
            }
          } else {
            merged.set(b.sessionId, {
              sessionId: b.sessionId,
              cwd: b.projectPath || this.config.defaultCwd,
              title:
                meta.customTitle ||
                (!isUntitledConversationTitle(b.title) && b.title !== b.sessionId.slice(0, 8)
                  ? b.title
                  : "") ||
                meta.autoTitle ||
                b.title,
              updatedAt: b.updatedAt,
              source: "brain",
              running:
                this.isAnyBridgeRunning(b.sessionId) ||
                this.desktopRunningSessions.has(b.sessionId) ||
                Boolean(b.running),
              appDataDir,
              projectId: b.projectId,
              projectName: b.projectName ?? "未分类项目",
              projectPath: b.projectPath,
              isCliTemp: b.isCliTemp,
              meta: {
                ...meta,
                archived: meta.archived ?? b.archived,
                totalTokens: meta.totalTokens ?? b.totalTokens,
                lastModel: meta.lastModel ?? b.model
              }
            });
          }
        }

        const nowMs = Date.now();
        for (const [sid, pending] of this.promptedDesktopSessions.entries()) {
          if (merged.has(sid) || nowMs - Date.parse(pending.createdAt) > 60 * 60 * 1000) {
            this.promptedDesktopSessions.delete(sid);
            continue;
          }
          const meta = this.metaStore.get(sid);
          merged.set(sid, {
            sessionId: sid,
            cwd: pending.cwd,
            title: meta.customTitle || pending.title,
            updatedAt: pending.createdAt,
            source: "brain",
            running:
              this.desktopRunningSessions.has(sid) ||
              this.isAnyBridgeRunning(sid),
            appDataDir: "antigravity",
            projectId: pending.projectId,
            projectName: pending.projectName,
            projectPath: pending.cwd,
            isCliTemp: false,
            meta
          });
        }

        for (const [sid, created] of this.createdDesktopMetadata.entries()) {
          if (merged.has(sid) || nowMs - Date.parse(created.createdAt) > 2 * 60 * 60 * 1000) {
            this.createdDesktopMetadata.delete(sid);
            continue;
          }
          const meta = this.metaStore.get(sid);
          if (meta.deleted || meta.archived || meta.isSideQuestion) continue;
          merged.set(sid, {
            sessionId: sid,
            cwd: created.cwd,
            title: meta.customTitle || meta.autoTitle || "新对话",
            updatedAt: created.createdAt,
            source: "brain",
            running:
              this.desktopRunningSessions.has(sid) ||
              this.isAnyBridgeRunning(sid),
            appDataDir: "antigravity",
            projectId: created.projectId,
            projectName: created.projectName,
            projectPath: created.cwd,
            isCliTemp: false,
            meta
          });
        }

        // Preserve sessions that have local or in-flight Codex turns even if desktop placeholder was empty
        for (const meta of this.metaStore.listAll()) {
          if (meta.deleted) continue;
          const isRunningCodexOrSession =
            this.desktopRunningSessions.has(meta.sessionId) ||
            this.isAnyBridgeRunning(meta.sessionId) ||
            this.inFlightPrompts.has(meta.sessionId);
          const hasCodexActivity =
            Boolean(meta.codexUpdatedAt) ||
            Boolean(meta.codexThreadId) ||
            (isCodexModel(meta.lastModel) &&
              (isRunningCodexOrSession ||
                this.codexTranscripts.readItems(meta.sessionId).length > 0));
          if (!hasCodexActivity) continue;

          const codexItems = this.codexTranscripts.readItems(meta.sessionId);
          const firstCodexUser = codexItems.find((i) => i.role === "user");
          const firstCodexAssistant = codexItems.find((i) => i.role === "assistant");
          const effectiveCodexUpdatedAt =
            meta.codexUpdatedAt ||
            codexItems[codexItems.length - 1]?.createdAt ||
            meta.lastViewedAt ||
            (meta.lastModelUpdatedAt
              ? new Date(meta.lastModelUpdatedAt).toISOString()
              : new Date().toISOString());
          const derivedTitle =
            meta.customTitle ||
            meta.autoTitle ||
            deriveAutoConversationTitle({
              userText: firstCodexUser?.content,
              assistantText: firstCodexAssistant?.content,
              imageCount: firstCodexUser?.images?.length
            }) ||
            "Codex 对话";
          const sqlEntry = sqlIndex.get(meta.sessionId);
          const liveDesk = this.liveDesktopStates.get(meta.sessionId);
          const resolvedCwd = decodeCwd(
            sqlEntry?.projectPath || meta.projectPath || this.config.defaultCwd
          );
          const fallbackProj = this.brainWatcher.getProjectForPath(resolvedCwd);
          const matchedProjByPath = !isTempWorkspacePath(resolvedCwd)
            ? projectByPath.get(path.resolve(resolvedCwd))
            : undefined;
          const resolvedProjectId =
            sqlEntry?.projectId ??
            liveDesk?.projectId ??
            meta.projectId ??
            fallbackProj?.projectId ??
            matchedProjByPath?.projectId;
          const resolvedProjectName =
            (sqlEntry && !sqlEntry.isCliTemp ? sqlEntry.projectName : undefined) ??
            meta.projectName ??
            fallbackProj?.projectName ??
            matchedProjByPath?.projectName ??
            (path.basename(resolvedCwd) || "未分类项目");

          const existing = merged.get(meta.sessionId);
          if (existing) {
            const exMs = Date.parse(existing.updatedAt);
            const cxMs = Date.parse(effectiveCodexUpdatedAt);
            if (Number.isFinite(cxMs) && (!Number.isFinite(exMs) || cxMs > exMs)) {
              existing.updatedAt = effectiveCodexUpdatedAt;
            }
            if (!existing.projectId && resolvedProjectId) {
              existing.projectId = resolvedProjectId;
            }
            if (
              (!existing.projectName || existing.projectName === "未分类项目") &&
              resolvedProjectName
            ) {
              existing.projectName = resolvedProjectName;
            }
            if (isRunningCodexOrSession) {
              existing.running = true;
            }
            if (
              !meta.customTitle &&
              derivedTitle !== "Codex 对话" &&
              (isUntitledConversationTitle(existing.title) ||
                existing.title === meta.sessionId.slice(0, 8))
            ) {
              existing.title = derivedTitle;
            }
            continue;
          }
          merged.set(meta.sessionId, {
            sessionId: meta.sessionId,
            cwd: resolvedCwd,
            title: derivedTitle,
            updatedAt: effectiveCodexUpdatedAt,
            source: "brain",
            running: isRunningCodexOrSession,
            appDataDir: "antigravity",
            projectId: resolvedProjectId,
            projectName: resolvedProjectName,
            projectPath: resolvedCwd,
            isCliTemp: false,
            meta
          });
        }

        // Also preserve orphan in-flight or disk-backed /btw side questions without parentSessionId
        for (const meta of this.metaStore.listAll()) {
          if (meta.deleted || !meta.isSideQuestion || meta.parentSessionId || merged.has(meta.sessionId)) {
            continue;
          }
          const isRunning = this.isSessionRunningNow(meta.sessionId);
          const tPath = this.brainWatcher.getTranscriptPath(meta.sessionId);
          const hasDisk = fs.existsSync(tPath);
          if (!isRunning && !hasDisk) continue;
          const resolvedCwd = meta.projectPath || this.config.defaultCwd;
          const fallbackProj = this.brainWatcher.getProjectForPath(resolvedCwd);
          let updatedAt = meta.lastViewedAt || new Date().toISOString();
          if (hasDisk) {
            try {
              updatedAt = fs.statSync(tPath).mtime.toISOString();
            } catch {
              // ignore
            }
          }
          merged.set(meta.sessionId, {
            sessionId: meta.sessionId,
            cwd: resolvedCwd,
            title: meta.customTitle || "旁路快问",
            updatedAt,
            source: "brain",
            running: isRunning,
            appDataDir: "antigravity",
            projectId: fallbackProj?.projectId,
            projectName:
              meta.projectName ??
              fallbackProj?.projectName ??
              (path.basename(resolvedCwd) || "未分类项目"),
            projectPath: resolvedCwd,
            isCliTemp: false,
            meta
          });
        }

        // Remove deleted entries first, then attach child /btw side questions onto their parent session
        for (const [sid, item] of Array.from(merged.entries())) {
          if (item.meta.deleted) {
            merged.delete(sid);
          }
        }

        const sideByParent = new Map<
          string,
          Map<
            string,
            {
              conversationId: string;
              title: string;
              running: boolean;
              updatedAt?: string;
            }
          >
        >();
        const attachedSideIds = new Set<string>();
        const attachSideQuestion = (
          parentSid: string,
          sqId: string,
          fallbackTitle?: string,
          fallbackUpdatedAt?: string
        ) => {
          if (!parentSid || !sqId || parentSid === sqId || !merged.has(parentSid)) return;
          const sqMeta = this.metaStore.get(sqId);
          if (sqMeta.deleted) return;
          const sqMerged = merged.get(sqId);
          const sqSql = sqlIndex.get(sqId);
          const sqLive = this.liveDesktopStates.get(sqId);
          const title =
            sqMeta.customTitle ||
            sqLive?.title ||
            (sqMerged?.title && sqMerged.title !== sqId.slice(0, 8) ? sqMerged.title : "") ||
            (sqSql?.title && sqSql.title !== sqId.slice(0, 8) ? sqSql.title : "") ||
            (fallbackTitle && fallbackTitle.trim()) ||
            sqId.slice(0, 8);
          const running =
            this.isSessionRunningNow(sqId) ||
            Boolean(sqMerged?.running) ||
            Boolean(sqSql?.running) ||
            Boolean(sqLive && this.isRunStateActive(sqLive.runState)) ||
            childStatusById.get(sqId) === "CASCADE_RUN_STATUS_RUNNING";
          const updatedAt =
            sqLive?.updateTime ||
            sqMerged?.updatedAt ||
            sqSql?.updatedAt ||
            sqMeta.codexUpdatedAt ||
            sqMeta.lastViewedAt ||
            fallbackUpdatedAt;
          let bucket = sideByParent.get(parentSid);
          if (!bucket) {
            bucket = new Map();
            sideByParent.set(parentSid, bucket);
          }
          bucket.set(sqId, {
            conversationId: sqId,
            title,
            running,
            ...(updatedAt ? { updatedAt } : {})
          });
          attachedSideIds.add(sqId);
        };

        for (const [parentSid, parentItem] of Array.from(merged.entries())) {
          if (parentItem.meta.isSideQuestion) continue;
          const sqFromAnn =
            sqlIndex.get(parentSid)?.sideQuestions ??
            this.brainWatcher.readAnnotationMeta(parentSid).sideQuestions;
          for (const sq of sqFromAnn ?? []) {
            attachSideQuestion(parentSid, sq.conversationId, sq.title);
          }
        }

        for (const meta of this.metaStore.listAll()) {
          if (meta.deleted || !meta.isSideQuestion || !meta.parentSessionId) continue;
          attachSideQuestion(
            meta.parentSessionId,
            meta.sessionId,
            meta.customTitle || "旁路快问",
            meta.codexUpdatedAt || meta.lastViewedAt
          );
        }

        // Hide child side questions from top-level list ONLY when attached to a visible parent;
        // orphan /btw side questions (no parentSessionId or deleted parent) remain visible directly!
        for (const sid of attachedSideIds) {
          merged.delete(sid);
        }
        for (const [sid, item] of Array.from(merged.entries())) {
          if (
            item.meta.supersededBySessionId &&
            (merged.has(item.meta.supersededBySessionId) ||
              this.metaStore.get(item.meta.supersededBySessionId).deleted)
          ) {
            merged.delete(sid);
            continue;
          }
          if (this.isAnyBridgeRunning(item.sessionId) || this.desktopRunningSessions.has(item.sessionId)) {
            item.running = true;
          }
          const live = this.liveDesktopStates.get(item.sessionId);
          const sqlMeta = sqlIndex.get(item.sessionId);
          const ann =
            sqlMeta &&
            (sqlMeta.lastUserViewMs !== undefined ||
              sqlMeta.markedAsUnread !== undefined ||
              sqlMeta.annotationMtimeMs !== undefined)
              ? {
                  lastUserViewMs: sqlMeta.lastUserViewMs,
                  markedAsUnread: sqlMeta.markedAsUnread,
                  mtimeMs: sqlMeta.annotationMtimeMs
                }
              : this.brainWatcher.readAnnotationMeta(item.sessionId);

          if (live) {
            if (!item.projectId && (live.projectId || sqlMeta?.projectId)) {
              item.projectId = live.projectId ?? sqlMeta?.projectId;
            }
            item.runState = live.runState;
            item.running =
              this.isAnyBridgeRunning(item.sessionId) ||
              this.desktopRunningSessions.has(item.sessionId) ||
              this.isRunStateActive(live.runState);
            if (live.updateTime && Date.parse(live.updateTime) > Date.parse(item.updatedAt)) {
              item.updatedAt = live.updateTime;
            }
            if (!item.meta.customTitle && (live.title || live.summary)) {
              const nonUntitledLiveTitle = !isUntitledConversationTitle(live.title)
                ? live.title?.trim()
                : undefined;
              const nonUntitledLiveSummary = !isUntitledConversationTitle(live.summary)
                ? live.summary?.trim()
                : undefined;
              const liveTitle = nonUntitledLiveTitle || nonUntitledLiveSummary;
              if (liveTitle) {
                item.title = liveTitle;
              }
            }
            item.meta = {
              ...item.meta,
              archived: live.archived ?? item.meta.archived,
              pinned: live.pinned ?? item.meta.pinned,
              starred: live.starred ?? item.meta.starred
            };
          }

          const updatedAtMs = Date.parse(item.updatedAt);
          const shouldProbeActive =
            Boolean(item.running) ||
            (Number.isFinite(updatedAtMs) && nowMs - updatedAtMs <= 2 * 60 * 60 * 1000);
          const activeSubagentCount = Math.max(
            activeSubagentsByParent.get(item.sessionId) ?? 0,
            shouldProbeActive
              ? this.brainWatcher.getActiveSubagentCount(
                  item.sessionId,
                  Boolean(item.running)
                )
              : 0
          );
          if (activeSubagentCount > 0) {
            item.activeSubagentCount = activeSubagentCount;
          }
          const activeTaskCount = shouldProbeActive
            ? this.brainWatcher.getActiveTaskCount(
                item.sessionId,
                Boolean(item.running)
              )
            : 0;
          if (activeTaskCount > 0) {
            item.activeTaskCount = activeTaskCount;
          }

          const sqBucket = sideByParent.get(sid);
          if (sqBucket && sqBucket.size > 0) {
            item.sideQuestions = Array.from(sqBucket.values()).sort((a, b) => {
              const runDiff = Number(Boolean(b.running)) - Number(Boolean(a.running));
              if (runDiff !== 0) return runDiff;
              return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
            });
          }

          item.unread = computeUnreadState({
            running: item.running,
            updatedAtMs: Date.parse(item.updatedAt),
            lastUserViewMs: ann.lastUserViewMs,
            markedAsUnread: ann.markedAsUnread,
            annotationMtimeMs: ann.mtimeMs,
            pwaLastViewedAt: item.meta.lastViewedAt,
            pwaMarkedAsUnread: item.meta.markedAsUnread,
            pwaMarkedAsUnreadAt: item.meta.markedAsUnreadAt,
            isCliTemp: item.isCliTemp,
            nowMs
          });
        }

        const list = Array.from(merged.values()).sort((a, b) => {
          const pinDiff = Number(Boolean(b.meta.pinned)) - Number(Boolean(a.meta.pinned));
          if (pinDiff !== 0) return pinDiff;
          return b.updatedAt.localeCompare(a.updatedAt);
        });
        return { sessions: list };
      }

      case "session.search": {
        const rawQuery = String(params.query ?? "").trim();
        const query = rawQuery.toLowerCase();
        const { sessions } = (await this.dispatchRpc("session.list", {})) as {
          sessions: SessionSummary[];
        };
        if (!query) return { sessions, snippets: {} };

        const ftsHits = this.brainWatcher.searchConversations(rawQuery, 100);
        const snippets: Record<string, string> = {};
        for (const [sid, snip] of ftsHits.entries()) {
          if (snip) snippets[sid] = snip;
        }

        // Also scan local Codex transcripts for full-text hits (including /btw side questions)
        for (const meta of this.metaStore.listAll()) {
          if (meta.deleted || !meta.codexUpdatedAt) continue;
          if (snippets[meta.sessionId]) continue;
          const items = this.codexTranscripts.readItems(meta.sessionId);
          for (const it of items) {
            const text = (it.content || "").trim();
            if (text && text.toLowerCase().includes(query)) {
              const idx = text.toLowerCase().indexOf(query);
              const start = Math.max(0, idx - 28);
              const end = Math.min(text.length, idx + rawQuery.length + 64);
              snippets[meta.sessionId] =
                `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ")}${end < text.length ? "…" : ""}`;
              ftsHits.set(meta.sessionId, snippets[meta.sessionId]!);
              break;
            }
          }
        }

        const matched = sessions.filter(
          (s) =>
            s.title.toLowerCase().includes(query) ||
            (s.projectName ?? "").toLowerCase().includes(query) ||
            s.cwd.toLowerCase().includes(query) ||
            s.sessionId.toLowerCase().includes(query) ||
            ftsHits.has(s.sessionId)
        );
        const seenIds = new Set(matched.map((s) => s.sessionId));

        // Surface attached /btw side questions whose title, ID, or transcript matches the query
        const knownSideIds = new Set<string>();
        for (const meta of this.metaStore.listAll()) {
          if (!meta.deleted && meta.isSideQuestion) {
            knownSideIds.add(meta.sessionId);
          }
        }
        for (const parent of sessions) {
          for (const sq of parent.sideQuestions ?? []) {
            knownSideIds.add(sq.conversationId);
            if (seenIds.has(sq.conversationId)) continue;
            const sqMeta = this.metaStore.get(sq.conversationId);
            if (sqMeta.deleted) continue;
            const sqMatches =
              sq.title.toLowerCase().includes(query) ||
              sq.conversationId.toLowerCase().includes(query) ||
              ftsHits.has(sq.conversationId);
            if (!sqMatches) continue;
            seenIds.add(sq.conversationId);
            matched.push({
              sessionId: sq.conversationId,
              cwd: sqMeta.projectPath || parent.cwd,
              title: sqMeta.customTitle || sq.title || sq.conversationId.slice(0, 8),
              updatedAt: sq.updatedAt || parent.updatedAt,
              source: "brain",
              running: Boolean(sq.running),
              appDataDir: parent.appDataDir || "antigravity",
              projectId: parent.projectId,
              projectName: sqMeta.projectName ?? parent.projectName ?? "未分类项目",
              projectPath: sqMeta.projectPath || parent.projectPath || parent.cwd,
              isCliTemp: parent.isCliTemp,
              meta: {
                ...sqMeta,
                isSideQuestion: true,
                parentSessionId: sqMeta.parentSessionId ?? parent.sessionId
              }
            });
          }
        }

        // Backfill older FTS hits beyond the 200-item session.list window (including disk-only / Codex-only transcripts and Desktop side questions)
        const { summaries: sqlIndex, childIds } = this.brainWatcher.getSqliteSnapshot();
        for (const s of sqlIndex.values()) {
          for (const sq of s.sideQuestions ?? []) {
            knownSideIds.add(sq.conversationId);
          }
        }
        for (const [sid] of ftsHits.entries()) {
          const isSide = knownSideIds.has(sid);
          if (seenIds.has(sid) || (childIds.has(sid) && !isSide)) continue;
          const meta = this.metaStore.get(sid);
          if (meta.deleted || meta.supersededBySessionId) continue;
          const sqlMeta = sqlIndex.get(sid);
          if (sqlMeta) {
            if ((sqlMeta.isChild && !isSide) || sqlMeta.isEmptyPlaceholder) continue;
            seenIds.add(sid);
            matched.push({
              sessionId: sid,
              cwd: sqlMeta.projectPath || meta.projectPath || this.config.defaultCwd,
              title: meta.customTitle || sqlMeta.title,
              updatedAt: sqlMeta.updatedAt,
              source: "brain",
              running: Boolean(sqlMeta.running),
              appDataDir: sqlMeta.appDataDir || "antigravity",
              projectId: sqlMeta.projectId,
              projectName: sqlMeta.projectName ?? meta.projectName ?? "未分类项目",
              projectPath: sqlMeta.projectPath || meta.projectPath,
              isCliTemp: sqlMeta.isCliTemp,
              meta: {
                ...meta,
                archived: meta.archived ?? sqlMeta.archived
              }
            });
            continue;
          }

          const tPath = this.brainWatcher.getTranscriptPath(sid);
          const hasDiskTranscript = fs.existsSync(tPath);
          if (!hasDiskTranscript && !meta.codexUpdatedAt) continue;
          let updatedAt = meta.codexUpdatedAt || new Date().toISOString();
          let diskTitle = "";
          if (hasDiskTranscript) {
            try {
              updatedAt = fs.statSync(tPath).mtime.toISOString();
              const page = this.brainWatcher.readTranscript(sid, 4);
              const firstUser = page.items.find((it) => it.role === "user" && it.content.trim());
              if (firstUser) {
                diskTitle = firstUser.content.trim().replace(/\s+/g, " ").slice(0, 48);
              }
            } catch {
              // ignore unreadable transcript
            }
          }
          const resolvedCwd = meta.projectPath || this.config.defaultCwd;
          const proj = this.brainWatcher.getProjectForPath(resolvedCwd);
          seenIds.add(sid);
          matched.push({
            sessionId: sid,
            cwd: resolvedCwd,
            title: meta.customTitle || diskTitle || snippets[sid]?.slice(0, 36) || sid.slice(0, 8),
            updatedAt,
            source: "brain",
            running: this.isSessionRunningNow(sid),
            appDataDir: this.resolveSessionAppDataDir(sid),
            projectId: proj?.projectId,
            projectName:
              meta.projectName ?? proj?.projectName ?? (path.basename(resolvedCwd) || "未分类项目"),
            projectPath: meta.projectPath,
            meta
          });
        }

        return { sessions: matched, snippets };
      }

      case "session.create": {
        const cwd = decodeCwd(String(params.cwd ?? this.config.defaultCwd));
        const policy = params.execPolicy as ExecPolicy | undefined;
        const requestedModel =
          typeof params.model === "string" && params.model.trim()
            ? params.model.trim()
            : "";
        const requestedThought = params.thoughtLevel as ThoughtLevel | undefined;
        const parsedReq = requestedModel ? parseModelAndThought(requestedModel) : null;
        const resolvedBaseModel = requestedModel
          ? isCodexModel(requestedModel)
            ? normalizeCodexModelId(requestedModel)
            : (parsedReq?.model ?? requestedModel)
          : undefined;
        const rawResolvedThought: ThoughtLevel | undefined =
          requestedThought ?? parsedReq?.thoughtLevel;
        const resolvedThought: ThoughtLevel | undefined = resolvedBaseModel
          ? clampThoughtLevel(resolvedBaseModel, rawResolvedThought, this.availableFullModelIds)
          : rawResolvedThought;

        const explicitProjectId =
          typeof params.projectId === "string" && params.projectId.trim()
            ? params.projectId.trim()
            : undefined;
        const rawInitialTitle =
          typeof params.title === "string" && params.title.trim() ? params.title.trim() : "";
        const cleanInitialTitle = rawInitialTitle
          ? deriveAutoConversationTitle({ userText: rawInitialTitle })
          : "";
        const { projectByPath } = this.brainWatcher.getSqliteSnapshot();
        const projectInfo = this.brainWatcher.getProjectForPath(cwd);
        const resolvedProjectId =
          explicitProjectId ??
          projectInfo?.projectId ??
          projectByPath.get(path.resolve(cwd))?.projectId;
        const resolvedProjectName =
          projectInfo?.projectName ??
          projectByPath.get(path.resolve(cwd))?.projectName ??
          (path.basename(cwd) || "新项目");

        if (await this.desktopBridge.isAvailable()) {
          this.lastDesktopBridgeAvailable = true;
          try {
            const created = await this.desktopBridge.createConversation({
              projectId: resolvedProjectId,
              ...(cleanInitialTitle ? { title: cleanInitialTitle } : {})
            });
            if (UUID_RE.test(created.conversationId)) {
              const sid = created.conversationId;
              this.sessionAppDirs.set(sid, "antigravity");
              this.createdDesktopMetadata.set(sid, {
                cwd,
                projectId: created.projectId || resolvedProjectId,
                projectName: resolvedProjectName,
                createdAt: new Date().toISOString()
              });
              const effectivePolicy: ExecPolicy =
                resolvedBaseModel && isCodexModel(resolvedBaseModel) && policy === "ask"
                  ? "auto"
                  : (policy ?? this.config.defaultExecPolicy);
              const effectiveProjectId = created.projectId || resolvedProjectId;
              const metaPatch: Partial<SessionMeta> = {
                execPolicy: effectivePolicy,
                ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
                projectName: resolvedProjectName,
                projectPath: cwd,
                ...(cleanInitialTitle ? { autoTitle: cleanInitialTitle } : {})
              };
              if (cleanInitialTitle) {
                this.syncedDesktopAutoTitles.set(sid, cleanInitialTitle);
              }
              if (resolvedBaseModel || resolvedThought) {
                metaPatch.lastModelUpdatedAt = Date.now();
                if (resolvedBaseModel) metaPatch.lastModel = resolvedBaseModel;
                if (resolvedThought) metaPatch.lastThoughtLevel = resolvedThought;
              }
              this.metaStore.update(sid, metaPatch);
              if (resolvedBaseModel && !isCodexModel(resolvedBaseModel)) {
                this.desktopSessionModels.set(
                  sid,
                  resolveFullModelId(
                    resolvedBaseModel,
                    resolvedThought ?? "high",
                    this.availableFullModelIds
                  )
                );
              }
              void this.broadcastEvent("sessions.changed", { ts: Date.now() });
              const cfg = this.buildDesktopSessionConfig(
                sid,
                resolvedBaseModel && isCodexModel(resolvedBaseModel) ? "codex" : "desktop"
              );
              return { config: cfg, cwd, via: "desktop", projectId: resolvedProjectId };
            }
          } catch (err) {
            console.warn(
              "[agy-link-daemon] Desktop createConversation fallback to ACP:",
              err instanceof Error ? err.message : err
            );
          }
        }

        const bridge = this.getAcpBridge("antigravity");
        let cfg = await bridge.createSession(cwd, policy);
        this.sessionAppDirs.set(cfg.sessionId, "antigravity");
        const acpMetaPatch: Partial<SessionMeta> = {
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          projectName: resolvedProjectName,
          projectPath: cwd,
          ...(cleanInitialTitle ? { autoTitle: cleanInitialTitle } : {})
        };
        if (resolvedBaseModel || resolvedThought) {
          acpMetaPatch.lastModelUpdatedAt = Date.now();
          if (resolvedBaseModel) acpMetaPatch.lastModel = resolvedBaseModel;
          if (resolvedThought) acpMetaPatch.lastThoughtLevel = resolvedThought;
        }
        this.metaStore.update(cfg.sessionId, acpMetaPatch);
        if (resolvedBaseModel && !isCodexModel(resolvedBaseModel)) {
          const supported = getSupportedThoughtLevels(
            resolvedBaseModel,
            this.availableFullModelIds
          );
          try {
            cfg = await bridge.setConfig(
              cfg.sessionId,
              {
                model: resolveFullModelId(
                  resolvedBaseModel,
                  resolvedThought ?? "high",
                  this.availableFullModelIds
                ),
                ...(supported.length > 0 && resolvedThought
                  ? { thoughtLevel: resolvedThought }
                  : {}),
                ...(policy ? { execPolicy: policy } : {})
              },
              { strictMode: policy === "plan" }
            );
          } catch {
            // Best-effort initial model apply on ACP session
          }
        }
        return {
          config: this.mergeConfigWithTranscriptTruth(cfg.sessionId, cfg),
          cwd,
          via: "acp",
          projectId: resolvedProjectId
        };
      }

      case "session.load": {
        const sessionId = String(params.sessionId ?? "");
        const cwd = String(params.cwd ?? this.config.defaultCwd);
        const autoWatch = params.watch !== false;
        if (Date.now() - this.lastDesktopSyncAt > 1200) {
          void this.syncDesktopStatesNow().catch(() => undefined);
        }
        if (UUID_RE.test(sessionId)) {
          const prevMeta = this.metaStore.get(sessionId);
          const prevViewedMs = prevMeta.lastViewedAt ? Date.parse(prevMeta.lastViewedAt) : 0;
          const shouldBroadcast =
            prevMeta.markedAsUnread === true ||
            !Number.isFinite(prevViewedMs) ||
            Date.now() - prevViewedMs > 5000;
          this.metaStore.update(sessionId, {
            lastViewedAt: new Date().toISOString(),
            markedAsUnread: false,
            markedAsUnreadAt: Date.now()
          });
          if (shouldBroadcast) {
            void this.broadcastEvent("sessions.changed", { ts: Date.now() });
          }
        }

        const maxTurns =
          typeof params.maxTurns === "number" && Number.isFinite(params.maxTurns)
            ? Math.max(1, Math.min(50, Math.floor(params.maxTurns)))
            : 15;
        const buildCursorTranscriptAndWatch = (effRunning: boolean) => {
          const ownSnap = this.brainWatcher.readTranscript(sessionId, maxTurns);
          const codexItemsAll = this.codexTranscripts.readItems(sessionId);
          const windowRes = buildCodexAwareTranscriptWindow({
            ownSnap,
            codexItemsAll,
            maxTurns
          });
          const mergedAll = windowRes.hasMoreHistory
            ? windowRes.items
            : this.prependContinuedAncestors(
                sessionId,
                windowRes.items,
                Math.max(250, windowRes.items.length + 100)
              );
          const transcript = this.mergeLiveTurnIntoTranscript(
            sessionId,
            mergedAll,
            effRunning
          );
          let watchToken: string | undefined;
          if (autoWatch) {
            const sub = this.subscribeClientToBrainWatch(fromClientId, sessionId, {
              skipInitial: true,
              afterOffset: ownSnap.byteOffset,
              afterLineIdx: ownSnap.lineCount,
              afterTurnAnchorOffset: ownSnap.turnAnchorOffset,
              afterTurnAnchorLineIdx: ownSnap.turnAnchorLineIdx,
              lastUserPrompt: ownSnap.lastUserPrompt
            });
            watchToken = sub.watchToken;
          }
          const snapshotRev = ++this.brainEmitSeq;
          return {
            transcript: compactInitialTranscriptWireItems(transcript, {
              fastInitial: maxTurns <= 8
            }),
            watching: autoWatch,
            watchToken,
            snapshotRev,
            hasMoreHistory: windowRes.hasMoreHistory,
            oldestLineIdx: windowRes.oldestLineIdx,
            // When this snapshot was taken, on this computer's clock. Lets the phone tell
            // whether a list entry's `updatedAt` is already covered by what it just loaded.
            serverTime: Date.now()
          };
        };

        const runningNow = this.isSessionRunningNow(sessionId);
        if (
          UUID_RE.test(sessionId) &&
          this.resolveSessionAppDataDir(sessionId) === "antigravity" &&
          (await this.desktopBridge.isAvailable())
        ) {
          try {
            const st = await this.desktopBridge.getConversationState(sessionId);
            if (st.exists) {
              this.lastDesktopBridgeAvailable = true;
              const effRunning = runningNow || this.isRunStateActive(st.runState);
              return {
                config: this.buildDesktopSessionConfig(sessionId, "desktop"),
                via: "desktop",
                running: effRunning,
                ...buildCursorTranscriptAndWatch(effRunning)
              };
            }
          } catch {
            // Fall through to ACP load on transient desktop bridge error
          }
        }
        if (
          UUID_RE.test(sessionId) &&
          this.resolveSessionAppDataDir(sessionId) === "antigravity-cli" &&
          this.brainWatcher.readTranscript(sessionId, 1).items.length > 0
        ) {
          return {
            config: this.buildDesktopSessionConfig(sessionId),
            via: "brain",
            running: runningNow,
            ...buildCursorTranscriptAndWatch(runningNow)
          };
        }
        try {
          const { cfg } = await this.loadSessionSmart(sessionId, cwd);
          const syncedCfg = this.mergeConfigWithTranscriptTruth(sessionId, cfg);
          return {
            config: syncedCfg,
            via: "acp",
            running: runningNow,
            ...buildCursorTranscriptAndWatch(runningNow)
          };
        } catch (err) {
          const meta = this.metaStore.get(sessionId);
          if (
            meta.codexUpdatedAt ||
            isCodexModel(meta.lastModel) ||
            this.codexTranscripts.readItems(sessionId).length > 0
          ) {
            return {
              config: this.buildDesktopSessionConfig(sessionId),
              via: "codex",
              running: runningNow,
              ...buildCursorTranscriptAndWatch(runningNow)
            };
          }
          if (this.brainWatcher.readTranscript(sessionId, 1).items.length > 0) {
            return {
              config: this.buildDesktopSessionConfig(sessionId),
              via: "brain",
              running: runningNow,
              ...buildCursorTranscriptAndWatch(runningNow)
            };
          }
          throw err;
        }
      }

      case "session.history": {
        const sessionId = String(params.sessionId ?? "").trim();
        if (!sessionId) {
          throw new Error("Missing sessionId");
        }
        const beforeLineIdx = Number(params.beforeLineIdx ?? -1);
        if (!Number.isFinite(beforeLineIdx) || beforeLineIdx < 0) {
          return { items: [], oldestLineIdx: 0, hasMoreHistory: false };
        }
        const rawMax = Number(params.maxTurns ?? 25);
        const maxTurns = Number.isFinite(rawMax)
          ? Math.min(50, Math.max(5, Math.floor(rawMax)))
          : 25;
        const codexItemsAll = this.codexTranscripts.readItems(sessionId);
        if (!fs.existsSync(this.brainWatcher.getTranscriptPath(sessionId))) {
          if (codexItemsAll.length === 0) {
            return { items: [], oldestLineIdx: 0, hasMoreHistory: false };
          }
          const endIdx = Math.max(0, Math.min(beforeLineIdx, codexItemsAll.length));
          const startIdx = Math.max(0, endIdx - maxTurns * 2);
          const rawPage = codexItemsAll.slice(startIdx, endIdx);
          return {
            items: compactInitialTranscriptWireItems(rawPage, {
              fastInitial: true,
              includeLatestImages: false
            }),
            oldestLineIdx: startIdx,
            hasMoreHistory: startIdx > 0
          };
        }
        const page = this.brainWatcher.readTranscriptHistory(
          sessionId,
          beforeLineIdx,
          maxTurns
        );
        const withCodex = mergeCodexItemsIntoHistoryPage({
          pageItems: page.items,
          hasMoreHistory: page.hasMoreHistory,
          codexItemsAll
        });
        const items =
          !page.hasMoreHistory && page.oldestLineIdx === 0
            ? this.prependContinuedAncestors(
                sessionId,
                withCodex,
                Math.max(250, withCodex.length + 100)
              )
            : withCodex;
        return {
          items: compactInitialTranscriptWireItems(items, {
            fastInitial: true,
            includeLatestImages: false
          }),
          oldestLineIdx: page.oldestLineIdx,
          hasMoreHistory: page.hasMoreHistory
        };
      }

      case "session.prompt": {
        const sessionId = String(params.sessionId ?? "");
        if (this.isSessionActivelyRunning(sessionId)) {
          throw new Error(
            "当前会话正在执行上一轮任务，请等待完成、加入排队或先点击停止"
          );
        }
        // Reserve synchronously BEFORE the first `await` so concurrent prompts on the same session
        // cannot both pass `isSessionActivelyRunning` and race into `sendPromptSmart`.
        this.inFlightPrompts.add(sessionId);
        let handedOffInFlight = false;
        try {
          const rawText = String(params.text ?? "");
          const images = (params.images ?? []) as PromptImage[];
          const attachments = (params.attachments ?? []) as PromptFileAttachment[];
          const docUploadDir = path.join(
            this.brainWatcher.getBrainDir(),
            UUID_RE.test(sessionId) ? path.basename(sessionId) : "shared-uploads",
            ".user_uploaded"
          );
          const { promptText: text, displayText } = formatPromptWithAttachments(
            rawText,
            attachments,
            { uploadDir: docUploadDir }
          );
          const cwd = typeof params.cwd === "string" ? params.cwd : this.config.defaultCwd;

          // Approving a Plan/Artifact ("Proceed") automatically exits read-only "plan" mode
          const currentMeta = this.metaStore.get(sessionId);
          if (
            !currentMeta.isSideQuestion &&
            (currentMeta.execPolicy ?? this.config.defaultExecPolicy) === "plan" &&
            isArtifactProceedPrompt(rawText)
          ) {
            // Back to what the session used before planning (or the configured default), not
            // straight to "auto": approving a plan is not approving every later command unseen.
            const afterPlan: ExecPolicy =
              currentMeta.execPolicyBeforePlan && currentMeta.execPolicyBeforePlan !== "plan"
                ? currentMeta.execPolicyBeforePlan
                : this.config.defaultExecPolicy !== "plan"
                  ? this.config.defaultExecPolicy
                  : "ask";
            this.metaStore.update(sessionId, { execPolicy: afterPlan });
            for (const b of this.acpBridges.values()) {
              if (b.hasSessionLoaded(sessionId)) {
                await b
                  .setConfig(sessionId, { execPolicy: afterPlan }, { strictMode: false })
                  .catch(() => undefined);
              }
            }
            void this.broadcastEvent("session.event", {
              sessionId,
              kind: "config_update",
              config: this.buildDesktopSessionConfig(sessionId)
            });
          }

          const sel = this.resolveSessionModelSelection(sessionId);
          const alreadyStartedLocally =
            this.liveTurns.has(sessionId) ||
            this.desktopRunningSessions.has(sessionId) ||
            this.isAnyBridgeRunning(sessionId) ||
            Boolean(this.metaStore.get(sessionId).supersededBySessionId);

          if (
            !alreadyStartedLocally &&
            (text.trim().length > 0 || images.length > 0) &&
            !isCodexModel(sel.model) &&
            UUID_RE.test(sessionId) &&
            this.resolveSessionAppDataDir(sessionId) === "antigravity" &&
            (await this.desktopBridge.isAvailable())
          ) {
            try {
              const st = await this.desktopBridge.getConversationState(sessionId);
              if (st.exists && this.isRunStateActive(st.runState)) {
                const ownPriorItems = this.readOwnMergedTranscript(sessionId, 250);
                const fullPriorItems = this.prependContinuedAncestors(sessionId, ownPriorItems, 250);
                const pendingQuestions = extractUnansweredAskQuestions(fullPriorItems);
                if (pendingQuestions && pendingQuestions.length > 0) {
                  const origMeta = this.metaStore.get(sessionId);
                  const sqlMeta = this.brainWatcher.getSqliteSnapshot().summaries.get(sessionId);
                  const resolvedCwd = decodeCwd(
                    origMeta.projectPath || sqlMeta?.projectPath || cwd || this.config.defaultCwd
                  );
                  const fallbackProj = this.brainWatcher.getProjectForPath(resolvedCwd);
                  const projectId = st.projectId || sqlMeta?.projectId || fallbackProj?.projectId;
                  const projectName =
                    origMeta.projectName ||
                    sqlMeta?.projectName ||
                    fallbackProj?.projectName ||
                    (path.basename(resolvedCwd) || "未分类项目");
                  const origTitle =
                    origMeta.customTitle ||
                    st.title ||
                    sqlMeta?.title ||
                    (text.trim().replace(/\s+/g, " ").slice(0, 40) || "对话");

                  const created = await this.desktopBridge.createConversation({
                    projectId,
                    title: origTitle
                  });
                  if (UUID_RE.test(created.conversationId)) {
                    const newSid = created.conversationId;
                    const nowMs = Date.now();
                    const nowIso = new Date(nowMs).toISOString();
                    this.sessionAppDirs.set(newSid, "antigravity");

                    const fullModel =
                      sel.explicitFullModel ??
                      resolveFullModelId(sel.model, sel.thoughtLevel, this.availableFullModelIds);
                    this.desktopSessionModels.set(newSid, fullModel);

                    const ancestorPrefix = `cont-${sessionId.slice(0, 8)}-`;
                    const snapshotAncestors = fullPriorItems.map((it) => ({
                      ...it,
                      id: it.id.startsWith("cont-") ? it.id : `${ancestorPrefix}${it.id}`
                    }));
                    this.saveContinuedSnapshot(newSid, snapshotAncestors);

                    this.metaStore.update(newSid, {
                      customTitle: origMeta.customTitle,
                      starred: origMeta.starred,
                      pinned: origMeta.pinned,
                      archived: false,
                      execPolicy: origMeta.execPolicy ?? this.config.defaultExecPolicy,
                      projectName,
                      projectPath: resolvedCwd,
                      lastModel: sel.model,
                      lastThoughtLevel: sel.thoughtLevel,
                      lastModelUpdatedAt: nowMs,
                      lastViewedAt: nowIso,
                      continuedFromSessionId: sessionId,
                      continuedFromCount: ownPriorItems.length,
                      continuedContextDelivered: false
                    });

                    this.brainWatcher.unwatch(sessionId);
                    this.liveDesktopStates.delete(sessionId);
                    this.promptedDesktopSessions.delete(sessionId);
                    const oldRun = this.desktopRunningSessions.get(sessionId);
                    if (oldRun?.timer) clearTimeout(oldRun.timer);
                    this.desktopRunningSessions.delete(sessionId);

                    let retiredPatch: Partial<SessionMeta> = {
                      supersededBySessionId: newSid
                    };
                    try {
                      await this.desktopBridge.deleteConversation(sessionId);
                      retiredPatch = {
                        supersededBySessionId: newSid,
                        deleted: true,
                        archived: true,
                        pinned: false,
                        starred: false,
                        markedAsUnread: false
                      };
                    } catch (delErr) {
                      console.warn(
                        "[agy-link-daemon] Failed to delete superseded desktop session, falling back to archive:",
                        delErr instanceof Error ? delErr.message : delErr
                      );
                      try {
                        await this.desktopBridge.updateConversation(sessionId, {
                          archived: true
                        });
                        retiredPatch = {
                          supersededBySessionId: newSid,
                          archived: true,
                          markedAsUnread: false
                        };
                      } catch (archErr) {
                        console.warn(
                          "[agy-link-daemon] Failed to archive superseded desktop session:",
                          archErr instanceof Error ? archErr.message : archErr
                        );
                      }
                    }
                    this.metaStore.update(sessionId, retiredPatch);

                    this.promptedDesktopSessions.set(newSid, {
                      cwd: resolvedCwd,
                      projectId: created.projectId || projectId,
                      projectName,
                      title: origTitle,
                      createdAt: nowIso
                    });

                    this.liveTurns.set(newSid, {
                      id: `live-${nowMs}`,
                      startedAt: nowMs,
                      userMessage: {
                        id: `live-u-${nowMs}`,
                        text: displayText,
                        images: images.length > 0 ? images : undefined,
                        createdAt: nowIso
                      },
                      thinking: "",
                      content: "",
                      toolCalls: [],
                      model: sel.model,
                      via: "desktop"
                    });

                    void this.broadcastEvent("sessions.changed", { ts: nowMs });

                    const relayedPrompt = formatContinuedRelayPrompt(text, fullPriorItems, {
                      pendingQuestions,
                      sourceHint: "continue"
                    });

                    this.inFlightPrompts.add(newSid);
                    const relayTimer = setTimeout(() => {
                      void this.sendPromptSmart(newSid, {
                        text: relayedPrompt,
                        displayText,
                        images,
                        cwd: resolvedCwd
                      }).finally(() => {
                        this.inFlightPrompts.delete(newSid);
                        if (!this.desktopRunningSessions.has(newSid) && !this.isAnyBridgeRunning(newSid)) {
                          this.liveTurns.delete(newSid);
                        }
                      });
                    }, 60);
                    relayTimer.unref();

                    return {
                      started: true,
                      sessionId: newSid,
                      relayedFromSessionId: sessionId,
                      config: this.buildDesktopSessionConfig(newSid)
                    };
                  }
                }
              }
            } catch (err) {
              console.warn(
                "[agy-link-daemon] Seamless relay for desktop ask_question failed, falling back:",
                err instanceof Error ? err.message : err
              );
            }
          }

          if (
            !alreadyStartedLocally &&
            (text.trim().length > 0 || images.length > 0 || attachments.length > 0) &&
            !isCodexModel(sel.model) &&
            this.isCodexOnlyUnbackedSession(sessionId)
          ) {
            const handoff = await this.handoffCodexOnlySessionToAntigravity(
              sessionId,
              {
                text,
                displayText,
                images,
                cwd,
                model: sel.model,
                thoughtLevel: sel.thoughtLevel,
                explicitFullModel: sel.explicitFullModel
              }
            );
            if (handoff) {
              return handoff;
            }
          }

          const prePromptMeta = this.metaStore.get(sessionId);
          const hasPriorHistory = this.hasPriorConversationHistory(sessionId);
          const establishedTitle = this.getEstablishedNonPlaceholderTitle(sessionId);
          const canAutoNameFirstTurn =
            !prePromptMeta.customTitle && !hasPriorHistory && !establishedTitle;

          let effectiveAutoTitle = prePromptMeta.autoTitle || "";
          if (canAutoNameFirstTurn) {
            const prevAuto = prePromptMeta.autoTitle?.trim() || "";
            const autoTitleCandidate = deriveAutoConversationTitle({
              userText: rawText,
              attachmentNames: attachments.map((a) => a.name),
              imageCount: images.length
            });
            if (
              autoTitleCandidate &&
              (!prevAuto ||
                (isGenericMediaPlaceholderTitle(prevAuto) &&
                  !isGenericMediaPlaceholderTitle(autoTitleCandidate)))
            ) {
              this.metaStore.update(sessionId, { autoTitle: autoTitleCandidate });
              effectiveAutoTitle = autoTitleCandidate;
            } else if (!effectiveAutoTitle && autoTitleCandidate) {
              effectiveAutoTitle = autoTitleCandidate;
            }
            const liveDesktopEntry = this.liveDesktopStates.get(sessionId);
            const needsDesktopTitleSync =
              UUID_RE.test(sessionId) &&
              Boolean(effectiveAutoTitle) &&
              (isCodexModel(sel.model) ||
                (this.metaStore.get(sessionId).execPolicy ?? this.config.defaultExecPolicy) ===
                  "plan" ||
                Boolean(
                  liveDesktopEntry &&
                    isUntitledConversationTitle(liveDesktopEntry.title) &&
                    !liveDesktopEntry.summary?.trim()
                ));
            if (needsDesktopTitleSync) {
              void this.syncAutoTitleToDesktop(sessionId, effectiveAutoTitle, {
                allowUpgradeFrom: prevAuto || undefined
              });
            }
          }

          if (
            UUID_RE.test(sessionId) &&
            (text.trim().length > 0 || images.length > 0 || attachments.length > 0)
          ) {
            const created = this.createdDesktopMetadata.get(sessionId);
            this.createdDesktopMetadata.delete(sessionId);
            const sqlSnap = this.brainWatcher.getSqliteSnapshot();
            const sqlEntry = sqlSnap.summaries.get(sessionId);
            const alreadyInSql = Boolean(sqlEntry && !sqlEntry.isEmptyPlaceholder);
            if (!alreadyInSql && (created || (await this.desktopBridge.isAvailable()))) {
              const resolvedCwd = created?.cwd || decodeCwd(cwd);
              const fallbackProj = this.brainWatcher.getProjectForPath(resolvedCwd);
              const matchedByPath = !isTempWorkspacePath(resolvedCwd)
                ? sqlSnap.projectByPath.get(path.resolve(resolvedCwd))
                : undefined;
              const title =
                prePromptMeta.customTitle ||
                establishedTitle ||
                effectiveAutoTitle ||
                "新对话";
              this.promptedDesktopSessions.set(sessionId, {
                cwd: resolvedCwd,
                projectId:
                  created?.projectId ??
                  prePromptMeta.projectId ??
                  sqlEntry?.projectId ??
                  fallbackProj?.projectId ??
                  matchedByPath?.projectId,
                projectName:
                  created?.projectName ??
                  this.metaStore.get(sessionId).projectName ??
                  fallbackProj?.projectName ??
                  matchedByPath?.projectName ??
                  (path.basename(resolvedCwd) || "新项目"),
                title,
                createdAt: new Date().toISOString()
              });
              void this.broadcastEvent("sessions.changed", { ts: Date.now() });
            }
          }
          const promptNow = Date.now();
          this.liveTurns.set(sessionId, {
            id: `live-${promptNow}`,
            startedAt: promptNow,
            userMessage: {
              id: `live-u-${promptNow}`,
              text: displayText,
              images: images.length > 0 ? images : undefined,
              createdAt: new Date(promptNow).toISOString()
            },
            thinking: "",
            content: "",
            toolCalls: [],
            model: sel.model
          });
          // Broadcast user message to other paired clients for instant multi-device sync
          void this.broadcastEvent("session.event", {
            sessionId,
            kind: "user_message",
            text: displayText,
            images,
            originClientId: fromClientId,
            createdAt: new Date().toISOString()
          });
          const effectivePrompt = this.prepareInteractivePrompt(sessionId, text);
          handedOffInFlight = true;
          const promptTask = this.sendPromptSmart(sessionId, {
            text: effectivePrompt,
            displayText,
            images,
            cwd
          });
          void promptTask.finally(() => {
            this.inFlightPrompts.delete(sessionId);
            if (!this.desktopRunningSessions.has(sessionId) && !this.isAnyBridgeRunning(sessionId)) {
              this.liveTurns.delete(sessionId);
            }
          });
          const { sessionId: _unused } = { sessionId };
          return { started: true, sessionId };
        } finally {
          if (!handedOffInFlight) {
            this.inFlightPrompts.delete(sessionId);
          }
        }
      }

      case "session.btw": {
        const parentSessionId =
          typeof params.parentSessionId === "string" ? params.parentSessionId.trim() : "";
        const question = typeof params.question === "string" ? params.question.trim() : "";
        const images = (params.images ?? []) as PromptImage[];
        const attachments = (params.attachments ?? []) as PromptFileAttachment[];
        if (!question && images.length === 0 && attachments.length === 0) {
          throw new Error("请在 /btw 后输入问题内容");
        }
        const rawCwd =
          typeof params.cwd === "string" && params.cwd.trim()
            ? params.cwd.trim()
            : this.config.defaultCwd;
        const parentMeta = UUID_RE.test(parentSessionId)
          ? this.metaStore.get(parentSessionId)
          : undefined;
        const parentSql = UUID_RE.test(parentSessionId)
          ? this.brainWatcher.getSqliteSnapshot().summaries.get(parentSessionId)
          : undefined;
        const resolvedCwd = decodeCwd(
          parentMeta?.projectPath || parentSql?.projectPath || rawCwd
        );
        const explicitProjectId =
          typeof params.projectId === "string" && params.projectId.trim()
            ? params.projectId.trim()
            : undefined;
        const projInfo = this.brainWatcher.getProjectForPath(resolvedCwd);
        const resolvedProjectId =
          explicitProjectId || parentSql?.projectId || projInfo?.projectId;
        const resolvedProjectName =
          parentMeta?.projectName ||
          parentSql?.projectName ||
          projInfo?.projectName ||
          (path.basename(resolvedCwd) || "未分类项目");

        const requestedModel =
          typeof params.model === "string" && params.model.trim()
            ? params.model.trim()
            : "";
        const parentSel = UUID_RE.test(parentSessionId)
          ? this.resolveSessionModelSelection(parentSessionId)
          : { model: "gemini-4-neon", thoughtLevel: "high" as ThoughtLevel };
        const parsedReq = requestedModel ? parseModelAndThought(requestedModel) : null;
        const baseModel = requestedModel
          ? isCodexModel(requestedModel)
            ? normalizeCodexModelId(requestedModel)
            : (parsedReq?.model ?? requestedModel)
          : parentSel.model;
        const thoughtLevel: ThoughtLevel =
          parsedReq?.thoughtLevel ?? parentSel.thoughtLevel ?? "high";
        const fullModel =
          !isCodexModel(baseModel)
            ? resolveFullModelId(baseModel, thoughtLevel, this.availableFullModelIds)
            : normalizeCodexModelId(baseModel);

        let contextSnippet = "";
        if (UUID_RE.test(parentSessionId)) {
          try {
            const recent = this.readMergedTranscript(parentSessionId, 8).filter(
              (m) => m.role === "user" || m.role === "assistant"
            );
            const lines: string[] = [];
            let totalChars = 0;
            for (const m of recent.slice(-6)) {
              const label = m.role === "user" ? "[用户]" : "[AI]";
              const text = (m.content || "").trim().slice(0, 900);
              if (!text) continue;
              if (totalChars + text.length > 4200) break;
              totalChars += text.length;
              lines.push(`${label}: ${text}`);
            }
            if (lines.length > 0) {
              contextSnippet = `以下是当前主对话的近期上下文摘录（仅供参考）：\n${lines.join("\n\n")}\n\n`;
            }
          } catch {
            // ignore parent transcript read error
          }
        }

        const sideUploadDir = path.join(
          this.brainWatcher.getBrainDir(),
          UUID_RE.test(parentSessionId) ? path.basename(parentSessionId) : "shared-uploads",
          ".user_uploaded"
        );
        const {
          promptText: questionWithAttachments,
          displayText: displayWithAttachments
        } = formatPromptWithAttachments(question, attachments, {
          uploadDir: sideUploadDir
        });
        const displayQuestion =
          displayWithAttachments.trim() ||
          (images.length > 0 ? "（附带图片提问）" : "（附带文件提问）");
        const titleSeed =
          question ||
          (attachments[0]?.name ? `[已附文件: ${attachments[0].name}]` : displayQuestion);
        const shortTitle = `旁路：${titleSeed.replace(/\s+/g, " ").slice(0, 26)}`;
        const wrappedPrompt =
          `[旁路分支提问 / Side Question]\n` +
          `请针对末尾的「旁路问题」仅做只读检索、分析与简明作答，切勿修改任何代码文件、配置或外部状态。\n` +
          contextSnippet +
          `旁路问题：${questionWithAttachments.trim() || displayQuestion}`;

        const nowMs = Date.now();
        if (isCodexModel(baseModel)) {
          if (!this.codexBridge.detectStatus().available) {
            throw new Error("当前设备未检测到已登录或已配置的 Codex CLI");
          }
          const sideSid = crypto.randomUUID();
          const sideCodexModel = normalizeCodexModelId(baseModel);
          this.metaStore.update(sideSid, {
            isSideQuestion: true,
            ...(UUID_RE.test(parentSessionId) ? { parentSessionId } : {}),
            customTitle: shortTitle,
            projectName: resolvedProjectName,
            projectPath: resolvedCwd,
            execPolicy: "plan",
            lastModel: sideCodexModel,
            lastThoughtLevel: thoughtLevel,
            lastModelUpdatedAt: nowMs,
            codexUpdatedAt: new Date(nowMs).toISOString()
          });
          void this.sendPromptViaCodex(
            sideSid,
            {
              text: wrappedPrompt,
              displayText: displayQuestion,
              images,
              cwd: resolvedCwd
            },
            thoughtLevel,
            sideCodexModel
          );
          return {
            sessionId: sideSid,
            title: shortTitle,
            parentSessionId: parentSessionId || undefined,
            via: "codex"
          };
        }

        if (await this.desktopBridge.isAvailable()) {
          let created: { conversationId: string; projectId?: string } | null = null;
          try {
            created = await this.desktopBridge.createConversation({
              projectId: resolvedProjectId,
              title: shortTitle,
              model: fullModel,
              tags: ["side-question"],
              readOnly: true,
              ...(images.length === 0 ? { prompt: wrappedPrompt } : {})
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const isReadOnlyUnsupported =
              /\bread-?only\b.*not\s+supported/i.test(msg);
            if (isReadOnlyUnsupported && !this.disableAcp) {
              // Fall back to sandboxed ACP `execPolicy: "plan"` rather than running writable on desktop
              created = null;
            } else {
              const isTagsUnsupported =
                /\btags\b|unknown\s+field|invalid\s+argument|unrecognized|HTTP\s+400/i.test(
                  msg
                );
              if (!isTagsUnsupported) {
                throw err;
              }
              try {
                created = await this.desktopBridge.createConversation({
                  projectId: resolvedProjectId,
                  title: shortTitle,
                  model: fullModel,
                  readOnly: true,
                  ...(images.length === 0 ? { prompt: wrappedPrompt } : {})
                });
              } catch (retryErr) {
                const retryMsg =
                  retryErr instanceof Error ? retryErr.message : String(retryErr);
                if (/\bread-?only\b.*not\s+supported/i.test(retryMsg) && !this.disableAcp) {
                  created = null;
                } else {
                  throw retryErr;
                }
              }
            }
          }
          if (created) {
            const sideSid = created.conversationId;
            this.sessionAppDirs.set(sideSid, "antigravity");
            this.desktopSessionModels.set(sideSid, fullModel);
            this.metaStore.update(sideSid, {
              isSideQuestion: true,
              ...(UUID_RE.test(parentSessionId) ? { parentSessionId } : {}),
              customTitle: shortTitle,
              projectName: resolvedProjectName,
              projectPath: resolvedCwd,
              execPolicy: "plan",
              lastModel: baseModel,
              lastThoughtLevel: thoughtLevel,
              lastModelUpdatedAt: nowMs,
              lastViewedAt: new Date(nowMs).toISOString()
            });

            if (images.length > 0) {
              const dispatchPromise =
                this.desktopSendSupportsReadOnly === false && !this.disableAcp
                  ? this.sendPromptSmart(sideSid, {
                      text: wrappedPrompt,
                      images,
                      cwd: resolvedCwd
                    })
                  : this.sendPromptViaDesktop(sideSid, {
                      text: wrappedPrompt,
                      images,
                      readOnly: true
                    }).catch((err) => {
                      if (!this.disableAcp && isDesktopReadOnlyUnsupportedError(err)) {
                        return this.sendPromptSmart(sideSid, {
                          text: wrappedPrompt,
                          images,
                          cwd: resolvedCwd
                        });
                      }
                      throw err;
                    });
              void dispatchPromise.catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                this.desktopRunningSessions.delete(sideSid);
                this.brainWatcher.setFastPoll(sideSid, false);
                const unsub = this.internalDesktopWatches.get(sideSid);
                if (unsub) {
                  this.internalDesktopWatches.delete(sideSid);
                  unsub();
                }
                this.sideErrorTurns.set(sideSid, {
                  id: `err-${Date.now()}`,
                  role: "system",
                  content: `旁路发送失败：${msg}`
                });
                void this.broadcastEvent("session.event", {
                  sessionId: sideSid,
                  kind: "error",
                  message: msg
                });
              });
            } else {
              const entry: { startedAt: number; timer: NodeJS.Timeout | null; model?: string } = {
                startedAt: nowMs,
                timer: null,
                model: fullModel
              };
              this.desktopRunningSessions.set(sideSid, entry);
              if (!this.internalDesktopWatches.has(sideSid)) {
                const sub = this.subscribeClientToBrainWatch("", sideSid, { skipInitial: true });
                this.internalDesktopWatches.set(sideSid, sub.unsubscribe);
              }
              this.brainWatcher.setFastPoll(sideSid, true);
              this.pollDesktopTurnCompletion(sideSid, entry, undefined, { notify: false });
            }

            void this.broadcastEvent("sessions.changed", { ts: Date.now() });
            return {
              sessionId: sideSid,
              title: shortTitle,
              parentSessionId: parentSessionId || undefined,
              via: "desktop"
            };
          }
        }

        const bridge = this.getAcpBridge("antigravity");
        let cfg = await bridge.createSession(resolvedCwd, "plan");
        const sideSid = cfg.sessionId;
        this.sessionAppDirs.set(sideSid, "antigravity");
        this.metaStore.update(sideSid, {
          isSideQuestion: true,
          ...(UUID_RE.test(parentSessionId) ? { parentSessionId } : {}),
          customTitle: shortTitle,
          projectName: resolvedProjectName,
          projectPath: resolvedCwd,
          execPolicy: "plan",
          lastModel: baseModel,
          lastThoughtLevel: thoughtLevel,
          lastModelUpdatedAt: nowMs,
          lastViewedAt: new Date(nowMs).toISOString()
        });
        try {
          cfg = await bridge.setConfig(
            sideSid,
            {
              model: fullModel,
              thoughtLevel,
              execPolicy: "plan"
            },
            { strictMode: true }
          );
        } catch (err) {
          await bridge.closeSession(sideSid).catch(() => undefined);
          this.metaStore.update(sideSid, { deleted: true });
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`无法开启旁路只读沙箱，已终止操作: ${msg}`);
        }
        void this.sendPromptSmart(sideSid, {
          text: wrappedPrompt,
          displayText: displayQuestion,
          images,
          cwd: resolvedCwd
        });
        void this.broadcastEvent("sessions.changed", { ts: Date.now() });
        return {
          sessionId: sideSid,
          title: shortTitle,
          parentSessionId: parentSessionId || undefined,
          via: "acp"
        };
      }

      case "session.cancel": {
        const sessionId = String(params.sessionId ?? "");
        if (this.codexBridge.cancelSession(sessionId)) {
          return { cancelled: true, via: "codex" };
        }
        if (this.desktopRunningSessions.has(sessionId)) {
          return {
            cancelled: false,
            via: "desktop",
            reason: "桌面客户端运行中，请在 Antigravity 桌面端点击停止"
          };
        }
        if (
          UUID_RE.test(sessionId) &&
          this.resolveSessionAppDataDir(sessionId) === "antigravity" &&
          (await this.desktopBridge.isAvailable())
        ) {
          try {
            const st = await this.desktopBridge.getConversationState(sessionId);
            const upper = (st.runState ?? "").toUpperCase();
            if (st.exists && (upper.includes("RUNNING") || upper.includes("CANCELLING"))) {
              return {
                cancelled: false,
                via: "desktop",
                reason: "桌面客户端运行中，请在 Antigravity 桌面端点击停止"
              };
            }
          } catch {
            // Fall through to ACP cancel
          }
        }
        await this.resolveSessionBridge(sessionId).cancelSession(sessionId);
        return { cancelled: true, via: "acp" };
      }

      case "session.setConfig": {
        const sessionId = String(params.sessionId ?? "");
        const model = typeof params.model === "string" ? params.model : undefined;
        const thoughtLevel =
          typeof params.thoughtLevel === "string"
            ? (params.thoughtLevel as ThoughtLevel)
            : undefined;
        const existingMeta = this.metaStore.get(sessionId);
        const rawExecPolicy =
          typeof params.execPolicy === "string"
            ? (params.execPolicy as ExecPolicy)
            : undefined;
        const requestedPolicy = rawExecPolicy;

        const nowMs = Date.now();
        const currentSel = this.resolveSessionModelSelection(sessionId);
        const nextBaseModel = model
          ? isCodexModel(model)
            ? normalizeCodexModelId(model)
            : (parseModelAndThought(model)?.model ?? model)
          : currentSel.model;
        const supportedLevels = getSupportedThoughtLevels(
          nextBaseModel,
          this.availableFullModelIds
        );
        const nextThought = clampThoughtLevel(
          nextBaseModel,
          thoughtLevel ?? currentSel.thoughtLevel,
          this.availableFullModelIds
        );

        if (isCodexModel(nextBaseModel)) {
          const codexPolicy: ExecPolicy | undefined =
            requestedPolicy === "ask" ? "auto" : requestedPolicy;
          this.metaStore.update(sessionId, {
            ...(model || thoughtLevel
              ? {
                  lastModel: nextBaseModel,
                  lastThoughtLevel: nextThought,
                  lastModelUpdatedAt: nowMs
                }
              : {}),
            ...(codexPolicy
              ? { execPolicy: codexPolicy }
              : existingMeta.execPolicy === "ask"
                ? { execPolicy: "auto" }
                : {})
          });
          const codexCfg = this.buildDesktopSessionConfig(sessionId, "codex");
          void this.broadcastEvent("session.event", {
            sessionId,
            kind: "config_update",
            config: codexCfg
          });
          return { config: codexCfg };
        }

        const appDir = this.resolveSessionAppDataDir(sessionId);
        let bridge = this.getAcpBridge(appDir);
        const targetPolicy =
          requestedPolicy ?? this.resolveSessionExecPolicy(existingMeta);
        const forceAcpForUnlockedSide =
          Boolean(existingMeta.isSideQuestion) && targetPolicy !== "plan" && !this.disableAcp;
        const forceAcpForPlan =
          !existingMeta.isSideQuestion &&
          (requestedPolicy === "plan" || targetPolicy === "plan") &&
          !this.disableAcp;
        const policyToApplyOnAcp =
          (forceAcpForPlan || forceAcpForUnlockedSide) && !requestedPolicy
            ? targetPolicy
            : requestedPolicy;

        if (
          !forceAcpForPlan &&
          !forceAcpForUnlockedSide &&
          !bridge.hasSessionLoaded(sessionId) &&
          UUID_RE.test(sessionId) &&
          appDir === "antigravity" &&
          (await this.desktopBridge.isAvailable())
        ) {
          this.lastDesktopBridgeAvailable = true;
          try {
            const st = await this.desktopBridge.getConversationState(sessionId);
            if (st.exists) {
              const desktopPolicy: ExecPolicy | undefined =
                requestedPolicy === "ask" ? "auto" : requestedPolicy;
              if (model || thoughtLevel) {
                const fullId = resolveFullModelId(
                  nextBaseModel,
                  nextThought,
                  this.availableFullModelIds
                );
                this.desktopSessionModels.set(sessionId, fullId);
                this.metaStore.update(sessionId, {
                  lastModel: nextBaseModel,
                  lastThoughtLevel: nextThought,
                  lastModelUpdatedAt: nowMs
                });
              }
              if (desktopPolicy) {
                this.metaStore.update(sessionId, { execPolicy: desktopPolicy });
              }
              const updatedCfg = this.buildDesktopSessionConfig(sessionId, "desktop");
              void this.broadcastEvent("session.event", {
                sessionId,
                kind: "config_update",
                config: updatedCfg
              });
              return { config: updatedCfg };
            }
          } catch {
            // Fall through to ACP config
          }
        }

        // Pure Codex sessions (including Codex /btw side questions) have no Antigravity Desktop
        // or ACP session ID yet; persist the non-Codex selection cleanly and bridge on next prompt.
        if (!bridge.hasSessionLoaded(sessionId) && this.isCodexOnlyUnbackedSession(sessionId)) {
          const fullId = resolveFullModelId(
            nextBaseModel,
            nextThought,
            this.availableFullModelIds
          );
          if (model || thoughtLevel) {
            this.desktopSessionModels.set(sessionId, fullId);
            this.metaStore.update(sessionId, {
              lastModel: nextBaseModel,
              lastThoughtLevel: nextThought,
              lastModelUpdatedAt: nowMs
            });
          }
          if (requestedPolicy) {
            const storedPolicy: ExecPolicy =
              requestedPolicy === "ask" && !forceAcpForPlan && !forceAcpForUnlockedSide
                ? "auto"
                : requestedPolicy;
            this.metaStore.update(sessionId, { execPolicy: storedPolicy });
          }
          const bridgedChannel =
            forceAcpForPlan || forceAcpForUnlockedSide || !this.lastDesktopBridgeAvailable
              ? "acp"
              : "desktop";
          const updatedCfg = this.buildDesktopSessionConfig(sessionId, bridgedChannel);
          void this.broadcastEvent("session.event", {
            sessionId,
            kind: "config_update",
            config: updatedCfg
          });
          return { config: updatedCfg };
        }

        if (!bridge.hasSessionLoaded(sessionId)) {
          const cwd = this.metaStore.get(sessionId).projectPath || this.config.defaultCwd;
          const loaded = await this.loadSessionSmart(sessionId, cwd);
          bridge = this.getAcpBridge(loaded.appDataDir);
        }

        const existingAcpCfg = bridge.getSessionConfig(sessionId);
        const fullModelId = resolveFullModelId(
          nextBaseModel,
          nextThought,
          this.availableFullModelIds
        );
        const acpModelArg =
          model || thoughtLevel
            ? existingAcpCfg?.availableModels?.some((m) => m.id === nextBaseModel)
              ? nextBaseModel
              : existingAcpCfg?.availableModels?.some((m) => m.id === fullModelId)
                ? fullModelId
                : nextBaseModel
            : undefined;

        const cfg = await bridge.setConfig(
          sessionId,
          {
            ...(acpModelArg ? { model: acpModelArg } : {}),
            ...((model || thoughtLevel) && supportedLevels.length > 0
              ? { thoughtLevel: nextThought }
              : {}),
            ...(policyToApplyOnAcp ? { execPolicy: policyToApplyOnAcp } : {})
          },
          { strictMode: true }
        );

        if (model || thoughtLevel) {
          this.desktopSessionModels.set(sessionId, fullModelId);
          this.metaStore.update(sessionId, {
            lastModel: nextBaseModel,
            lastThoughtLevel: nextThought,
            lastModelUpdatedAt: nowMs
          });
        }
        if (policyToApplyOnAcp) {
          this.metaStore.update(sessionId, { execPolicy: cfg.execPolicy });
        }

        const mergedCfg = this.mergeConfigWithTranscriptTruth(sessionId, cfg);
        void this.broadcastEvent("session.event", {
          sessionId,
          kind: "config_update",
          config: mergedCfg
        });
        return { config: mergedCfg };
      }

      case "session.meta.update": {
        const sessionId = String(params.sessionId ?? "");
        const rawPatch = (params.patch ?? {}) as Partial<SessionMeta>;
        const patch: Partial<SessionMeta> = { ...rawPatch };
        if (typeof patch.customTitle === "string") {
          patch.customTitle = patch.customTitle.trim() || undefined;
        }
        if (patch.markedAsUnread === true) {
          patch.markedAsUnreadAt = Date.now();
        } else if (patch.markedAsUnread === false) {
          patch.markedAsUnreadAt = Date.now();
          patch.lastViewedAt = new Date().toISOString();
        }
        const meta = this.metaStore.update(sessionId, patch);
        if (patch.archived) {
          this.promptedDesktopSessions.delete(sessionId);
          this.createdDesktopMetadata.delete(sessionId);
        }
        if (UUID_RE.test(sessionId)) {
          const ann: {
            title?: string;
            pinned?: boolean;
            starred?: boolean;
            archived?: boolean;
          } = {};
          if (typeof rawPatch.customTitle === "string") ann.title = rawPatch.customTitle.trim();
          if (typeof patch.pinned === "boolean") ann.pinned = patch.pinned;
          if (typeof patch.starred === "boolean") ann.starred = patch.starred;
          if (typeof patch.archived === "boolean") ann.archived = patch.archived;
          if (Object.keys(ann).length > 0 && (await this.desktopBridge.isAvailable())) {
            try {
              await this.desktopBridge.updateConversation(sessionId, ann);
            } catch (err) {
              console.warn(
                "[agy-link-daemon] Desktop updateConversation failed:",
                err instanceof Error ? err.message : err
              );
            }
          }
        }
        void this.broadcastEvent("sessions.changed", { ts: Date.now() });
        return { meta };
      }

      case "session.delete": {
        const sessionId = String(params.sessionId ?? "").trim();
        if (!sessionId) {
          throw new Error("Missing sessionId");
        }
        this.unsubscribeAllForSession(sessionId);
        this.brainWatcher.unwatch(sessionId);
        this.deleteContinuedSnapshot(sessionId);
        this.codexBridge.cancelSession(sessionId);
        for (const bridge of this.acpBridges.values()) {
          await bridge.closeSession(sessionId).catch(() => undefined);
        }
        this.codexTranscripts.deleteSession(sessionId);
        this.promptedDesktopSessions.delete(sessionId);
        this.createdDesktopMetadata.delete(sessionId);
        this.liveDesktopStates.delete(sessionId);
        const runningEntry = this.desktopRunningSessions.get(sessionId);
        if (runningEntry) {
          if (runningEntry.timer) clearTimeout(runningEntry.timer);
          this.desktopRunningSessions.delete(sessionId);
        }

        let via: "desktop" | "local" = "local";
        if (UUID_RE.test(sessionId) && (await this.desktopBridge.isAvailable())) {
          try {
            await this.desktopBridge.deleteConversation(sessionId);
            via = "desktop";
          } catch (err) {
            console.warn(
              "[agy-link-daemon] Desktop deleteConversation failed, falling back to local hide:",
              err instanceof Error ? err.message : err
            );
          }
        }
        this.metaStore.update(sessionId, {
          deleted: true,
          archived: true,
          pinned: false,
          starred: false,
          markedAsUnread: false
        });
        void this.broadcastEvent("sessions.changed", { ts: Date.now() });
        return { deleted: true, sessionId, via };
      }

      case "permission.respond": {
        const requestId = String(params.requestId ?? "");
        const optionId =
          params.optionId === null || params.optionId === undefined
            ? null
            : String(params.optionId);
        let matched = false;
        for (const bridge of this.acpBridges.values()) {
          if (bridge.respondPermission(requestId, optionId)) {
            matched = true;
            break;
          }
        }
        return { ok: matched };
      }

      case "permission.list": {
        // Requests that are still waiting, so a phone that connects (or reconnects) after one
        // was announced can still show and answer it.
        const pending: PermissionRequestEvent[] = [];
        for (const bridge of this.acpBridges.values()) {
          pending.push(...bridge.listPendingPermissions());
        }
        pending.sort((a, b) => a.createdAt - b.createdAt);
        return { pending };
      }

      case "app.presence": {
        if (fromClientId) {
          if (params.visible === true) this.clientForegroundAt.set(fromClientId, Date.now());
          else this.clientForegroundAt.delete(fromClientId);
        }
        return { ok: true };
      }

      case "push.info":
        return {
          publicKey: this.webPush.publicKey(),
          subscribed: Boolean(fromClientId) && this.webPush.has(fromClientId, params.endpoint),
          prefs: fromClientId
            ? this.webPush.getPrefs(fromClientId, params.endpoint)
            : undefined
        };

      case "push.prefs": {
        if (!fromClientId) throw new Error("无法识别发起设置的手机");
        const prefs = this.webPush.setPrefs(
          fromClientId,
          {
            notifyOnDone:
              typeof params.notifyOnDone === "boolean" ? params.notifyOnDone : undefined,
            notifyOnPermission:
              typeof params.notifyOnPermission === "boolean"
                ? params.notifyOnPermission
                : undefined,
            notifyOnError:
              typeof params.notifyOnError === "boolean" ? params.notifyOnError : undefined,
            showDetailsOnLockScreen:
              typeof params.showDetailsOnLockScreen === "boolean"
                ? params.showDetailsOnLockScreen
                : undefined
          },
          typeof params.endpoint === "string" ? params.endpoint : undefined
        );
        return { ok: true, prefs };
      }

      case "push.subscribe": {
        if (!fromClientId) throw new Error("无法识别发起订阅的手机");
        this.webPush.subscribe(fromClientId, {
          endpoint: params.endpoint,
          p256dh: params.p256dh,
          auth: params.auth
        });
        return { ok: true };
      }

      case "push.unsubscribe": {
        if (fromClientId) {
          this.webPush.unsubscribe(
            fromClientId,
            typeof params.endpoint === "string" ? params.endpoint : undefined
          );
        }
        return { ok: true };
      }

      case "push.test": {
        if (!fromClientId || this.webPush.count(fromClientId) === 0) {
          throw new Error("这台手机还没有开启系统通知");
        }
        return await this.sendWebPushAlert(
          {
            event: "test",
            title: "测试通知成功",
            body: `来自电脑端「${this.identity.deviceName}」的系统通知链路正常`
          },
          fromClientId
        );
      }

      case "transcript.sync": {
        const parsed = TranscriptSyncRequestSchema.safeParse(params);
        if (!parsed.success) {
          throw new Error(`Invalid transcript.sync params: ${parsed.error.message}`);
        }
        const { sessionId, cursor, maxBytes, maxTurns } = parsed.data;
        if (!fromClientId) {
          throw new Error("Unauthorized client for transcript.sync");
        }
        const effTurns = maxTurns ?? 6;
        const runningNow = this.isSessionRunningNow(sessionId);
        const watchRes = this.subscribeClientToBrainWatch(fromClientId, sessionId, {
          skipInitial: false,
          maxTurns: effTurns
        });
        if (runningNow) {
          this.brainWatcher.setFastPoll(sessionId, true);
        }
        const codexItemsAll = this.codexTranscripts.readItems(sessionId);
        const codexItems =
          codexItemsAll.length > effTurns * 2
            ? codexItemsAll.slice(-effTurns * 2)
            : codexItemsAll;
        const mergedOwnDisk = mergeChronologicalTranscripts(watchRes.initial, codexItems);
        const mergedDisk = watchRes.hasMoreHistory
          ? mergedOwnDisk
          : this.prependContinuedAncestors(
              sessionId,
              mergedOwnDisk,
              Math.max(250, mergedOwnDisk.length + 100)
            );
        const normalized = this.mergeLiveTurnIntoTranscript(sessionId, mergedDisk, runningNow);
        const { response, flushBuffered } = await this.transcriptSync.sync({
          clientId: fromClientId,
          deviceId: this.identity.deviceId,
          sessionId,
          cursor,
          maxBytes,
          maxTurns: effTurns,
          items: normalized,
          config: this.buildDesktopSessionConfig(sessionId),
          running: runningNow,
          hasMoreHistory: watchRes.hasMoreHistory,
          historyCursor: watchRes.hasMoreHistory ? String(watchRes.oldestLineIdx) : undefined,
          emitEvent: (batch) => {
            void this.sendEncryptedToClient(fromClientId, {
              kind: "rpc.event",
              event: "transcript.delta",
              data: batch
            }).catch(() => undefined);
          }
        });
        // Release post-snapshot buffered events on the next tick so the RPC response queues first.
        setImmediate(() => flushBuffered());
        return response;
      }

      case "transcript.media": {
        const parsed = TranscriptMediaRequestSchema.safeParse(params);
        if (!parsed.success) {
          throw new Error(`Invalid transcript.media params: ${parsed.error.message}`);
        }
        const asset = this.transcriptSync.store.getMedia(
          parsed.data.sessionId,
          parsed.data.mediaId
        );
        if (!asset) {
          throw new Error("未找到对应的会话图片资源或已过期");
        }
        return {
          mediaId: asset.id,
          mimeType: asset.mimeType,
          ...(asset.name ? { name: asset.name } : {}),
          dataBase64: asset.dataBase64
        };
      }

      case "transcript.details": {
        const parsed = TranscriptDetailsRequestSchema.safeParse(params);
        if (!parsed.success) {
          throw new Error(`Invalid transcript.details params: ${parsed.error.message}`);
        }
        const details = this.transcriptSync.store.getDetails(
          parsed.data.sessionId,
          parsed.data.detailsRef
        );
        if (!details) {
          throw new Error("未找到对应的消息详情或已刷新");
        }
        const offset = parsed.data.offset ?? 0;
        const maxChars = parsed.data.maxChars ?? 16_000;
        const fullContent = details.content ?? "";
        const chunk = fullContent.slice(offset, offset + maxChars);
        return {
          detailsRef: details.ref,
          messageId: details.messageId,
          messageRevision: details.messageRevision,
          content: chunk,
          contentOffset: offset,
          contentTotalChars: fullContent.length,
          hasMoreContent: offset + maxChars < fullContent.length,
          ...(offset === 0 && details.thinking !== undefined ? { thinking: details.thinking } : {}),
          ...(offset === 0 && details.toolCalls !== undefined ? { toolCalls: details.toolCalls } : {})
        };
      }

      case "brain.list":
        return { conversations: this.brainWatcher.listConversations(50) };

      case "brain.watch": {
        const sessionId = String(params.sessionId ?? "");
        const skipInitial = Boolean(params.skipInitial);
        const afterOffset =
          typeof params.afterOffset === "number" ? params.afterOffset : undefined;
        const afterLineIdx =
          typeof params.afterLineIdx === "number" ? params.afterLineIdx : undefined;
        if (!skipInitial && Date.now() - this.lastDesktopSyncAt > 1200) {
          void this.syncDesktopStatesNow().catch(() => undefined);
        }
        if (!skipInitial && UUID_RE.test(sessionId)) {
          const prevMeta = this.metaStore.get(sessionId);
          const prevViewedMs = prevMeta.lastViewedAt ? Date.parse(prevMeta.lastViewedAt) : 0;
          const shouldBroadcast =
            prevMeta.markedAsUnread === true ||
            !Number.isFinite(prevViewedMs) ||
            Date.now() - prevViewedMs > 5000;
          this.metaStore.update(sessionId, {
            lastViewedAt: new Date().toISOString(),
            markedAsUnread: false,
            markedAsUnreadAt: Date.now()
          });
          if (shouldBroadcast) {
            void this.broadcastEvent("sessions.changed", { ts: Date.now() });
          }
        }
        let runningNow = this.isSessionRunningNow(sessionId);
        if (
          !skipInitial &&
          !runningNow &&
          UUID_RE.test(sessionId) &&
          this.resolveSessionAppDataDir(sessionId) === "antigravity" &&
          (await this.desktopBridge.isAvailable())
        ) {
          try {
            const st = await this.desktopBridge.getConversationState(sessionId);
            if (st.exists && this.isRunStateActive(st.runState)) {
              runningNow = true;
            }
          } catch {
            // ignore transient desktop bridge state check failure
          }
        }
        const maxTurns =
          typeof params.maxTurns === "number" && Number.isFinite(params.maxTurns)
            ? Math.max(1, Math.min(50, Math.floor(params.maxTurns)))
            : undefined;
        const includeArtifacts = params.includeArtifacts !== false;
        const watchRes = this.subscribeClientToBrainWatch(fromClientId, sessionId, {
          skipInitial,
          afterOffset,
          afterLineIdx,
          maxTurns
        });
        if (runningNow) {
          this.brainWatcher.setFastPoll(sessionId, true);
        }
        const codexItemsAll = skipInitial ? [] : this.codexTranscripts.readItems(sessionId);
        const windowRes = skipInitial
          ? {
              items: watchRes.initial,
              hasMoreHistory: watchRes.hasMoreHistory,
              oldestLineIdx: watchRes.oldestLineIdx
            }
          : buildCodexAwareTranscriptWindow({
              ownSnap: {
                items: watchRes.initial,
                lineCount: watchRes.lineCount,
                hasMoreHistory: watchRes.hasMoreHistory,
                oldestLineIdx: watchRes.oldestLineIdx
              },
              codexItemsAll,
              maxTurns
            });
        const mergedDisk =
          skipInitial || windowRes.hasMoreHistory
            ? windowRes.items
            : this.prependContinuedAncestors(
                sessionId,
                windowRes.items,
                Math.max(250, windowRes.items.length + 100)
              );
        const rawItems = skipInitial
          ? mergedDisk
          : this.mergeLiveTurnIntoTranscript(sessionId, mergedDisk, runningNow);
        const items = skipInitial
          ? rawItems
          : compactInitialTranscriptWireItems(rawItems, {
              fastInitial: maxTurns !== undefined && maxTurns <= 8
            });
        const snapshotRev = ++this.brainEmitSeq;
        const artifacts = includeArtifacts
          ? this.brainWatcher.listArtifacts(
              sessionId,
              this.resolveBrainDirForSession(sessionId)
            )
          : [];
        const config = this.buildDesktopSessionConfig(sessionId);
        return {
          items,
          artifacts,
          config,
          running: runningNow,
          watchToken: watchRes.watchToken,
          snapshotRev,
          hasMoreHistory: windowRes.hasMoreHistory,
          oldestLineIdx: windowRes.oldestLineIdx,
          serverTime: Date.now(),
          cursor: {
            byteOffset: watchRes.byteOffset,
            lineCount: watchRes.lineCount
          }
        };
      }

      case "brain.unwatch": {
        const sessionId = String(params.sessionId ?? "");
        const watchToken =
          typeof params.watchToken === "string" ? params.watchToken : undefined;
        if (fromClientId) {
          this.unsubscribeClientBrainWatch(fromClientId, sessionId, watchToken);
          this.transcriptSync.unsubscribe(fromClientId, sessionId, watchToken);
        } else {
          this.brainWatcher.unwatch(sessionId);
        }
        return { ok: true };
      }

      case "brain.artifacts.list": {
        const sessionId = String(params.sessionId ?? "");
        return {
          artifacts: this.brainWatcher.listArtifacts(
            sessionId,
            this.resolveBrainDirForSession(sessionId)
          )
        };
      }

      case "brain.artifacts.read": {
        const sessionId = String(params.sessionId ?? "");
        const relativePath = String(params.relativePath ?? "");
        return this.brainWatcher.readArtifact(sessionId, relativePath);
      }

      case "brain.overview": {
        const sessionId = String(params.sessionId ?? "");
        const parentRunning = this.isSessionRunningNow(sessionId);
        const overview = this.brainWatcher.getConversationOverview(sessionId, parentRunning);
        const bridgeAvail = await this.desktopBridge.isAvailable().catch(() => false);
        const nowMs = Date.now();
        const subBridgeStates = new Map<string, { exists: boolean; running: boolean; updateTime?: string }>();
        if (bridgeAvail && overview.subagents.length > 0) {
          const candidates = overview.subagents.filter((sub, idx) => {
            if (!UUID_RE.test(sub.conversationId)) return false;
            if (this.resolveSessionAppDataDir(sub.conversationId) !== "antigravity") return false;
            const updMs = sub.updatedAt ? Date.parse(sub.updatedAt) : 0;
            return (
              Boolean(sub.running) ||
              sub.state === "UNKNOWN" ||
              idx < 4 ||
              (Number.isFinite(updMs) && updMs > 0 && nowMs - updMs <= 15 * 60_000)
            );
          });
          if (candidates.length > 0) {
            const probeBatch = Promise.allSettled(
              candidates.slice(0, 8).map(async (sub) => {
                const st = await this.desktopBridge.getConversationState(sub.conversationId);
                subBridgeStates.set(sub.conversationId, {
                  exists: Boolean(st.exists),
                  running: Boolean(st.exists && this.isRunStateActive(st.runState)),
                  updateTime: st.updateTime
                });
              })
            );
            await Promise.race([
              probeBatch,
              new Promise<void>((resolve) => setTimeout(resolve, 900))
            ]);
          }
        }
        overview.subagents = overview.subagents
          .map((sub) => {
            const liveDesk = this.liveDesktopStates.get(sub.conversationId);
            const liveProbe = subBridgeStates.get(sub.conversationId);
            const bridgeRunning = this.isSessionRunningNow(sub.conversationId);
            let running = Boolean(sub.running);
            let state = sub.state;
            if (bridgeRunning || (liveDesk && this.isRunStateActive(liveDesk.runState))) {
              running = true;
              state = "RUNNING";
            } else if (liveProbe?.exists) {
              running = liveProbe.running;
              state = liveProbe.running ? "RUNNING" : "DONE";
            }
            return {
              ...sub,
              running,
              state,
              updatedAt: liveProbe?.updateTime || liveDesk?.updateTime || sub.updatedAt
            };
          })
          .sort((a, b) => {
            const runDiff = Number(Boolean(b.running)) - Number(Boolean(a.running));
            if (runDiff !== 0) return runDiff;
            if (a.spawnStepIndex !== undefined && b.spawnStepIndex !== undefined) {
              return b.spawnStepIndex - a.spawnStepIndex;
            }
            return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
          });
        const existingSqIds = new Set(overview.sideQuestions.map((sq) => sq.conversationId));
        for (const meta of this.metaStore.listAll()) {
          if (
            meta.deleted ||
            !meta.isSideQuestion ||
            meta.parentSessionId !== sessionId ||
            existingSqIds.has(meta.sessionId)
          ) {
            continue;
          }
          existingSqIds.add(meta.sessionId);
          overview.sideQuestions.push({
            conversationId: meta.sessionId,
            title: meta.customTitle || meta.sessionId.slice(0, 8),
            updatedAt: meta.codexUpdatedAt || meta.lastViewedAt || new Date().toISOString(),
            running: this.isSessionRunningNow(meta.sessionId)
          });
        }
        overview.sideQuestions = overview.sideQuestions.map((sq) => {
          const live = this.liveDesktopStates.get(sq.conversationId);
          const running =
            this.isSessionRunningNow(sq.conversationId) ||
            Boolean(live && this.isRunStateActive(live.runState));
          return {
            ...sq,
            running,
            updatedAt: live?.updateTime || sq.updatedAt
          };
        });
        overview.sideQuestions.sort((a, b) => {
          const runDiff = Number(Boolean(b.running)) - Number(Boolean(a.running));
          if (runDiff !== 0) return runDiff;
          return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
        });
        if (overview.backgroundTasks.length > 24) {
          const activeTasks = overview.backgroundTasks.filter((t) => t.running);
          const doneTasks = overview.backgroundTasks.filter((t) => !t.running);
          overview.backgroundTasks = [
            ...activeTasks,
            ...doneTasks.slice(0, Math.max(0, 24 - activeTasks.length))
          ];
        }
        return { overview };
      }

      case "brain.read": {
        const sessionId = String(params.sessionId ?? "");
        const limit =
          typeof params.limit === "number" && params.limit > 0
            ? Math.min(params.limit, 500)
            : 200;
        let running = this.isSessionRunningNow(sessionId);
        if (
          !running &&
          UUID_RE.test(sessionId) &&
          this.resolveSessionAppDataDir(sessionId) === "antigravity" &&
          (await this.desktopBridge.isAvailable())
        ) {
          try {
            const st = await this.desktopBridge.getConversationState(sessionId);
            if (st.exists && this.isRunStateActive(st.runState)) {
              running = true;
            }
          } catch {
            // ignore
          }
        }
        const ownDisk = this.readMergedTranscript(sessionId, limit);
        return {
          items: this.mergeLiveTurnIntoTranscript(sessionId, ownDisk, running),
          running
        };
      }

      case "workspace.roots":
        return {
          defaultCwd: this.config.defaultCwd,
          roots: this.workspace.getAllowedRoots()
        };

      case "project.create": {
        const parentDir = decodeCwd(String(params.parentDir ?? "").trim());
        const name = String(params.name ?? "").trim();
        if (!parentDir || !name) {
          throw new Error("Missing parentDir or project name");
        }
        const dirRes = this.workspace.createProjectDirectory(parentDir, name);
        const proj = this.brainWatcher.registerProjectConfig(dirRes.path, name);
        void this.broadcastEvent("sessions.changed", { ts: Date.now() });
        const result: CreateProjectResult = {
          projectId: proj.projectId,
          projectName: proj.projectName,
          projectPath: proj.projectPath,
          workspaceRoots: this.workspace.getAllowedRoots(),
          created: dirRes.created
        };
        return result;
      }

      case "workspace.tree": {
        const target = String(params.path ?? this.config.defaultCwd);
        return { path: target, entries: this.workspace.listTree(target) };
      }

      case "workspace.searchFiles": {
        const target = String(params.path ?? this.config.defaultCwd);
        const query = String(params.query ?? "");
        const limit = typeof params.limit === "number" ? params.limit : 60;
        return {
          path: target,
          entries: await this.workspace.searchFilesAsync(target, query, limit)
        };
      }

      case "workspace.readFile": {
        const target = String(params.path ?? "");
        return this.workspace.readFile(target);
      }

      case "file.preview": {
        let target = String(params.path ?? "");
        const baseCwd =
          typeof params.cwd === "string" && params.cwd.trim()
            ? decodeCwd(params.cwd.trim())
            : "";
        if (
          baseCwd &&
          target &&
          !target.startsWith("file://") &&
          !target.startsWith("~") &&
          !path.isAbsolute(target) &&
          !/^[a-zA-Z]:[\\/]/.test(target)
        ) {
          const parsedTarget = normalizeLocalFilePath(target);
          target = `${path.resolve(baseCwd, parsedTarget.filePath)}${
            parsedTarget.lineRange ? `#${parsedTarget.lineRange}` : ""
          }`;
        }
        const lineRange =
          typeof params.lineRange === "string" ? params.lineRange : undefined;
        const tail = Boolean(params.tail);
        return this.workspace.previewFile(target, {
          lineRange,
          tail,
          extraAllowedRoots: [
            os.homedir(),
            path.join(os.homedir(), ".gemini", "antigravity", "brain"),
            path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
            this.brainWatcher.getBrainDir()
          ]
        });
      }

      case "workspace.gitDiff": {
        const target = String(params.path ?? this.config.defaultCwd);
        return await this.workspace.gitDiff(target);
      }

      case "workspace.listRules": {
        const cwd =
          typeof params.path === "string" && params.path.trim()
            ? decodeCwd(params.path.trim())
            : this.config.defaultCwd;
        return { rules: this.workspace.listRules(cwd) };
      }

      case "workspace.browseDirs": {
        const target =
          typeof params.path === "string" && params.path.trim()
            ? decodeCwd(params.path.trim())
            : this.config.defaultCwd;
        return await this.workspace.browseDirectories(target, {
          showHidden: Boolean(params.showHidden)
        });
      }

      case "workspace.mkdir": {
        const parentDir = decodeCwd(String(params.parentDir ?? "").trim());
        const name = String(params.name ?? "").trim();
        if (!parentDir || !name) throw new Error("缺少目录路径或文件夹名称");
        return this.workspace.createProjectDirectory(parentDir, name);
      }

      case "workspace.gitCheckout": {
        const target = decodeCwd(String(params.path ?? this.config.defaultCwd));
        const branch = String(params.branch ?? "").trim();
        return await this.workspace.gitCheckoutBranch(target, branch);
      }

      case "workspace.gitWorktreeAdd": {
        const target = decodeCwd(String(params.path ?? this.config.defaultCwd));
        const baseBranch = String(params.baseBranch ?? "HEAD").trim();
        const newBranch = String(params.newBranch ?? "").trim();
        const created = await this.workspace.gitCreateWorktree(target, baseBranch, newBranch);
        const proj = this.brainWatcher.registerProjectConfig(
          created.path,
          path.basename(created.path)
        );
        void this.broadcastEvent("sessions.changed", { ts: Date.now() });
        return {
          ...created,
          projectId: proj.projectId,
          projectName: proj.projectName
        };
      }

      case "workspace.gitClone": {
        const parentDir = decodeCwd(String(params.parentDir ?? this.config.defaultCwd));
        const repoUrl = String(params.repoUrl ?? "").trim();
        const branch = typeof params.branch === "string" ? params.branch.trim() : undefined;
        const folderName =
          typeof params.folderName === "string" ? params.folderName.trim() : undefined;
        const cloned = await this.workspace.gitCloneRepo(parentDir, repoUrl, {
          branch,
          folderName
        });
        const proj = this.brainWatcher.registerProjectConfig(cloned.path, cloned.repoName);
        void this.broadcastEvent("sessions.changed", { ts: Date.now() });
        return {
          ...cloned,
          projectId: proj.projectId,
          projectName: proj.projectName
        };
      }

      case "automation.list":
        return this.automations.list();

      case "automation.save": {
        const saved = this.automations.save({
          id: typeof params.id === "string" ? params.id : undefined,
          name: String(params.name ?? ""),
          prompt: String(params.prompt ?? ""),
          cwd: decodeCwd(String(params.cwd ?? this.config.defaultCwd)),
          scheduleKind: params.scheduleKind === "daily" ? "daily" : "interval",
          intervalMinutes:
            typeof params.intervalMinutes === "number" ? params.intervalMinutes : undefined,
          dailyTime: typeof params.dailyTime === "string" ? params.dailyTime : undefined,
          enabled: typeof params.enabled === "boolean" ? params.enabled : true
        });
        void this.broadcastEvent("automation.updated", { automationId: saved.id });
        return { task: saved, ...this.automations.list() };
      }

      case "automation.toggle": {
        const task = this.automations.toggle(String(params.id ?? ""), Boolean(params.enabled));
        void this.broadcastEvent("automation.updated", { automationId: task.id });
        return { task, ...this.automations.list() };
      }

      case "automation.delete": {
        const deleted = this.automations.remove(String(params.id ?? ""));
        void this.broadcastEvent("automation.updated", {});
        return { deleted, ...this.automations.list() };
      }

      case "automation.runNow": {
        const run = await this.automations.runNow(String(params.id ?? ""));
        return { run, ...this.automations.list() };
      }

      case "automation.markRun": {
        const run = this.automations.markRun(String(params.runId ?? ""), {
          read: typeof params.read === "boolean" ? params.read : undefined,
          accepted: typeof params.accepted === "boolean" ? params.accepted : undefined
        });
        return { run, ...this.automations.list() };
      }

      case "automation.markAllRead": {
        this.automations.markAllRead();
        return this.automations.list();
      }

      case "plugins.list":
        return { plugins: listInstalledPlugins() };

      case "plugins.toggle": {
        const plugin = toggleInstalledPlugin(
          String(params.pluginId ?? ""),
          Boolean(params.enabled)
        );
        return { plugin, plugins: listInstalledPlugins() };
      }

      case "session.steer": {
        const sessionId = String(params.sessionId ?? "");
        const rawText = String(params.text ?? "");
        const images = (params.images ?? []) as PromptImage[];
        const attachments = (params.attachments ?? []) as PromptFileAttachment[];
        const cwd = typeof params.cwd === "string" ? params.cwd : this.config.defaultCwd;
        if (!sessionId || (!rawText.trim() && images.length === 0 && attachments.length === 0)) {
          return { steered: false, reason: "缺少纠偏指令内容" };
        }
        if (this.desktopRunningSessions.has(sessionId)) {
          return {
            steered: false,
            via: "desktop",
            reason: "桌面客户端运行中，请先在电脑端停止后再纠偏"
          };
        }
        if (
          UUID_RE.test(sessionId) &&
          this.resolveSessionAppDataDir(sessionId) === "antigravity" &&
          (await this.desktopBridge.isAvailable())
        ) {
          try {
            const st = await this.desktopBridge.getConversationState(sessionId);
            const upper = (st.runState ?? "").toUpperCase();
            if (st.exists && (upper.includes("RUNNING") || upper.includes("CANCELLING"))) {
              return {
                steered: false,
                via: "desktop",
                reason: "桌面客户端运行中，请先在电脑端停止后再纠偏"
              };
            }
          } catch {
            // proceed
          }
        }
        let via: "codex" | "acp" = "acp";
        if (this.codexBridge.cancelSession(sessionId)) {
          via = "codex";
        } else {
          await this.resolveSessionBridge(sessionId).cancelSession(sessionId).catch(() => undefined);
        }
        const deadline = Date.now() + 2500;
        while (this.isSessionActivelyRunning(sessionId) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
        }
        if (this.isSessionActivelyRunning(sessionId)) {
          return {
            steered: false,
            via,
            reason: "上一轮尚未完全停止，请稍候重试或先点击停止"
          };
        }
        const docUploadDir = path.join(
          this.brainWatcher.getBrainDir(),
          UUID_RE.test(sessionId) ? path.basename(sessionId) : "shared-uploads",
          ".user_uploaded"
        );
        const { promptText: text, displayText } = formatPromptWithAttachments(
          rawText,
          attachments,
          { uploadDir: docUploadDir }
        );
        this.inFlightPrompts.add(sessionId);
        try {
          void this.broadcastEvent("session.event", {
            sessionId,
            kind: "user_prompt",
            text: displayText || text
          });
          void this.sendPromptSmart(sessionId, {
            text,
            displayText,
            images,
            cwd
          }).finally(() => {
            this.inFlightPrompts.delete(sessionId);
          });
          return { steered: true, via };
        } catch (err) {
          this.inFlightPrompts.delete(sessionId);
          throw err;
        }
      }

      case "local.preview.fetch": {
        const url = String(params.url ?? "").trim();
        return await fetchLocalPreview(url);
      }

      case "screen.capture":
        return await captureDesktopScreen();

      case "screen.interact":
        return await interactDesktopScreen({
          kind:
            params.kind === "click" ||
            params.kind === "type" ||
            params.kind === "key" ||
            params.kind === "scroll"
              ? params.kind
              : "click",
          xRatio: typeof params.xRatio === "number" ? params.xRatio : undefined,
          yRatio: typeof params.yRatio === "number" ? params.yRatio : undefined,
          text: typeof params.text === "string" ? params.text : undefined,
          key:
            params.key === "enter" ||
            params.key === "escape" ||
            params.key === "backspace" ||
            params.key === "back" ||
            params.key === "forward" ||
            params.key === "reload" ||
            params.key === "next_tab"
              ? params.key
              : undefined,
          deltaY: typeof params.deltaY === "number" ? params.deltaY : undefined
        });

      case "audio.transcribe": {
        const dataBase64 = String(params.dataBase64 ?? "");
        const mimeType =
          typeof params.mimeType === "string" ? params.mimeType : "audio/mp4";
        const language =
          typeof params.language === "string" ? params.language : "zh";
        return await this.transcriber.transcribe({
          dataBase64,
          mimeType,
          language
        });
      }

      case "usage.get": {
        const force = Boolean(params.force);
        void this.probeAgyModels(force);
        return await this.usageCollector.getUsage(force);
      }

      default:
        throw new Error(`Unknown RPC method: ${method}`);
    }
  }

  private getAcpBridge(appDataDir = "antigravity"): AcpBridge {
    const cleanDir = appDataDir || "antigravity";
    const existing = this.acpBridges.get(cleanDir);
    if (existing) return existing;

    const bridge = new AcpBridge(
      () => this.config.agyBin,
      this.metaStore,
      this.notifier,
      {
        onSessionEvent: (eventName, data) => {
          void this.broadcastEvent(eventName, data);
        },
        getInstalledSkills: (cwd?: string) => scanInstalledSkills(undefined, cwd),
        defaultExecPolicy: () => this.config.defaultExecPolicy,
        getDeepLinkUrl: (sid) => this.buildSessionDeepLink(sid)
      },
      cleanDir
    );
    this.acpBridges.set(cleanDir, bridge);
    return bridge;
  }

  private getCodexModelOptions(): ModelOption[] {
    const status = this.codexBridge.detectStatus();
    if (!status.available) return [];
    if (status.modelOptions && status.modelOptions.length > 0) {
      return status.modelOptions;
    }
    return status.modelOption ? [status.modelOption] : [];
  }

  private resolveLegacyCodexModelId(modelId: string): string {
    if (modelId !== CODEX_MODEL_ID) return modelId;
    const status = this.codexBridge.detectStatus();
    if (
      status.configuredModel &&
      status.modelOptions?.some((m) => m.id === `${CODEX_MODEL_ID}:${status.configuredModel}`)
    ) {
      return `${CODEX_MODEL_ID}:${status.configuredModel}`;
    }
    return status.modelOptions?.[0]?.id ?? modelId;
  }

  private getAvailableModels(): ModelOption[] {
    const base = this.availableBaseModels.map((m) => ({
      ...m,
      supportedThoughtLevels:
        m.supportedThoughtLevels ??
        getSupportedThoughtLevels(m.id, this.availableFullModelIds)
    }));
    for (const codexOpt of this.getCodexModelOptions()) {
      if (!base.some((m) => m.id === codexOpt.id)) {
        base.push({
          ...codexOpt,
          supportedThoughtLevels: ["low", "medium", "high", "xhigh"]
        });
      }
    }
    return base;
  }

  private readOwnMergedTranscript(sessionId: string, limit = 250): TranscriptItem[] {
    const brain = this.brainWatcher.readTranscript(sessionId, limit).items;
    const codex = this.codexTranscripts.readItems(sessionId);
    return mergeChronologicalTranscripts(brain, codex);
  }

  private getContinuedSnapshotPath(sessionId: string): string | null {
    if (!UUID_RE.test(sessionId)) return null;
    return path.join(this.homeDir, "continued-snapshots", `${path.basename(sessionId)}.json`);
  }

  private saveContinuedSnapshot(sessionId: string, items: TranscriptItem[]): void {
    const filePath = this.getContinuedSnapshotPath(sessionId);
    if (!filePath || items.length === 0) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, JSON.stringify(items.slice(-250)), {
        encoding: "utf8",
        mode: 0o600
      });
    } catch {
      // Best-effort snapshot persistence
    }
  }

  private readContinuedSnapshot(sessionId: string): TranscriptItem[] | null {
    const filePath = this.getContinuedSnapshotPath(sessionId);
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed as TranscriptItem[];
      }
    } catch {
      // Ignore corrupted snapshot and fall back to disk transcript
    }
    return null;
  }

  private deleteContinuedSnapshot(sessionId: string): void {
    const filePath = this.getContinuedSnapshotPath(sessionId);
    if (!filePath) return;
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // Ignore cleanup error
    }
  }

  private prependContinuedAncestors(
    sessionId: string,
    ownItems: TranscriptItem[],
    limit = 250
  ): TranscriptItem[] {
    const segments: Array<{ ancestorId: string; items: TranscriptItem[] }> = [];
    const visited = new Set<string>([sessionId]);
    let curId = sessionId;

    for (let depth = 0; depth < 5; depth++) {
      const snapItems = this.readContinuedSnapshot(curId);
      if (snapItems && snapItems.length > 0) {
        segments.unshift({ ancestorId: curId, items: snapItems });
        break;
      }
      const meta = this.metaStore.get(curId);
      const parentId = meta.continuedFromSessionId;
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);
      const rawParentItems = this.readOwnMergedTranscript(parentId, limit);
      const count =
        typeof meta.continuedFromCount === "number" && meta.continuedFromCount >= 0
          ? meta.continuedFromCount
          : rawParentItems.length;
      const prefix = `cont-${parentId.slice(0, 8)}-`;
      const prefixed = rawParentItems.slice(0, count).map((it) => ({
        ...it,
        id: it.id.startsWith("cont-") ? it.id : `${prefix}${it.id}`
      }));
      segments.unshift({ ancestorId: parentId, items: prefixed });
      curId = parentId;
    }

    if (segments.length === 0) return ownItems;
    const combined: TranscriptItem[] = [];
    for (const seg of segments) {
      combined.push(...seg.items);
    }
    combined.push(...ownItems);
    return combined.length > limit ? combined.slice(-limit) : combined;
  }

  private readMergedTranscript(sessionId: string, limit = 250): TranscriptItem[] {
    const own = this.readOwnMergedTranscript(sessionId, limit);
    return this.prependContinuedAncestors(sessionId, own, limit);
  }

  private isCodexOnlyUnbackedSession(sessionId: string): boolean {
    const meta = this.metaStore.get(sessionId);
    if (
      !meta.codexUpdatedAt &&
      !meta.codexThreadId &&
      this.codexTranscripts.readItems(sessionId).length === 0
    ) {
      return false;
    }
    const appDir = this.resolveSessionAppDataDir(sessionId);
    if (this.getAcpBridge(appDir).hasSessionLoaded(sessionId)) {
      return false;
    }
    if (this.brainWatcher.readTranscript(sessionId, 1).items.length > 0) {
      return false;
    }
    return true;
  }

  private async handoffCodexOnlySessionToAntigravity(
    sessionId: string,
    input: {
      text: string;
      displayText: string;
      images: PromptImage[];
      cwd: string;
      model: string;
      thoughtLevel: ThoughtLevel;
      explicitFullModel?: string;
    }
  ): Promise<{
    started: true;
    sessionId: string;
    relayedFromSessionId: string;
    config: SessionConfigState;
  } | null> {
    const origMeta = this.metaStore.get(sessionId);
    const resolvedCwd = decodeCwd(
      origMeta.projectPath || input.cwd || this.config.defaultCwd
    );
    const sqlSnap = this.brainWatcher.getSqliteSnapshot();
    const fallbackProj = this.brainWatcher.getProjectForPath(resolvedCwd);
    const projectId = origMeta.projectId || fallbackProj?.projectId;
    const projectName =
      origMeta.projectName ||
      fallbackProj?.projectName ||
      (path.basename(resolvedCwd) || "未分类项目");
    const origTitle =
      origMeta.customTitle ||
      origMeta.autoTitle ||
      (input.text.trim().replace(/\s+/g, " ").slice(0, 40) ||
        (origMeta.isSideQuestion ? "旁路对话" : "对话"));
    const fullModel =
      input.explicitFullModel ??
      resolveFullModelId(input.model, input.thoughtLevel, this.availableFullModelIds);
    const desiredPolicy: ExecPolicy = this.resolveSessionExecPolicy(origMeta);
    const forceAcpForPlan =
      ((!origMeta.isSideQuestion && desiredPolicy === "plan") ||
        (Boolean(origMeta.isSideQuestion) && desiredPolicy !== "plan")) &&
      !this.disableAcp;

    let newSid: string | null = null;
    let channel: "desktop" | "acp" = "acp";

    if (!forceAcpForPlan && (await this.desktopBridge.isAvailable())) {
      this.lastDesktopBridgeAvailable = true;
      try {
        let created: { conversationId: string; projectId?: string } | null = null;
        if (origMeta.isSideQuestion && desiredPolicy === "plan") {
          try {
            created = await this.desktopBridge.createConversation({
              projectId,
              title: origTitle,
              model: fullModel,
              tags: ["side-question"],
              readOnly: true
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const isReadOnlyUnsupported = /\bread-?only\b.*not\s+supported/i.test(msg);
            const isTagsUnsupported =
              /\btags\b|unknown\s+field|invalid\s+argument|unrecognized|HTTP\s+400/i.test(msg);
            if (isReadOnlyUnsupported && !this.disableAcp) {
              created = null;
            } else if (isTagsUnsupported) {
              try {
                created = await this.desktopBridge.createConversation({
                  projectId,
                  title: origTitle,
                  model: fullModel,
                  readOnly: true
                });
              } catch (retryErr) {
                const retryMsg =
                  retryErr instanceof Error ? retryErr.message : String(retryErr);
                if (/\bread-?only\b.*not\s+supported/i.test(retryMsg) && !this.disableAcp) {
                  created = null;
                } else {
                  throw retryErr;
                }
              }
            } else {
              throw err;
            }
          }
        } else {
          created = await this.desktopBridge.createConversation({
            projectId,
            title: origTitle,
            model: fullModel
          });
        }
        if (created && UUID_RE.test(created.conversationId)) {
          newSid = created.conversationId;
          channel = "desktop";
        }
      } catch (err) {
        if (this.disableAcp) throw err;
        newSid = null;
      }
    }

    if (!newSid) {
      if (this.disableAcp) return null;
      const bridge = this.getAcpBridge("antigravity");
      const cfg = await bridge.createSession(resolvedCwd, desiredPolicy);
      newSid = cfg.sessionId;
      channel = "acp";
      try {
        await bridge.setConfig(
          newSid,
          {
            model: fullModel,
            thoughtLevel: input.thoughtLevel,
            execPolicy: desiredPolicy
          },
          { strictMode: desiredPolicy === "plan" }
        );
      } catch (err) {
        await bridge.closeSession(newSid).catch(() => undefined);
        if (origMeta.isSideQuestion) {
          throw new Error(
            `无法开启旁路只读沙箱，已终止操作: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const codexPriorItems = this.readMergedTranscript(sessionId, 250);
    const ancestorPrefix = `cont-${sessionId.slice(0, 8)}-`;
    const snapshotAncestors = codexPriorItems.map((it) => ({
      ...it,
      id: it.id.startsWith("cont-") ? it.id : `${ancestorPrefix}${it.id}`
    }));
    this.saveContinuedSnapshot(newSid, snapshotAncestors);

    this.sessionAppDirs.set(newSid, "antigravity");
    this.desktopSessionModels.set(newSid, fullModel);
    const resolvedSqlProj = sqlSnap.projectByPath.get(path.resolve(resolvedCwd));
    this.metaStore.update(newSid, {
      ...(origMeta.isSideQuestion
        ? {
            isSideQuestion: true,
            ...(origMeta.parentSessionId ? { parentSessionId: origMeta.parentSessionId } : {})
          }
        : {}),
      ...(origMeta.customTitle ? { customTitle: origMeta.customTitle } : {}),
      ...(origMeta.autoTitle ? { autoTitle: origMeta.autoTitle } : {}),
      starred: origMeta.starred,
      pinned: origMeta.pinned,
      archived: false,
      execPolicy: desiredPolicy,
      ...(projectId ?? resolvedSqlProj?.projectId
        ? { projectId: projectId ?? resolvedSqlProj?.projectId }
        : {}),
      projectName,
      projectPath: resolvedCwd,
      lastModel: input.model,
      lastThoughtLevel: input.thoughtLevel,
      lastModelUpdatedAt: nowMs,
      lastViewedAt: nowIso,
      continuedFromSessionId: sessionId,
      continuedFromCount: codexPriorItems.length,
      continuedContextDelivered: false
    });
    this.metaStore.update(sessionId, {
      supersededBySessionId: newSid,
      deleted: true,
      archived: true,
      pinned: false,
      starred: false,
      markedAsUnread: false
    });

    this.liveTurns.set(newSid, {
      id: `live-${nowMs}`,
      startedAt: nowMs,
      userMessage: {
        id: `live-u-${nowMs}`,
        text: input.displayText,
        images: input.images.length > 0 ? input.images : undefined,
        createdAt: nowIso
      },
      thinking: "",
      content: "",
      toolCalls: [],
      model: input.model,
      via: channel
    });

    void this.broadcastEvent("sessions.changed", { ts: nowMs });

    const relayedPrompt = formatContinuedRelayPrompt(input.text, codexPriorItems, {
      isSideQuestion: Boolean(origMeta.isSideQuestion),
      readOnly: desiredPolicy === "plan",
      sourceHint: "codex_handoff"
    });

    this.inFlightPrompts.add(newSid);
    const relayTimer = setTimeout(() => {
      void this.sendPromptSmart(newSid!, {
        text: relayedPrompt,
        displayText: input.displayText,
        images: input.images,
        cwd: resolvedCwd
      }).finally(() => {
        this.inFlightPrompts.delete(newSid!);
        if (!this.desktopRunningSessions.has(newSid!) && !this.isAnyBridgeRunning(newSid!)) {
          this.liveTurns.delete(newSid!);
        }
      });
    }, 60);
    relayTimer.unref();

    return {
      started: true,
      sessionId: newSid,
      relayedFromSessionId: sessionId,
      config: this.buildDesktopSessionConfig(newSid, channel)
    };
  }

  private isAnyBridgeRunning(sessionId: string): boolean {
    if (this.codexBridge.isRunning(sessionId)) return true;
    for (const bridge of this.acpBridges.values()) {
      if (bridge.isRunningSession(sessionId)) return true;
    }
    return false;
  }

  private isSessionActivelyRunning(sessionId: string): boolean {
    if (!sessionId) return false;
    if (this.inFlightPrompts.has(sessionId)) return true;
    if (this.isAnyBridgeRunning(sessionId)) return true;
    if (this.desktopRunningSessions.has(sessionId)) return true;
    if (this.liveTurns.has(sessionId)) return true;
    return false;
  }

  private isSessionRunningNow(sessionId: string): boolean {
    if (this.isAnyBridgeRunning(sessionId)) return true;
    if (this.desktopRunningSessions.has(sessionId)) return true;
    const live = this.liveDesktopStates.get(sessionId);
    return Boolean(live && this.isRunStateActive(live.runState));
  }

  private mergeLiveTurnIntoTranscript(
    sessionId: string,
    diskItems: TranscriptItem[],
    runningHint?: boolean
  ): TranscriptItem[] {
    const live = this.liveTurns.get(sessionId);
    const active =
      Boolean(runningHint) ||
      this.isSessionRunningNow(sessionId) ||
      Boolean(live && Date.now() - live.startedAt < 8000);
    let result = diskItems;
    if (!active) {
      this.liveTurns.delete(sessionId);
    } else {
      result = mergeLiveTurnSnapshot(diskItems, live, active, sessionId);
    }
    const errItem = this.sideErrorTurns.get(sessionId);
    if (errItem && !result.some((m) => m.id === errItem.id)) {
      result = [...result, errItem];
    }
    return result;
  }

  private resolveSessionAppDataDir(sessionId: string): string {
    const cached = this.sessionAppDirs.get(sessionId);
    if (cached) return cached;
    const sqlDir = this.brainWatcher.getSqliteIndex().get(sessionId)?.appDataDir;
    if (sqlDir) {
      this.sessionAppDirs.set(sessionId, sqlDir);
      return sqlDir;
    }
    return "antigravity";
  }

  private resolveSessionBridge(sessionId: string): AcpBridge {
    return this.getAcpBridge(this.resolveSessionAppDataDir(sessionId));
  }

  private resolveSessionExecPolicy(meta: SessionMeta): ExecPolicy {
    if (meta.isSideQuestion) {
      return meta.execPolicy ?? "plan";
    }
    return meta.execPolicy ?? this.config.defaultExecPolicy;
  }

  private async syncAcpSessionConfig(
    bridge: AcpBridge,
    sessionId: string
  ): Promise<SessionConfigState | undefined> {
    const sel = this.resolveSessionModelSelection(sessionId);
    if (isCodexModel(sel.model)) {
      return bridge.getSessionConfig(sessionId);
    }
    const meta = this.metaStore.get(sessionId);
    const desiredPolicy: ExecPolicy = this.resolveSessionExecPolicy(meta);
    const supportedLevels = getSupportedThoughtLevels(
      sel.model,
      this.availableFullModelIds
    );
    const desiredThought = clampThoughtLevel(
      sel.model,
      sel.thoughtLevel,
      this.availableFullModelIds
    );
    const fullModelId =
      sel.explicitFullModel ??
      resolveFullModelId(sel.model, desiredThought, this.availableFullModelIds);
    const tx = this.brainWatcher.getConversationModelState(sessionId);
    const hasSavedModel = Boolean(
      (meta.lastModel && !isInternalWorkerModel(meta.lastModel)) ||
        meta.lastThoughtLevel ||
        this.desktopSessionModels.has(sessionId) ||
        tx.model
    );
    const hasExplicitPolicy = Boolean(meta.isSideQuestion || meta.execPolicy);
    const acpCfg = bridge.getSessionConfig(sessionId);
    const needModel = hasSavedModel && acpCfg?.model !== fullModelId;
    const needThought =
      hasSavedModel && supportedLevels.length > 0 && acpCfg?.thoughtLevel !== desiredThought;
    const appliedBackendPolicy = bridge.getAppliedBackendExecPolicy(sessionId);
    const needPolicy =
      (desiredPolicy === "plan" || hasExplicitPolicy) &&
      (acpCfg?.execPolicy !== desiredPolicy || appliedBackendPolicy !== desiredPolicy);

    if (!needModel && !needThought && !needPolicy) {
      return acpCfg;
    }

    return bridge.setConfig(
      sessionId,
      {
        ...(needModel ? { model: fullModelId } : {}),
        ...(needThought ? { thoughtLevel: desiredThought } : {}),
        ...(needPolicy ? { execPolicy: desiredPolicy } : {})
      },
      { strictMode: desiredPolicy === "plan" }
    );
  }

  private async loadSessionSmart(sessionId: string, cwd: string) {
    const preferred = this.resolveSessionAppDataDir(sessionId);
    try {
      const bridge = this.getAcpBridge(preferred);
      let cfg = await bridge.loadOrResumeSession(sessionId, cwd);
      this.sessionAppDirs.set(sessionId, preferred);
      const meta = this.metaStore.get(sessionId);
      const isPlan = this.resolveSessionExecPolicy(meta) === "plan";
      try {
        cfg = (await this.syncAcpSessionConfig(bridge, sessionId)) ?? cfg;
      } catch (syncErr) {
        if (isPlan) throw syncErr;
      }
      return { cfg, appDataDir: preferred };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const match = msg.match(/app data dir "([^"]+)"/i);
      if (match?.[1] && match[1] !== preferred) {
        const altDir = match[1];
        const altBridge = this.getAcpBridge(altDir);
        let cfg = await altBridge.loadOrResumeSession(sessionId, cwd);
        this.sessionAppDirs.set(sessionId, altDir);
        const meta = this.metaStore.get(sessionId);
        const isPlan = this.resolveSessionExecPolicy(meta) === "plan";
        try {
          cfg = (await this.syncAcpSessionConfig(altBridge, sessionId)) ?? cfg;
        } catch (syncErr) {
          if (isPlan) throw syncErr;
        }
        return { cfg, appDataDir: altDir };
      }
      throw err;
    }
  }

  private resolveSessionModelSelection(sessionId: string): {
    model: string;
    thoughtLevel: ThoughtLevel;
    explicitFullModel?: string;
  } {
    const meta = this.metaStore.get(sessionId);
    const tx = this.brainWatcher.getConversationModelState(sessionId);
    const pwaTs = meta.lastModelUpdatedAt ?? 0;
    const txTs = tx.observedAtMs ?? 0;

    const storedLastModel =
      meta.lastModel && !isInternalWorkerModel(meta.lastModel)
        ? meta.lastModel
        : undefined;

    if (storedLastModel && pwaTs > txTs) {
      const parsed = parseModelAndThought(storedLastModel);
      const rawBase = parsed?.model ?? storedLastModel;
      const base = isCodexModel(rawBase)
        ? this.resolveLegacyCodexModelId(rawBase)
        : rawBase;
      const thought = clampThoughtLevel(
        base,
        meta.lastThoughtLevel ?? parsed?.thoughtLevel ?? "high",
        this.availableFullModelIds
      );
      return {
        model: base,
        thoughtLevel: thought,
        explicitFullModel:
          this.desktopSessionModels.get(sessionId) ??
          resolveFullModelId(base, thought, this.availableFullModelIds)
      };
    }

    if (tx.model) {
      const txModel = isCodexModel(tx.model)
        ? this.resolveLegacyCodexModelId(tx.model)
        : tx.model;
      return {
        model: txModel,
        thoughtLevel: clampThoughtLevel(
          txModel,
          tx.thoughtLevel ?? meta.lastThoughtLevel ?? "high",
          this.availableFullModelIds
        )
      };
    }

    const fallbackParsed = storedLastModel ? parseModelAndThought(storedLastModel) : null;
    const rawFallback = fallbackParsed?.model ?? storedLastModel ?? "gemini-4-neon";
    const fallbackModel = isCodexModel(rawFallback)
      ? this.resolveLegacyCodexModelId(rawFallback)
      : rawFallback;
    return {
      model: fallbackModel,
      thoughtLevel: clampThoughtLevel(
        fallbackModel,
        meta.lastThoughtLevel ?? fallbackParsed?.thoughtLevel ?? "high",
        this.availableFullModelIds
      )
    };
  }

  private resolveSessionCwd(sessionId: string): string {
    const meta = this.metaStore.get(sessionId);
    const created = this.createdDesktopMetadata.get(sessionId);
    const prompted = this.promptedDesktopSessions.get(sessionId);
    const sqlMeta = this.brainWatcher.getSqliteSnapshot().summaries.get(sessionId);
    return decodeCwd(
      meta.projectPath ||
        created?.cwd ||
        prompted?.cwd ||
        sqlMeta?.projectPath ||
        this.config.defaultCwd
    );
  }

  private mergeConfigWithTranscriptTruth(
    sessionId: string,
    cfg: SessionConfigState
  ): SessionConfigState {
    const sel = this.resolveSessionModelSelection(sessionId);
    const baseModels = (
      cfg.availableModels && cfg.availableModels.length > 0
        ? cfg.availableModels
        : this.availableBaseModels
    ).map((m) => ({
      ...m,
      supportedThoughtLevels:
        m.supportedThoughtLevels ??
        getSupportedThoughtLevels(m.id, this.availableFullModelIds)
    }));
    for (const codexOpt of this.getCodexModelOptions()) {
      if (!baseModels.some((m) => m.id === codexOpt.id)) {
        baseModels.push({
          ...codexOpt,
          supportedThoughtLevels: ["low", "medium", "high", "xhigh"]
        });
      }
    }
    const supported = getSupportedThoughtLevels(sel.model, this.availableFullModelIds);
    const clampedThought = clampThoughtLevel(
      sel.model,
      sel.thoughtLevel,
      this.availableFullModelIds
    );
    return {
      ...cfg,
      model: sel.model,
      thoughtLevel: clampedThought,
      executionChannel: isCodexModel(sel.model) ? "codex" : (cfg.executionChannel ?? "acp"),
      availableModels: baseModels,
      availableThoughtLevels: toThoughtLevelOptions(supported)
    };
  }

  private buildDesktopSessionConfig(
    sessionId: string,
    channelHint?: ExecutionChannel
  ): SessionConfigState {
    const meta = this.metaStore.get(sessionId);
    const sel = this.resolveSessionModelSelection(sessionId);
    const channel: ExecutionChannel = isCodexModel(sel.model)
      ? "codex"
      : (channelHint ?? (this.lastDesktopBridgeAvailable ? "desktop" : "acp"));
    const supported = getSupportedThoughtLevels(sel.model, this.availableFullModelIds);
    const rawPolicy = this.resolveSessionExecPolicy(meta);
    const effectivePolicy: ExecPolicy =
      (channel === "codex" || channel === "desktop") && rawPolicy === "ask"
        ? "auto"
        : rawPolicy;
    return {
      sessionId,
      model: sel.model,
      thoughtLevel: clampThoughtLevel(sel.model, sel.thoughtLevel, this.availableFullModelIds),
      execPolicy: effectivePolicy,
      executionChannel: channel,
      availableModels: this.getAvailableModels(),
      availableThoughtLevels: toThoughtLevelOptions(supported),
      availableCommands: scanInstalledSkills(undefined, this.resolveSessionCwd(sessionId))
    };
  }

  private unsubscribeClientBrainWatch(
    clientId: string,
    sessionId: string,
    expectedToken?: string
  ): void {
    const subMap = this.clientBrainSubs.get(clientId);
    if (!subMap) return;
    const sub = subMap.get(sessionId);
    if (sub && (!expectedToken || sub.token === expectedToken)) {
      subMap.delete(sessionId);
      sub.unsub();
    }
    if (subMap.size === 0) {
      this.clientBrainSubs.delete(clientId);
    }
  }

  private unsubscribeAllForSession(sessionId: string): void {
    for (const [cid, subMap] of Array.from(this.clientBrainSubs.entries())) {
      const sub = subMap.get(sessionId);
      if (sub) {
        subMap.delete(sessionId);
        sub.unsub();
      }
      if (subMap.size === 0) {
        this.clientBrainSubs.delete(cid);
      }
    }
    const internalUnsub = this.internalDesktopWatches.get(sessionId);
    if (internalUnsub) {
      this.internalDesktopWatches.delete(sessionId);
      internalUnsub();
    }
  }

  private subscribeClientToBrainWatch(
    clientId: string,
    sessionId: string,
    options: {
      skipInitial?: boolean;
      afterOffset?: number;
      afterLineIdx?: number;
      afterTurnAnchorOffset?: number;
      afterTurnAnchorLineIdx?: number;
      lastUserPrompt?: string;
      maxTurns?: number;
    } = {}
  ) {
    const prevSub = clientId ? this.clientBrainSubs.get(clientId)?.get(sessionId) : undefined;
    const watchToken = clientId ? crypto.randomUUID() : "";

    const res = this.brainWatcher.watch(
      sessionId,
      (items, meta) => {
        const emitEvent = (eventName: string, data: Record<string, unknown>) => {
          if (clientId) {
            void this.sendEncryptedToClient(clientId, {
              kind: "rpc.event",
              event: eventName,
              data
            }).catch(() => undefined);
          } else {
            void this.broadcastEvent(eventName, data);
          }
        };

        if (meta?.overviewDirty) {
          emitEvent("brain.overview.dirty", { sessionId, ts: Date.now() });
        }

        if (this.isAnyBridgeRunning(sessionId) || items.length === 0) return;

        const hasActiveDeltaSignal = items.some(
          (it) =>
            it.role === "user" ||
            Boolean(it.toolCalls?.some((tc) => tc.status === "running"))
        );
        if (hasActiveDeltaSignal) {
          this.brainWatcher.setFastPoll(sessionId, true);
        }
        const isReset = Boolean(meta?.reset);
        const emittedItems = isReset
          ? this.mergeLiveTurnIntoTranscript(
              sessionId,
              this.prependContinuedAncestors(
                sessionId,
                mergeChronologicalTranscripts(
                  items,
                  this.codexTranscripts.readItems(sessionId)
                ),
                Math.max(250, items.length + 100)
              ),
              this.isSessionRunningNow(sessionId)
            )
          : items;
        const payloadData = {
          sessionId,
          items: emittedItems,
          rev: ++this.brainEmitSeq,
          upsert: meta?.upsert ?? true,
          ...(isReset ? { reset: true } : {})
        };
        emitEvent("brain.transcript.chunk", payloadData);
        if (!meta?.overviewDirty) {
          emitEvent("brain.overview.dirty", { sessionId, ts: Date.now() });
        }
        if (items.some((it) => it.role === "assistant" && it.model)) {
          const updatedCfg = this.buildDesktopSessionConfig(sessionId);
          emitEvent("session.event", {
            sessionId,
            kind: "config_update",
            config: updatedCfg
          });
        }
      },
      options
    );

    if (clientId) {
      let subMap = this.clientBrainSubs.get(clientId);
      if (!subMap) {
        subMap = new Map();
        this.clientBrainSubs.set(clientId, subMap);
      }
      subMap.set(sessionId, { unsub: res.unsubscribe, token: watchToken });
      if (prevSub) {
        prevSub.unsub();
      }
    }
    if (this.isSessionRunningNow(sessionId)) {
      this.brainWatcher.setFastPoll(sessionId, true);
    }
    return { ...res, watchToken };
  }

  private async sendPromptViaDesktop(
    sessionId: string,
    input: { text: string; images?: PromptImage[]; readOnly?: boolean },
    preUpdateTime?: string
  ): Promise<void> {
    if (!this.internalDesktopWatches.has(sessionId)) {
      const sub = this.subscribeClientToBrainWatch("", sessionId, { skipInitial: true });
      this.internalDesktopWatches.set(sessionId, sub.unsubscribe);
    }
    this.brainWatcher.setFastPoll(sessionId, true);

    const prevEntry = this.desktopRunningSessions.get(sessionId);
    if (prevEntry?.timer) {
      clearTimeout(prevEntry.timer);
    }

    const t0 = Date.now();
    const meta = this.metaStore.get(sessionId);
    const effectiveReadOnly = Boolean(
      input.readOnly || this.resolveSessionExecPolicy(meta) === "plan"
    );
    const sel = this.resolveSessionModelSelection(sessionId);
    const explicitModel = sel.explicitFullModel;
    const entry: { startedAt: number; timer: NodeJS.Timeout | null; model?: string } = {
      startedAt: t0,
      timer: null,
      model: explicitModel
    };
    this.desktopRunningSessions.set(sessionId, entry);

    try {
      await this.desktopBridge.sendMessage({
        conversationId: sessionId,
        text: input.text,
        images: input.images,
        model: explicitModel,
        ...(effectiveReadOnly ? { readOnly: true } : {})
      });
    } catch (err) {
      if (effectiveReadOnly && isDesktopReadOnlyUnsupportedError(err)) {
        this.desktopSendSupportsReadOnly = false;
      }
      if (this.desktopRunningSessions.get(sessionId) === entry) {
        this.desktopRunningSessions.delete(sessionId);
      }
      const internalUnsub = this.internalDesktopWatches.get(sessionId);
      if (internalUnsub) {
        this.internalDesktopWatches.delete(sessionId);
        internalUnsub();
      }
      this.brainWatcher.setFastPoll(sessionId, false);
      throw err;
    }

    void this.broadcastEvent("session.event", {
      sessionId,
      kind: "turn_start",
      ts: t0,
      via: "desktop"
    });

    this.pollDesktopTurnCompletion(sessionId, entry, preUpdateTime, {
      notify: !meta.isSideQuestion
    });
  }

  private pollDesktopTurnCompletion(
    sessionId: string,
    entry: { startedAt: number; timer: NodeJS.Timeout | null; model?: string },
    preUpdateTime?: string,
    options: {
      notify?: boolean;
      pollIntervalMs?: number;
      pickupTimeoutMs?: number;
      disconnectTimeoutMs?: number;
      maxDurationMs?: number;
    } = {}
  ): void {
    const pollIntervalMs = options.pollIntervalMs ?? this.desktopPollIntervalMs;
    const pickupTimeoutMs = options.pickupTimeoutMs ?? this.desktopPickupTimeoutMs;
    const disconnectTimeoutMs = options.disconnectTimeoutMs ?? this.desktopDisconnectTimeoutMs;
    const maxDurationMs = options.maxDurationMs ?? this.desktopMaxTurnDurationMs;
    let sawRunning = false;
    let sawUpdateMoved = false;
    let sawTranscriptChange = false;
    let idleCount = 0;

    const readTranscriptSig = (): { size: number; mtimeMs: number } => {
      try {
        const tPath = this.brainWatcher.getTranscriptPath(sessionId);
        if (!fs.existsSync(tPath)) return { size: -1, mtimeMs: -1 };
        const st = fs.statSync(tPath);
        return { size: st.size, mtimeMs: st.mtimeMs };
      } catch {
        return { size: -1, mtimeMs: -1 };
      }
    };
    const initialTranscript = readTranscriptSig();

    const finish = (stopReason: string) => {
      if (this.desktopRunningSessions.get(sessionId) !== entry) return;
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      this.desktopRunningSessions.delete(sessionId);
      this.brainWatcher.flush(sessionId);
      this.brainWatcher.setFastPoll(sessionId, false);
      const internalUnsub = this.internalDesktopWatches.get(sessionId);
      if (internalUnsub) {
        this.internalDesktopWatches.delete(sessionId);
        internalUnsub();
      }
      const elapsedMs = Date.now() - entry.startedAt;
      const isConfirmedCompletion = stopReason === "end_turn";
      void this.broadcastEvent("session.event", {
        sessionId,
        kind: "turn_done",
        stopReason,
        ...(isConfirmedCompletion ? {} : { uncertain: true }),
        elapsedMs,
        via: "desktop"
      });
      void this.broadcastEvent("sessions.changed", { ts: Date.now() });
      const parentSid = this.metaStore.get(sessionId).parentSessionId;
      if (parentSid) {
        void this.broadcastEvent("brain.overview.dirty", {
          sessionId: parentSid,
          ts: Date.now()
        });
      }
      if (isConfirmedCompletion && options.notify !== false) {
        void this.notifier.send({
          event: "done",
          sessionId,
          deviceId: this.identity.deviceId,
          deepLinkUrl: this.buildSessionDeepLink(sessionId),
          title: "任务已完成",
          body: `桌面端已完成 · 耗时 ${(elapsedMs / 1000).toFixed(1)}s`
        });
      }
    };

    const tick = async () => {
      if (this.stopped || this.desktopRunningSessions.get(sessionId) !== entry) return;
      const elapsedMs = Date.now() - entry.startedAt;
      if (elapsedMs >= maxDurationMs) {
        finish("max_turn_time");
        return;
      }

      const curTranscript = readTranscriptSig();
      if (
        (initialTranscript.size < 0 && curTranscript.size > 0) ||
        (initialTranscript.size >= 0 &&
          (curTranscript.size !== initialTranscript.size ||
            curTranscript.mtimeMs > initialTranscript.mtimeMs))
      ) {
        sawTranscriptChange = true;
      }

      try {
        const st = await this.desktopBridge.getConversationState(sessionId);
        if (this.stopped || this.desktopRunningSessions.get(sessionId) !== entry) return;
        const stMs = st.updateTime ? Date.parse(st.updateTime) : Number.NaN;
        const preMs = preUpdateTime ? Date.parse(preUpdateTime) : Number.NaN;
        const updateMoved =
          (Boolean(preUpdateTime && st.updateTime && st.updateTime !== preUpdateTime) &&
            (!Number.isFinite(stMs) || !Number.isFinite(preMs) || stMs > preMs)) ||
          (Number.isFinite(stMs) &&
            (Number.isFinite(preMs) ? stMs > preMs : stMs > entry.startedAt));
        if (updateMoved) {
          sawUpdateMoved = true;
        }

        const stateStr = (st.runState ?? "").toUpperCase();
        if (st.exists && (stateStr.includes("RUNNING") || stateStr.includes("CANCELLING"))) {
          sawRunning = true;
          idleCount = 0;
        } else if (st.exists && Boolean(stateStr) && stateStr.includes("IDLE")) {
          idleCount++;
          const hasEvidenceOfExecution =
            sawRunning || sawUpdateMoved || sawTranscriptChange;
          if (hasEvidenceOfExecution && idleCount >= 2) {
            finish("end_turn");
            return;
          }
          if (!hasEvidenceOfExecution && elapsedMs >= pickupTimeoutMs) {
            finish("pickup_timeout");
            return;
          }
        } else if (
          !sawRunning &&
          !sawUpdateMoved &&
          !sawTranscriptChange &&
          elapsedMs >= pickupTimeoutMs
        ) {
          finish("pickup_timeout");
          return;
        }
      } catch {
        // Keep polling if desktop bridge is temporarily busy; exit if bridge is gone > disconnectTimeoutMs
        if (!(await this.desktopBridge.isAvailable()) && elapsedMs >= disconnectTimeoutMs) {
          this.lastDesktopBridgeAvailable = false;
          finish("bridge_disconnected");
          return;
        }
      }

      if (this.stopped || this.desktopRunningSessions.get(sessionId) !== entry) return;
      entry.timer = setTimeout(() => {
        void tick();
      }, pollIntervalMs);
      entry.timer.unref();
    };

    entry.timer = setTimeout(() => {
      void tick();
    }, pollIntervalMs);
    entry.timer.unref();
  }

  private resolveBrainDirForSession(sessionId: string): string {
    const primary = this.brainWatcher.getBrainDir();
    if (!sessionId) return primary;
    const primaryConv = path.join(primary, path.basename(sessionId));
    if (fs.existsSync(primaryConv)) return primary;
    if (this.resolveSessionAppDataDir(sessionId) === "antigravity-cli") {
      const cliBrain = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
      if (fs.existsSync(path.join(cliBrain, path.basename(sessionId)))) {
        return cliBrain;
      }
    }
    return primary;
  }

  private prepareInteractivePrompt(sessionId: string, rawText: string): string {
    if (!rawText.trim()) return rawText;
    const sel = this.resolveSessionModelSelection(sessionId);
    // Codex CLI consumes the clean prompt + its own thread/priorContext directly without Agy channel XML
    if (isCodexModel(sel.model)) {
      return rawText;
    }

    const meta = this.metaStore.get(sessionId);
    const readOnlyPlan = !meta.isSideQuestion && this.resolveSessionExecPolicy(meta) === "plan";

    let interveningContext: string | undefined;
    if (meta.codexUpdatedAt) {
      try {
        const codexItems = this.codexTranscripts.readItems(sessionId);
        if (codexItems.length > 0) {
          let lastBrainMs = 0;
          for (const it of this.brainWatcher.readTranscript(sessionId, 8).items) {
            const ms = it.createdAt ? Date.parse(it.createdAt) : Number.NaN;
            if (Number.isFinite(ms) && ms > lastBrainMs) lastBrainMs = ms;
          }
          const newerCodex = codexItems.filter((it) => {
            if (it.role !== "user" && it.role !== "assistant") return false;
            const ms = it.createdAt ? Date.parse(it.createdAt) : Number.NaN;
            return Number.isFinite(ms) ? ms > lastBrainMs + 200 : lastBrainMs === 0;
          });
          if (newerCodex.length > 0) {
            const lines = newerCodex
              .slice(-8)
              .map((m) => {
                const text = (m.content || "").trim();
                if (!text) return "";
                return `${m.role === "user" ? "User" : "Codex"}: ${text.slice(0, 800)}`;
              })
              .filter(Boolean);
            if (lines.length > 0) {
              interveningContext = lines.join("\n\n").slice(-4500);
            }
          }
        }
      } catch {
        // ignore codex context bridge errors
      }
    }

    return buildUniversalChannelPrompt(rawText, "context-only", {
      readOnlyPlan,
      interveningContext
    });
  }

  private async sendPromptViaCodex(
    sessionId: string,
    input: { text: string; displayText?: string; images?: PromptImage[]; cwd: string },
    thoughtLevel: ThoughtLevel,
    modelId?: string
  ): Promise<void> {
    const meta = this.metaStore.get(sessionId);
    const wasFirstTurn = !this.hasPriorConversationHistory(sessionId);
    const hadEstablishedTitle = Boolean(this.getEstablishedNonPlaceholderTitle(sessionId));
    const preTurnAutoTitle = meta.autoTitle?.trim() || "";
    const effectiveCodexModel = normalizeCodexModelId(modelId ?? meta.lastModel);
    const cwd = decodeCwd(input.cwd || meta.projectPath || this.config.defaultCwd);
    const execPolicy = this.resolveSessionExecPolicy(meta);
    const userTs = Date.now();
    const userCreatedAt = new Date(userTs).toISOString();

    let priorContext: string | undefined;
    if (!meta.codexThreadId) {
      priorContext = formatPriorContextForCodex(this.readMergedTranscript(sessionId, 16));
    } else if (meta.codexUpdatedAt) {
      const lastCodexMs = Date.parse(meta.codexUpdatedAt);
      if (Number.isFinite(lastCodexMs)) {
        const newerAgyTurns = this.brainWatcher
          .readTranscript(sessionId, 16)
          .items.filter((it) => {
            const ts = it.createdAt ? Date.parse(it.createdAt) : Number.NaN;
            return Number.isFinite(ts) && ts > lastCodexMs + 500;
          });
        if (newerAgyTurns.length > 0) {
          priorContext = formatPriorContextForCodex(newerAgyTurns);
        }
      }
    }

    const initialUserItem: TranscriptItem = {
      id: `codex-u-${userTs}`,
      role: "user",
      content: input.displayText ?? input.text,
      images: input.images && input.images.length > 0 ? input.images : undefined,
      createdAt: userCreatedAt
    };
    this.codexTranscripts.appendItems(sessionId, [initialUserItem]);
    this.metaStore.update(sessionId, { codexUpdatedAt: userCreatedAt });

    void this.broadcastEvent("sessions.changed", { ts: Date.now() });

    try {
      const result = await this.codexBridge.runTurn({
        sessionId,
        cwd,
        prompt: input.text,
        images: input.images,
        threadId: meta.codexThreadId,
        model: effectiveCodexModel,
        thoughtLevel,
        execPolicy,
        priorContext,
        hooks: {
          onSessionEvent: (evName, data) => {
            void this.broadcastEvent(evName, data);
          }
        },
        onThreadId: (threadId) => {
          this.metaStore.update(sessionId, { codexThreadId: threadId });
        }
      });

      const endTs = Math.max(userTs + 1, Date.now());
      const assistantCreatedAt = new Date(endTs).toISOString();
      const itemsToPersist: TranscriptItem[] = [
        {
          id: `codex-u-${userTs}`,
          role: "user",
          content: input.displayText ?? input.text,
          images: input.images && input.images.length > 0 ? input.images : undefined,
          createdAt: userCreatedAt
        }
      ];
      if (result.assistantText || result.thinkingText || result.toolCalls.length > 0) {
        itemsToPersist.push({
          id: `codex-a-${userTs}`,
          role: "assistant",
          content: result.assistantText,
          thinking: result.thinkingText || undefined,
          toolCalls: result.toolCalls.length > 0 ? result.toolCalls : undefined,
          model: result.modelLabel || effectiveCodexModel,
          usage: result.usage,
          createdAt: assistantCreatedAt
        });
      }
      this.codexTranscripts.appendItems(sessionId, itemsToPersist);
      void this.broadcastEvent("brain.transcript.chunk", {
        sessionId,
        items: compactInitialTranscriptWireItems(itemsToPersist, { fastInitial: true }),
        rev: ++this.brainEmitSeq,
        upsert: true
      });

      const latestMeta = this.metaStore.get(sessionId);
      const modelSwitchedDuringRun = Boolean(
        latestMeta.lastModel &&
          latestMeta.lastModel !== effectiveCodexModel &&
          (latestMeta.lastModelUpdatedAt ?? 0) >= userTs
      );
      this.metaStore.recordTurnStats(sessionId, {
        tokens: result.usage?.totalTokens,
        durationMs: endTs - userTs,
        model: modelSwitchedDuringRun ? undefined : effectiveCodexModel
      });
      let refinedAutoTitle: string | undefined;
      if (
        wasFirstTurn &&
        !hadEstablishedTitle &&
        !latestMeta.customTitle &&
        (!latestMeta.autoTitle || isGenericMediaPlaceholderTitle(latestMeta.autoTitle))
      ) {
        const candidate = deriveAutoConversationTitle({
          userText: input.displayText ?? input.text,
          assistantText: result.assistantText,
          imageCount: input.images?.length
        });
        if (candidate && candidate !== latestMeta.autoTitle) {
          refinedAutoTitle = candidate;
        }
      }

      this.metaStore.update(sessionId, {
        codexUpdatedAt: assistantCreatedAt,
        ...(refinedAutoTitle ? { autoTitle: refinedAutoTitle } : {}),
        ...(modelSwitchedDuringRun
          ? {}
          : {
              lastModel: effectiveCodexModel,
              lastModelUpdatedAt: endTs
            }),
        ...(result.threadId ? { codexThreadId: result.threadId } : {})
      });
      if (wasFirstTurn && !hadEstablishedTitle && !latestMeta.customTitle) {
        const finalAutoTitle = refinedAutoTitle ?? latestMeta.autoTitle;
        if (finalAutoTitle) {
          void this.syncAutoTitleToDesktop(sessionId, finalAutoTitle, {
            allowUpgradeFrom: preTurnAutoTitle || undefined
          });
        }
      }
      void this.broadcastEvent("sessions.changed", { ts: Date.now() });

      if (!result.cancelled && !meta.isSideQuestion) {
        void this.notifier.send({
          event: "done",
          sessionId,
          deviceId: this.identity.deviceId,
          deepLinkUrl: this.buildSessionDeepLink(sessionId),
          title: "Codex 任务已完成",
          body: `耗时 ${((endTs - userTs) / 1000).toFixed(1)}s`
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const partial = err instanceof CodexTurnError ? err.partialResult : undefined;
      const errEndTs = Math.max(userTs + 1, Date.now());
      const errCreatedAt = new Date(errEndTs).toISOString();
      const errItems: TranscriptItem[] = [
        {
          id: `codex-u-${userTs}`,
          role: "user",
          content: input.displayText ?? input.text,
          images: input.images && input.images.length > 0 ? input.images : undefined,
          createdAt: userCreatedAt
        }
      ];
      if (
        partial &&
        (partial.assistantText || partial.thinkingText || partial.toolCalls.length > 0)
      ) {
        errItems.push({
          id: `codex-a-${userTs}`,
          role: "assistant",
          content: partial.assistantText,
          thinking: partial.thinkingText || undefined,
          toolCalls: partial.toolCalls.length > 0 ? partial.toolCalls : undefined,
          model: partial.modelLabel || effectiveCodexModel,
          usage: partial.usage,
          createdAt: new Date(Math.max(userTs + 1, errEndTs - 1)).toISOString()
        });
      }
      errItems.push({
        id: `codex-err-${userTs}`,
        role: "system",
        content: `Codex 执行失败：${msg}`,
        createdAt: errCreatedAt
      });
      this.codexTranscripts.appendItems(sessionId, errItems);
      void this.broadcastEvent("brain.transcript.chunk", {
        sessionId,
        items: compactInitialTranscriptWireItems(errItems, { fastInitial: true }),
        rev: ++this.brainEmitSeq,
        upsert: true
      });
      const latestErrMeta = this.metaStore.get(sessionId);
      const modelSwitchedBeforeErr = Boolean(
        latestErrMeta.lastModel &&
          latestErrMeta.lastModel !== effectiveCodexModel &&
          (latestErrMeta.lastModelUpdatedAt ?? 0) >= userTs
      );
      this.metaStore.update(sessionId, {
        codexUpdatedAt: errCreatedAt,
        ...(partial?.threadId ? { codexThreadId: partial.threadId } : {}),
        ...(modelSwitchedBeforeErr
          ? {}
          : {
              lastModel: effectiveCodexModel,
              lastModelUpdatedAt: errEndTs
            })
      });
      void this.broadcastEvent("session.event", {
        sessionId,
        kind: "error",
        message: msg
      });
      void this.broadcastEvent("sessions.changed", { ts: Date.now() });
      if (!meta.isSideQuestion) {
        void this.notifier.send({
          event: "error",
          sessionId,
          deviceId: this.identity.deviceId,
          deepLinkUrl: this.buildSessionDeepLink(sessionId),
          title: "Codex 执行失败",
          body: msg.slice(0, 120)
        });
      }
    }
  }

  private preparePromptWithPendingContinuedContext(
    sessionId: string,
    rawText: string
  ): { effectiveText: string; shouldMarkDelivered: boolean } {
    const meta = this.metaStore.get(sessionId);
    if (meta.continuedContextDelivered === true) {
      return { effectiveText: rawText, shouldMarkDelivered: false };
    }

    let pending = meta.continuedContextDelivered === false;
    if (!pending && meta.continuedFromSessionId) {
      const txPath = this.brainWatcher.getTranscriptPath(sessionId);
      if (fs.existsSync(txPath)) {
        try {
          const fd = fs.openSync(txPath, "r");
          try {
            const buf = Buffer.alloc(16384);
            const n = fs.readSync(fd, buf, 0, buf.length, 0);
            const head = buf.subarray(0, n).toString("utf8");
            if (
              head.includes("<AGY_LINK_CHANNEL>") ||
              head.includes("[旁路分支提问 / Side Question]") ||
              head.includes("## 历史对话摘要")
            ) {
              this.metaStore.update(sessionId, { continuedContextDelivered: true });
              return { effectiveText: rawText, shouldMarkDelivered: false };
            }
            pending = true;
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          pending = this.readOwnMergedTranscript(sessionId, 5).length === 0;
        }
      } else if (this.readOwnMergedTranscript(sessionId, 5).length === 0) {
        pending = true;
      }
    }

    if (!pending) {
      return { effectiveText: rawText, shouldMarkDelivered: false };
    }

    if (
      rawText.includes("<AGY_LINK_CHANNEL>") ||
      rawText.includes("[旁路分支提问 / Side Question]") ||
      rawText.includes("## 历史对话摘要")
    ) {
      return { effectiveText: rawText, shouldMarkDelivered: true };
    }

    const ancestors = this.prependContinuedAncestors(sessionId, [], 250);
    if (ancestors.length === 0) {
      return { effectiveText: rawText, shouldMarkDelivered: false };
    }

    const delayedRecovery = this.readOwnMergedTranscript(sessionId, 5).length > 0;
    const effectiveText = formatContinuedRelayPrompt(rawText, ancestors, {
      isSideQuestion: Boolean(meta.isSideQuestion),
      readOnly: this.resolveSessionExecPolicy(meta) === "plan",
      sourceHint: "codex_handoff",
      delayedRecovery
    });
    return { effectiveText, shouldMarkDelivered: true };
  }

  private async sendPromptSmart(
    sessionId: string,
    input: { text: string; displayText?: string; images?: PromptImage[]; cwd: string }
  ): Promise<void> {
    const { effectiveText, shouldMarkDelivered } =
      this.preparePromptWithPendingContinuedContext(sessionId, input.text);
    const effectiveInput =
      effectiveText === input.text ? input : { ...input, text: effectiveText };
    const markDeliveredIfNeeded = () => {
      if (shouldMarkDelivered) {
        this.metaStore.update(sessionId, { continuedContextDelivered: true });
      }
    };

    const sel = this.resolveSessionModelSelection(sessionId);
    if (isCodexModel(sel.model)) {
      const codexStatus = this.codexBridge.detectStatus();
      if (codexStatus.available) {
        await this.sendPromptViaCodex(sessionId, effectiveInput, sel.thoughtLevel, sel.model);
        markDeliveredIfNeeded();
        return;
      }
      void this.broadcastEvent("session.event", {
        sessionId,
        kind: "error",
        message: "当前设备未检测到已登录或已配置的 Codex CLI"
      });
      return;
    }

    let usedDesktop = false;
    let acpBridge: AcpBridge | null = null;
    try {
      const meta = this.metaStore.get(sessionId);
      const desiredPolicy: ExecPolicy = this.resolveSessionExecPolicy(meta);
      const forceAcpForPolicy =
        !this.disableAcp &&
        (desiredPolicy === "plan"
          ? !meta.isSideQuestion || this.desktopSendSupportsReadOnly === false
          : Boolean(meta.isSideQuestion));

      const preferred = this.resolveSessionAppDataDir(sessionId);
      if (
        !forceAcpForPolicy &&
        UUID_RE.test(sessionId) &&
        preferred === "antigravity" &&
        (await this.desktopBridge.isAvailable())
      ) {
        try {
          const st = await this.desktopBridge.getConversationState(sessionId);
          if (st.exists) {
            usedDesktop = true;
            await this.sendPromptViaDesktop(
              sessionId,
              {
                ...effectiveInput,
                ...(desiredPolicy === "plan" ? { readOnly: true } : {})
              },
              st.updateTime
            );
            markDeliveredIfNeeded();
            return;
          }
        } catch (err) {
          if (usedDesktop) {
            if (
              desiredPolicy === "plan" &&
              !this.disableAcp &&
              isDesktopReadOnlyUnsupportedError(err)
            ) {
              usedDesktop = false;
            } else {
              throw err;
            }
          }
          // If ConversationService lookup failed or Desktop send-message lacks --read-only,
          // fall through to ACP.
        }
      }

      let bridge = this.getAcpBridge(preferred);
      if (!bridge.hasSessionLoaded(sessionId)) {
        const loaded = await this.loadSessionSmart(sessionId, effectiveInput.cwd);
        bridge = this.getAcpBridge(loaded.appDataDir);
      }
      await this.syncAcpSessionConfig(bridge, sessionId);
      acpBridge = bridge;
      await bridge.sendPrompt(sessionId, effectiveInput);
      markDeliveredIfNeeded();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void this.broadcastEvent("session.event", {
        sessionId,
        kind: "error",
        message: msg
      });
    } finally {
      if (!usedDesktop) {
        // Wait briefly for ACP child streams to finish writing to disk and notify watchers cleanly
        this.brainWatcher.flush(sessionId);
        void this.broadcastEvent("sessions.changed", { ts: Date.now() });
        if (acpBridge && !acpBridge.isRunningSession(sessionId)) {
          await acpBridge.closeSession(sessionId);
        }
      }
    }
  }
}
