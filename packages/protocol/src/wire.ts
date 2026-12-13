import { z } from "zod";
import type { EncryptedEnvelope } from "./crypto.js";

export const JwkSchema = z.object({
  kty: z.string().max(8),
  crv: z.string().max(16).optional(),
  x: z.string().max(64).optional(),
  y: z.string().max(64).optional(),
  ext: z.boolean().optional()
});

export const EncryptedEnvelopeSchema = z.object({
  v: z.union([z.literal(1), z.literal(2)]),
  iv: z.string().min(1).max(64),
  ct: z.string().min(1),
  k: z.enum(["hs", "d"]).optional(),
  s: z.string().max(64).optional(),
  n: z.number().int().positive().optional()
});

export const PlatformSchema = z.enum(["darwin", "win32", "linux", "unknown"]);
export type PlatformKind = z.infer<typeof PlatformSchema>;

/**
 * CONTROL plane messages processed by the Dumb Relay.
 * They carry ONLY routing/presence/pairing metadata, never user prompts or files.
 */
export const DaemonHelloSchema = z.object({
  kind: z.literal("control"),
  type: z.literal("daemon.hello"),
  deviceId: z.string().min(1).max(128),
  deviceName: z.string().min(1).max(128),
  platform: PlatformSchema,
  publicJwk: JwkSchema,
  version: z.string().max(32).optional(),
  /** Answer to the relay's `hello.challenge`; proves possession of the identity key. */
  proof: z.string().max(128).optional()
});

export const ClientHelloSchema = z.object({
  kind: z.literal("control"),
  type: z.literal("client.hello"),
  clientId: z.string().min(1).max(128),
  clientName: z.string().min(1).max(128),
  publicJwk: JwkSchema,
  subscribedDeviceIds: z.array(z.string().max(128)).max(64).default([]),
  proof: z.string().max(128).optional()
});

export const PairRegisterSchema = z.object({
  kind: z.literal("control"),
  type: z.literal("pair.register"),
  code: z.string().min(4).max(16),
  deviceId: z.string().min(1).max(128),
  deviceName: z.string().min(1).max(128),
  platform: PlatformSchema,
  publicJwk: JwkSchema
});

export const PairConfirmedSchema = z.object({
  kind: z.literal("control"),
  type: z.literal("pair.confirmed"),
  code: z.string().min(4).max(16),
  deviceId: z.string().min(1).max(128)
});

export const PairClaimSchema = z.object({
  kind: z.literal("control"),
  type: z.literal("pair.claim"),
  code: z.string().min(4).max(16),
  clientId: z.string().min(1).max(128),
  clientName: z.string().min(1).max(128),
  publicJwk: JwkSchema,
  /** HMAC binding the phone's key to the pairing code (and QR secret); verified by the daemon. */
  proof: z.string().max(128).optional(),
  mode: z.enum(["qr", "code"]).optional()
});

export const PresenceUpdateSchema = z.object({
  kind: z.literal("control"),
  type: z.literal("presence.update"),
  deviceId: z.string(),
  deviceName: z.string().optional(),
  platform: PlatformSchema.optional(),
  online: z.boolean(),
  ts: z.number()
});

export const PingPongSchema = z.object({
  kind: z.literal("control"),
  type: z.enum(["ping", "pong"]),
  ts: z.number()
});

export const ControlAckSchema = z.object({
  kind: z.literal("control"),
  type: z.literal("ack"),
  refType: z.string(),
  ok: z.boolean(),
  message: z.string().optional(),
  data: z.record(z.unknown()).optional()
});

export const ControlErrorSchema = z.object({
  kind: z.literal("control"),
  type: z.literal("error"),
  code: z.string(),
  message: z.string()
});

/**
 * ROUTED plane: opaque E2EE envelope forwarded between Daemon and PWA Client.
 */
export const RoutedPacketSchema = z.object({
  kind: z.literal("routed"),
  fromRole: z.enum(["daemon", "client"]),
  fromId: z.string().min(1).max(128),
  toRole: z.enum(["daemon", "client"]),
  toId: z.string().min(1).max(128),
  envelope: EncryptedEnvelopeSchema
});

export const WireMessageSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("control"),
    type: z.string()
  }).passthrough(),
  RoutedPacketSchema
]);

export type DaemonHelloMessage = z.infer<typeof DaemonHelloSchema>;
export type ClientHelloMessage = z.infer<typeof ClientHelloSchema>;
export type PairRegisterMessage = z.infer<typeof PairRegisterSchema>;
export type PairClaimMessage = z.infer<typeof PairClaimSchema>;
export type PresenceUpdateMessage = z.infer<typeof PresenceUpdateSchema>;
export type RoutedPacket = {
  kind: "routed";
  fromRole: "daemon" | "client";
  fromId: string;
  toRole: "daemon" | "client";
  toId: string;
  envelope: EncryptedEnvelope;
};

export function buildRoutedAad(deviceId: string, clientId: string): string {
  return `agy-link:${deviceId}:${clientId}`;
}
