import type { WebSocket } from "ws";
import {
  ClientHelloSchema,
  DaemonHelloSchema,
  PairClaimSchema,
  PairRegisterSchema,
  RoutedPacketSchema,
  type PlatformKind
} from "@agy-link/protocol";
import { PairingRegistry } from "./pairing.js";

interface DaemonSession {
  ws: WebSocket;
  deviceId: string;
  deviceName: string;
  platform: PlatformKind;
  publicJwk: JsonWebKey;
  lastPong: number;
}

interface ClientSession {
  ws: WebSocket;
  clientId: string;
  clientName: string;
  publicJwk: JsonWebKey;
  subscribedDeviceIds: Set<string>;
  lastPong: number;
}

export class RelayHub {
  private daemons = new Map<string, DaemonSession>();
  private clients = new Map<string, ClientSession>();
  private wsMeta = new WeakMap<WebSocket, { role: "daemon" | "client"; id: string }>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(private readonly pairing: PairingRegistry) {}

  startHeartbeat(intervalMs = 30_000): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const [id, d] of this.daemons.entries()) {
        if (now - d.lastPong > intervalMs * 2.5) {
          d.ws.terminate();
          this.handleDisconnect(d.ws);
          continue;
        }
        if (d.ws.readyState === 1) {
          d.ws.ping();
        }
      }
      for (const [, c] of this.clients.entries()) {
        if (now - c.lastPong > intervalMs * 2.5) {
          c.ws.terminate();
          this.handleDisconnect(c.ws);
          continue;
        }
        if (c.ws.readyState === 1) {
          c.ws.ping();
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
    for (const d of this.daemons.values()) {
      d.ws.close(1001, "Relay shutting down");
    }
    for (const c of this.clients.values()) {
      c.ws.close(1001, "Relay shutting down");
    }
    this.daemons.clear();
    this.clients.clear();
  }

  getOnlineDaemonCount(): number {
    return this.daemons.size;
  }

  attachSocket(ws: WebSocket): void {
    ws.on("pong", () => {
      const meta = this.wsMeta.get(ws);
      if (!meta) return;
      if (meta.role === "daemon") {
        const d = this.daemons.get(meta.id);
        if (d) d.lastPong = Date.now();
      } else {
        const c = this.clients.get(meta.id);
        if (c) c.lastPong = Date.now();
      }
    });

    ws.on("message", (raw) => {
      this.handleMessage(ws, raw.toString("utf8"));
    });

    ws.on("close", () => {
      this.handleDisconnect(ws);
    });

    ws.on("error", () => {
      this.handleDisconnect(ws);
    });
  }

  private sendJson(ws: WebSocket, obj: unknown): void {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(obj));
    }
  }

  private sendError(ws: WebSocket, code: string, message: string): void {
    this.sendJson(ws, { kind: "control", type: "error", code, message });
  }

  private handleDisconnect(ws: WebSocket): void {
    const meta = this.wsMeta.get(ws);
    if (!meta) return;
    this.wsMeta.delete(ws);

    if (meta.role === "daemon") {
      const existing = this.daemons.get(meta.id);
      if (existing && existing.ws === ws) {
        this.daemons.delete(meta.id);
        this.pairing.removeByDevice(meta.id);
        this.broadcastPresence(meta.id, false, existing.deviceName, existing.platform);
      }
    } else {
      const existing = this.clients.get(meta.id);
      if (existing && existing.ws === ws) {
        this.clients.delete(meta.id);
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

  private handleMessage(ws: WebSocket, text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.sendError(ws, "INVALID_JSON", "Malformed JSON message");
      return;
    }

    if (!parsed || typeof parsed !== "object") {
      this.sendError(ws, "INVALID_MESSAGE", "Message must be an object");
      return;
    }

    const msg = parsed as Record<string, unknown>;

    if (msg.kind === "routed") {
      this.handleRouted(ws, msg);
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
        const prev = this.daemons.get(d.deviceId);
        if (prev && prev.ws !== ws) {
          this.wsMeta.delete(prev.ws);
          prev.ws.close(1000, "Superseded by new connection");
        }
        this.daemons.set(d.deviceId, {
          ws,
          deviceId: d.deviceId,
          deviceName: d.deviceName,
          platform: d.platform,
          publicJwk: d.publicJwk,
          lastPong: Date.now()
        });
        this.wsMeta.set(ws, { role: "daemon", id: d.deviceId });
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
        const prev = this.clients.get(c.clientId);
        if (prev && prev.ws !== ws) {
          this.wsMeta.delete(prev.ws);
          prev.ws.close(1000, "Superseded by new connection");
        }
        const subs = new Set(c.subscribedDeviceIds);
        this.clients.set(c.clientId, {
          ws,
          clientId: c.clientId,
          clientName: c.clientName,
          publicJwk: c.publicJwk,
          subscribedDeviceIds: subs,
          lastPong: Date.now()
        });
        this.wsMeta.set(ws, { role: "client", id: c.clientId });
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
        const meta = this.wsMeta.get(ws);
        if (!meta || meta.role !== "daemon" || meta.id !== p.deviceId) {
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
        const entry = this.pairing.consume(claim.code);
        if (!entry) {
          this.sendJson(ws, {
            kind: "control",
            type: "ack",
            refType: "pair.claim",
            ok: false,
            message: "配对码无效或已过期"
          });
          return;
        }
        const daemon = this.daemons.get(entry.deviceId);
        if (!daemon) {
          this.sendJson(ws, {
            kind: "control",
            type: "ack",
            refType: "pair.claim",
            ok: false,
            message: "目标电脑当前不在线"
          });
          return;
        }

        // Subscribe this client to the newly paired device
        const client = this.clients.get(claim.clientId);
        if (client) {
          client.subscribedDeviceIds.add(entry.deviceId);
        }

        // Notify Daemon so it persists the client's public key
        this.sendJson(daemon.ws, {
          kind: "control",
          type: "pair.accepted",
          clientId: claim.clientId,
          clientName: claim.clientName,
          publicJwk: claim.publicJwk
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
        this.sendError(ws, "UNKNOWN_CONTROL", `Unknown control type: ${msg.type}`);
    }
  }

  private handleRouted(ws: WebSocket, raw: Record<string, unknown>): void {
    const meta = this.wsMeta.get(ws);
    if (!meta) {
      this.sendError(ws, "UNAUTHENTICATED", "Send hello before routed messages");
      return;
    }

    const res = RoutedPacketSchema.safeParse(raw);
    if (!res.success) {
      this.sendError(ws, "BAD_ROUTED", "Invalid routed envelope");
      return;
    }

    const pkt = res.data;
    if (pkt.fromRole !== meta.role || pkt.fromId !== meta.id) {
      this.sendError(ws, "SPOOFED_SENDER", "Sender identity mismatch");
      return;
    }

    // Dumb relay: forward ciphertext opaque envelope without inspecting or logging contents
    if (pkt.toRole === "daemon") {
      const target = this.daemons.get(pkt.toId);
      if (!target) {
        this.sendError(ws, "DEVICE_OFFLINE", `Target device ${pkt.toId} is offline`);
        return;
      }
      this.sendJson(target.ws, pkt);
    } else {
      const target = this.clients.get(pkt.toId);
      if (!target) {
        // Client might be temporarily disconnected; silently drop or notify
        return;
      }
      this.sendJson(target.ws, pkt);
    }
  }
}
