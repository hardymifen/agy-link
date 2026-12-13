import type { WebSocket } from "ws";
import {
  ClientHelloSchema,
  DaemonHelloSchema,
  PairClaimSchema,
  PairConfirmedSchema,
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
  routedBytesInWindow: number;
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
  helloTimeoutMs: 20_000,
  maxMessagesPer10s: 1500,
  pairClaimsPerMinute: 10,
  maxBufferedBytes: 48 * 1024 * 1024
};

const MAX_KEY_BINDINGS = 50_000;
const CHALLENGE_ROTATE_MS = 10 * 60_000;
const MAX_CLAIMS_PER_CODE = 5;

export class RelayHub {
  private daemons = new Map<string, DaemonSession>();
  private clients = new Map<string, ClientSession>();
  private sockets = new Map<WebSocket, SocketState>();
  /** "role:id" -> thumbprint of the key that first proved ownership of that id. */
  private keyBindings = new Map<string, string>();
  /** Tracks claim forwards per live pairing code ("code::createdAt" -> count). */
  private codeClaimCounts = new Map<string, number>();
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
      routedBytesInWindow: 0,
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
        state.routedBytesInWindow = 0;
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

  private isIdentityActive(bindKey: string): boolean {
    if (bindKey.startsWith("daemon:")) {
      return this.daemons.has(bindKey.slice("daemon:".length));
    }
    if (bindKey.startsWith("client:")) {
      return this.clients.has(bindKey.slice("client:".length));
    }
    return false;
  }

  /**
   * An id belongs to the first key that proved possession of it. Later hellos for that id
   * must prove the same key, so nobody else can take over the slot or its presence feed.
   * Peers that send no proof (older builds) are accepted only while the id is unbound.
   * Active connected bindings are never evicted when the table reaches capacity.
   */
  private authorizeIdentity(
    role: "daemon" | "client",
    id: string,
    proven: string | null | false
  ): boolean {
    if (proven === false) return false;
    const bindKey = `${role}:${id}`;
    const bound = this.keyBindings.get(bindKey);
    if (bound) {
      if (proven !== bound) return false;
      // Refresh LRU ordering for active legitimate owner
      this.keyBindings.delete(bindKey);
      this.keyBindings.set(bindKey, bound);
      return true;
    }
    if (proven) {
      if (this.keyBindings.size >= MAX_KEY_BINDINGS) {
        let evicted = false;
        for (const candidate of this.keyBindings.keys()) {
          if (!this.isIdentityActive(candidate)) {
            this.keyBindings.delete(candidate);
            evicted = true;
            break;
          }
        }
        if (!evicted) return false;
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
          prev.ws.close(4009, "Superseded by new connection");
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
        const daemon = st.role === "daemon" && st.id === p.deviceId ? this.daemons.get(p.deviceId) : undefined;
        if (!daemon || daemon.ws !== ws) {
          this.sendError(ws, "UNAUTHORIZED", "Must authenticate with daemon.hello first");
          return;
        }
        const reg = this.pairing.register({
          code: p.code,
          deviceId: daemon.deviceId,
          deviceName: daemon.deviceName,
          platform: daemon.platform,
          publicJwk: daemon.publicJwk
        });
        if (!reg.ok) {
          this.sendJson(ws, {
            kind: "control",
            type: "ack",
            refType: "pair.register",
            ok: false,
            code: reg.reason === "collision" ? "CODE_COLLISION" : "PAIR_CAPACITY",
            message:
              reg.reason === "collision"
                ? "配对码与其他在线设备冲突，请重新生成"
                : "中继配对池已满，请稍后再试"
          });
          return;
        }
        this.sendJson(ws, {
          kind: "control",
          type: "ack",
          refType: "pair.register",
          ok: true,
          data: { code: reg.entry.code, expiresAt: reg.entry.expiresAt }
        });
        break;
      }
      case "pair.confirmed": {
        const res = PairConfirmedSchema.safeParse(msg);
        if (!res.success) {
          this.sendError(ws, "BAD_PAIR_CONFIRMED", "Invalid pair.confirmed payload");
          return;
        }
        const pc = res.data;
        if (st.role !== "daemon" || st.id !== pc.deviceId) {
          this.sendError(ws, "UNAUTHORIZED", "Must authenticate as owning daemon");
          return;
        }
        this.pairing.consume(pc.code, pc.deviceId);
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
        if (!claim.proof || !claim.proof.trim()) {
          fail("缺少配对核验凭证");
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
        const claimKey = `${entry.code}::${entry.createdAt}`;
        const seenClaims = this.codeClaimCounts.get(claimKey) ?? 0;
        if (seenClaims >= MAX_CLAIMS_PER_CODE) {
          this.pairing.consume(entry.code, entry.deviceId);
          this.codeClaimCounts.delete(claimKey);
          fail("该配对码尝试次数已达上限，请在电脑端重新生成");
          return;
        }
        if (this.codeClaimCounts.size > 2048) {
          this.codeClaimCounts.clear();
        }
        this.codeClaimCounts.set(claimKey, seenClaims + 1);

        const client = this.clients.get(claim.clientId);
        if (client) {
          client.subscribedDeviceIds.add(entry.deviceId);
        }

        // The daemon decides whether to trust this key (it checks `proof`) and sends `pair.confirmed`
        // once cryptographic verification succeeds, so unverified claims cannot burn a valid code.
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

    // Verify pair/subscription scope so unrelated sockets cannot flood or evict a victim peer.
    if (pkt.fromRole === "client") {
      const senderClient = this.clients.get(st.id);
      if (!senderClient || !senderClient.subscribedDeviceIds.has(pkt.toId)) {
        this.sendError(ws, "FORBIDDEN_ROUTE", "Client is not subscribed to target device", {
          deviceId: pkt.toId
        });
        return;
      }
    }

    const targetSession =
      pkt.toRole === "daemon" ? this.daemons.get(pkt.toId) : this.clients.get(pkt.toId);
    const target = targetSession?.ws;

    if (!target || target.readyState !== 1) {
      if (pkt.toRole === "daemon") {
        this.sendError(ws, "DEVICE_OFFLINE", `Target device ${pkt.toId} is offline`, {
          deviceId: pkt.toId
        });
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

    if (pkt.fromRole === "daemon") {
      const targetClient = this.clients.get(pkt.toId);
      if (!targetClient || !targetClient.subscribedDeviceIds.has(st.id)) {
        this.sendError(ws, "FORBIDDEN_ROUTE", "Target client is not subscribed to this device", {
          clientId: pkt.toId
        });
        return;
      }
    }

    const frameBytes = Buffer.byteLength(text, "utf8");
    st.routedBytesInWindow += frameBytes;
    if (st.routedBytesInWindow > this.limits.maxBufferedBytes * 2) {
      ws.close(4008, "Routed bandwidth limit exceeded");
      return;
    }

    if (target.bufferedAmount + frameBytes > this.limits.maxBufferedBytes) {
      // Refuse to enqueue further bytes onto a saturated receiver instead of terminating the victim.
      this.sendError(ws, "TARGET_BACKPRESSURE", "Target receiver buffer is full", {
        targetId: pkt.toId
      });
      return;
    }
    target.send(text);
  }
}
