/**
 * Per-connection secure session between a paired phone (client) and a desktop daemon.
 *
 * The long-term identity keys are only used to authenticate a short handshake:
 *
 *   phone  -> daemon   hello { sid, eph, caps? }   sealed with the static pairing key
 *   daemon -> phone    ack   { sid, eph, caps? }   sealed with the static pairing key
 *
 * `caps` lists optional features the sender can handle (see `localCapabilities`). A side only
 * uses a feature towards a peer that announced it, so builds with and without it interoperate.
 *
 * Both sides then derive one AES-256-GCM key per direction from ECDH(eph, eph), so
 *  - a later leak of an identity key does not expose recorded traffic (forward secrecy),
 *  - a frame cannot be reflected back to its sender (direction is part of key and AAD),
 *  - every data frame carries a counter that is bound into the AAD; the receiver keeps a
 *    sliding window and drops anything it has already seen (replay protection), and frames of
 *    an old session cannot be replayed into a new one because the key is different.
 *
 * The relay only ever sees `{ v, k, s, n, iv, ct }`.
 */
import {
  canCompressEnvelopes,
  canDecompressEnvelopes,
  decryptEnvelope,
  ecdhSharedBits,
  encryptEnvelope,
  type EncryptedEnvelope
} from "./crypto.js";

export type RouteDir = "c2d" | "d2c";

/** "gzip": this side can read data frames whose plaintext was gzip-compressed. */
export const CAP_GZIP = "gzip";

/**
 * The optional features this runtime supports, to announce in a handshake frame. Peers ignore
 * names they do not know, and builds that predate capabilities simply send none.
 */
export function localCapabilities(): string[] {
  return canDecompressEnvelopes() ? [CAP_GZIP] : [];
}

export interface HandshakeHello {
  t: "hello";
  sid: string;
  eph: JsonWebKey;
  caps?: string[];
}
export interface HandshakeAck {
  t: "ack";
  sid: string;
  eph: JsonWebKey;
  caps?: string[];
}
/** Sent by the daemon when it gets a data frame for a session it does not know (e.g. after a restart). */
export interface HandshakeReset {
  t: "reset";
  sid: string;
}
/**
 * Sent by the daemon to a phone whose pairing was removed on the computer. Like every handshake
 * frame it is sealed with the static pairing key, so only that computer can produce it, and it
 * names the session id the phone has just used, so an old copy cannot be replayed later.
 */
export interface HandshakeRevoked {
  t: "revoked";
  sid: string;
}
export type HandshakeFrame =
  | HandshakeHello
  | HandshakeAck
  | HandshakeReset
  | HandshakeRevoked;

const REPLAY_WINDOW = 2048;
const SID_RE = /^[A-Za-z0-9_-]{16,64}$/;

function handshakeAad(deviceId: string, clientId: string, dir: RouteDir): string {
  return `agy-link:v2:hs:${deviceId}:${clientId}:${dir}`;
}

function dataAad(
  deviceId: string,
  clientId: string,
  dir: RouteDir,
  sid: string,
  n: number
): string {
  return `agy-link:v2:d:${deviceId}:${clientId}:${dir}:${sid}:${n}`;
}

export function isValidSessionId(sid: unknown): sid is string {
  return typeof sid === "string" && SID_RE.test(sid);
}

export async function sealHandshake(
  staticKey: CryptoKey,
  frame: HandshakeFrame,
  deviceId: string,
  clientId: string,
  dir: RouteDir
): Promise<EncryptedEnvelope> {
  const env = await encryptEnvelope(staticKey, frame, handshakeAad(deviceId, clientId, dir), 2);
  return { ...env, k: "hs" };
}

export async function openHandshake(
  staticKey: CryptoKey,
  envelope: EncryptedEnvelope,
  deviceId: string,
  clientId: string,
  dir: RouteDir
): Promise<HandshakeFrame> {
  if (envelope.v !== 2 || envelope.k !== "hs") {
    throw new Error("Not a handshake frame");
  }
  const frame = await decryptEnvelope<HandshakeFrame>(
    staticKey,
    envelope,
    handshakeAad(deviceId, clientId, dir)
  );
  if (
    !frame ||
    (frame.t !== "hello" &&
      frame.t !== "ack" &&
      frame.t !== "reset" &&
      frame.t !== "revoked") ||
    !isValidSessionId(frame.sid)
  ) {
    throw new Error("Malformed handshake frame");
  }
  if (frame.t === "hello" || frame.t === "ack") {
    // Keep only well-formed capability names; anything else counts as "none announced".
    const raw: unknown = frame.caps;
    frame.caps = Array.isArray(raw)
      ? raw.filter((c): c is string => typeof c === "string" && c.length <= 32).slice(0, 16)
      : undefined;
  }
  return frame;
}

async function deriveDirectionKey(
  shared: ArrayBuffer,
  sid: string,
  deviceId: string,
  clientId: string,
  dir: RouteDir
): Promise<CryptoKey> {
  const subtle = globalThis.crypto.subtle;
  const enc = new TextEncoder();
  const hkdfKey = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: enc.encode(`agy-link-sess-v2|${sid}`),
      info: enc.encode(`${deviceId}|${clientId}|${dir}`)
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export class SecureSession {
  private sendCtr = 0;
  private recvMax = 0;
  private seen = new Set<number>();
  /** Wall-clock time of the last frame that authenticated correctly. */
  lastInboundAt = Date.now();

  private constructor(
    readonly sid: string,
    readonly deviceId: string,
    readonly clientId: string,
    private readonly sendDir: RouteDir,
    private readonly recvDir: RouteDir,
    private readonly sendKey: CryptoKey,
    private readonly recvKey: CryptoKey,
    /** Whether frames this side sends are gzip-compressed when that makes them smaller. */
    readonly compressesOutbound: boolean
  ) {}

  static async establish(opts: {
    role: "client" | "daemon";
    sid: string;
    deviceId: string;
    clientId: string;
    myEphemeralPrivate: CryptoKey;
    peerEphemeralPublic: JsonWebKey;
    /** The `caps` the peer announced in its handshake frame, if any. */
    peerCaps?: readonly string[];
  }): Promise<SecureSession> {
    if (!isValidSessionId(opts.sid)) throw new Error("Invalid session id");
    const shared = await ecdhSharedBits(opts.myEphemeralPrivate, opts.peerEphemeralPublic);
    const [c2d, d2c] = await Promise.all([
      deriveDirectionKey(shared, opts.sid, opts.deviceId, opts.clientId, "c2d"),
      deriveDirectionKey(shared, opts.sid, opts.deviceId, opts.clientId, "d2c")
    ]);
    // Compress only for a peer that said it can read it, and only if we are able to.
    const compress =
      Boolean(opts.peerCaps?.includes(CAP_GZIP)) && canCompressEnvelopes();
    return opts.role === "client"
      ? new SecureSession(opts.sid, opts.deviceId, opts.clientId, "c2d", "d2c", c2d, d2c, compress)
      : new SecureSession(opts.sid, opts.deviceId, opts.clientId, "d2c", "c2d", d2c, c2d, compress);
  }

  async seal(payload: unknown): Promise<EncryptedEnvelope> {
    const n = ++this.sendCtr;
    const env = await encryptEnvelope(
      this.sendKey,
      payload,
      dataAad(this.deviceId, this.clientId, this.sendDir, this.sid, n),
      2,
      { compress: this.compressesOutbound }
    );
    return { ...env, k: "d", s: this.sid, n };
  }

  async open<T = unknown>(envelope: EncryptedEnvelope): Promise<T> {
    const n = envelope.n;
    if (
      envelope.v !== 2 ||
      envelope.k !== "d" ||
      envelope.s !== this.sid ||
      typeof n !== "number" ||
      !Number.isSafeInteger(n) ||
      n < 1
    ) {
      throw new Error("Not a data frame of this session");
    }
    if (n <= this.recvMax - REPLAY_WINDOW || this.seen.has(n)) {
      throw new Error("Replayed or stale frame");
    }
    // Authenticate before touching the window, so forged counters cannot poison it.
    const payload = await decryptEnvelope<T>(
      this.recvKey,
      envelope,
      dataAad(this.deviceId, this.clientId, this.recvDir, this.sid, n)
    );
    if (this.seen.has(n)) {
      throw new Error("Replayed or stale frame");
    }
    this.seen.add(n);
    if (n > this.recvMax) this.recvMax = n;
    if (this.seen.size > REPLAY_WINDOW * 2) {
      const floor = this.recvMax - REPLAY_WINDOW;
      for (const v of this.seen) {
        if (v <= floor) this.seen.delete(v);
      }
    }
    this.lastInboundAt = Date.now();
    return payload;
  }
}
