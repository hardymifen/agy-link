import { z } from "zod";
import type { SessionConfigState, TranscriptItem } from "./rpc.js";

export const TRANSCRIPT_PROJECTION_VERSION = 1 as const;
export const DEFAULT_SYNC_PAGE_MAX_BYTES = 64 * 1024;
export const MAX_SYNC_PAGE_MAX_BYTES = 256 * 1024;

export const TranscriptVersionSchema = z.object({
  epoch: z.string().min(1).max(64),
  sessionId: z.string().min(1).max(128),
  revision: z.number().int().nonnegative(),
  projectionVersion: z.literal(TRANSCRIPT_PROJECTION_VERSION)
});
export type TranscriptVersion = z.infer<typeof TranscriptVersionSchema>;

export const WireMediaRefSchema = z.object({
  id: z.string().min(1).max(128),
  mimeType: z.string().min(1).max(128),
  name: z.string().max(256).optional(),
  approxBytes: z.number().int().nonnegative().optional()
});
export type WireMediaRef = z.infer<typeof WireMediaRefSchema>;

export interface WireMessage {
  id: string;
  revision: number;
  role: TranscriptItem["role"];
  content: string;
  contentComplete: boolean;
  contentRef?: string;
  media: WireMediaRef[];
  detailsRef?: string;
  thinking?: string;
  toolCalls?: TranscriptItem["toolCalls"];
  steps?: TranscriptItem["steps"];
  fileChanges?: TranscriptItem["fileChanges"];
  promptPreview?: string;
  createdAt?: string;
  model?: string;
  usage?: TranscriptItem["usage"];
}

export type TranscriptOperation =
  | { revision: number; kind: "upsert"; message: WireMessage }
  | { revision: number; kind: "delete"; messageId: string }
  | { revision: number; kind: "invalidate" };

export const TranscriptSyncRequestSchema = z.object({
  sessionId: z.string().min(1).max(128),
  cursor: z.string().max(256).optional(),
  maxBytes: z
    .number()
    .int()
    .min(4 * 1024)
    .max(MAX_SYNC_PAGE_MAX_BYTES)
    .optional(),
  maxTurns: z.number().int().min(1).max(50).optional()
});
export type TranscriptSyncRequest = z.infer<typeof TranscriptSyncRequestSchema>;

export interface TranscriptSyncResponse {
  mode: "snapshot" | "delta";
  from: TranscriptVersion | null;
  to: TranscriptVersion;
  messages?: WireMessage[];
  operations?: TranscriptOperation[];
  cursor: string;
  hasMoreChanges: boolean;
  hasMoreHistory: boolean;
  historyCursor?: string;
  config: SessionConfigState | null;
  running: boolean;
  watchToken: string;
}

export const TranscriptMediaRequestSchema = z.object({
  sessionId: z.string().min(1).max(128),
  mediaId: z.string().min(1).max(128)
});
export type TranscriptMediaRequest = z.infer<typeof TranscriptMediaRequestSchema>;

export const TranscriptDetailsRequestSchema = z.object({
  sessionId: z.string().min(1).max(128),
  detailsRef: z.string().min(1).max(128),
  offset: z.number().int().nonnegative().optional(),
  maxChars: z.number().int().min(256).max(64 * 1024).optional()
});
export type TranscriptDetailsRequest = z.infer<typeof TranscriptDetailsRequestSchema>;

export function checkSyncBatch(
  local: TranscriptVersion,
  from: TranscriptVersion,
  to: TranscriptVersion
): "apply" | "duplicate" | "resync" {
  const sameStream =
    local.epoch === to.epoch &&
    local.sessionId === to.sessionId &&
    local.projectionVersion === to.projectionVersion &&
    from.epoch === to.epoch &&
    from.sessionId === to.sessionId &&
    from.projectionVersion === to.projectionVersion;
  if (!sameStream || to.revision < from.revision) return "resync";
  if (to.revision <= local.revision) return "duplicate";
  if (from.revision !== local.revision) return "resync";
  return "apply";
}

export function utf8JsonByteLength(value: unknown): number {
  const json = JSON.stringify(value);
  return new TextEncoder().encode(json).byteLength;
}
