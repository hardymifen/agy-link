import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AutomationListResult,
  AutomationRunRecord,
  AutomationScheduleKind,
  AutomationTask
} from "@agy-link/protocol";

const MAX_RUNS = 60;
const MAX_SUMMARY_CHARS = 4000;
const SCHEDULER_INTERVAL_MS = 30_000;

interface AutomationStoreFile {
  version: 1;
  tasks: AutomationTask[];
  runs: AutomationRunRecord[];
}

export interface AutomationSaveInput {
  id?: string;
  name: string;
  prompt: string;
  cwd: string;
  scheduleKind: AutomationScheduleKind;
  intervalMinutes?: number;
  dailyTime?: string;
  enabled?: boolean;
}

export interface AutomationExecResult {
  summary: string;
  sessionId?: string;
}

export type AutomationExecutor = (input: {
  task: AutomationTask;
  cwd: string;
  prompt: string;
  automationName: string;
}) => Promise<AutomationExecResult>;

function redactSummary(raw: string): string {
  const cleaned = raw
    .replace(/\bghp_[A-Za-z0-9]{20,}\b/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, "Bearer [REDACTED]")
    .trim();
  if (cleaned.length <= MAX_SUMMARY_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_SUMMARY_CHARS)}\n…（摘要已截断）`;
}

export function computeNextRunAt(
  task: Pick<AutomationTask, "enabled" | "scheduleKind" | "intervalMinutes" | "dailyTime">,
  nowMs = Date.now()
): number | undefined {
  if (!task.enabled) return undefined;
  if (task.scheduleKind === "interval") {
    const mins = Math.max(5, Math.min(7 * 24 * 60, Math.round(task.intervalMinutes ?? 60)));
    return nowMs + mins * 60_000;
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec((task.dailyTime ?? "09:00").trim());
  const hour = match ? Math.min(23, Math.max(0, Number(match[1]))) : 9;
  const minute = match ? Math.min(59, Math.max(0, Number(match[2]))) : 0;
  const next = new Date(nowMs);
  next.setSeconds(0, 0);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= nowMs) {
    next.setDate(next.getDate() + 1);
  }
  return next.getTime();
}

export class AutomationManager {
  private readonly filePath: string;
  private readonly executor: AutomationExecutor;
  private readonly onRunFinished?: (run: AutomationRunRecord) => void;
  private state: AutomationStoreFile = { version: 1, tasks: [], runs: [] };
  private timer: NodeJS.Timeout | null = null;
  private runningTaskIds = new Set<string>();

  constructor(options: {
    filePath: string;
    executor: AutomationExecutor;
    onRunFinished?: (run: AutomationRunRecord) => void;
  }) {
    this.filePath = options.filePath;
    this.executor = options.executor;
    this.onRunFinished = options.onRunFinished;
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<AutomationStoreFile>;
      const tasks = Array.isArray(raw.tasks) ? raw.tasks : [];
      const runs = Array.isArray(raw.runs) ? raw.runs.slice(0, MAX_RUNS) : [];
      // Recover any stale "running" status left by a prior crash/restart
      for (const t of tasks) {
        if (t.lastStatus === "running") t.lastStatus = "idle";
      }
      for (const r of runs) {
        if (r.status === "running") {
          r.status = "error";
          r.finishedAt = Date.now();
          if (!r.summary || r.summary === "正在后台执行巡检…") {
            r.summary = "电脑端重启导致本次巡检中断";
          }
        }
      }
      this.state = { version: 1, tasks, runs };
    } catch {
      this.state = { version: 1, tasks: [], runs: [] };
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, SCHEDULER_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(nowMs = Date.now()): Promise<void> {
    const due = this.state.tasks.filter(
      (t) =>
        t.enabled &&
        !this.runningTaskIds.has(t.id) &&
        typeof t.nextRunAt === "number" &&
        t.nextRunAt <= nowMs
    );
    for (const task of due) {
      void this.runNow(task.id).catch(() => undefined);
    }
  }

  list(): AutomationListResult {
    const unreadCount = this.state.runs.reduce((acc, r) => acc + (r.read ? 0 : 1), 0);
    return {
      tasks: [...this.state.tasks].sort((a, b) => b.updatedAt - a.updatedAt),
      runs: [...this.state.runs].sort((a, b) => b.startedAt - a.startedAt),
      unreadCount
    };
  }

  save(input: AutomationSaveInput): AutomationTask {
    const name = input.name.trim();
    const prompt = input.prompt.trim();
    const cwd = input.cwd.trim();
    if (!name) throw new Error("请输入巡检任务名称");
    if (!prompt) throw new Error("请输入巡检指令内容");
    if (!cwd) throw new Error("请选择任务执行目录");
    if (input.scheduleKind !== "interval" && input.scheduleKind !== "daily") {
      throw new Error("不支持的定时方式");
    }
    if (input.scheduleKind === "daily" && input.dailyTime) {
      if (!/^\d{1,2}:\d{2}$/.test(input.dailyTime.trim())) {
        throw new Error("每日时间格式应为 HH:MM（例如 09:00）");
      }
    }
    const now = Date.now();
    const enabled = input.enabled !== false;
    const intervalMinutes =
      input.scheduleKind === "interval"
        ? Math.max(5, Math.min(7 * 24 * 60, Math.round(input.intervalMinutes ?? 60)))
        : undefined;
    const dailyTime =
      input.scheduleKind === "daily" ? (input.dailyTime ?? "09:00").trim() : undefined;

    if (input.id) {
      const existing = this.state.tasks.find((t) => t.id === input.id);
      if (existing) {
        existing.name = name;
        existing.prompt = prompt;
        existing.cwd = cwd;
        existing.scheduleKind = input.scheduleKind;
        existing.intervalMinutes = intervalMinutes;
        existing.dailyTime = dailyTime;
        existing.enabled = enabled;
        existing.updatedAt = now;
        existing.nextRunAt = computeNextRunAt(existing, now);
        this.persist();
        return { ...existing };
      }
    }

    const task: AutomationTask = {
      id: `auto_${crypto.randomUUID().slice(0, 8)}`,
      name,
      prompt,
      cwd,
      scheduleKind: input.scheduleKind,
      intervalMinutes,
      dailyTime,
      enabled,
      createdAt: now,
      updatedAt: now,
      lastStatus: "idle"
    };
    task.nextRunAt = computeNextRunAt(task, now);
    this.state.tasks.unshift(task);
    this.persist();
    return { ...task };
  }

  toggle(id: string, enabled: boolean): AutomationTask {
    const task = this.state.tasks.find((t) => t.id === id);
    if (!task) throw new Error("未找到该定时任务");
    const now = Date.now();
    task.enabled = Boolean(enabled);
    task.updatedAt = now;
    task.nextRunAt = computeNextRunAt(task, now);
    this.persist();
    return { ...task };
  }

  remove(id: string): boolean {
    const idx = this.state.tasks.findIndex((t) => t.id === id);
    if (idx < 0) return false;
    this.state.tasks.splice(idx, 1);
    this.persist();
    return true;
  }

  markRun(runId: string, patch: { read?: boolean; accepted?: boolean }): AutomationRunRecord {
    const run = this.state.runs.find((r) => r.id === runId);
    if (!run) throw new Error("未找到该执行记录");
    if (typeof patch.read === "boolean") run.read = patch.read;
    if (typeof patch.accepted === "boolean") {
      run.accepted = patch.accepted;
      if (patch.accepted) run.read = true;
    }
    this.persist();
    return { ...run };
  }

  markAllRead(): number {
    let changed = 0;
    for (const r of this.state.runs) {
      if (!r.read) {
        r.read = true;
        changed += 1;
      }
    }
    if (changed > 0) this.persist();
    return changed;
  }

  async runNow(id: string): Promise<AutomationRunRecord> {
    const task = this.state.tasks.find((t) => t.id === id);
    if (!task) throw new Error("未找到该定时任务");
    if (this.runningTaskIds.has(id)) {
      throw new Error("该巡检任务正在运行中，请稍候");
    }

    const startedAt = Date.now();
    this.runningTaskIds.add(id);
    const run: AutomationRunRecord = {
      id: `run_${crypto.randomUUID().slice(0, 8)}`,
      automationId: task.id,
      automationName: task.name,
      cwd: task.cwd,
      prompt: task.prompt,
      startedAt,
      status: "running",
      summary: "正在后台执行巡检…",
      read: false
    };

    try {
      task.lastStatus = "running";
      task.lastRunAt = startedAt;
      task.nextRunAt = computeNextRunAt(task, startedAt);
      task.updatedAt = startedAt;
      this.state.runs.unshift(run);
      if (this.state.runs.length > MAX_RUNS) {
        this.state.runs = this.state.runs.slice(0, MAX_RUNS);
      }
      this.persist();

      const res = await this.executor({
        task: { ...task },
        cwd: task.cwd,
        prompt: task.prompt,
        automationName: task.name
      });
      run.status = "success";
      run.finishedAt = Date.now();
      run.sessionId = res.sessionId;
      run.summary = redactSummary(res.summary || "巡检已完成，未返回额外摘要。");
      task.lastStatus = "success";
      task.updatedAt = Date.now();
    } catch (err) {
      run.status = "error";
      run.finishedAt = Date.now();
      const msg = err instanceof Error ? err.message : String(err ?? "未知错误");
      run.summary = redactSummary(`执行失败：${msg}`);
      task.lastStatus = "error";
      task.updatedAt = Date.now();
    } finally {
      this.runningTaskIds.delete(id);
      try {
        this.persist();
      } catch {
        // avoid masking original failure
      }
      try {
        this.onRunFinished?.({ ...run });
      } catch {
        // ignore observer errors
      }
    }
    return { ...run };
  }
}
