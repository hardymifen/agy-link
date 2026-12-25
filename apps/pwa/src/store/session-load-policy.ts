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
