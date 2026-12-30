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

export function isTransientCodexRetryNotice(raw: string): boolean {
  return /^\s*Reconnecting\.\.\.\s*\d+\/\d+\b/i.test(raw);
}

export function humanizeCodexErrorMessage(raw: string): string {
  const msg = raw.trim();
  if (!msg) return "模型服务响应中断，请稍后重试";
  if (/\b429\b|too many requests|exceeded retry limit/i.test(msg)) {
    return "模型服务当前请求密集触发限流（自动重试已达上限），可点击继续执行或临时切换至其他模型档位";
  }
  if (
    /servers are currently overloaded|upstream service temporarily unavailable|stream disconnected before completion|\b503\b/i.test(
      msg
    )
  ) {
    return "上游模型算力繁忙导致连接中断，可点击继续执行或稍后重试";
  }
  if (/upstream access forbidden|\b403\b/i.test(msg)) {
    return "当前通道暂未开放该模型档位权限，请切换至其他可用模型档位";
  }
  if (/\b401\b|unauthorized|api[_ -]?key/i.test(msg)) {
    return "模型通道授权不可用，请在电脑端检查模型通道状态";
  }
  return msg;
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
import { CODEX_MODEL_ID, extractCodexModelSlug } from "./model-utils.js";

export const GPT6_CODEX_FALLBACK_SLUGS = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-terra",
  "gpt-6-luna"
] as const;

const GPT6_SLUG_RE = /^gpt-6(?:$|[.-])/i;
const GPT6_PARSE_RE = /^gpt-6(?:\.(\d+))?(?:-(.+))?$/i;
const GPT6_VARIANT_ORDER: Record<string, number> = {
  astra: 0,
  sol: 1,
  terra: 2,
  luna: 3,
  "": 4
};

function compareGpt6TierStrength(a: string, b: string): number {
  const ma = a.match(GPT6_PARSE_RE);
  const mb = b.match(GPT6_PARSE_RE);
  const varA = (ma?.[2] ?? "").toLowerCase();
  const varB = (mb?.[2] ?? "").toLowerCase();
  const rankA = varA in GPT6_VARIANT_ORDER ? GPT6_VARIANT_ORDER[varA] : 5;
  const rankB = varB in GPT6_VARIANT_ORDER ? GPT6_VARIANT_ORDER[varB] : 5;
  if (rankA !== rankB) return rankA - rankB;
  const minorA = Number.parseInt(ma?.[1] ?? "0", 10);
  const minorB = Number.parseInt(mb?.[1] ?? "0", 10);
  if (minorA !== minorB) return minorB - minorA;
  return varA.localeCompare(varB);
}

function compareGpt6Slugs(a: string, b: string): number {
  const ma = a.match(GPT6_PARSE_RE);
  const mb = b.match(GPT6_PARSE_RE);
  if (!ma && !mb) return a.localeCompare(b);
  if (!ma) return 1;
  if (!mb) return -1;

  const minorA = Number.parseInt(ma[1] ?? "0", 10);
  const minorB = Number.parseInt(mb[1] ?? "0", 10);
  if (minorA !== minorB) return minorB - minorA;

  return compareGpt6TierStrength(a, b);
}

export function discoverCodexGpt6Slugs(
  codexHome: string,
  configuredModel: string | null,
  catalogPath?: string | null
): string[] {
  const slugs = new Set<string>(GPT6_CODEX_FALLBACK_SLUGS);
  if (configuredModel && GPT6_SLUG_RE.test(configuredModel.trim())) {
    slugs.add(configuredModel.trim());
  }

  const resolvedCatalogPath =
    catalogPath && fs.existsSync(catalogPath)
      ? catalogPath
      : path.join(codexHome, "cc-switch-model-catalog.json");

  if (fs.existsSync(resolvedCatalogPath)) {
    try {
      const raw = fs.readFileSync(resolvedCatalogPath, "utf8");
      const parsed = JSON.parse(raw) as { models?: unknown };
      if (Array.isArray(parsed?.models)) {
        for (const item of parsed.models) {
          if (!item || typeof item !== "object") continue;
          const rec = item as { slug?: unknown; visibility?: unknown };
          if (rec.visibility === "hidden") continue;
          if (typeof rec.slug === "string") {
            const slug = rec.slug.trim();
            if (slug && GPT6_SLUG_RE.test(slug)) {
              slugs.add(slug);
            }
          }
        }
      }
    } catch {
      // Ignore unreadable or malformed catalog JSON
    }
  }

  const byTier = new Map<string, string[]>();
  for (const slug of slugs) {
    const m = slug.match(GPT6_PARSE_RE);
    const tier = (m?.[2] ?? "").toLowerCase();
    const list = byTier.get(tier);
    if (list) list.push(slug);
    else byTier.set(tier, [slug]);
  }

  const hasTieredVariant = Array.from(byTier.keys()).some((t) => t !== "");
  const curated: string[] = [];
  const configuredTrimmed = configuredModel?.trim().toLowerCase() ?? "";
  for (const [tier, tierSlugs] of byTier.entries()) {
    if (tier === "" && hasTieredVariant) continue;
    tierSlugs.sort(compareGpt6Slugs);
    curated.push(tierSlugs[0]!);
    if (tier === "astra") {
      for (const extra of tierSlugs.slice(1)) {
        const lower = extra.toLowerCase();
        if (lower === "gpt-6.2-astra" || (configuredTrimmed && lower === configuredTrimmed)) {
          curated.push(extra);
        }
      }
    }
  }

  return curated.sort(compareGpt6TierStrength);
}

export interface CodexRuntimeStatus {
  available: boolean;
  bin: string | null;
  configuredModel: string | null;
  modelOption: ModelOption | null;
  modelOptions?: ModelOption[];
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
      modelOption: null,
      modelOptions: []
    };
  }

  let configuredModel: string | null = null;
  let catalogPath: string | null = null;
  let hasProviderConfig = false;
  const configPath = path.join(codexHome, "config.toml");
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, "utf8");
      const mModel = raw.match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (mModel?.[1]) configuredModel = mModel[1].trim();
      const mCatalog = raw.match(/^\s*model_catalog_json\s*=\s*"([^"]+)"/m);
      if (mCatalog?.[1]) catalogPath = mCatalog[1].trim();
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
      modelOption: null,
      modelOptions: []
    };
  }

  const label = configuredModel
    ? `Codex (${configuredModel})`
    : "Codex (Local CLI)";
  const gpt6Slugs = discoverCodexGpt6Slugs(codexHome, configuredModel, catalogPath);
  const modelOptions: ModelOption[] = [];
  if (configuredModel && !GPT6_SLUG_RE.test(configuredModel) && !gpt6Slugs.includes(configuredModel)) {
    modelOptions.push({
      id: `${CODEX_MODEL_ID}:${configuredModel}`,
      name: `Codex (${configuredModel})`
    });
  }
  for (const slug of gpt6Slugs) {
    modelOptions.push({
      id: `${CODEX_MODEL_ID}:${slug}`,
      name: `Codex (${slug})`
    });
  }
  return {
    available: true,
    bin,
    configuredModel,
    modelOption: {
      id: CODEX_MODEL_ID,
      name: label
    },
    modelOptions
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
  private readonly readCache = new Map<
    string,
    { mtimeMs: number; size: number; items: TranscriptItem[] }
  >();

  constructor(agyLinkHome: string) {
    this.dir = path.join(agyLinkHome, "codex-transcripts");
  }

  private filePath(sessionId: string): string {
    return path.join(this.dir, `${safeFileId(sessionId)}.json`);
  }

  private readRawItems(sessionId: string): TranscriptItem[] {
    if (!sessionId) return [];
    const fp = this.filePath(sessionId);
    try {
      const st = fs.statSync(fp);
      const cached = this.readCache.get(sessionId);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        this.readCache.delete(sessionId);
        this.readCache.set(sessionId, cached);
        return cached.items;
      }
      const raw = JSON.parse(fs.readFileSync(fp, "utf8")) as unknown;
      const items = Array.isArray(raw) ? (raw as TranscriptItem[]) : [];
      this.readCache.delete(sessionId);
      this.readCache.set(sessionId, { mtimeMs: st.mtimeMs, size: st.size, items });
      while (this.readCache.size > 32) {
        const oldest = this.readCache.keys().next().value;
        if (oldest === undefined) break;
        this.readCache.delete(oldest);
      }
      return items;
    } catch {
      this.readCache.delete(sessionId);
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
    this.readCache.delete(sessionId);
  }

  deleteSession(sessionId: string): void {
    if (!sessionId) return;
    this.readCache.delete(sessionId);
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
    const rawCmd = String(item.command ?? "Shell").replace(/\s+/g, " ").trim();
    const shortName = rawCmd.length > 120 ? `${rawCmd.slice(0, 120)}…` : rawCmd || "Shell";
    return {
      id,
      name: shortName,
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

export function buildCodexExecArgs(input: {
  cwd: string;
  threadId?: string;
  thoughtLevel: ThoughtLevel;
  execPolicy: ExecPolicy;
  model?: string;
  imagePaths?: string[];
}): { args: string[]; explicitModel: string | null } {
  const sandbox = input.execPolicy === "plan" ? "read-only" : "workspace-write";
  const effort = input.thoughtLevel === "xhigh" ? "xhigh" : input.thoughtLevel;
  const rawSlug = extractCodexModelSlug(input.model);
  const explicitModel =
    rawSlug && /^[a-zA-Z0-9._-]+$/.test(rawSlug) ? rawSlug : null;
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
    if (explicitModel) {
      args.push("-c", `model="${explicitModel}"`);
    }
    for (const imgPath of input.imagePaths ?? []) {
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
    if (explicitModel) {
      args.push("-c", `model="${explicitModel}"`);
    }
    for (const imgPath of input.imagePaths ?? []) {
      args.push("-i", imgPath);
    }
    args.push("-");
  }

  return { args, explicitModel };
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
    model?: string;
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

    const { args, explicitModel } = buildCodexExecArgs({
      cwd: input.cwd,
      threadId: input.threadId,
      thoughtLevel: input.thoughtLevel,
      execPolicy: input.execPolicy,
      model: input.model,
      imagePaths
    });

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
      let lastTransientRetryNotice: string | null = null;
      let sawTurnCompleted = false;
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
          if (isTransientCodexRetryNotice(msg)) {
            lastTransientRetryNotice = msg;
          } else {
            turnError = msg;
          }
          return;
        }

        if (evType === "turn.failed") {
          const errObj = (ev.error ?? {}) as Record<string, unknown>;
          turnError = typeof errObj.message === "string" ? errObj.message : "Codex 回复中断";
          return;
        }

        if (evType === "turn.completed") {
          sawTurnCompleted = true;
          turnError = null;
          if (ev.usage && typeof ev.usage === "object") {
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
          }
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

      const modelLabel = explicitModel || status.configuredModel || "codex";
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

      if ((!sawTurnCompleted && turnError) || exitCode !== 0 || exitSignal !== null) {
        const detail = stderrTail.trim().slice(-240);
        const exitDesc = exitSignal ? `signal ${exitSignal}` : `${exitCode ?? "unknown"}`;
        const rawErr =
          turnError ||
          lastTransientRetryNotice ||
          `Codex 退出 (${exitDesc})${detail ? `: ${detail}` : ""}`;
        const errMessage = humanizeCodexErrorMessage(rawErr);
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
