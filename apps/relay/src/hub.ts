import type { WebSocket } from "ws";
import {
  ClientHelloSchema,
  DaemonHelloSchema,
  PairClaimSchema,
  PairRegisterSchema,
  RoutedPacketSchema,
  computeHelloProof,
  constantTimeEqual,
  generateEphemeralKeyPair,
  publicKeyThumbprint,
  randomToken,
  type PlatformKind
} from "@agy-link/protocol";
import { PairingRegistry } from "./pairing.js";
import { RateLimiter } from "./rate-limit.js";

interface DaemonSession {
  ws: WebSocket;
  deviceId: string;
  deviceName: string;
  platform: PlatformKind;
  publicJwk: JsonWebKey;
}

interface ClientSession {
  ws: WebSocket;
  clientId: string;
  clientName: string;
  publicJwk: JsonWebKey;
  subscribedDeviceIds: Set<string>;
}

interface SocketState {
  ip: string;
  role?: "daemon" | "client";
  id?: string;
  /** Thumbprint of the identity key this socket proved possession of. */
  provenKey?: string;
  nonce: string;
  /** The challenge key that was current when this socket connected. */
  challenge: Promise<{ publicJwk: JsonWebKey; privateKey: CryptoKey }>;
  lastPong: number;
  connectedAt: number;
  /** Serialises message handling per socket so async checks cannot reorder frames. */
  queue: Promise<void>;
  queued: number;
  msgWindowStart: number;
  msgCount: number;
  lastOfflineNotice: Map<string, number>;
}

export interface HubLimits {
  /** Close sockets that have not said hello within this time. */
  helloTimeoutMs: number;
  /** Max frames one socket may send per 10 s (routed + control). */
  maxMessagesPer10s: number;
  /** Max `pair.claim` attempts per IP per minute. */
  pairClaimsPerMinute: number;
  /** Frames buffered for a slow receiver before it is dropped. */
  maxBufferedBytes: number;
}

export const DEFAULT_HUB_LIMITS: HubLimits = {
  helloTimeoutMs: 10_000,
  maxMessagesPer10s: 1500,
  pairClaimsPerMinute: 10,
  maxBufferedBytes: 48 * 1024 * 1024
};

const MAX_KEY_BINDINGS = 50_000;
const CHALLENGE_ROTATE_MS = 10 * 60_000;

export class RelayHub {
  private daemons = new Map<string, DaemonSession>();
  private clients = new Map<string, ClientSession>();
  private sockets = new Map<WebSocket, SocketState>();
  /** "role:id" -> thumbprint of the key that first proved ownership of that id. */
  private keyBindings = new Map<string, string>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private challenge: Promise<{ publicJwk: JsonWebKey; privateKey: CryptoKey }>;
  private challengeCreatedAt = Date.now();
  private readonly claimLimiter: RateLimiter;
  private readonly limits: HubLimits;

  constructor(
    private readonly pairing: PairingRegistry,
    limits: Partial<HubLimits> = {}
  ) {
    this.limits = { ...DEFAULT_HUB_LIMITS, ...limits };
    this.claimLimiter = new RateLimiter(this.limits.pairClaimsPerMinute, 60_000);
    this.challenge = this.newChallenge();
  }

  private newChallenge() {
    this.challengeCreatedAt = Date.now();
    return generateEphemeralKeyPair();
  }

  startHeartbeat(intervalMs = 30_000): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const [ws, st] of this.sockets.entries()) {
        if (!st.role && now - st.connectedAt > this.limits.helloTimeoutMs) {
          ws.close(4001, "Hello timeout");
          continue;
        }
        if (now - st.lastPong > intervalMs * 2.5) {
          ws.terminate();
          this.handleDisconnect(ws);
          continue;
        }
        if (ws.readyState === 1) {
          ws.ping();
        }
      }
    }, intervalMs);
    this.heartbeatTimer.unref();
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const ws of this.sockets.keys()) {
      ws.close(1001, "Relay shutting down");
    }
    this.sockets.clear();
    this.daemons.clear();
    this.clients.clear();
  }

  getOnlineDaemonCount(): number {
    return this.daemons.size;
  }

  getSocketCount(): number {
    return this.sockets.size;
  }

  countSocketsForIp(ip: string): number {
    let n = 0;
    for (const st of this.sockets.values()) {
      if (st.ip === ip) n++;
    }
    return n;
  }

  attachSocket(ws: WebSocket, ip = "unknown"): void {
    const now = Date.now();
    if (now - this.challengeCreatedAt > CHALLENGE_ROTATE_MS) {
      this.challenge = this.newChallenge();
    }
    const state: SocketState = {
      ip,
      nonce: randomToken(16),
      challenge: this.challenge,
      lastPong: now,
      connectedAt: now,
      queue: Promise.resolve(),
      queued: 0,
      msgWindowStart: now,
      msgCount: 0,
      lastOfflineNotice: new Map()
    };
    this.sockets.set(ws, state);

    const helloTimer = setTimeout(() => {
      const st = this.sockets.get(ws);
      if (st && !st.role) ws.close(4001, "Hello timeout");
    }, this.limits.helloTimeoutMs);
    helloTimer.unref();

    // Ask the peer to prove it owns the identity key it is about to announce.
    void state.challenge.then((ch) => {
      this.sendJson(ws, {
        kind: "control",
        type: "hello.challenge",
        nonce: state.nonce,
        publicJwk: ch.publicJwk
      });
    });

    ws.on("pong", () => {
      state.lastPong = Date.now();
    });

    ws.on("message", (raw) => {
      state.lastPong = Date.now();
      const nowMs = Date.now();
      if (nowMs - state.msgWindowStart > 10_000) {
        state.msgWindowStart = nowMs;
        state.msgCount = 0;
      }
      if (++state.msgCount > this.limits.maxMessagesPer10s || state.queued > 512) {
        ws.close(4008, "Rate limit exceeded");
        return;
      }
      const text = raw.toString("utf8");
      state.queued++;
      state.queue = state.queue
        .then(() => this.handleMessage(ws, state, text))
        .catch(() => undefined)
        .finally(() => {
          state.queued--;
        });
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      this.handleDisconnect(ws);
    });

    ws.on("error", () => {
      clearTimeout(helloTimer);
      this.handleDisconnect(ws);
    });
  }

  private sendJson(ws: WebSocket, obj: unknown): void {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(obj));
    }
  }

  private sendError(ws: WebSocket, code: string, message: string, extra?: object): void {
    this.sendJson(ws, { kind: "control", type: "error", code, message, ...extra });
  }

  private handleDisconnect(ws: WebSocket): void {
    const st = this.sockets.get(ws);
    if (!st) return;
    this.sockets.delete(ws);
    if (!st.role || !st.id) return;

    if (st.role === "daemon") {
      const existing = this.daemons.get(st.id);
      if (existing && existing.ws === ws) {
        this.daemons.delete(st.id);
        this.pairing.removeByDevice(st.id);
        this.broadcastPresence(st.id, false, existing.deviceName, existing.platform);
      }
    } else {
      const existing = this.clients.get(st.id);
      if (existing && existing.ws === ws) {
        this.clients.delete(st.id);
      }
    }
  }

  private broadcastPresence(
    deviceId: string,
    online: boolean,
    deviceName?: string,
    platform?: PlatformKind
  ): void {
    const msg = {
      kind: "control",
      type: "presence.update",
      deviceId,
      deviceName,
      platform,
      online,
      ts: Date.now()
    };
    for (const c of this.clients.values()) {
      if (c.subscribedDeviceIds.has(deviceId)) {
        this.sendJson(c.ws, msg);
      }
    }
  }

  /**
   * Returns the thumbprint of the key the socket proved, `null` when no proof was sent, or
   * `false` when a proof was sent but is wrong.
   */
  private async verifyProof(
    st: SocketState,
    role: "daemon" | "client",
    id: string,
    publicJwk: JsonWebKey,
    proof: string | undefined
  ): Promise<string | null | false> {
    if (!proof) return null;
    try {
      const ch = await st.challenge;
      const expected = await computeHelloProof(ch.privateKey, publicJwk, st.nonce, role, id);
      if (!constantTimeEqual(expected, proof)) return false;
      return await publicKeyThumbprint(publicJwk);
    } catch {
      return false;
    }
  }

  /**
   * An id belongs to the first key that proved possession of it. Later hellos for that id
   * must prove the same key, so nobody else can take over the slot or its presence feed.
   * Peers that send no proof (older builds) are accepted only while the id is unbound.
   */
  private authorizeIdentity(
    role: "daemon" | "client",
    id: string,
    proven: string | null | false
  ): boolean {
    if (proven === false) return false;
    const bindKey = `${role}:${id}`;
    const bound = this.keyBindings.get(bindKey);
    if (bound) return proven === bound;
    if (proven) {
      if (this.keyBindings.size >= MAX_KEY_BINDINGS) {
        const oldest = this.keyBindings.keys().next().value;
        if (oldest !== undefined) this.keyBindings.delete(oldest);
      }
      this.keyBindings.set(bindKey, proven);
    }
    return true;
  }

  private async handleMessage(ws: WebSocket, st: SocketState, text: string): Promise<void> {
    if (!this.sockets.has(ws)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.sendError(ws, "INVALID_JSON", "Malformed JSON message");
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.sendError(ws, "INVALID_MESSAGE", "Message must be an object");
      return;
    }

    const msg = parsed as Record<string, unknown>;

    if (msg.kind === "routed") {
      this.handleRouted(ws, st, msg, text);
      return;
    }

    if (msg.kind !== "control" || typeof msg.type !== "string") {
      this.sendError(ws, "UNKNOWN_KIND", "Unsupported message kind");
      return;
    }

    switch (msg.type) {
      case "ping": {
        this.sendJson(ws, { kind: "control", type: "pong", ts: Date.now() });
        break;
      }
      case "daemon.hello": {
        const res = DaemonHelloSchema.safeParse(msg);
        if (!res.success) {
          this.sendError(ws, "BAD_HELLO", "Invalid daemon.hello payload");
          return;
        }
        const d = res.data;
        if (st.role && (st.role !== "daemon" || st.id !== d.deviceId)) {
          this.sendError(ws, "BAD_HELLO", "Socket already identified as another peer");
          return;
        }
        const proven = await this.verifyProof(st, "daemon", d.deviceId, d.publicJwk, d.proof);
        if (!this.sockets.has(ws)) return;
        if (!this.authorizeIdentity("daemon", d.deviceId, proven)) {
          this.sendError(ws, "IDENTITY_MISMATCH", "This device id belongs to another key");
          ws.close(4003, "Identity mismatch");
          return;
        }
        const prev = this.daemons.get(d.deviceId);
        if (prev && prev.ws !== ws) {
          const prevState = this.sockets.get(prev.ws);
          if (prevState) {
            prevState.role = undefined;
            prevState.id = undefined;
            // Keep it out of the hello-timeout sweep; it is about to close anyway.
            this.sockets.delete(prev.ws);
          }
          prev.ws.close(1000, "Superseded by new connection");
        }
        this.daemons.set(d.deviceId, {
          ws,
          deviceId: d.deviceId,
          deviceName: d.deviceName,
          platform: d.platform,
          publicJwk: d.publicJwk
        });
        st.role = "daemon";
        st.id = d.deviceId;
        if (proven) st.provenKey = proven;
        this.sendJson(ws, { kind: "control", type: "ack", refType: "daemon.hello", ok: true });
        this.broadcastPresence(d.deviceId, true, d.deviceName, d.platform);
        break;
      }
      case "client.hello": {
        const res = ClientHelloSchema.safeParse(msg);
        if (!res.success) {
          this.sendError(ws, "BAD_HELLO", "Invalid client.hello payload");
          return;
        }
        const c = res.data;
        if (st.role && (st.role !== "client" || st.id !== c.clientId)) {
          this.sendError(ws, "BAD_HELLO", "Socket already identified as another peer");
          return;
        }
        const proven = await this.verifyProof(st, "client", c.clientId, c.publicJwk, c.proof);
        if (!this.sockets.has(ws)) return;
        if (!this.authorizeIdentity("client", c.clientId, proven)) {
          this.sendError(ws, "IDENTITY_MISMATCH", "This client id belongs to another key");
          ws.close(4003, "Identity mismatch");
          return;
        }
        const prev = this.clients.get(c.clientId);
        if (prev && prev.ws !== ws) {
          const prevState = this.sockets.get(prev.ws);
          if (prevState) {
            prevState.role = undefined;
            prevState.id = undefined;
            this.sockets.delete(prev.ws);
          }
          prev.ws.close(1000, "Superseded by new connection");
        }
        const subs = new Set(c.subscribedDeviceIds);
        this.clients.set(c.clientId, {
          ws,
          clientId: c.clientId,
          clientName: c.clientName,
          publicJwk: c.publicJwk,
          subscribedDeviceIds: subs
        });
        st.role = "client";
        st.id = c.clientId;
        if (proven) st.provenKey = proven;
        this.sendJson(ws, { kind: "control", type: "ack", refType: "client.hello", ok: true });
        for (const devId of subs) {
          const d = this.daemons.get(devId);
          this.sendJson(ws, {
            kind: "control",
            type: "presence.update",
            deviceId: devId,
            deviceName: d?.deviceName,
            platform: d?.platform,
            online: Boolean(d),
            ts: Date.now()
          });
        }
        break;
      }
      case "pair.register": {
        const res = PairRegisterSchema.safeParse(msg);
        if (!res.success) {
          this.sendError(ws, "BAD_PAIR_REGISTER", "Invalid pair.register payload");
          return;
        }
        const p = res.data;
        if (st.role !== "daemon" || st.id !== p.deviceId) {
          this.sendError(ws, "UNAUTHORIZED", "Must authenticate with daemon.hello first");
          return;
        }
        const entry = this.pairing.register(p);
        this.sendJson(ws, {
          kind: "control",
          type: "ack",
          refType: "pair.register",
          ok: true,
          data: { code: entry.code, expiresAt: entry.expiresAt }
        });
        break;
      }
      case "pair.claim": {
        const res = PairClaimSchema.safeParse(msg);
        if (!res.success) {
          this.sendError(ws, "BAD_PAIR_CLAIM", "Invalid pair.claim payload");
          return;
        }
        const claim = res.data;
        const fail = (message: string) =>
          this.sendJson(ws, {
            kind: "control",
            type: "ack",
            refType: "pair.claim",
            ok: false,
            message
          });
        if (st.role !== "client" || st.id !== claim.clientId) {
          fail("请先完成握手再配对");
          return;
        }
        if (!this.claimLimiter.take(st.ip)) {
          fail("尝试次数过多，请稍后再试");
          return;
        }
        const entry = this.pairing.peek(claim.code);
        if (!entry) {
          fail("配对码无效或已过期");
          return;
        }
        const daemon = this.daemons.get(entry.deviceId);
        if (!daemon) {
          // Leave the code alone: the desktop may just be reconnecting.
          fail("目标电脑当前不在线");
          return;
        }
        this.pairing.consume(claim.code);

        const client = this.clients.get(claim.clientId);
        if (client) {
          client.subscribedDeviceIds.add(entry.deviceId);
        }

        // The daemon decides whether to trust this key (it checks `proof`); the relay only forwards.
        this.sendJson(daemon.ws, {
          kind: "control",
          type: "pair.accepted",
          code: entry.code,
          clientId: claim.clientId,
          clientName: claim.clientName,
          publicJwk: claim.publicJwk,
          proof: claim.proof,
          mode: claim.mode
        });

        this.sendJson(ws, {
          kind: "control",
          type: "ack",
          refType: "pair.claim",
          ok: true,
          data: {
            deviceId: entry.deviceId,
            deviceName: entry.deviceName,
            platform: entry.platform,
            publicJwk: entry.publicJwk
          }
        });

        this.sendJson(ws, {
          kind: "control",
          type: "presence.update",
          deviceId: entry.deviceId,
          deviceName: daemon.deviceName,
          platform: daemon.platform,
          online: true,
          ts: Date.now()
        });
        break;
      }
      default:
        this.sendError(ws, "UNKNOWN_CONTROL", `Unknown control type: ${msg.type.slice(0, 40)}`);
    }
  }

  private handleRouted(
    ws: WebSocket,
    st: SocketState,
    raw: Record<string, unknown>,
    text: string
  ): void {
    if (!st.role || !st.id) {
      this.sendError(ws, "UNAUTHENTICATED", "Send hello before routed messages");
      return;
    }

    const res = RoutedPacketSchema.safeParse(raw);
    if (!res.success) {
      this.sendError(ws, "BAD_ROUTED", "Invalid routed envelope");
      return;
    }

    const pkt = res.data;
    if (pkt.fromRole !== st.role || pkt.fromId !== st.id) {
      this.sendError(ws, "SPOOFED_SENDER", "Sender identity mismatch");
      return;
    }
    if (pkt.toRole === pkt.fromRole) {
      this.sendError(ws, "BAD_ROUTED", "Peers of the same role cannot message each other");
      return;
    }

    // Dumb relay: forward the frame exactly as received, without inspecting or logging the ciphertext.
    const target =
      pkt.toRole === "daemon" ? this.daemons.get(pkt.toId)?.ws : this.clients.get(pkt.toId)?.ws;

    if (!target || target.readyState !== 1) {
      if (pkt.toRole === "daemon") {
        this.sendError(ws, "DEVICE_OFFLINE", `Target device ${pkt.toId} is offline`);
        return;
      }
      // Tell the daemon (at most once every few seconds per phone) so it can stop streaming
      // events to a phone that is not connected.
      const now = Date.now();
      const last = st.lastOfflineNotice.get(pkt.toId) ?? 0;
      if (now - last > 3000) {
        if (st.lastOfflineNotice.size > 256) st.lastOfflineNotice.clear();
        st.lastOfflineNotice.set(pkt.toId, now);
        this.sendJson(ws, { kind: "control", type: "peer.offline", clientId: pkt.toId, ts: now });
      }
      return;
    }

    if (target.bufferedAmount > this.limits.maxBufferedBytes) {
      // The receiver cannot keep up; drop it instead of buffering without bound.
      target.terminate();
      return;
    }
    target.send(text);
  }
}
