import type { Receipt } from "./turn-workspace";
import type { SessionLoadState } from "./session-load-state";

export function isConfirmedEmpty(
  state: SessionLoadState, deviceId: string | undefined, sessionId: string | null, count: number
): boolean {
  return Boolean(deviceId && sessionId && state.deviceId === deviceId && state.sessionId === sessionId &&
    state.phase === "ready" && state.serverConfirmed && !state.hasReadableMessages && count === 0);
}

export type SessionStatusKind =
  | "connecting"
  | "offline"
  | "loading"
  | "syncing"
  | "waiting"
  | "delivery"
  | "running"
  | "error"
  | "ready";

export interface SessionStatusInput {
  hasDevice: boolean;
  relayConnected: boolean;
  deviceOnline: boolean;
  linkRevoked: boolean;
  loadingSession: boolean;
  syncingSession: boolean;
  bootHydrating: boolean;
  running: boolean;
  waitingForApproval: boolean;
  sessionLoadError?: string | null;
  turnIssue?: string | null;
  receipt?: Receipt["phase"];
  turnCompleted?: boolean;
  loadPhaseText?: string;
  serverConfirmedEmpty?: boolean;
}

export interface SessionStatusModel {
  kind: SessionStatusKind;
  label: string;
  detail: string;
  tone: "blue" | "gray" | "green" | "orange" | "red";
  busy: boolean;
  canRetry: boolean;
}

function compactError(raw?: string | null): string {
  const value = raw?.trim();
  if (!value) return "暂时没有拿到最新会话记录";
  if (value.length <= 96) return value;
  return `${value.slice(0, 93)}…`;
}

export function deriveSessionStatus(input: SessionStatusInput): SessionStatusModel {
  if (!input.hasDevice) {
    return {
      kind: "offline",
      label: "未绑定电脑",
      detail: "绑定电脑后即可查看和继续会话",
      tone: "gray",
      busy: false,
      canRetry: false
    };
  }

  if (input.linkRevoked) {
    return {
      kind: "error",
      label: "配对已取消",
      detail: "这台电脑已移除当前手机，请重新配对",
      tone: "red",
      busy: false,
      canRetry: false
    };
  }

  if (!input.relayConnected) {
    return {
      kind: "connecting",
      label: "正在连接加密中继",
      detail: "已保留本地会话，连接恢复后自动同步",
      tone: "blue",
      busy: true,
      canRetry: false
    };
  }

  if (!input.deviceOnline) {
    return {
      kind: "offline",
      label: "电脑暂时离线",
      detail: "手机仍可查看已缓存内容，电脑上线后会自动恢复",
      tone: "orange",
      busy: false,
      canRetry: true
    };
  }

  if (input.sessionLoadError) {
    return {
      kind: "error",
      label: "会话同步失败",
      detail: compactError(input.sessionLoadError),
      tone: "red",
      busy: false,
      canRetry: true
    };
  }

  if (input.bootHydrating) {
    return {
      kind: "loading",
      label: "正在恢复本地会话",
      detail: input.loadPhaseText || "先显示本地记录，再确认电脑端的最新状态",
      tone: "blue",
      busy: true,
      canRetry: false
    };
  }

  if (input.loadingSession) {
    return {
      kind: "loading",
      label: "正在加载会话",
      detail: input.loadPhaseText || "正在读取最近消息",
      tone: "blue",
      busy: true,
      canRetry: false
    };
  }

  if (input.syncingSession) {
    return {
      kind: "syncing",
      label: "正在同步最新消息",
      detail: input.loadPhaseText || "已有内容仍可继续查看",
      tone: "blue",
      busy: true,
      canRetry: false
    };
  }

  if (input.waitingForApproval) {
    return {
      kind: "waiting",
      label: "等待你拍板",
      detail: "电脑端任务已暂停，处理下方审批即可继续",
      tone: "orange",
      busy: false,
      canRetry: false
    };
  }

  if (input.receipt) {
    if (input.receipt === "declined") {
      return {
        kind: "error", label: "发送未成功", detail: "电脑未启动本轮任务，请检查消息后再试",
        tone: "red", busy: false, canRetry: false
      };
    }
    if (input.receipt === "unconfirmed") {
      return {
        kind: "error", label: "未确认送达", detail: "先核对会话记录，避免重复发送",
        tone: "orange", busy: false, canRetry: false
      };
    }
    const sending = input.receipt === "sending";
    return {
      kind: "delivery", label: sending ? "正在发送" : "电脑已接收",
      detail: sending ? "等待电脑确认接收" : "等待执行进度",
      tone: "blue", busy: true, canRetry: false
    };
  }

  if (input.running) {
    return {
      kind: "running",
      label: "会话正在执行",
      detail: "新消息会实时显示在当前对话中",
      tone: "green",
      busy: true,
      canRetry: false
    };
  }

  if (input.turnIssue) {
    return {
      kind: "error",
      label: input.turnIssue,
      detail: "请先核对最后一条消息，再决定是否继续",
      tone: "orange",
      busy: false,
      canRetry: false
    };
  }

  if (input.turnCompleted && !input.serverConfirmedEmpty) {
    return {
      kind: "ready", label: "本轮已完成", detail: "可查看回复或继续提问",
      tone: "green", busy: false, canRetry: false
    };
  }

  return {
    kind: "ready",
    label: input.serverConfirmedEmpty ? "会话已确认为空" : "会话已就绪",
    detail: input.serverConfirmedEmpty ? "发送第一条消息即可开始" : "电脑在线 · 可继续对话",
    tone: "green",
    busy: false,
    canRetry: false
  };
}
