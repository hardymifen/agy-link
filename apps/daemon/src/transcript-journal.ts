import crypto from "node:crypto";
import type { TranscriptOperation, TranscriptVersion } from "@agy-link/protocol";
import { TRANSCRIPT_PROJECTION_VERSION, utf8JsonByteLength } from "@agy-link/protocol";

export interface JournalEntry {
  op: TranscriptOperation;
  bytes: number;
}

export interface CursorRecord {
  token: string;
  clientId: string;
  deviceId: string;
  sessionId: string;
  epoch: string;
  revision: number;
  projectionVersion: 1;
  expiresAt: number;
}

export const DEFAULT_MAX_JOURNAL_OPS_PER_SESSION = 256;
export const DEFAULT_MAX_JOURNAL_BYTES_PER_SESSION = 2 * 1024 * 1024;
export const DEFAULT_MAX_JOURNAL_BYTES_GLOBAL = 32 * 1024 * 1024;
export const DEFAULT_CURSOR_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CURSORS = 512;

interface SessionJournal {
  epoch: string;
  entries: JournalEntry[];
  bytes: number;
  minRevision: number;
}

export class TranscriptJournal {
  private journals = new Map<string, SessionJournal>();
  private cursors = new Map<string, CursorRecord>();
  private globalBytes = 0;

  constructor(
    private readonly limits = {
      maxOpsPerSession: DEFAULT_MAX_JOURNAL_OPS_PER_SESSION,
      maxBytesPerSession: DEFAULT_MAX_JOURNAL_BYTES_PER_SESSION,
      maxBytesGlobal: DEFAULT_MAX_JOURNAL_BYTES_GLOBAL,
      cursorTtlMs: DEFAULT_CURSOR_TTL_MS
    }
  ) {}

  resetSession(sessionId: string, epoch: string): void {
    const prev = this.journals.get(sessionId);
    if (prev) {
      this.globalBytes = Math.max(0, this.globalBytes - prev.bytes);
    }
    this.journals.set(sessionId, { epoch, entries: [], bytes: 0, minRevision: 0 });
    for (const [tok, rec] of this.cursors.entries()) {
      if (rec.sessionId === sessionId) {
        this.cursors.delete(tok);
      }
    }
  }

  append(sessionId: string, epoch: string, ops: TranscriptOperation[]): void {
    if (ops.length === 0) return;
    let j = this.journals.get(sessionId);
    if (!j || j.epoch !== epoch) {
      this.resetSession(sessionId, epoch);
      j = this.journals.get(sessionId)!;
    }

    for (const op of ops) {
      if (op.kind === "invalidate") {
        this.resetSession(sessionId, epoch);
        j = this.journals.get(sessionId)!;
        continue;
      }
      const bytes = utf8JsonByteLength(op);
      j.entries.push({ op, bytes });
      j.bytes += bytes;
      this.globalBytes += bytes;
      while (
        j.entries.length > this.limits.maxOpsPerSession ||
        j.bytes > this.limits.maxBytesPerSession
      ) {
        const dropped = j.entries.shift();
        if (!dropped) break;
        j.bytes = Math.max(0, j.bytes - dropped.bytes);
        this.globalBytes = Math.max(0, this.globalBytes - dropped.bytes);
        j.minRevision = dropped.op.revision;
      }
    }

    if (this.globalBytes > this.limits.maxBytesGlobal) {
      for (const [sid, sj] of this.journals.entries()) {
        while (this.globalBytes > this.limits.maxBytesGlobal && sj.entries.length > 0) {
          const dropped = sj.entries.shift();
          if (!dropped) break;
          sj.bytes = Math.max(0, sj.bytes - dropped.bytes);
          this.globalBytes = Math.max(0, this.globalBytes - dropped.bytes);
          sj.minRevision = dropped.op.revision;
        }
        if (this.globalBytes <= this.limits.maxBytesGlobal) break;
        if (sid === sessionId && sj.entries.length === 0) break;
      }
    }
  }

  mintCursor(params: {
    clientId: string;
    deviceId: string;
    version: TranscriptVersion;
    now?: number;
  }): string {
    const now = params.now ?? Date.now();
    if (this.cursors.size >= MAX_CURSORS) {
      const oldest = this.cursors.keys().next().value;
      if (oldest !== undefined) this.cursors.delete(oldest);
    }
    const token = `cur_${crypto.randomBytes(18).toString("base64url")}`;
    this.cursors.set(token, {
      token,
      clientId: params.clientId,
      deviceId: params.deviceId,
      sessionId: params.version.sessionId,
      epoch: params.version.epoch,
      revision: params.version.revision,
      projectionVersion: TRANSCRIPT_PROJECTION_VERSION,
      expiresAt: now + this.limits.cursorTtlMs
    });
    return token;
  }

  revokeClient(clientId: string): void {
    for (const [tok, rec] of this.cursors.entries()) {
      if (rec.clientId === clientId) {
        this.cursors.delete(tok);
      }
    }
  }

  resolveCursor(params: {
    token?: string;
    clientId: string;
    deviceId: string;
    sessionId: string;
    epoch: string;
    currentRevision: number;
    now?: number;
  }): CursorRecord | null {
    if (!params.token || params.token.length > 256) return null;
    const rec = this.cursors.get(params.token);
    if (!rec) return null;
    const now = params.now ?? Date.now();
    if (
      rec.expiresAt <= now ||
      rec.clientId !== params.clientId ||
      rec.deviceId !== params.deviceId ||
      rec.sessionId !== params.sessionId ||
      rec.epoch !== params.epoch ||
      rec.projectionVersion !== TRANSCRIPT_PROJECTION_VERSION ||
      rec.revision > params.currentRevision
    ) {
      this.cursors.delete(params.token);
      return null;
    }
    const j = this.journals.get(params.sessionId);
    if (!j || j.epoch !== params.epoch) {
      return rec.revision === params.currentRevision ? rec : null;
    }
    if (rec.revision < j.minRevision) {
      return null;
    }
    return rec;
  }

  readDeltaSince(sessionId: string, epoch: string, afterRevision: number): TranscriptOperation[] | null {
    const j = this.journals.get(sessionId);
    if (!j || j.epoch !== epoch) {
      return afterRevision === 0 ? [] : null;
    }
    if (afterRevision < j.minRevision) return null;
    return j.entries.filter((e) => e.op.revision > afterRevision).map((e) => e.op);
  }
}
