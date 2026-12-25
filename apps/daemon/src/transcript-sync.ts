import crypto from "node:crypto";
import {
  DEFAULT_SYNC_PAGE_MAX_BYTES,
  type SessionConfigState,
  type TranscriptItem,
  type TranscriptOperation,
  type TranscriptSyncResponse,
  type TranscriptVersion
} from "@agy-link/protocol";
import { TranscriptJournal } from "./transcript-journal.js";
import {
  encodeBoundedOperations,
  encodeBoundedProjection,
  projectToWireMessage
} from "./transcript-projection.js";
import { TranscriptStore } from "./transcript-store.js";

export interface SyncSubscriber {
  clientId: string;
  watchToken: string;
  emit: (batch: {
    sessionId: string;
    from: TranscriptVersion;
    to: TranscriptVersion;
    operations: TranscriptOperation[];
    watchToken: string;
  }) => void;
  buffered: Array<{
    from: TranscriptVersion;
    to: TranscriptVersion;
    operations: TranscriptOperation[];
  }>;
  buffering: boolean;
}

export class TranscriptSyncService {
  readonly store = new TranscriptStore();
  readonly journal = new TranscriptJournal();
  private subscribers = new Map<string, Map<string, SyncSubscriber>>();
  private queues = new Map<string, Promise<unknown>>();

  private runSerial<T>(sessionId: string, fn: () => T | Promise<T>): Promise<T> {
    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.queues.set(
      sessionId,
      next.finally(() => {
        if (this.queues.get(sessionId) === next) {
          this.queues.delete(sessionId);
        }
      })
    );
    return next;
  }

  private getSessionSubs(sessionId: string): Map<string, SyncSubscriber> {
    let map = this.subscribers.get(sessionId);
    if (!map) {
      map = new Map();
      this.subscribers.set(sessionId, map);
    }
    return map;
  }

  /**
   * Single canonical write point for all transcript sources (brain watcher, Codex
   * transcript store, live turns, tool state updates, and resets).
   */
  ingestNormalizedWindow(
    sessionId: string,
    items: TranscriptItem[],
    opts: { reset?: boolean } = {}
  ): Promise<TranscriptVersion> {
    return this.runSerial(sessionId, () => {
      const prevVer = this.store.getVersion(sessionId);
      const { version, ops, invalidated } = this.store.applyNormalizedWindow(
        sessionId,
        items,
        opts
      );
      if (invalidated) {
        this.journal.resetSession(sessionId, version.epoch);
      } else if (ops.length > 0) {
        this.journal.append(sessionId, version.epoch, ops);
      }
      if (ops.length > 0) {
        const subs = this.subscribers.get(sessionId);
        if (subs) {
          for (const sub of subs.values()) {
            const payload = { from: prevVer, to: version, operations: ops };
            if (sub.buffering) {
              sub.buffered.push(payload);
              // Prevent unbounded buffering for slow consumers
              if (sub.buffered.length > 64) {
                sub.buffered = [
                  {
                    from: prevVer,
                    to: version,
                    operations: [{ revision: version.revision, kind: "invalidate" }]
                  }
                ];
              }
            } else {
              sub.emit({ sessionId, watchToken: sub.watchToken, ...payload });
            }
          }
        }
      }
      return version;
    });
  }

  /**
   * Atomic snapshot/delta + subscribe handshake: installs subscriber in buffering
   * mode while capturing version N, returns response, then releases buffered post-N
   * events via `flushBufferedEvents`.
   */
  async sync(params: {
    clientId: string;
    deviceId: string;
    sessionId: string;
    cursor?: string;
    maxBytes?: number;
    maxTurns?: number;
    items: TranscriptItem[];
    config: SessionConfigState | null;
    running: boolean;
    hasMoreHistory: boolean;
    historyCursor?: string;
    emitEvent: SyncSubscriber["emit"];
  }): Promise<{ response: TranscriptSyncResponse; flushBuffered: () => void }> {
    const maxBytes = params.maxBytes ?? DEFAULT_SYNC_PAGE_MAX_BYTES;
    return this.runSerial(params.sessionId, () => {
      // Ensure store reflects the latest caller snapshot before computing version N
      const applied = this.store.applyNormalizedWindow(params.sessionId, params.items);
      if (applied.ops.length > 0) {
        this.journal.append(params.sessionId, applied.version.epoch, applied.ops);
      }
      const version = applied.version;
      const state = this.store.getState(params.sessionId);

      // Install/replace subscription in buffering mode BEFORE building response
      const watchToken = `wt_${crypto.randomBytes(10).toString("hex")}`;
      const sub: SyncSubscriber = {
        clientId: params.clientId,
        watchToken,
        emit: params.emitEvent,
        buffered: [],
        buffering: true
      };
      this.getSessionSubs(params.sessionId).set(params.clientId, sub);

      const resolvedCursor = this.journal.mintCursor({
        clientId: params.clientId,
        deviceId: params.deviceId,
        version
      });

      const validCursor = this.journal.resolveCursor({
        token: params.cursor,
        clientId: params.clientId,
        deviceId: params.deviceId,
        sessionId: params.sessionId,
        epoch: version.epoch,
        currentRevision: version.revision
      });

      let response: TranscriptSyncResponse;
      if (validCursor) {
        const deltaOps = this.journal.readDeltaSince(
          params.sessionId,
          version.epoch,
          validCursor.revision
        );
        if (deltaOps !== null) {
          const { page, remaining } = encodeBoundedOperations(deltaOps, maxBytes);
          const pageToRev =
            page.length > 0 ? page[page.length - 1].revision : version.revision;
          const pageToVersion: TranscriptVersion = { ...version, revision: pageToRev };
          const pageCursor =
            remaining.length > 0
              ? this.journal.mintCursor({
                  clientId: params.clientId,
                  deviceId: params.deviceId,
                  version: pageToVersion
                })
              : resolvedCursor;
          response = {
            mode: "delta",
            from: { ...version, revision: validCursor.revision },
            to: pageToVersion,
            operations: page,
            cursor: pageCursor,
            hasMoreChanges: remaining.length > 0,
            hasMoreHistory: params.hasMoreHistory,
            ...(params.historyCursor ? { historyCursor: params.historyCursor } : {}),
            config: params.config,
            running: params.running,
            watchToken
          };
        } else {
          response = this.buildSnapshotResponse({
            params,
            state,
            version,
            maxBytes,
            watchToken,
            resolvedCursor
          });
        }
      } else {
        response = this.buildSnapshotResponse({
          params,
          state,
          version,
          maxBytes,
          watchToken,
          resolvedCursor
        });
      }

      const flushBuffered = () => {
        const curSub = this.subscribers.get(params.sessionId)?.get(params.clientId);
        if (!curSub || curSub.watchToken !== watchToken) return;
        curSub.buffering = false;
        const pending = curSub.buffered;
        curSub.buffered = [];
        for (const item of pending) {
          curSub.emit({ sessionId: params.sessionId, watchToken, ...item });
        }
      };

      return { response, flushBuffered };
    });
  }

  private buildSnapshotResponse(args: {
    params: {
      clientId: string;
      deviceId: string;
      sessionId: string;
      config: SessionConfigState | null;
      running: boolean;
      hasMoreHistory: boolean;
      historyCursor?: string;
    };
    state: ReturnType<TranscriptStore["getState"]>;
    version: TranscriptVersion;
    maxBytes: number;
    watchToken: string;
    resolvedCursor: string;
  }): TranscriptSyncResponse {
    const ordered = this.store.snapshotOrderedItems(args.params.sessionId);
    const projected = ordered.map((entry) =>
      projectToWireMessage(args.state, entry.item, entry.revision, args.maxBytes)
    );
    // Prefer the most recent tail messages within the page budget so first paint is always the latest turns
    const reversed = [...projected].reverse();
    const { page: revPage, remaining } = encodeBoundedProjection(reversed, args.maxBytes);
    const page = revPage.reverse();
    return {
      mode: "snapshot",
      from: null,
      to: args.version,
      messages: page,
      cursor: args.resolvedCursor,
      hasMoreChanges: false,
      hasMoreHistory: args.params.hasMoreHistory || remaining.length > 0,
      ...(args.params.historyCursor ? { historyCursor: args.params.historyCursor } : {}),
      config: args.params.config,
      running: args.params.running,
      watchToken: args.watchToken
    };
  }

  unsubscribe(clientId: string, sessionId: string, watchToken?: string): boolean {
    const subs = this.subscribers.get(sessionId);
    if (!subs) return false;
    const cur = subs.get(clientId);
    if (!cur) return false;
    if (watchToken && cur.watchToken !== watchToken) return false;
    subs.delete(clientId);
    return true;
  }

  revokeClient(clientId: string): void {
    this.journal.revokeClient(clientId);
    for (const subs of this.subscribers.values()) {
      subs.delete(clientId);
    }
  }
}
