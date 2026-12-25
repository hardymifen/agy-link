import crypto from "node:crypto";
import type {
  TranscriptItem,
  TranscriptOperation,
  TranscriptVersion,
  WireMediaRef,
  WireMessage
} from "@agy-link/protocol";
import { TRANSCRIPT_PROJECTION_VERSION } from "@agy-link/protocol";

export interface RegisteredMediaAsset {
  id: string;
  sessionId: string;
  mimeType: string;
  name?: string;
  dataBase64: string;
  approxBytes: number;
}

export interface RegisteredDetailsEntry {
  ref: string;
  sessionId: string;
  messageId: string;
  messageRevision: number;
  content?: string;
  thinking?: string;
  toolCalls?: TranscriptItem["toolCalls"];
}

export interface SessionTranscriptState {
  sessionId: string;
  epoch: string;
  revision: number;
  messages: Map<string, { item: TranscriptItem; revision: number; fingerprint: string }>;
  order: string[];
  media: Map<string, RegisteredMediaAsset>;
  details: Map<string, RegisteredDetailsEntry>;
}

const DEFAULT_MAX_MEDIA_PER_SESSION = 64;
const DEFAULT_MAX_DETAILS_PER_SESSION = 128;

function stableFingerprint(item: TranscriptItem): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(item))
    .digest("hex")
    .slice(0, 24);
}

function stableMediaId(sessionId: string, mimeType: string, dataBase64: string): string {
  return (
    "m_" +
    crypto
      .createHash("sha256")
      .update(`${sessionId}|${mimeType}|${dataBase64.slice(0, 256)}|${dataBase64.length}`)
      .digest("hex")
      .slice(0, 20)
  );
}

export function buildMediaRefList(
  state: SessionTranscriptState,
  item: TranscriptItem
): WireMediaRef[] {
  if (!item.images || item.images.length === 0) return [];
  const refs: WireMediaRef[] = [];
  for (const img of item.images) {
    if (!img?.dataBase64 || !img?.mimeType) continue;
    const id = stableMediaId(state.sessionId, img.mimeType, img.dataBase64);
    const approxBytes = Math.ceil((img.dataBase64.length * 3) / 4);
    if (!state.media.has(id)) {
      if (state.media.size >= DEFAULT_MAX_MEDIA_PER_SESSION) {
        const oldest = state.media.keys().next().value;
        if (oldest !== undefined) state.media.delete(oldest);
      }
      state.media.set(id, {
        id,
        sessionId: state.sessionId,
        mimeType: img.mimeType,
        name: img.name,
        dataBase64: img.dataBase64,
        approxBytes
      });
    }
    refs.push({
      id,
      mimeType: img.mimeType,
      ...(img.name ? { name: img.name } : {}),
      approxBytes
    });
  }
  return refs;
}

export function registerMessageDetails(
  state: SessionTranscriptState,
  messageId: string,
  messageRevision: number,
  payload: Omit<RegisteredDetailsEntry, "ref" | "sessionId" | "messageId" | "messageRevision">
): string {
  const ref = `d_${messageRevision}_${crypto
    .createHash("sha256")
    .update(`${state.sessionId}|${messageId}|${messageRevision}`)
    .digest("hex")
    .slice(0, 12)}`;
  if (state.details.size >= DEFAULT_MAX_DETAILS_PER_SESSION) {
    const oldest = state.details.keys().next().value;
    if (oldest !== undefined) state.details.delete(oldest);
  }
  state.details.set(ref, {
    ref,
    sessionId: state.sessionId,
    messageId,
    messageRevision,
    ...payload
  });
  return ref;
}

export class TranscriptStore {
  private sessions = new Map<string, SessionTranscriptState>();

  private getOrCreate(sessionId: string): SessionTranscriptState {
    let st = this.sessions.get(sessionId);
    if (!st) {
      st = {
        sessionId,
        epoch: `ep_${crypto.randomBytes(8).toString("hex")}`,
        revision: 0,
        messages: new Map(),
        order: [],
        media: new Map(),
        details: new Map()
      };
      this.sessions.set(sessionId, st);
    }
    return st;
  }

  getVersion(sessionId: string): TranscriptVersion {
    const st = this.getOrCreate(sessionId);
    return {
      epoch: st.epoch,
      sessionId,
      revision: st.revision,
      projectionVersion: TRANSCRIPT_PROJECTION_VERSION
    };
  }

  getState(sessionId: string): SessionTranscriptState {
    return this.getOrCreate(sessionId);
  }

  getMedia(sessionId: string, mediaId: string): RegisteredMediaAsset | null {
    const st = this.sessions.get(sessionId);
    if (!st) return null;
    const asset = st.media.get(mediaId);
    if (!asset || asset.sessionId !== sessionId) return null;
    return asset;
  }

  getDetails(sessionId: string, detailsRef: string): RegisteredDetailsEntry | null {
    const st = this.sessions.get(sessionId);
    if (!st) return null;
    const entry = st.details.get(detailsRef);
    if (!entry || entry.sessionId !== sessionId) return null;
    return entry;
  }

  /**
   * Reconciles the normalized window of messages into the single canonical store.
   * Only advances the session revision when a message is genuinely new or changed.
   */
  applyNormalizedWindow(
    sessionId: string,
    items: TranscriptItem[],
    opts: { reset?: boolean } = {}
  ): { version: TranscriptVersion; ops: TranscriptOperation[]; invalidated: boolean } {
    const st = this.getOrCreate(sessionId);
    if (opts.reset) {
      st.epoch = `ep_${crypto.randomBytes(8).toString("hex")}`;
      st.revision = 0;
      st.messages.clear();
      st.order = [];
      st.media.clear();
      st.details.clear();
    }

    const ops: TranscriptOperation[] = [];
    for (const item of items) {
      if (!item?.id) continue;
      const fp = stableFingerprint(item);
      const existing = st.messages.get(item.id);
      if (existing && existing.fingerprint === fp) continue;
      st.revision += 1;
      st.messages.set(item.id, { item, revision: st.revision, fingerprint: fp });
      if (!existing) {
        st.order.push(item.id);
      }
      const wire: WireMessage = {
        id: item.id,
        revision: st.revision,
        role: item.role,
        content: item.content,
        contentComplete: true,
        media: buildMediaRefList(st, item),
        ...(item.thinking !== undefined ? { thinking: item.thinking } : {}),
        ...(item.toolCalls !== undefined ? { toolCalls: item.toolCalls } : {}),
        ...(item.steps !== undefined ? { steps: item.steps } : {}),
        ...(item.fileChanges !== undefined ? { fileChanges: item.fileChanges } : {}),
        ...(item.promptPreview !== undefined ? { promptPreview: item.promptPreview } : {}),
        ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
        ...(item.model !== undefined ? { model: item.model } : {}),
        ...(item.usage !== undefined ? { usage: item.usage } : {})
      };
      ops.push({ revision: st.revision, kind: "upsert", message: wire });
    }

    if (opts.reset) {
      return {
        version: this.getVersion(sessionId),
        ops: [{ revision: st.revision, kind: "invalidate" }],
        invalidated: true
      };
    }

    return {
      version: this.getVersion(sessionId),
      ops,
      invalidated: false
    };
  }

  snapshotOrderedItems(sessionId: string): Array<{ item: TranscriptItem; revision: number }> {
    const st = this.getOrCreate(sessionId);
    const out: Array<{ item: TranscriptItem; revision: number }> = [];
    for (const id of st.order) {
      const rec = st.messages.get(id);
      if (rec) out.push({ item: rec.item, revision: rec.revision });
    }
    return out;
  }

  deleteMessage(sessionId: string, messageId: string): TranscriptOperation | null {
    const st = this.sessions.get(sessionId);
    if (!st || !st.messages.has(messageId)) return null;
    st.messages.delete(messageId);
    st.order = st.order.filter((id) => id !== messageId);
    st.revision += 1;
    return { revision: st.revision, kind: "delete", messageId };
  }
}
