/**
 * Explicit state machine for loading and synchronizing a conversation view.
 *
 * Guarantees:
 * - Readable cached messages stay visible across offline, sync, and error states.
 * - True empty states are only shown after an authoritative server response.
 * - Late results from superseded generations never regress the active state.
 */
export type SessionLoadPhase =
  | "reading-cache"
  | "connecting"
  | "loading-messages"
  | "showing-cache"
  | "syncing"
  | "ready"
  | "offline-cache"
  | "error";

export interface SessionLoadState {
  deviceId: string;
  sessionId: string;
  generation: number;
  phase: SessionLoadPhase;
  hasReadableMessages: boolean;
  /** True only after at least one authoritative server response confirmed this session's state. */
  serverConfirmed: boolean;
  errorCode?: string;
}

export type SessionLoadAction =
  | {
      type: "begin";
      deviceId: string;
      sessionId: string;
      generation: number;
      hasReadableMessages: boolean;
      online: boolean;
    }
  | {
      type: "cache-hit";
      deviceId: string;
      sessionId: string;
      generation: number;
      online: boolean;
    }
  | {
      type: "cache-miss";
      deviceId: string;
      sessionId: string;
      generation: number;
      online: boolean;
    }
  | {
      type: "sync-started";
      deviceId: string;
      sessionId: string;
      generation: number;
    }
  | {
      type: "sync-succeeded";
      deviceId: string;
      sessionId: string;
      generation: number;
      hasReadableMessages: boolean;
    }
  | {
      type: "sync-failed";
      deviceId: string;
      sessionId: string;
      generation: number;
      online: boolean;
      errorCode?: string;
    }
  | {
      type: "connection-changed";
      online: boolean;
    }
  | {
      type: "reset";
    };

export const INITIAL_SESSION_LOAD_STATE: SessionLoadState = {
  deviceId: "",
  sessionId: "",
  generation: 0,
  phase: "ready",
  hasReadableMessages: false,
  serverConfirmed: false
};

function matchesTarget(
  state: SessionLoadState,
  action: { deviceId: string; sessionId: string; generation: number }
): boolean {
  return (
    state.deviceId === action.deviceId &&
    state.sessionId === action.sessionId &&
    state.generation === action.generation
  );
}

export function reduceSessionLoadState(
  state: SessionLoadState,
  action: SessionLoadAction
): SessionLoadState {
  switch (action.type) {
    case "reset":
      return INITIAL_SESSION_LOAD_STATE;

    case "begin": {
      if (action.generation < state.generation && state.sessionId === action.sessionId) {
        return state;
      }
      return {
        deviceId: action.deviceId,
        sessionId: action.sessionId,
        generation: action.generation,
        hasReadableMessages: action.hasReadableMessages,
        serverConfirmed: false,
        phase: action.hasReadableMessages
          ? action.online
            ? "showing-cache"
            : "offline-cache"
          : action.online
            ? "reading-cache"
            : "connecting"
      };
    }

    case "cache-hit": {
      if (!matchesTarget(state, action)) return state;
      return {
        ...state,
        hasReadableMessages: true,
        phase: action.online
          ? state.phase === "syncing"
            ? "syncing"
            : "showing-cache"
          : "offline-cache",
        errorCode: undefined
      };
    }

    case "cache-miss": {
      if (!matchesTarget(state, action)) return state;
      if (state.hasReadableMessages) return state;
      return {
        ...state,
        phase: action.online ? "loading-messages" : "connecting"
      };
    }

    case "sync-started": {
      if (!matchesTarget(state, action)) return state;
      return {
        ...state,
        phase: state.hasReadableMessages ? "syncing" : "loading-messages",
        errorCode: undefined
      };
    }

    case "sync-succeeded": {
      if (!matchesTarget(state, action)) return state;
      return {
        ...state,
        hasReadableMessages: action.hasReadableMessages || state.hasReadableMessages,
        serverConfirmed: true,
        phase: "ready",
        errorCode: undefined
      };
    }

    case "sync-failed": {
      if (!matchesTarget(state, action)) return state;
      if (state.hasReadableMessages) {
        return {
          ...state,
          phase: action.online ? "error" : "offline-cache",
          errorCode: action.errorCode ?? "SYNC_FAILED"
        };
      }
      return {
        ...state,
        phase: action.online ? "error" : "connecting",
        errorCode: action.errorCode ?? "LOAD_FAILED"
      };
    }

    case "connection-changed": {
      if (!state.sessionId) return state;
      if (!action.online) {
        if (state.hasReadableMessages) {
          return { ...state, phase: "offline-cache" };
        }
        return state.phase === "error" ? state : { ...state, phase: "connecting" };
      }
      if (state.phase === "offline-cache") {
        return { ...state, phase: "showing-cache" };
      }
      if (state.phase === "connecting" && !state.hasReadableMessages) {
        return { ...state, phase: "loading-messages" };
      }
      return state;
    }
  }
}

export function describeSessionLoadPhase(
  state: SessionLoadState,
  opts: { deviceName?: string; sessionTitle?: string; relayConnected: boolean }
): string {
  const devLabel = opts.deviceName ? `「${opts.deviceName}」` : "电脑";
  switch (state.phase) {
    case "reading-cache":
      return "正在读取本地记录…";
    case "connecting":
      return opts.relayConnected ? `正在等待${devLabel}上线…` : "正在建立端到端加密连接…";
    case "loading-messages":
      return opts.sessionTitle
        ? `正在加载「${opts.sessionTitle}」最新消息…`
        : "正在加载对话记录…";
    case "showing-cache":
    case "syncing":
      return "正在同步最新消息…";
    case "offline-cache":
      return "当前为本地记录，恢复连接后将自动同步";
    case "error":
      return state.hasReadableMessages
        ? "当前为本地记录，最新消息尚未同步"
        : "网络较慢或连接波动，未能加载该会话记录";
    case "ready":
      return "";
  }
}
