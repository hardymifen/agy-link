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
