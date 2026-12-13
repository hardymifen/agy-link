import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  ExecPolicy,
  ModelOption,
  PromptImage,
  ThoughtLevel,
  TranscriptItem
} from "@agy-link/protocol";

export type CodexToolCallRecord = NonNullable<TranscriptItem["toolCalls"]>[number];
export type CodexUsageSummary = NonNullable<TranscriptItem["usage"]>;

export interface CodexPartialTurnResult {
  threadId?: string;
  assistantText: string;
  thinkingText: string;
  toolCalls: CodexToolCallRecord[];
  usage?: CodexUsageSummary;
  modelLabel: string;
}

export class CodexTurnError extends Error {
  readonly stopReason = "error" as const;
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly partialResult: CodexPartialTurnResult;

  constructor(
    message: string,
    opts: {
      exitCode: number | null;
      exitSignal: NodeJS.Signals | null;
      partialResult: CodexPartialTurnResult;
    }
  ) {
    super(message);
    this.name = "CodexTurnError";
    this.exitCode = opts.exitCode;
    this.exitSignal = opts.exitSignal;
    this.partialResult = opts.partialResult;
  }
}
import { CODEX_MODEL_ID } from "./model-utils.js";

export interface CodexRuntimeStatus {
  available: boolean;
  bin: string | null;
  configuredModel: string | null;
  modelOption: ModelOption | null;
}

export interface CodexBridgeHooks {
  onSessionEvent: (eventName: string, data: unknown) => void;
}

function getCodexHome(): string {
  return process.env.CODEX_HOME
    ? path.resolve(process.env.CODEX_HOME)
    : path.join(os.homedir(), ".codex");
}

export function locateCodexBinary(): string | null {
  if (process.env.AGY_LINK_CODEX_BIN) {
    return process.env.AGY_LINK_CODEX_BIN;
  }
  const home = os.homedir();
  const candidates =
    process.platform === "win32"
      ? [
          path.join(home, ".local", "bin", "codex.exe"),
          "codex.cmd",
          "codex.exe",
          "codex"
        ]
      : [
          path.join(home, ".local", "bin", "codex"),
          "/opt/homebrew/bin/codex",
          "/usr/local/bin/codex",
          "/Applications/Codex.app/Contents/Resources/codex",
          "codex"
        ];

  for (const bin of candidates) {
    if (path.isAbsolute(bin)) {
      if (fs.existsSync(bin)) return bin;
      continue;
    }
    try {
      const locator = process.platform === "win32" ? "where" : "which";
      const out = execFileSync(locator, [bin], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      if (out) return out.split(/\r?\n/)[0].trim();
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export function detectCodexRuntime(codexHome = getCodexHome()): CodexRuntimeStatus {
  const bin = locateCodexBinary();
  if (!bin) {
    return {
      available: false,
      bin: null,
      configuredModel: null,
      modelOption: null
    };
  }

  let configuredModel: string | null = null;
  let hasProviderConfig = false;
  const configPath = path.join(codexHome, "config.toml");
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, "utf8");
      const mModel = raw.match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (mModel?.[1]) configuredModel = mModel[1].trim();
      if (/^\s*(model_provider|\[model_providers\.)/m.test(raw)) {
        hasProviderConfig = true;
      }
    } catch {
      // Ignore unreadable config
    }
  }

  const hasAuthFile = fs.existsSync(path.join(codexHome, "auth.json"));
  let cliLoggedIn = false;
  if (!hasProviderConfig && !hasAuthFile) {
    try {
      const res = execFileSync(bin, ["login", "status"], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "pipe"]
      });
      cliLoggedIn = /logged in/i.test(res) && !/not logged in/i.test(res);
    } catch {
      cliLoggedIn = false;
    }
  }

  const available = hasProviderConfig || hasAuthFile || cliLoggedIn;
  if (!available) {
    return {
      available: false,
      bin,
      configuredModel,
      modelOption: null
    };
  }

  const label = configuredModel
    ? `Codex (${configuredModel})`
    : "Codex (Local CLI)";
  return {
    available: true,
    bin,
    configuredModel,
    modelOption: {
      id: CODEX_MODEL_ID,
      name: label
    }
  };
}

function safeFileId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function imageExtFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("png")) return ".png";
  if (lower.includes("webp")) return ".webp";
  if (lower.includes("gif")) return ".gif";
  return ".jpg";
}

function stringifyUnknown(val: unknown, maxLen = 1500): string | undefined {
  if (val === undefined || val === null) return undefined;
  const text = typeof val === "string" ? val : JSON.stringify(val, null, 2);
  if (!text) return undefined;
  return text.length > maxLen ? `${text.slice(0, maxLen)}\n...` : text;
}

const MAX_CODEX_DISK_IMAGE_BASE64_CHARS = 6 * 1024 * 1024;
const MAX_CODEX_WIRE_IMAGE_BASE64_CHARS = Math.floor(2.5 * 1024 * 1024);

export function trimTranscriptImagesToBudget(
  items: TranscriptItem[],
  maxBase64Chars = MAX_CODEX_WIRE_IMAGE_BASE64_CHARS
): TranscriptItem[] {
  let usedChars = 0;
  const out = new Array<TranscriptItem>(items.length);
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item.images || item.images.length === 0) {
      out[i] = item;
      continue;
    }
    const keptImages: PromptImage[] = [];
    for (let j = item.images.length - 1; j >= 0; j--) {
      const img = item.images[j];
      const len = typeof img?.dataBase64 === "string" ? img.dataBase64.length : 0;
      if (len > 0 && usedChars + len <= maxBase64Chars) {
        usedChars += len;
        keptImages.unshift(img);
      }
    }
    if (keptImages.length === item.images.length) {
      out[i] = item;
    } else if (keptImages.length > 0) {
      out[i] = { ...item, images: keptImages };
    } else {
      const { images: _dropped, ...rest } = item;
      out[i] = {
        ...rest,
        content: rest.content?.trim() ? rest.content : "[历史图片已省略]"
      };
    }
  }
  return out;
}

export class CodexTranscriptStore {
  private readonly dir: string;

  constructor(agyLinkHome: string) {
    this.dir = path.join(agyLinkHome, "codex-transcripts");
  }

  private filePath(sessionId: string): string {
    return path.join(this.dir, `${safeFileId(sessionId)}.json`);
  }

  private readRawItems(sessionId: string): TranscriptItem[] {
    if (!sessionId) return [];
    const fp = this.filePath(sessionId);
    if (!fs.existsSync(fp)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(fp, "utf8")) as unknown;
      return Array.isArray(raw) ? (raw as TranscriptItem[]) : [];
    } catch {
      return [];
    }
  }

  readItems(sessionId: string): TranscriptItem[] {
    return trimTranscriptImagesToBudget(
      this.readRawItems(sessionId),
      MAX_CODEX_WIRE_IMAGE_BASE64_CHARS
    );
  }

  appendItems(sessionId: string, items: TranscriptItem[]): void {
    if (!sessionId || items.length === 0) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const existing = this.readRawItems(sessionId);
    const seen = new Set(existing.map((i) => i.id));
    const merged = [...existing];
    for (const it of items) {
      if (!seen.has(it.id)) {
        seen.add(it.id);
        merged.push(it);
      }
    }
    const bounded = trimTranscriptImagesToBudget(
      merged.slice(-300),
      MAX_CODEX_DISK_IMAGE_BASE64_CHARS
    );
    fs.writeFileSync(this.filePath(sessionId), JSON.stringify(bounded), {
      encoding: "utf8",
      mode: 0o600
    });
  }

  deleteSession(sessionId: string): void {
    if (!sessionId) return;
    const fp = this.filePath(sessionId);
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // Ignore cleanup errors
    }
  }
}

export function mergeChronologicalTranscripts(
  primary: TranscriptItem[],
  codexItems: TranscriptItem[]
): TranscriptItem[] {
  if (codexItems.length === 0) return primary;
  if (primary.length === 0) return codexItems;
  const seen = new Set(primary.map((i) => i.id));
  const combined: Array<{ item: TranscriptItem; order: number; ts: number }> = [];

  primary.forEach((item, idx) => {
    const ms = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
    combined.push({
      item,
      order: idx,
      ts: Number.isFinite(ms) ? ms : idx
    });
  });

  codexItems.forEach((item, idx) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    const ms = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
    combined.push({
      item,
      order: primary.length + idx,
      ts: Number.isFinite(ms) ? ms : Date.now() + idx
    });
  });

  combined.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.order - b.order));
  return combined.map((c) => c.item);
}

export function formatPriorContextForCodex(items: TranscriptItem[]): string {
  if (items.length === 0) return "";
  const tail = items.slice(-10);
  const lines: string[] = [];
  for (const m of tail) {
    const text = (m.content || "").trim();
    if (!text) continue;
    const roleLabel = m.role === "user" ? "User" : m.role === "assistant" ? "Assistant" : "System";
    lines.push(`${roleLabel}: ${text.slice(0, 900)}`);
  }
  if (lines.length === 0) return "";
  const joined = lines.join("\n\n").slice(-5500);
  return [
    "<prior_conversation_context>",
    "The user switched to Codex in an ongoing workspace conversation. Here is the recent history for continuity:",
    joined,
    "</prior_conversation_context>",
    ""
  ].join("\n");
}

function toCodexToolCall(item: Record<string, unknown>): {
  id: string;
  name: string;
  status: "running" | "completed" | "failed";
  rawInput?: unknown;
  rawOutput?: unknown;
} {
  const id = String(item.id ?? crypto.randomUUID());
  const type = String(item.type ?? "tool");
  const statusRaw = String(item.status ?? "");
  const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;

  let status: "running" | "completed" | "failed" = "running";
  if (statusRaw === "failed" || (exitCode !== null && exitCode !== 0)) {
    status = "failed";
  } else if (statusRaw === "completed" || exitCode === 0) {
    status = "completed";
  }

  if (type === "command_execution") {
    return {
      id,
      name: String(item.command ?? "Shell"),
      status,
      rawInput: item.command,
      rawOutput: stringifyUnknown(item.aggregated_output)
    };
  }
  if (type === "file_change") {
    return {
      id,
      name: "File changes",
      status: statusRaw === "failed" ? "failed" : statusRaw === "in_progress" ? "running" : "completed",
      rawInput: item.changes ?? stringifyUnknown(item.changes),
      rawOutput: stringifyUnknown(item.changes)
    };
  }
  if (type === "mcp_tool_call") {
    const server = typeof item.server === "string" ? item.server : "mcp";
    const tool = typeof item.tool === "string" ? item.tool : "tool";
    return {
      id,
      name: `${server}.${tool}`,
      status,
      rawInput: stringifyUnknown(item.arguments),
      rawOutput: stringifyUnknown(item.result ?? item.error)
    };
  }
  if (type === "web_search") {
    return {
      id,
      name: `Search: ${String(item.query ?? "")}`,
      status: "completed",
      rawInput: item.query,
      rawOutput: stringifyUnknown(item.action)
    };
  }
  return {
    id,
    name: type,
    status,
    rawInput: stringifyUnknown(item)
  };
}

export class CodexBridge {
  private runningProcs = new Map<
    string,
    { proc: ChildProcessWithoutNullStreams; cancelled: boolean }
  >();
  private statusCache: CodexRuntimeStatus | null = null;

  detectStatus(force = false): CodexRuntimeStatus {
    if (!this.statusCache || force) {
      this.statusCache = detectCodexRuntime();
    }
    return this.statusCache;
  }

  isRunningSession(sessionId: string): boolean {
    return this.runningProcs.has(sessionId);
  }

  isRunning(sessionId: string): boolean {
    return this.isRunningSession(sessionId);
  }

  cancelSession(sessionId: string): boolean {
    const entry = this.runningProcs.get(sessionId);
    if (!entry) return false;
    entry.cancelled = true;
    try {
      entry.proc.kill("SIGTERM");
      const forceTimer = setTimeout(() => {
        try {
          if (entry.proc.exitCode === null && entry.proc.signalCode === null) {
            entry.proc.kill("SIGKILL");
          }
        } catch {
          // ignore
        }
      }, 1500);
      forceTimer.unref();
    } catch {
      // ignore
    }
    return true;
  }

  cancel(sessionId: string): boolean {
    return this.cancelSession(sessionId);
  }

  stopAll(): void {
    for (const sid of Array.from(this.runningProcs.keys())) {
      this.cancelSession(sid);
    }
  }

  async runTurn(input: {
    sessionId: string;
    cwd: string;
    prompt: string;
    images?: PromptImage[];
    threadId?: string;
    thoughtLevel: ThoughtLevel;
    execPolicy: ExecPolicy;
    priorContext?: string;
    hooks: CodexBridgeHooks;
    onThreadId?: (threadId: string) => void;
  }): Promise<{
    threadId?: string;
    assistantText: string;
    thinkingText: string;
    toolCalls: CodexToolCallRecord[];
    usage?: CodexUsageSummary;
    modelLabel: string;
    cancelled: boolean;
  }> {
    const status = this.detectStatus(true);
    if (!status.available || !status.bin) {
      throw new Error("当前电脑未检测到已配置的 Codex CLI");
    }

    // Cancel any overlapping run on the same session cleanly
    if (this.runningProcs.has(input.sessionId)) {
      this.cancelSession(input.sessionId);
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agylink-codex-"));
    const imagePaths: string[] = [];
    for (const [idx, img] of (input.images ?? []).entries()) {
      try {
        const buf = Buffer.from(img.dataBase64, "base64");
        if (buf.length === 0) continue;
        const fp = path.join(tempDir, `img-${idx}${imageExtFromMime(img.mimeType)}`);
        fs.writeFileSync(fp, buf, { mode: 0o600 });
        imagePaths.push(fp);
      } catch {
        // skip broken image
      }
    }

    const sandbox = input.execPolicy === "plan" ? "read-only" : "workspace-write";
    const effort = input.thoughtLevel === "xhigh" ? "xhigh" : input.thoughtLevel;
    const args: string[] = [];

    if (input.threadId) {
      args.push(
        "exec",
        "resume",
        "--json",
        "--skip-git-repo-check",
        "-c",
        `model_reasoning_effort="${effort}"`,
        "-c",
        `sandbox_mode="${sandbox}"`
      );
      for (const imgPath of imagePaths) {
        args.push("-i", imgPath);
      }
      args.push(input.threadId, "-");
    } else {
      args.push(
        "exec",
        "--json",
        "--skip-git-repo-check",
        "-C",
        input.cwd,
        "-s",
        sandbox,
        "-c",
        `model_reasoning_effort="${effort}"`
      );
      for (const imgPath of imagePaths) {
        args.push("-i", imgPath);
      }
      args.push("-");
    }

    const fullPrompt =
      input.priorContext
        ? `${input.priorContext}${input.prompt || "(Image message)"}`
        : input.prompt || "(Image message)";

    const emit = (kind: string, extra: Record<string, unknown> = {}) => {
      input.hooks.onSessionEvent("session.event", {
        sessionId: input.sessionId,
        kind,
        ...extra
      });
    };

    const effectiveCwd = fs.existsSync(input.cwd) ? input.cwd : os.homedir();
    let runEntry: { proc: ChildProcessWithoutNullStreams; cancelled: boolean } | null = null;

    try {
      const proc = spawn(status.bin, args, {
        cwd: effectiveCwd,
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
      const currentEntry = { proc, cancelled: false };
      runEntry = currentEntry;
      this.runningProcs.set(input.sessionId, currentEntry);

      emit("turn_start", { ts: Date.now(), via: "codex" });

      let discoveredThreadId = input.threadId;
      let assistantText = "";
      let thinkingText = "";
      let usage: CodexUsageSummary | undefined;
      let turnError: string | null = null;
      const toolMap = new Map<string, CodexToolCallRecord>();
      const streamedItemText = new Map<string, string>();
      let stderrTail = "";

      proc.stderr.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1200);
      });

      const rl = readline.createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
        if (currentEntry.cancelled || this.runningProcs.get(input.sessionId) !== currentEntry) {
          return;
        }
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("{")) return;
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }

        const evType = String(ev.type ?? "");
        if (evType === "thread.started" && typeof ev.thread_id === "string") {
          discoveredThreadId = ev.thread_id;
          input.onThreadId?.(ev.thread_id);
          return;
        }

        if (evType === "error") {
          const msg =
            typeof ev.message === "string"
              ? ev.message
              : typeof (ev.error as Record<string, unknown> | undefined)?.message === "string"
                ? String((ev.error as Record<string, unknown>).message)
                : "Codex 执行失败";
          turnError = msg;
          return;
        }

        if (evType === "turn.failed") {
          const errObj = (ev.error ?? {}) as Record<string, unknown>;
          turnError = typeof errObj.message === "string" ? errObj.message : "Codex 回复中断";
          return;
        }

        if (evType === "turn.completed" && ev.usage && typeof ev.usage === "object") {
          const u = ev.usage as Record<string, unknown>;
          const inp = typeof u.input_tokens === "number" ? u.input_tokens : undefined;
          const out = typeof u.output_tokens === "number" ? u.output_tokens : undefined;
          const cached =
            typeof u.cached_input_tokens === "number" ? u.cached_input_tokens : undefined;
          usage = {
            inputTokens: inp,
            outputTokens: out,
            cachedReadTokens: cached,
            totalTokens: (inp ?? 0) + (out ?? 0) || undefined
          };
          return;
        }

        if (
          evType === "item.started" ||
          evType === "item.updated" ||
          evType === "item.completed"
        ) {
          const item = (ev.item ?? {}) as Record<string, unknown>;
          const itemId = String(item.id ?? "item");
          const itemType = String(item.type ?? "");

          if (itemType === "agent_message" && typeof item.text === "string") {
            const full = item.text;
            const prev = streamedItemText.get(itemId) ?? "";
            const delta = full.startsWith(prev) ? full.slice(prev.length) : full;
            if (delta) {
              streamedItemText.set(itemId, full);
              assistantText += delta;
              emit("text_delta", { text: delta, messageId: itemId });
            }
            return;
          }

          if (itemType === "reasoning" && typeof item.text === "string") {
            const full = item.text;
            const prev = streamedItemText.get(itemId) ?? "";
            const delta = full.startsWith(prev) ? full.slice(prev.length) : full;
            if (delta) {
              streamedItemText.set(itemId, full);
              thinkingText = thinkingText ? `${thinkingText}\n${delta}` : delta;
              emit("thought_delta", { text: delta, messageId: itemId });
            }
            return;
          }

          if (
            itemType === "command_execution" ||
            itemType === "file_change" ||
            itemType === "mcp_tool_call" ||
            itemType === "web_search"
          ) {
            const tc = toCodexToolCall(item);
            toolMap.set(tc.id, {
              id: tc.id,
              name: tc.name,
              status: tc.status,
              input: tc.rawInput,
              output: tc.rawOutput
            });
            emit(evType === "item.started" ? "tool_call" : "tool_call_update", {
              toolCallId: tc.id,
              title: tc.name,
              toolKind: itemType,
              status: tc.status,
              rawInput: tc.rawInput,
              rawOutput: tc.rawOutput
            });
          }
        }
      });

      proc.stdin.end(fullPrompt, "utf8");

      const { exitCode, exitSignal } = await new Promise<{
        exitCode: number | null;
        exitSignal: NodeJS.Signals | null;
      }>((resolve, reject) => {
        proc.once("error", reject);
        proc.once("close", (code, signal) => {
          rl.close();
          resolve({ exitCode: code, exitSignal: signal });
        });
      });

      const wasCancelled = currentEntry.cancelled;
      const isCurrentRun = this.runningProcs.get(input.sessionId) === currentEntry;
      if (isCurrentRun) {
        this.runningProcs.delete(input.sessionId);
      }

      const modelLabel = status.configuredModel || "codex";
      const collectedToolCalls = Array.from(toolMap.values());

      if (wasCancelled) {
        if (isCurrentRun) {
          emit("turn_done", { stopReason: "cancelled", via: "codex" });
        }
        return {
          threadId: discoveredThreadId,
          assistantText,
          thinkingText,
          toolCalls: collectedToolCalls,
          usage,
          modelLabel,
          cancelled: true
        };
      }

      if (turnError || exitCode !== 0 || exitSignal !== null) {
        const detail = stderrTail.trim().slice(-240);
        const exitDesc = exitSignal ? `signal ${exitSignal}` : `${exitCode ?? "unknown"}`;
        const errMessage =
          turnError ||
          `Codex 退出 (${exitDesc})${detail ? `: ${detail}` : ""}`;
        if (isCurrentRun) {
          emit("turn_done", {
            stopReason: "error",
            error: errMessage,
            via: "codex",
            usage
          });
        }
        throw new CodexTurnError(errMessage, {
          exitCode,
          exitSignal,
          partialResult: {
            threadId: discoveredThreadId,
            assistantText,
            thinkingText,
            toolCalls: collectedToolCalls,
            usage,
            modelLabel
          }
        });
      }

      if (isCurrentRun) {
        emit("turn_done", { stopReason: "end_turn", via: "codex", usage });
      }
      return {
        threadId: discoveredThreadId,
        assistantText,
        thinkingText,
        toolCalls: collectedToolCalls,
        usage,
        modelLabel,
        cancelled: false
      };
    } catch (err) {
      if (runEntry && this.runningProcs.get(input.sessionId) === runEntry) {
        this.runningProcs.delete(input.sessionId);
      }
      throw err;
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup failure
      }
    }
  }
}
