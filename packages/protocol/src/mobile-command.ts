/**
 * Mobile command-centre contracts shared by the PWA and daemon.
 * These are deliberately provider-neutral: the current product controls a paired
 * desktop, while future cloud agents can implement the same state contract.
 */

export type PermissionScope = "once" | "session" | "project" | "global";
export type PermissionDecision = "allow" | "reject" | "reject_with_instruction";

export interface PermissionDecisionInput {
  requestId: string;
  decision: PermissionDecision;
  scope: PermissionScope;
  instruction?: string;
}

export interface ReviewAnnotation {
  id: string;
  filePath?: string;
  lineRange?: string;
  text: string;
  createdAt: string;
}

export interface ReviewAnnotationBundle {
  sessionId: string;
  annotations: ReviewAnnotation[];
  summary?: string;
}

export function normalizeReviewAnnotations(
  annotations: readonly ReviewAnnotation[],
  maxItems = 50
): ReviewAnnotation[] {
  const seen = new Set<string>();
  const out: ReviewAnnotation[] = [];
  for (const item of annotations) {
    const text = item.text.trim().replace(/\s+/g, " ");
    if (!text) continue;
    const filePath = item.filePath?.trim() || undefined;
    const lineRange = item.lineRange?.trim() || undefined;
    const id = item.id.trim() || `${filePath ?? "general"}:${lineRange ?? ""}:${text}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      ...(filePath ? { filePath } : {}),
      ...(lineRange ? { lineRange } : {}),
      text: text.slice(0, 2000),
      createdAt: item.createdAt || new Date(0).toISOString()
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

export function formatReviewAnnotationBundle(bundle: ReviewAnnotationBundle): string {
  const annotations = normalizeReviewAnnotations(bundle.annotations);
  if (annotations.length === 0) return "";
  const lines = ["请按以下审阅批注继续修改当前任务："];
  if (bundle.summary?.trim()) lines.push(`总体要求：${bundle.summary.trim().slice(0, 2000)}`);
  annotations.forEach((item, index) => {
    const target = [item.filePath, item.lineRange ? `行 ${item.lineRange}` : undefined]
      .filter(Boolean)
      .join(" · ");
    lines.push(`${index + 1}. ${target ? `[${target}] ` : ""}${item.text}`);
  });
  return lines.join("\n");
}

export interface PrivacySafeNotification {
  title: string;
  body: string;
}

/** Never put project names, prompt text, paths or model output on a lock screen by default. */
export function redactNotification(
  event: "permission" | "done" | "error" | "test" | string
): PrivacySafeNotification {
  switch (event) {
    case "permission":
      return { title: "AgyLink 需要你处理", body: "有一项远程操作等待核准" };
    case "done":
      return { title: "AgyLink 任务完成", body: "远程任务已完成，可打开查看结果" };
    case "error":
      return { title: "AgyLink 任务异常", body: "远程任务需要你打开查看" };
    case "test":
      return { title: "AgyLink 通知测试", body: "系统通知链路正常" };
    default:
      return { title: "AgyLink 有新的任务提醒", body: "打开 AgyLink 查看详情" };
  }
}

export function isSafeLocalPreviewUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

export type DeviceConnectionState =
  | "connected_lan"
  | "connected_relay"
  | "available"
  | "connecting"
  | "reconnecting"
  | "locked"
  | "offline"
  | "lock_required"
  | "revoked"
  | "denied"
  | "needs_update"
  | "unavailable"
  | "failed"
  | "connected";

export function deviceConnectionLabel(state: DeviceConnectionState): string {
  const labels: Record<DeviceConnectionState, string> = {
    connected_lan: "已连接 · 局域网直连",
    connected_relay: "已连接 · 公网中继",
    available: "待命可用",
    connecting: "连接中",
    reconnecting: "重连中",
    locked: "电脑已锁定",
    offline: "电脑离线",
    lock_required: "需要设置锁屏",
    revoked: "访问已吊销",
    denied: "权限被拒",
    needs_update: "需要更新电脑端",
    unavailable: "暂不可用",
    failed: "连接失败",
    connected: "已连接"
  };
  return labels[state];
}

export type AgentRunMode = "desktop" | "cloud";
export type AgentRunState = "preparing" | "running" | "waiting_user" | "completed" | "failed" | "offline";

export interface AgentRunDescriptor {
  mode: AgentRunMode;
  state: AgentRunState;
  sessionId: string;
  resumable: boolean;
  updatedAt: string;
}

export function canResumeAgentRun(run: AgentRunDescriptor): boolean {
  return run.resumable && (run.state === "offline" || run.state === "failed" || run.state === "waiting_user");
}
