import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ModelOption,
  ModelQuotaBucket,
  ModelQuotaGroup,
  ModelTokenStat,
  ModelUsageReport,
  ModelUsageWindowSummary
} from "@agy-link/protocol";
import { UUID_RE } from "./brain-watcher.js";
import type { CodexRuntimeStatus } from "./codex-bridge.js";
import {
  CODEX_MODEL_ID,
  FALLBACK_BASE_MODELS,
  parseModelAndThought
} from "./model-utils.js";

const execFileAsync = promisify(execFile);

const QUOTA_CACHE_TTL_MS = 60_000;
const HALF_HOUR_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SCAN_WINDOW_DAYS = 31;

interface HalfHourBucket {
  bucketStartMs: number;
  modelId: string;
  modelName: string;
  source: "antigravity" | "codex";
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
}

interface ParsedRateWindow {
  used_percent?: number;
  window_minutes?: number;
  resets_at?: number;
}

interface ParsedCodexRateLimits {
  limit_id?: string | null;
  limit_name?: string | null;
  plan_type?: string | null;
  primary?: ParsedRateWindow | null;
  secondary?: ParsedRateWindow | null;
}

interface CachedFileStats {
  mtimeMs: number;
  size: number;
  buckets: HalfHourBucket[];
  latestRateLimits?: ParsedCodexRateLimits | null;
  latestRateLimitsTs?: number;
}

export interface UsageCollectorOptions {
  getAgyBin: () => string;
  getBrainDir: () => string;
  getAvailableModels: () => ModelOption[];
  getCodexStatus: () => CodexRuntimeStatus;
  codexHome?: string;
  execUsage?: (agyBin: string) => Promise<string>;
}

function clampFraction(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(1, val));
}

function stripAnsi(raw: string): string {
  return raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
}

function parseGroupModels(description?: string): string[] {
  if (!description) return [];
  const colonIdx = description.indexOf(":");
  const rawList = colonIdx >= 0 ? description.slice(colonIdx + 1) : description;
  return rawList
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeWindowKind(rawWindow: unknown, bucketId: string, name: string): ModelQuotaBucket["window"] {
  const w = String(rawWindow ?? "").trim().toLowerCase();
  if (
    w === "5h" ||
    w.includes("5h") ||
    /(?:5|five)[- ]?hour/i.test(bucketId) ||
    /(?:5|five)[- ]?hour/i.test(name)
  ) {
    return "5h";
  }
  if (w === "weekly" || w.includes("week") || /weekly/i.test(bucketId) || /weekly/i.test(name)) {
    return "weekly";
  }
  return "other";
}

function slugifyId(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "group";
}

export function parseAgyUsageJson(stdout: string): {
  groups: ModelQuotaGroup[];
  quotaNote?: string;
} {
  const clean = stripAnsi(stdout).trim();
  const candidates: number[] = [];
  const firstIdx = clean.indexOf("{");
  if (firstIdx >= 0) candidates.push(firstIdx);
  let lineIdx = clean.indexOf("\n{");
  while (lineIdx >= 0) {
    candidates.push(lineIdx + 1);
    lineIdx = clean.indexOf("\n{", lineIdx + 2);
  }

  let parsed: Record<string, unknown> | null = null;
  for (const idx of candidates) {
    try {
      const obj = JSON.parse(clean.slice(idx)) as unknown;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
        break;
      }
    } catch {
      // Try next candidate brace
    }
  }
  if (!parsed) {
    throw new Error("Invalid agy usage JSON output");
  }

  if (typeof parsed.status === "string" && parsed.status.toUpperCase() === "ERROR") {
    throw new Error(typeof parsed.response === "string" ? parsed.response : "agy usage returned error");
  }

  const command = (parsed.command ?? {}) as Record<string, unknown>;
  const data = ((command.data ?? parsed.data ?? parsed) as Record<string, unknown>) || {};
  const rawGroups = Array.isArray(data.groups) ? data.groups : [];
  if (rawGroups.length === 0 && !data.description && typeof parsed.response === "string" && parsed.response.trim()) {
    const fallback = parseAgyUsageText(parsed.response);
    if (fallback.groups.length > 0) {
      return fallback;
    }
  }

  const groups: ModelQuotaGroup[] = [];
  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== "object") continue;
    const g = rawGroup as Record<string, unknown>;
    const name = String(g.name ?? "").trim();
    if (!name) continue;
    const description = typeof g.description === "string" ? g.description.trim() : undefined;
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const buckets: ModelQuotaBucket[] = [];

    for (const rawBucket of rawBuckets) {
      if (!rawBucket || typeof rawBucket !== "object") continue;
      const b = rawBucket as Record<string, unknown>;
      const id = String(b.id ?? slugifyId(String(b.name ?? "bucket")));
      const bName = String(b.name ?? id).trim();
      const rawFrac =
        typeof b.remaining_fraction === "number"
          ? b.remaining_fraction
          : typeof b.remainingFraction === "number"
            ? b.remainingFraction
            : typeof b.remaining_percent === "number"
              ? b.remaining_percent / 100
              : 1;
      const resetTime =
        typeof b.reset_time === "string" && b.reset_time.trim()
          ? b.reset_time.trim()
          : typeof b.resetTime === "string" && b.resetTime.trim()
            ? b.resetTime.trim()
            : undefined;
      const bDesc = typeof b.description === "string" && b.description.trim() ? b.description.trim() : undefined;
      buckets.push({
        id,
        name: bName,
        window: normalizeWindowKind(b.window, id, bName),
        remainingFraction: clampFraction(rawFrac),
        ...(resetTime ? { resetTime } : {}),
        ...(bDesc ? { description: bDesc } : {})
      });
    }

    groups.push({
      id: `agy:${slugifyId(name)}`,
      name,
      source: "antigravity",
      ...(description ? { description } : {}),
      models: parseGroupModels(description),
      buckets
    });
  }

  const quotaNote =
    typeof data.description === "string" && data.description.trim()
      ? data.description.trim()
      : undefined;
  return { groups, quotaNote };
}

function normalizeResetText(raw?: string): string | undefined {
  const clean = String(raw ?? "").trim();
  if (!clean) return undefined;
  if (/^\d{4}-\d{2}-\d{2}T/.test(clean)) return clean;
  // Convert `2026-12-13 09:59 CST` style local text safely to ISO if valid
  const m = clean.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?::(\d{2}))?(?:\s+([A-Z+-:0-9]+))?$/);
  if (m) {
    const [, date, hm, sec] = m;
    return `${date}T${hm}:${sec ?? "00"}+08:00`;
  }
  return clean;
}

export function parseAgyUsageText(stdout: string): {
  groups: ModelQuotaGroup[];
} {
  const clean = stripAnsi(stdout);
  const groupMap = new Map<string, ModelQuotaGroup>();

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim() || /^Quota:/i.test(line.trim())) continue;
    const parts = line.includes("\t")
      ? line.split("\t").map((s) => s.trim())
      : null;

    let groupName = "";
    let bucketName = "";
    let pctStr = "";
    let resetRaw = "";

    if (parts && parts.length >= 3) {
      groupName = parts[0] || "";
      bucketName = parts[1] || "";
      pctStr = parts[2] || "";
      resetRaw = parts[3] || "";
    } else {
      const m = line.trim().match(/^(.+?)\s{2,}(.+?)\s{2,}(\d{1,3})%(?:\s{2,}(.+))?$/);
      if (!m) continue;
      groupName = m[1].trim();
      bucketName = m[2].trim();
      pctStr = m[3].trim();
      resetRaw = (m[4] ?? "").trim();
    }

    const pctMatch = pctStr.match(/(\d{1,3})/);
    if (!groupName || !bucketName || !pctMatch) continue;
    const pct = Number(pctMatch[1]);
    if (!Number.isFinite(pct)) continue;

    let group = groupMap.get(groupName);
    if (!group) {
      group = {
        id: `agy:${slugifyId(groupName)}`,
        name: groupName,
        source: "antigravity",
        models: [],
        buckets: []
      };
      groupMap.set(groupName, group);
    }

    const win = normalizeWindowKind("", bucketName, bucketName);
    const resetTime = normalizeResetText(resetRaw);
    group.buckets.push({
      id: `${slugifyId(groupName)}-${win}-${group.buckets.length}`,
      name: bucketName,
      window: win,
      remainingFraction: clampFraction(pct / 100),
      ...(resetTime ? { resetTime } : {})
    });
  }

  return { groups: Array.from(groupMap.values()) };
}

export function normalizeUsageModel(
  rawModel?: string | null,
  knownModels: ModelOption[] = []
): { modelId: string; modelName: string } {
  const clean = String(rawModel ?? "").trim();
  if (!clean) {
    return { modelId: "antigravity-legacy", modelName: "历史未标注模型" };
  }
  if (clean === "gemini-flash-worker-agy") {
    return { modelId: "gemini-flash-worker-agy", modelName: "Gemini Flash (后台执行)" };
  }
  if (/^MODEL_PLACEHOLDER_/i.test(clean)) {
    return { modelId: "antigravity-placeholder", modelName: "历史版本模型" };
  }

  const parsed = parseModelAndThought(clean);
  const baseId = parsed?.model || clean;

  for (const list of [knownModels, FALLBACK_BASE_MODELS]) {
    const match = list.find((m) => m.id === baseId);
    if (match?.name) {
      return { modelId: baseId, modelName: match.name };
    }
  }

  return { modelId: baseId, modelName: baseId };
}

function collectCodexSessionFiles(codexHome: string): string[] {
  const sessionsRoot = path.join(codexHome, "sessions");
  if (!fs.existsSync(sessionsRoot)) return [];
  const results: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 5) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        results.push(full);
      }
    }
  };

  walk(sessionsRoot, 0);
  return results;
}

function parseNumber(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 0;
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  return fallbackMs;
}

function buildEmptyWindow(): ModelUsageWindowSummary {
  return {
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    totalCalls: 0,
    byModel: []
  };
}

export class UsageCollector {
  private quotaCachedAt = 0;
  private cachedAgyGroups: ModelQuotaGroup[] = [];
  private cachedAgyNote: string | undefined;
  private cachedAgyError: string | undefined;
  private inFlightQuota: Promise<void> | null = null;
  private readonly fileCache = new Map<string, CachedFileStats>();

  constructor(private readonly options: UsageCollectorOptions) {}

  invalidateQuotaCache(): void {
    this.quotaCachedAt = 0;
  }

  private getCodexHome(): string {
    return this.options.codexHome
      ? path.resolve(this.options.codexHome)
      : process.env.CODEX_HOME
        ? path.resolve(process.env.CODEX_HOME)
        : path.join(os.homedir(), ".codex");
  }

  private async runAgyCommand(args: string[]): Promise<string> {
    const agyBin = this.options.getAgyBin();
    if (this.options.execUsage && args.includes("--json")) {
      return await this.options.execUsage(agyBin);
    }
    const opts = {
      encoding: "utf8" as const,
      timeout: 25_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true
    };
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(agyBin)) {
      const { stdout } = await execFileAsync(agyBin, args, { ...opts, shell: true });
      return String(stdout ?? "");
    }
    const { stdout } = await execFileAsync(agyBin, args, opts);
    return String(stdout ?? "");
  }

  private async refreshAntigravityQuota(force: boolean): Promise<void> {
    const now = Date.now();
    if (
      !force &&
      this.quotaCachedAt > 0 &&
      now - this.quotaCachedAt < QUOTA_CACHE_TTL_MS
    ) {
      return;
    }

    if (this.inFlightQuota) {
      await this.inFlightQuota;
      return;
    }

    const work = (async () => {
      try {
        try {
          const jsonOut = await this.runAgyCommand(["usage", "--json"]);
          const parsed = parseAgyUsageJson(jsonOut);
          this.cachedAgyGroups = parsed.groups;
          this.cachedAgyNote = parsed.quotaNote;
          this.cachedAgyError = undefined;
          this.quotaCachedAt = Date.now();
          return;
        } catch (jsonErr) {
          // Fallback to plain-text `agy usage` if `--json` flag fails or returns unexpected shape
          if (!this.options.execUsage) {
            try {
              const textOut = await this.runAgyCommand(["usage"]);
              const fallback = parseAgyUsageText(textOut);
              if (fallback.groups.length > 0) {
                this.cachedAgyGroups = fallback.groups;
                this.cachedAgyNote = undefined;
                this.cachedAgyError = undefined;
                this.quotaCachedAt = Date.now();
                return;
              }
            } catch {
              // Report original error below
            }
          }
          const msg = jsonErr instanceof Error ? jsonErr.message : String(jsonErr);
          this.cachedAgyError = msg.slice(0, 220);
          this.quotaCachedAt = Date.now();
        }
      } finally {
        this.inFlightQuota = null;
      }
    })();

    this.inFlightQuota = work;
    await work;
  }

  private parseBrainFile(
    filePath: string,
    mtimeMs: number,
    knownModels: ModelOption[]
  ): HalfHourBucket[] {
    const bucketMap = new Map<string, HalfHourBucket>();
    let raw = "";
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch {
      return [];
    }

    for (const line of raw.split("\n")) {
      if (!line.includes('"PLANNER_RESPONSE"')) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (obj.type !== "PLANNER_RESPONSE") continue;
      const inp = parseNumber(obj.input_tokens);
      const out = parseNumber(obj.output_tokens);
      const cached = parseNumber(obj.cache_read_tokens);
      if (inp === 0 && out === 0 && cached === 0) continue;

      const tsMs = parseTimestampMs(obj.created_at ?? obj.timestamp, mtimeMs);
      const bucketStartMs = Math.floor(tsMs / HALF_HOUR_MS) * HALF_HOUR_MS;
      const { modelId, modelName } = normalizeUsageModel(
        typeof obj.model === "string" ? obj.model : undefined,
        knownModels
      );
      const key = `${bucketStartMs}|antigravity|${modelId}`;
      const existing = bucketMap.get(key);
      if (existing) {
        existing.calls += 1;
        existing.inputTokens += inp;
        existing.outputTokens += out;
        existing.cachedReadTokens += cached;
      } else {
        bucketMap.set(key, {
          bucketStartMs,
          modelId,
          modelName,
          source: "antigravity",
          calls: 1,
          inputTokens: inp,
          outputTokens: out,
          cachedReadTokens: cached
        });
      }
    }

    return Array.from(bucketMap.values());
  }

  private parseCodexFile(
    filePath: string,
    mtimeMs: number,
    codexStatus: CodexRuntimeStatus
  ): Pick<CachedFileStats, "buckets" | "latestRateLimits" | "latestRateLimitsTs"> {
    const bucketMap = new Map<string, HalfHourBucket>();
    let raw = "";
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch {
      return { buckets: [] };
    }

    let currentModel = codexStatus.configuredModel || "";
    let prevIn = 0;
    let prevOut = 0;
    let prevCached = 0;
    let latestRateLimits: ParsedCodexRateLimits | null = null;
    let latestRateLimitsTs = 0;

    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const hasMetaOrTurn =
        line.includes('"session_meta"') ||
        line.includes('"turn_context"') ||
        line.includes('"token_count"');
      if (!hasMetaOrTurn) continue;

      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const topType = String(obj.type ?? "");
      const payload = (obj.payload ?? {}) as Record<string, unknown>;
      if (topType === "turn_context" && typeof payload.model === "string" && payload.model.trim()) {
        currentModel = payload.model.trim();
        continue;
      }

      if (topType === "event_msg" && payload.type === "token_count") {
        const tsMs = parseTimestampMs(obj.timestamp, mtimeMs);
        const rl = payload.rate_limits as ParsedCodexRateLimits | undefined;
        if (rl && typeof rl === "object" && (rl.primary || rl.secondary)) {
          latestRateLimits = rl;
          latestRateLimitsTs = tsMs;
        }

        const info = (payload.info ?? {}) as Record<string, unknown>;
        const tot = info.total_token_usage as Record<string, unknown> | undefined;
        if (!tot || typeof tot !== "object") continue;

        const curIn = parseNumber(tot.input_tokens);
        const curOut = parseNumber(tot.output_tokens);
        const curCached = parseNumber(tot.cached_input_tokens);

        const dIn = curIn >= prevIn ? curIn - prevIn : curIn;
        const dOut = curOut >= prevOut ? curOut - prevOut : curOut;
        const dCached = curCached >= prevCached ? curCached - prevCached : curCached;

        prevIn = curIn;
        prevOut = curOut;
        prevCached = curCached;

        if (dIn === 0 && dOut === 0 && dCached === 0) continue;

        const uncachedIn = Math.max(0, dIn - dCached);
        const bucketStartMs = Math.floor(tsMs / HALF_HOUR_MS) * HALF_HOUR_MS;
        const modelLabel = currentModel ? `Codex (${currentModel})` : "Codex";
        const modelId = currentModel ? `${CODEX_MODEL_ID}:${currentModel}` : CODEX_MODEL_ID;
        const key = `${bucketStartMs}|codex|${modelId}`;
        const existing = bucketMap.get(key);
        if (existing) {
          existing.calls += 1;
          existing.inputTokens += uncachedIn;
          existing.outputTokens += dOut;
          existing.cachedReadTokens += dCached;
        } else {
          bucketMap.set(key, {
            bucketStartMs,
            modelId,
            modelName: modelLabel,
            source: "codex",
            calls: 1,
            inputTokens: uncachedIn,
            outputTokens: dOut,
            cachedReadTokens: dCached
          });
        }
      }
    }

    return {
      buckets: Array.from(bucketMap.values()),
      latestRateLimits,
      latestRateLimitsTs
    };
  }

  private hasCustomCodexProvider(codexHome: string): boolean {
    const configPath = path.join(codexHome, "config.toml");
    if (!fs.existsSync(configPath)) return false;
    try {
      const raw = fs.readFileSync(configPath, "utf8");
      const m = raw.match(/^\s*model_provider\s*=\s*"([^"]+)"/m);
      if (m?.[1] && m[1].trim().toLowerCase() !== "openai") return true;
      return /^\s*\[model_providers\./m.test(raw);
    } catch {
      return false;
    }
  }

  private buildCodexQuotaGroup(
    codexStatus: CodexRuntimeStatus,
    codexHome: string,
    latestRateLimits: ParsedCodexRateLimits | null
  ): ModelQuotaGroup | null {
    if (!codexStatus.available) return null;

    const modelName = codexStatus.configuredModel || "Local CLI";
    const buckets: ModelQuotaBucket[] = [];

    const addWindow = (win: ParsedRateWindow | null | undefined, idPrefix: string) => {
      if (!win || typeof win.used_percent !== "number") return;
      const mins = win.window_minutes ?? 0;
      const windowKind: ModelQuotaBucket["window"] =
        mins > 0 && mins <= 360
          ? "5h"
          : mins >= 1440 * 5
            ? "weekly"
            : idPrefix === "primary"
              ? "5h"
              : "weekly";
      const label =
        windowKind === "5h"
          ? `${Math.max(1, Math.round((mins || 300) / 60))} 小时额度`
          : windowKind === "weekly"
            ? "每周额度"
            : "周期额度";
      const resetIso =
        typeof win.resets_at === "number" && Number.isFinite(win.resets_at)
          ? new Date(win.resets_at > 1e12 ? win.resets_at : win.resets_at * 1000).toISOString()
          : undefined;
      buckets.push({
        id: `codex-${idPrefix}`,
        name: label,
        window: windowKind,
        remainingFraction: clampFraction(1 - win.used_percent / 100),
        ...(resetIso ? { resetTime: resetIso } : {})
      });
    };

    if (latestRateLimits) {
      addWindow(latestRateLimits.primary, "primary");
      addWindow(latestRateLimits.secondary, "secondary");
    }

    const customProvider = this.hasCustomCodexProvider(codexHome);
    const note =
      buckets.length === 0
        ? customProvider
          ? "自定义接口 · 无官方周期额度限制（按实际 Token 消耗统计）"
          : "暂无官方配额窗口数据（对话后自动同步 · 按实际 Token 消耗统计）"
        : undefined;

    return {
      id: "codex:local",
      name: "Codex 本机模型",
      source: "codex",
      models: [codexStatus.modelOption?.name || `Codex (${modelName})`, modelName],
      buckets,
      ...(note ? { note } : {})
    };
  }

  private collectLocalUsage(
    nowMs: number,
    knownModels: ModelOption[],
    codexStatus: CodexRuntimeStatus
  ): {
    windows: ModelUsageReport["windows"];
    latestCodexRateLimits: ParsedCodexRateLimits | null;
  } {
    const scanCutoffMs = nowMs - SCAN_WINDOW_DAYS * DAY_MS;
    const seenPaths = new Set<string>();
    const allBuckets: HalfHourBucket[] = [];
    let latestCodexRateLimits: ParsedCodexRateLimits | null = null;
    let latestCodexRateLimitsTs = -1;

    // 1. Scan Antigravity transcripts modified within 31 days
    const brainDir = this.options.getBrainDir();
    if (brainDir && fs.existsSync(brainDir)) {
      let dirs: fs.Dirent[] = [];
      try {
        dirs = fs.readdirSync(brainDir, { withFileTypes: true });
      } catch {
        dirs = [];
      }
      for (const ent of dirs) {
        if (!ent.isDirectory() || !UUID_RE.test(ent.name)) continue;
        const tPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
        let st: fs.Stats;
        try {
          st = fs.statSync(tPath);
        } catch {
          continue;
        }
        if (st.mtimeMs < scanCutoffMs) continue;
        seenPaths.add(tPath);
        const cached = this.fileCache.get(tPath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          allBuckets.push(...cached.buckets);
        } else {
          const parsedBuckets = this.parseBrainFile(tPath, st.mtimeMs, knownModels);
          this.fileCache.set(tPath, {
            mtimeMs: st.mtimeMs,
            size: st.size,
            buckets: parsedBuckets
          });
          allBuckets.push(...parsedBuckets);
        }
      }
    }

    // 2. Scan Codex rollout JSONLs modified within 31 days (plus newest for rate_limits)
    const codexHome = this.getCodexHome();
    const codexFiles = collectCodexSessionFiles(codexHome);
    for (const cPath of codexFiles) {
      let st: fs.Stats;
      try {
        st = fs.statSync(cPath);
      } catch {
        continue;
      }
      if (st.mtimeMs < scanCutoffMs) continue;
      seenPaths.add(cPath);
      const cached = this.fileCache.get(cPath);
      let entry: CachedFileStats;
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        entry = cached;
      } else {
        const parsed = this.parseCodexFile(cPath, st.mtimeMs, codexStatus);
        entry = {
          mtimeMs: st.mtimeMs,
          size: st.size,
          buckets: parsed.buckets,
          latestRateLimits: parsed.latestRateLimits,
          latestRateLimitsTs: parsed.latestRateLimitsTs
        };
        this.fileCache.set(cPath, entry);
      }
      allBuckets.push(...entry.buckets);
      if (entry.latestRateLimits && (entry.latestRateLimitsTs ?? 0) > latestCodexRateLimitsTs) {
        latestCodexRateLimits = entry.latestRateLimits;
        latestCodexRateLimitsTs = entry.latestRateLimitsTs ?? 0;
      }
    }

    // Prune deleted/stale files from cache
    for (const key of this.fileCache.keys()) {
      if (!seenPaths.has(key)) {
        this.fileCache.delete(key);
      }
    }

    const startOfToday = new Date(nowMs);
    startOfToday.setHours(0, 0, 0, 0);
    const todayCutoff = startOfToday.getTime();
    const weekCutoff = nowMs - 7 * DAY_MS;
    const monthCutoff = nowMs - 30 * DAY_MS;

    const aggregateSince = (cutoffMs: number): ModelUsageWindowSummary => {
      const summary = buildEmptyWindow();
      const map = new Map<string, ModelTokenStat>();

      for (const b of allBuckets) {
        if (b.bucketStartMs + HALF_HOUR_MS <= cutoffMs) continue;
        const tot = b.inputTokens + b.outputTokens;
        summary.totalCalls += b.calls;
        summary.inputTokens += b.inputTokens;
        summary.outputTokens += b.outputTokens;
        summary.cachedReadTokens += b.cachedReadTokens;
        summary.totalTokens += tot;

        const key = `${b.source}|${b.modelId}`;
        const existing = map.get(key);
        if (existing) {
          existing.calls += b.calls;
          existing.inputTokens += b.inputTokens;
          existing.outputTokens += b.outputTokens;
          existing.cachedReadTokens += b.cachedReadTokens;
          existing.totalTokens += tot;
        } else {
          map.set(key, {
            modelId: b.modelId,
            modelName: b.modelName,
            source: b.source,
            calls: b.calls,
            inputTokens: b.inputTokens,
            outputTokens: b.outputTokens,
            cachedReadTokens: b.cachedReadTokens,
            totalTokens: tot
          });
        }
      }

      summary.byModel = Array.from(map.values()).sort((a, b) => {
        if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
        if (b.cachedReadTokens !== a.cachedReadTokens) {
          return b.cachedReadTokens - a.cachedReadTokens;
        }
        return b.calls - a.calls;
      });
      return summary;
    };

    return {
      windows: {
        today: aggregateSince(todayCutoff),
        week: aggregateSince(weekCutoff),
        month: aggregateSince(monthCutoff)
      },
      latestCodexRateLimits
    };
  }

  async getUsage(force = false): Promise<ModelUsageReport> {
    await this.refreshAntigravityQuota(force);

    const nowMs = Date.now();
    const knownModels = this.options.getAvailableModels();
    const codexStatus = this.options.getCodexStatus();
    const codexHome = this.getCodexHome();

    const { windows, latestCodexRateLimits } = this.collectLocalUsage(
      nowMs,
      knownModels,
      codexStatus
    );

    const quotaGroups: ModelQuotaGroup[] = [...this.cachedAgyGroups];
    const codexGroup = this.buildCodexQuotaGroup(
      codexStatus,
      codexHome,
      latestCodexRateLimits
    );
    if (codexGroup) {
      quotaGroups.push(codexGroup);
    }

    return {
      fetchedAt: new Date(nowMs).toISOString(),
      quotaGroups,
      ...(this.cachedAgyNote ? { quotaNote: this.cachedAgyNote } : {}),
      ...(this.cachedAgyError ? { quotaError: this.cachedAgyError } : {}),
      windows
    };
  }
}
