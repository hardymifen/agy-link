/**
 * Shared lightweight initial-load policy across every conversation entry point
 * (main session list, cold-boot auto-restore, side-question return, background
 * revalidation, and manual retry).
 */
export const FAST_WATCH_MAX_TURNS = 6;

export type FastWatchParams = {
  sessionId: string;
  maxTurns: number;
  includeArtifacts: false;
};

export type FastSessionLoadParams = {
  sessionId: string;
  cwd: string;
  maxTurns: number;
};

export function fastWatchParams(sessionId: string): FastWatchParams {
  return {
    sessionId,
    maxTurns: FAST_WATCH_MAX_TURNS,
    includeArtifacts: false
  };
}

export function fastSessionLoadParams(
  sessionId: string,
  cwd: string
): FastSessionLoadParams {
  return {
    sessionId,
    cwd,
    maxTurns: FAST_WATCH_MAX_TURNS
  };
}

export interface CacheFreshnessInput {
  messages: ReadonlyArray<{ role: string }>;
  running?: boolean;
  unread?: boolean;
  markedAsUnread?: boolean;
  hasUnparsedImage?: boolean;
  hasMoreHistoryKnown?: boolean;
  cachedUpdatedAt?: string;
  serverUpdatedAt?: string;
  hasConfig: boolean;
}

/**
 * Returns true only when a cached transcript is safe to serve without revalidating.
 * A cache ending in an unanswered user bubble while the server reports idle must
 * always be revalidated so a newly finished reply is never hidden behind a stale cache.
 */
export function isCachedSessionFresh(input: CacheFreshnessInput): boolean {
  if (input.messages.length === 0) return false;
  if (input.running || input.unread || input.markedAsUnread) return false;
  if (input.hasUnparsedImage) return false;
  if (input.hasMoreHistoryKnown === false) return false;
  if (!input.hasConfig) return false;
  if (!input.cachedUpdatedAt || !input.serverUpdatedAt) return false;
  if (input.cachedUpdatedAt !== input.serverUpdatedAt) return false;
  const lastMsg = input.messages[input.messages.length - 1];
  if (lastMsg?.role === "user") return false;
  return true;
}

export interface ChatBootHydratingInput {
  hasActiveDevice: boolean;
  activeSessionId: string | null;
  hydratingCache: boolean;
  initialDeviceSynced: boolean;
  activeRevoked: boolean;
  hasDraftTarget: boolean;
  loadingSession: boolean;
  sessionLoadError: string | null;
  serverConfirmedForActive: boolean;
}

/**
 * Returns true while ChatView should hold the cold-boot skeleton before showing
 * an empty/retry card. Once the active session itself has already settled (either
 * confirmed empty by the server or surfaced an explicit load error), never trap
 * ChatView behind an unrelated slow/unfinished device list sync or cache read.
 */
export function computeChatBootHydrating(input: ChatBootHydratingInput): boolean {
  const activeSessionSettled =
    Boolean(input.activeSessionId) &&
    !input.loadingSession &&
    (Boolean(input.sessionLoadError) || input.serverConfirmedForActive);
  if (activeSessionSettled) return false;
  return (
    input.hydratingCache ||
    (input.hasActiveDevice &&
      !input.initialDeviceSynced &&
      !input.activeRevoked &&
      !input.hasDraftTarget)
  );
}
