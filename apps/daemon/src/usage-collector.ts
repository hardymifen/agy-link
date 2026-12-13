import { execFile } from "node:child_process";
import crypto from "node:crypto";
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
/** How long a usage request waits for the log scan before answering with what is known. */
const DEFAULT_SCAN_WAIT_MS = 2500;
const READ_CHUNK_BYTES = 1024 * 1024;
/** Lines longer than this (inlined images, pasted files) carry no usage figures and are skipped. */
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const PREFIX_FINGERPRINT_BYTES = 256;

async function readPrefixFingerprint(
  filePath: string,
  maxBytes: number
): Promise<{ len: number; hash: string }> {
  if (maxBytes <= 0) return { len: 0, hash: "" };
  const fh = await fs.promises.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    let total = 0;
    while (total < maxBytes) {
      const { bytesRead } = await fh.read(buf, total, maxBytes - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total === 0) return { len: 0, hash: "" };
    const hash = crypto.createHash("sha256").update(buf.subarray(0, total)).digest("hex");
    return { len: total, hash };
  } finally {
    await fh.close();
  }
}

async function canResumeCachedFile(
  filePath: string,
  st: { mtimeMs: number; size: number; ino?: number },
  previous: CachedFileStats | undefined
): Promise<boolean> {
  if (!previous || st.size < previous.offset) return false;
  const stIno = typeof st.ino === "number" && st.ino > 0 ? st.ino : 0;
  if (previous.ino > 0 && stIno > 0 && previous.ino !== stIno) {
    return false;
  }
  const checkLen = Math.min(PREFIX_FINGERPRINT_BYTES, previous.offset);
  if (checkLen > 0) {
    try {
      const cur = await readPrefixFingerprint(filePath, checkLen);
      if (cur.len !== previous.prefixLen || cur.hash !== previous.prefixHash) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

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

interface CodexParseState {
  currentModel: string;
  prevIn: number;
  prevOut: number;
  prevCached: number;
}

interface CachedFileStats {
  kind: "brain" | "codex";
  ino: number;
  mtimeMs: number;
  size: number;
  /** Bytes already parsed: these logs only grow, so a later scan continues from here. */
  offset: number;
  prefixLen: number;
  prefixHash: string;
  bucketMap: Map<string, HalfHourBucket>;
  codexState?: CodexParseState;
  latestRateLimits?: ParsedCodexRateLimits | null;
  latestRateLimitsTs?: number;
}

/**
 * Feeds every line of `filePath` from byte `startOffset` on that contains one of `markers` to
 * `onLine`, and returns the offset after the last complete line.
 *
 * The file is read in chunks without blocking the thread and without ever holding it in one
 * string: session logs reach gigabytes, far past what a single string can hold.
 */
export async function scanLogLines(
  filePath: string,
  startOffset: number,
  markers: string[],
  onLine: (line: string) => void
): Promise<number> {
  const markerBytes = markers.map((m) => Buffer.from(m, "utf8"));
  const wanted = (line: Buffer) => markerBytes.some((m) => line.includes(m));
  const fh = await fs.promises.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let pos = startOffset;
    let consumed = startOffset;
    let carry: Buffer[] = [];
    let carryLen = 0;
    let skipping = false;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, READ_CHUNK_BYTES, pos);
      if (bytesRead === 0) break;
      const chunk = buf.subarray(0, bytesRead);
      let from = 0;
      for (;;) {
        const nl = chunk.indexOf(10, from);
        if (nl < 0) break;
        if (!skipping) {
          const piece = chunk.subarray(from, nl);
          const line = carryLen > 0 ? Buffer.concat([...carry, piece]) : piece;
          if (line.length <= MAX_LINE_BYTES && wanted(line)) onLine(line.toString("utf8"));
        }
        carry = [];
        carryLen = 0;
        skipping = false;
        from = nl + 1;
        consumed = pos + from;
      }
      if (from < bytesRead && !skipping) {
        carryLen += bytesRead - from;
        if (carryLen > MAX_LINE_BYTES) {
          carry = [];
          carryLen = 0;
          skipping = true;
        } else {
          carry.push(Buffer.from(chunk.subarray(from)));
        }
      }
      pos += bytesRead;
    }
    // A last line without a newline counts only when it is a whole record; otherwise it is
    // still being written and the next scan picks it up.
    if (carryLen > 0 && !skipping) {
      const tail = Buffer.concat(carry);
      const text = tail.toString("utf8").trimEnd();
      if (text.endsWith("}") && wanted(tail)) {
        let whole = true;
        try {
          JSON.parse(text);
        } catch {
          whole = false;
        }
        if (whole) {
          onLine(text);
          consumed = pos;
        }
      }
    }
    return consumed;
  } finally {
    await fh.close();
  }
}

export interface UsageCollectorOptions {
  getAgyBin: () => string;
  getBrainDir: () => string;
  getAvailableModels: () => ModelOption[];
  getCodexStatus: () => CodexRuntimeStatus;
  codexHome?: string;
  execUsage?: (agyBin: string) => Promise<string>;
  /** How long `getUsage` waits for the log scan; the scan itself always runs to the end. */
  scanWaitMs?: number;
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

async function collectCodexSessionFiles(codexHome: string): Promise<string[]> {
  const sessionsRoot = path.join(codexHome, "sessions");
  const results: string[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 5) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        results.push(full);
      }
    }
  };

  await walk(sessionsRoot, 0);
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
  private scanInFlight: Promise<void> | null = null;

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

  /** Parses what was appended to an Antigravity transcript since the cached offset. */
  private async parseBrainFile(
    filePath: string,
    st: { mtimeMs: number; size: number; ino?: number },
    knownModels: ModelOption[],
    previous: CachedFileStats | undefined
  ): Promise<CachedFileStats> {
    const resume =
      previous?.kind === "brain" && (await canResumeCachedFile(filePath, st, previous))
        ? previous
        : undefined;
    const bucketMap = resume ? resume.bucketMap : new Map<string, HalfHourBucket>();
    const mtimeMs = st.mtimeMs;

    const onLine = (line: string) => {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (obj.type !== "PLANNER_RESPONSE") return;
      const inp = parseNumber(obj.input_tokens);
      const out = parseNumber(obj.output_tokens);
      const cached = parseNumber(obj.cache_read_tokens);
      if (inp === 0 && out === 0 && cached === 0) return;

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
    };

    let offset = resume?.offset ?? 0;
    try {
      offset = await scanLogLines(filePath, offset, ['"PLANNER_RESPONSE"'], onLine);
    } catch {
      // Unreadable right now: keep what was parsed and try again on the next change.
    }
    const stIno = typeof st.ino === "number" && st.ino > 0 ? st.ino : 0;
    const targetPrefixLen = Math.min(PREFIX_FINGERPRINT_BYTES, offset);
    let prefixLen = resume?.prefixLen ?? 0;
    let prefixHash = resume?.prefixHash ?? "";
    if (!resume || prefixLen !== targetPrefixLen) {
      try {
        const fp = await readPrefixFingerprint(filePath, targetPrefixLen);
        prefixLen = fp.len;
        prefixHash = fp.hash;
      } catch {
        prefixLen = 0;
        prefixHash = "";
      }
    }
    return {
      kind: "brain",
      ino: stIno,
      mtimeMs: st.mtimeMs,
      size: st.size,
      offset,
      prefixLen,
      prefixHash,
      bucketMap
    };
  }

  /** Parses what was appended to a Codex rollout log since the cached offset. */
  private async parseCodexFile(
    filePath: string,
    st: { mtimeMs: number; size: number; ino?: number },
    codexStatus: CodexRuntimeStatus,
    previous: CachedFileStats | undefined
  ): Promise<CachedFileStats> {
    const resume =
      previous?.kind === "codex" &&
      previous.codexState &&
      (await canResumeCachedFile(filePath, st, previous))
        ? previous
        : undefined;
    const bucketMap = resume ? resume.bucketMap : new Map<string, HalfHourBucket>();
    const state: CodexParseState = resume?.codexState ?? {
      currentModel: codexStatus.configuredModel || "",
      prevIn: 0,
      prevOut: 0,
      prevCached: 0
    };
    let latestRateLimits: ParsedCodexRateLimits | null = resume?.latestRateLimits ?? null;
    let latestRateLimitsTs = resume?.latestRateLimitsTs ?? 0;
    const mtimeMs = st.mtimeMs;

    const onLine = (line: string) => {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      const topType = String(obj.type ?? "");
      const payload = (obj.payload ?? {}) as Record<string, unknown>;
      if (topType === "turn_context" && typeof payload.model === "string" && payload.model.trim()) {
        state.currentModel = payload.model.trim();
        return;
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
        if (!tot || typeof tot !== "object") return;

        const curIn = parseNumber(tot.input_tokens);
        const curOut = parseNumber(tot.output_tokens);
        const curCached = parseNumber(tot.cached_input_tokens);

        const dIn = curIn >= state.prevIn ? curIn - state.prevIn : curIn;
        const dOut = curOut >= state.prevOut ? curOut - state.prevOut : curOut;
        const dCached = curCached >= state.prevCached ? curCached - state.prevCached : curCached;

        state.prevIn = curIn;
        state.prevOut = curOut;
        state.prevCached = curCached;

        if (dIn === 0 && dOut === 0 && dCached === 0) return;

        const uncachedIn = Math.max(0, dIn - dCached);
        const bucketStartMs = Math.floor(tsMs / HALF_HOUR_MS) * HALF_HOUR_MS;
        const currentModel = state.currentModel;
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
    };

    let offset = resume?.offset ?? 0;
    try {
      offset = await scanLogLines(
        filePath,
        offset,
        ['"session_meta"', '"turn_context"', '"token_count"'],
        onLine
      );
    } catch {
      // Unreadable right now: keep what was parsed and try again on the next change.
    }
    const stIno = typeof st.ino === "number" && st.ino > 0 ? st.ino : 0;
    const targetPrefixLen = Math.min(PREFIX_FINGERPRINT_BYTES, offset);
    let prefixLen = resume?.prefixLen ?? 0;
    let prefixHash = resume?.prefixHash ?? "";
    if (!resume || prefixLen !== targetPrefixLen) {
      try {
        const fp = await readPrefixFingerprint(filePath, targetPrefixLen);
        prefixLen = fp.len;
        prefixHash = fp.hash;
      } catch {
        prefixLen = 0;
        prefixHash = "";
      }
    }
    return {
      kind: "codex",
      ino: stIno,
      mtimeMs: st.mtimeMs,
      size: st.size,
      offset,
      prefixLen,
      prefixHash,
      bucketMap,
      codexState: state,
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

  /**
   * Brings the per-file figures up to date. Only one scan runs at a time; callers share it.
   * Nothing here blocks the thread: a multi-gigabyte log takes a while to read the first time,
   * and the daemon keeps answering the phone meanwhile.
   */
  private scanLocalFiles(): Promise<void> {
    if (this.scanInFlight) return this.scanInFlight;
    const work = this.runScan()
      .catch(() => undefined)
      .finally(() => {
        this.scanInFlight = null;
      });
    this.scanInFlight = work;
    return work;
  }

  private async runScan(): Promise<void> {
    const scanCutoffMs = Date.now() - SCAN_WINDOW_DAYS * DAY_MS;
    const knownModels = this.options.getAvailableModels();
    const codexStatus = this.options.getCodexStatus();
    const seenPaths = new Set<string>();
    const unchanged = async (
      filePath: string,
      cached: CachedFileStats | undefined,
      st: fs.Stats
    ): Promise<boolean> => {
      if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
        return false;
      }
      const stIno = typeof st.ino === "number" && st.ino > 0 ? st.ino : 0;
      if (cached.ino > 0 && stIno > 0 && cached.ino !== stIno) {
        return false;
      }
      if (cached.prefixLen > 0) {
        try {
          const cur = await readPrefixFingerprint(filePath, cached.prefixLen);
          return cur.len === cached.prefixLen && cur.hash === cached.prefixHash;
        } catch {
          return false;
        }
      }
      return true;
    };

    // 1. Antigravity transcripts modified within 31 days
    const brainDir = this.options.getBrainDir();
    let dirs: fs.Dirent[] = [];
    if (brainDir) {
      try {
        dirs = await fs.promises.readdir(brainDir, { withFileTypes: true });
      } catch {
        dirs = [];
      }
    }
    for (const ent of dirs) {
      if (!ent.isDirectory() || !UUID_RE.test(ent.name)) continue;
      const tPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
      let st: fs.Stats;
      try {
        st = await fs.promises.stat(tPath);
      } catch {
        continue;
      }
      if (st.mtimeMs < scanCutoffMs) continue;
      seenPaths.add(tPath);
      const cached = this.fileCache.get(tPath);
      if (await unchanged(tPath, cached, st)) continue;
      this.fileCache.set(tPath, await this.parseBrainFile(tPath, st, knownModels, cached));
    }

    // 2. Codex rollout logs modified within 31 days
    for (const cPath of await collectCodexSessionFiles(this.getCodexHome())) {
      let st: fs.Stats;
      try {
        st = await fs.promises.stat(cPath);
      } catch {
        continue;
      }
      if (st.mtimeMs < scanCutoffMs) continue;
      seenPaths.add(cPath);
      const cached = this.fileCache.get(cPath);
      if (await unchanged(cPath, cached, st)) continue;
      this.fileCache.set(cPath, await this.parseCodexFile(cPath, st, codexStatus, cached));
    }

    // Forget files that were deleted or fell out of the window
    for (const key of this.fileCache.keys()) {
      if (!seenPaths.has(key)) {
        this.fileCache.delete(key);
      }
    }
  }

  /** Sums up what the scans have gathered so far. Cheap, and safe to call at any time. */
  private summarizeLocalUsage(nowMs: number): {
    windows: ModelUsageReport["windows"];
    latestCodexRateLimits: ParsedCodexRateLimits | null;
  } {
    const allBuckets: HalfHourBucket[] = [];
    let latestCodexRateLimits: ParsedCodexRateLimits | null = null;
    let latestCodexRateLimitsTs = -1;
    for (const entry of this.fileCache.values()) {
      for (const b of entry.bucketMap.values()) allBuckets.push(b);
      if (entry.latestRateLimits && (entry.latestRateLimitsTs ?? 0) > latestCodexRateLimitsTs) {
        latestCodexRateLimits = entry.latestRateLimits;
        latestCodexRateLimitsTs = entry.latestRateLimitsTs ?? 0;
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

  /** Resolves when the log scan that is running (or a new one) has finished. For tests. */
  async whenScanned(): Promise<void> {
    await this.scanLocalFiles();
  }

  async getUsage(force = false): Promise<ModelUsageReport> {
    await this.refreshAntigravityQuota(force);

    // The scan always runs to the end; this request only waits a moment for it, and
    // otherwise answers with the figures gathered so far.
    const waitMs = this.options.scanWaitMs ?? DEFAULT_SCAN_WAIT_MS;
    let waitTimer: NodeJS.Timeout | undefined;
    const scanFinished = await Promise.race([
      this.scanLocalFiles().then(() => true),
      new Promise<boolean>((resolve) => {
        waitTimer = setTimeout(() => resolve(false), waitMs);
        waitTimer.unref?.();
      })
    ]);
    if (waitTimer) clearTimeout(waitTimer);

    const nowMs = Date.now();
    const codexStatus = this.options.getCodexStatus();
    const codexHome = this.getCodexHome();

    const { windows, latestCodexRateLimits } = this.summarizeLocalUsage(nowMs);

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
      ...(scanFinished ? {} : { localScanPending: true }),
      windows
    };
  }
}
