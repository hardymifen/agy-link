import {
  checkSyncBatch,
  type TranscriptOperation,
  type TranscriptSyncResponse,
  type TranscriptVersion,
  type WireMessage
} from "@agy-link/protocol";

const LS_TRANSCRIPT_SYNC_FLAG_KEY = "agy_link_transcript_sync_v1";

/**
 * Gradual rollout gate for Batch 2 session-level incremental sync.
 * Defaults to false until explicitly enabled for a device/browser and the
 * daemon announces `features.transcriptSyncV1 === true`.
 */
export function isTranscriptSyncEnabled(
  daemonFeatures?: { transcriptSyncV1?: boolean } | null
): boolean {
  if (!daemonFeatures?.transcriptSyncV1) return false;
  if (typeof localStorage === "undefined") return false;
  try {
    return localStorage.getItem(LS_TRANSCRIPT_SYNC_FLAG_KEY) === "1";
  } catch {
    return false;
  }
}

export function setTranscriptSyncFlag(enabled: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (enabled) localStorage.setItem(LS_TRANSCRIPT_SYNC_FLAG_KEY, "1");
    else localStorage.removeItem(LS_TRANSCRIPT_SYNC_FLAG_KEY);
  } catch {
    // Ignore storage errors
  }
}

export interface SyncStreamState {
  version: TranscriptVersion | null;
  cursor: string | null;
  messages: WireMessage[];
  seenRevisions: Set<string>;
}

function revKey(v: TranscriptVersion): string {
  return `${v.epoch}:${v.sessionId}:${v.revision}`;
}

export function createEmptySyncStream(): SyncStreamState {
  return {
    version: null,
    cursor: null,
    messages: [],
    seenRevisions: new Set()
  };
}

/**
 * Applies a snapshot or delta batch to a client-side transcript stream while
 * protecting against duplicate deliveries, out-of-order responses, stale epochs,
 * and partial projections overwriting already-complete messages.
 */
export function applySyncBatch(
  state: SyncStreamState,
  batch: Pick<
    TranscriptSyncResponse,
    "mode" | "from" | "to" | "messages" | "operations" | "cursor"
  >
): { state: SyncStreamState; action: "applied" | "duplicate" | "resync" } {
  if (batch.mode === "snapshot") {
    const incomingMsgs = batch.messages ?? [];
    const seen = new Set(state.seenRevisions);
    seen.add(revKey(batch.to));
    if (seen.size > 512) {
      seen.clear();
      seen.add(revKey(batch.to));
    }
    return {
      action: "applied",
      state: {
        version: batch.to,
        cursor: batch.cursor,
        messages: incomingMsgs,
        seenRevisions: seen
      }
    };
  }

  if (!state.version || !batch.from) {
    return { state, action: "resync" };
  }

  const check = checkSyncBatch(state.version, batch.from, batch.to);
  if (check === "duplicate") return { state, action: "duplicate" };
  if (check === "resync") return { state, action: "resync" };

  const key = revKey(batch.to);
  if (state.seenRevisions.has(key)) {
    return { state, action: "duplicate" };
  }

  const byId = new Map<string, WireMessage>(state.messages.map((m) => [m.id, m]));
  const order = state.messages.map((m) => m.id);

  for (const op of (batch.operations ?? []) as TranscriptOperation[]) {
    if (op.kind === "invalidate") {
      return { state, action: "resync" };
    }
    if (op.kind === "delete") {
      if (byId.delete(op.messageId)) {
        const idx = order.indexOf(op.messageId);
        if (idx >= 0) order.splice(idx, 1);
      }
      continue;
    }
    if (op.kind === "upsert") {
      const msg = op.message;
      const existing = byId.get(msg.id);
      if (existing && existing.revision > msg.revision) {
        continue;
      }
      // Never let a late partial projection overwrite an already-complete message body
      if (existing && existing.contentComplete && !msg.contentComplete && existing.revision === msg.revision) {
        continue;
      }
      byId.set(msg.id, msg);
      if (!existing) {
        order.push(msg.id);
      }
    }
  }

  const nextMessages: WireMessage[] = [];
  for (const id of order) {
    const m = byId.get(id);
    if (m) nextMessages.push(m);
  }
  const seen = new Set(state.seenRevisions);
  seen.add(key);

  return {
    action: "applied",
    state: {
      version: batch.to,
      cursor: batch.cursor,
      messages: nextMessages,
      seenRevisions: seen
    }
  };
}

export { checkSyncBatch };
