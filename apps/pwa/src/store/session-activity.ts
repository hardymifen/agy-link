import type { SessionSummary, TranscriptItem } from "@agy-link/protocol";

// A small index of observed outcomes, not a second transcript cache. Never retain
// raw model messages or claim that an idle thread completed successfully.
export interface TurnOutcome {
  deviceId: string;
  sessionId: string;
  kind: "failed" | "unknown" | "pending" | "codex-end" | "codex-reply" | "completed";
  summary: string;
  observedAt: number;
  updatedAt?: string;
}
export type ActivityIndex = ReadonlyMap<string, TurnOutcome>;
const key = (device: string, session: string) => `${device}::${session}`;

function failureLabel(message: string): string {
  if (/oauth2|loadCodeAssist|授权|unauthorized|\b401\b/i.test(message)) return "模型授权异常";
  if (/\b429\b|限流|too many requests/i.test(message)) return "模型请求受限";
  if (/\b503\b|overload|繁忙/i.test(message)) return "模型服务繁忙";
  if (/timeout|timed out|deadline exceeded|超时/i.test(message)) return "响应超时";
  if (/connection reset|网络中断|disconnected/i.test(message)) return "连接中断";
  return "执行失败";
}

export function transcriptFailure(messages: readonly TranscriptItem[], running: boolean) {
  const last = messages.at(-1);
  if (running || last?.role !== "system") return null;
  const text = last.content.trim();
  if (!/^(?:Codex\s*执行失败|模型回复中断|执行失败|发送失败|旁路发送失败|错误)[：:]/i.test(text)) return null;
  if (/^Codex\s*执行失败[：:]\s*Reconnecting\.\.\./i.test(text) && messages.at(-2)?.role === "assistant") return null;
  return failureLabel(text);
}

export function observeTurn(
  index: ActivityIndex, deviceId: string, sessionId: string,
  event: Record<string, unknown>, now: number
): ActivityIndex {
  if (!deviceId || !sessionId) return index;
  const id = key(deviceId, sessionId);
  let outcome: TurnOutcome | undefined;
  const identity = { deviceId, sessionId, observedAt: now };
  const previous = index.get(id);
  if (event.kind === "codex-reply") {
    if (previous && previous.kind !== "codex-end") return index;
    outcome = previous
      ? { ...previous, kind: "completed", summary: "本轮已完成" }
      : { ...identity, kind: "codex-reply", summary: "等待结束通知" };
  } else if (event.kind === "error") {
    outcome = { ...identity, kind: "failed", summary: failureLabel(String(event.message ?? "")) };
  } else if (event.kind === "turn_done") {
    if (event.uncertain || event.stopReason === "bridge_disconnected" || event.stopReason === "max_turn_time") {
      outcome = { ...identity, kind: "unknown", summary: "执行结果待确认" };
    } else if (event.stopReason === "error") {
      if (previous?.kind === "failed") return index;
      outcome = { ...identity, kind: "failed", summary: failureLabel(String(event.error ?? "")) };
    } else if (event.stopReason === "end_turn") {
      // Desktop also sends end_turn when it observes a running → idle transition.
      // Never let that weaker signal erase an explicit transcript failure.
      if (event.via === "desktop") {
        if (index.has(id)) return index;
        outcome = { ...identity, kind: "pending", summary: "等待核实回复" };
      } else if (event.via === "codex" && previous?.kind !== "codex-reply") {
        if (previous) return index;
        outcome = { ...identity, kind: "codex-end", summary: "等待核实回复" };
      } else {
        outcome = { ...identity, kind: "completed", summary: "本轮已完成" };
      }
    }
  } else if (event.kind !== "turn_start" && event.kind !== "user_message" &&
             !(event.kind === "run_state" && event.running === true)) {
    return index;
  }
  if (!outcome && !index.has(id)) return index;
  const next = new Map(index);
  next.delete(id);
  if (outcome) next.set(id, outcome);
  if (next.size > 200) next.delete(next.keys().next().value!);
  return next;
}

// The daemon pushes a final pair with matching IDs separately from turn_done.
// Neither a partial response on cancellation nor an empty tool-only turn suffices.
export function observeCodexReply(
  index: ActivityIndex, deviceId: string, sessionId: string,
  items: readonly TranscriptItem[], now: number
): ActivityIndex {
  const [user, reply] = items;
  if (items.length !== 2 || user?.role !== "user" || !/^codex-u-\d+$/.test(user.id) ||
      reply?.role !== "assistant" || reply.id !== user.id.replace("codex-u-", "codex-a-") ||
      !reply.content.trim()) return index;
  return observeTurn(index, deviceId, sessionId, { kind: "codex-reply" }, now);
}

// Only inspect the tail of snapshots the chat already fetched. Do not use a
// cached transcript or a request predating the event to confirm desktop idle.
export function observeSnapshot(
  index: ActivityIndex, deviceId: string, sessionId: string,
  messages: readonly TranscriptItem[], startedAt: number
): ActivityIndex {
  const id = key(deviceId, sessionId);
  const previous = index.get(id);
  if (previous && previous.observedAt >= startedAt) return index;
  const failure = transcriptFailure(messages, false);
  if (failure) {
    if (previous?.kind === "failed" && previous.summary === failure) return index;
    return observeTurn(index, deviceId, sessionId, { kind: "error", message: messages.at(-1)?.content }, startedAt);
  }
  const tail = messages.at(-1);
  if (tail?.role === "user" && previous?.kind === "completed") {
    return observeTurn(index, deviceId, sessionId, { kind: "user_message" }, startedAt);
  }
  if (previous?.kind === "codex-end") {
    return observeCodexReply(index, deviceId, sessionId, messages.slice(-2), startedAt);
  }
  if (previous?.kind !== "pending" || tail?.role !== "assistant" || !tail.content.trim()) return index;
  const next = new Map(index);
  next.set(id, { ...previous, kind: "completed", summary: "本轮已完成" });
  return next;
}

// Bind an event to the first subsequent idle list snapshot. A later update
// without a corresponding event (e.g. after disconnection) invalidates the badge.
export function reconcileActivity(
  index: ActivityIndex, deviceId: string, sessions: SessionSummary[], startedAt = Infinity
): ActivityIndex {
  if (!index.size) return index;
  const byId = new Map(sessions.map(s => [s.sessionId, s]));
  let next: Map<string, TurnOutcome> | undefined;
  for (const [id, outcome] of index) {
    if (outcome.deviceId !== deviceId || outcome.observedAt >= startedAt) continue;
    const s = byId.get(outcome.sessionId);
    if (!s || s.meta.deleted || s.meta.archived || s.running || (outcome.updatedAt !== undefined && outcome.updatedAt !== s.updatedAt)) {
      (next ??= new Map(index)).delete(id);
    } else if (outcome.updatedAt === undefined) {
      (next ??= new Map(index)).set(id, { ...outcome, updatedAt: s.updatedAt });
    }
  }
  return next ?? index;
}

export interface ActivityRow {
  session: SessionSummary;
  summary: string;
  action: "去审批" | "查看原因" | "查状态" | "看队列" | "看进度" | "看结果";
  at: number;
}
export type ActivityGroups = Record<"attention" | "running" | "completed", ActivityRow[]>;

export function groupActivity(
  sessions: SessionSummary[], deviceId: string, index: ActivityIndex,
  approvals: ReadonlySet<string>, paused: ReadonlySet<string>
): ActivityGroups {
  const groups: ActivityGroups = { attention: [], running: [], completed: [] };
  for (const session of sessions) {
    const { sessionId, meta, sideQuestions } = session;
    if (meta.deleted || meta.archived) continue;
    const outcome = index.get(key(deviceId, sessionId));
    const at = Date.parse(session.updatedAt) || 0;
    const children = sideQuestions?.filter(s => s.running).length ?? 0;
    const agents = session.activeSubagentCount ?? 0;
    const tasks = session.activeTaskCount ?? 0;
    if (approvals.has(sessionId)) {
      groups.attention.push({ session, at, summary: "等待你批准", action: "去审批" });
    } else if (paused.has(sessionId)) {
      groups.attention.push({ session, at, summary: "发送队列已暂停", action: "看队列" });
    } else if (!session.running && (outcome?.kind === "failed" || outcome?.kind === "unknown")) {
      groups.attention.push({ session, at: outcome.observedAt, summary: outcome.summary,
        action: outcome.kind === "failed" ? "查看原因" : "查状态" });
    } else if (session.running || children || tasks || agents) {
      const summary = [session.running && "本轮执行中", agents && `${agents} 个子助手`,
        children && `${children} 条旁路`, tasks && `${tasks} 项后台任务`].filter(Boolean).join(" · ");
      groups.running.push({ session, at, summary, action: "看进度" });
    } else if (outcome?.kind === "completed") {
      groups.completed.push({ session, at: outcome.observedAt, summary: outcome.summary, action: "看结果" });
    }
  }
  const recent = (a: ActivityRow, b: ActivityRow) => b.at - a.at;
  groups.attention.sort((a, b) => Number(b.action === "去审批") - Number(a.action === "去审批") || recent(a, b));
  groups.running.sort(recent);
  groups.completed.sort(recent);
  return groups;
}
