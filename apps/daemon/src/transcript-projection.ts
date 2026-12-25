import type {
  TranscriptItem,
  TranscriptOperation,
  WireMessage
} from "@agy-link/protocol";
import { DEFAULT_SYNC_PAGE_MAX_BYTES, utf8JsonByteLength } from "@agy-link/protocol";
import {
  buildMediaRefList,
  registerMessageDetails,
  type SessionTranscriptState
} from "./transcript-store.js";

const COMPACT_CONTENT_CHARS = 8_000;
const COMPACT_THINKING_CHARS = 400;
const COMPACT_TOOL_STR_CHARS = 240;
const ENVELOPE_RESERVE_BYTES = 1_536;

function compactToolVal(val: unknown, maxChars: number): unknown {
  if (typeof val === "string") {
    return val.length > maxChars ? `${val.slice(0, maxChars)}…` : val;
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > maxChars) {
        out[k] = `${v.slice(0, maxChars)}…`;
      } else {
        out[k] = v;
      }
    }
    return out;
  }
  return val;
}

export function projectToWireMessage(
  state: SessionTranscriptState,
  item: TranscriptItem,
  revision: number,
  maxBytesHint = DEFAULT_SYNC_PAGE_MAX_BYTES
): WireMessage {
  const media = buildMediaRefList(state, item);
  const fullMsg: WireMessage = {
    id: item.id,
    revision,
    role: item.role,
    content: item.content,
    contentComplete: true,
    media,
    ...(item.thinking !== undefined ? { thinking: item.thinking } : {}),
    ...(item.toolCalls !== undefined ? { toolCalls: item.toolCalls } : {}),
    ...(item.steps !== undefined ? { steps: item.steps } : {}),
    ...(item.fileChanges !== undefined ? { fileChanges: item.fileChanges } : {}),
    ...(item.promptPreview !== undefined ? { promptPreview: item.promptPreview } : {}),
    ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
    ...(item.model !== undefined ? { model: item.model } : {}),
    ...(item.usage !== undefined ? { usage: item.usage } : {})
  };

  if (utf8JsonByteLength(fullMsg) <= Math.floor(maxBytesHint * 0.45)) {
    return fullMsg;
  }

  // Move oversized content / thinking / tool details behind an explicit detailsRef
  const detailsRef = registerMessageDetails(state, item.id, revision, {
    content: item.content,
    thinking: item.thinking,
    toolCalls: item.toolCalls
  });
  const contentTruncated = item.content.length > COMPACT_CONTENT_CHARS;
  const slimTools = item.toolCalls?.map((tc) => ({
    ...tc,
    input: compactToolVal(tc.input, COMPACT_TOOL_STR_CHARS),
    output: compactToolVal(tc.output, COMPACT_TOOL_STR_CHARS)
  }));

  const slimMsg: WireMessage = {
    id: item.id,
    revision,
    role: item.role,
    content: contentTruncated ? item.content.slice(0, COMPACT_CONTENT_CHARS) : item.content,
    contentComplete: !contentTruncated,
    ...(contentTruncated ? { contentRef: detailsRef } : {}),
    detailsRef,
    media,
    ...(item.thinking
      ? {
          thinking:
            item.thinking.length > COMPACT_THINKING_CHARS
              ? `${item.thinking.slice(0, COMPACT_THINKING_CHARS)}…`
              : item.thinking
        }
      : {}),
    ...(slimTools ? { toolCalls: slimTools } : {}),
    ...(item.promptPreview !== undefined ? { promptPreview: item.promptPreview } : {}),
    ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
    ...(item.model !== undefined ? { model: item.model } : {}),
    ...(item.usage !== undefined ? { usage: item.usage } : {})
  };

  if (utf8JsonByteLength(slimMsg) <= Math.max(4_096, maxBytesHint - ENVELOPE_RESERVE_BYTES)) {
    return slimMsg;
  }

  // Ultra-large single item fallback: shrink preview cleanly while guaranteeing recoverable contentRef
  return {
    id: item.id,
    revision,
    role: item.role,
    content: item.content.slice(0, 1_024),
    contentComplete: item.content.length <= 1_024,
    contentRef: detailsRef,
    detailsRef,
    media,
    ...(item.promptPreview !== undefined ? { promptPreview: item.promptPreview } : {}),
    ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
    ...(item.model !== undefined ? { model: item.model } : {}),
    ...(item.usage !== undefined ? { usage: item.usage } : {})
  };
}

export function encodeBoundedProjection(
  items: WireMessage[],
  maxBytes = DEFAULT_SYNC_PAGE_MAX_BYTES
): { page: WireMessage[]; remaining: WireMessage[]; jsonBytes: number } {
  const budget = Math.max(2_048, maxBytes - ENVELOPE_RESERVE_BYTES);
  const page: WireMessage[] = [];
  let usedBytes = 2; // "[]"
  let splitIdx = items.length;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const itemBytes = utf8JsonByteLength(item) + (page.length > 0 ? 1 : 0);
    if (page.length > 0 && usedBytes + itemBytes > budget) {
      splitIdx = i;
      break;
    }
    page.push(item);
    usedBytes += itemBytes;
  }

  return {
    page,
    remaining: items.slice(splitIdx),
    jsonBytes: usedBytes
  };
}

export function encodeBoundedOperations(
  ops: TranscriptOperation[],
  maxBytes = DEFAULT_SYNC_PAGE_MAX_BYTES
): { page: TranscriptOperation[]; remaining: TranscriptOperation[]; jsonBytes: number } {
  const budget = Math.max(2_048, maxBytes - ENVELOPE_RESERVE_BYTES);
  const page: TranscriptOperation[] = [];
  let usedBytes = 2;
  let splitIdx = ops.length;

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const opBytes = utf8JsonByteLength(op) + (page.length > 0 ? 1 : 0);
    if (page.length > 0 && usedBytes + opBytes > budget) {
      splitIdx = i;
      break;
    }
    page.push(op);
    usedBytes += opBytes;
  }

  return {
    page,
    remaining: ops.slice(splitIdx),
    jsonBytes: usedBytes
  };
}
