import {
  buildRoutedAad,
  decryptEnvelope,
  encryptEnvelope,
  type PlatformKind,
  type RpcEventPayload,
  type RpcResponsePayload
} from "@agy-link/protocol";
import {
  buildPairedDevice,
  getDeviceAesKey,
  type ClientProfile,
  type PairedDevice
} from "./crypto-store";

declare global {
  interface Window {
    __AGY_LINK_BASE__?: string;
  }
}

export function getBasePath(): string {
  if (typeof window.__AGY_LINK_BASE__ === "string") {
    return window.__AGY_LINK_BASE__.replace(/\/+$/, "");
  }
  return "";
}

export function getRelayWsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${getBasePath()}/ws`;
}

export function getApiUrl(subPath: string): string {
  return `${getBasePath()}${subPath}`;
}

export interface DevicePresence {
  online: boolean;
  deviceName?: string;
  platform?: PlatformKind;
  ts: number;
}

type EventListener = (deviceId: string, event: string, data: unknown) => void;
type StatusListener = (connected: boolean) => void;
type PresenceListener = (map: Record<string, DevicePresence>) => void;
type ReconnectListener = () => void;

const RECONNECT_DELAYS_MS = [250, 600, 1400, 2800];
const OFFLINE_GRACE_MS = 3000;
const DEVICE_OFFLINE_GRACE_MS = 2500;
const RPC_RECONNECT_WAIT_MS = 3500;

export class AgyLinkClient {
  private ws: WebSocket | null = null;
  private connected = false;
  private uiConnected = false;
  private hasConnectedOnce = false;
  private wasDisconnectedSinceLastOpen = false;
  private reconnectAttempt = 0;
  private destroyed = false;
  private reconnectTimer: number | null = null;
  private offlineGraceTimer: number | null = null;
  private pingTimer: number | null = null;
  private pingTimeoutTimer: number | null = null;
  private pongWaiters = new Set<(alive: boolean) => void>();
  private openWaiters = new Set<(opened: boolean) => void>();
  private deviceOfflineTimers = new Map<string, number>();
  private recvQueues = new Map<string, Promise<void>>();
  private lastInboundAt = 0;

  private pendingRpc = new Map<
    string,
    {
      deviceId: string;
      method: string;
      params: Record<string, unknown>;
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: number;
      retried: boolean;
      waitingForReconnect: boolean;
      retryDeadlineTimer: number | null;
    }
  >();
  private pendingPairClaim: {
    resolve: (d: PairedDevice) => void;
    reject: (e: Error) => void;
    timer: number;
  } | null = null;

  private devices: PairedDevice[] = [];
  private presence: Record<string, DevicePresence> = {};

  private eventListeners = new Set<EventListener>();
  private statusListeners = new Set<StatusListener>();
  private presenceListeners = new Set<PresenceListener>();
  private reconnectListeners = new Set<ReconnectListener>();

  constructor(private readonly profile: ClientProfile) {}

  setDevices(devices: PairedDevice[]): void {
    this.devices = devices;
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
      this.sendHello();
    }
  }

  getPresence(): Record<string, DevicePresence> {
    return this.presence;
  }

  isConnected(): boolean {
    return this.uiConnected;
  }

  onEvent(fn: EventListener): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onStatus(fn: StatusListener): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  onPresence(fn: PresenceListener): () => void {
    this.presenceListeners.add(fn);
    return () => this.presenceListeners.delete(fn);
  }

  onReconnect(fn: ReconnectListener): () => void {
    this.reconnectListeners.add(fn);
    return () => this.reconnectListeners.delete(fn);
  }

  connect(): void {
    if (this.destroyed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const ws = new WebSocket(getRelayWsUrl());
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || this.destroyed) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      this.connected = true;
      this.clearOfflineGraceTimer();
      const isRecovery = this.hasConnectedOnce && this.wasDisconnectedSinceLastOpen;
      this.hasConnectedOnce = true;
      this.wasDisconnectedSinceLastOpen = false;
      if (!this.uiConnected) {
        this.uiConnected = true;
        this.emitStatus(true);
      }
      this.sendHello();
      this.resolveOpenWaiters(true);
      void this.replayPendingRpcAfterOpen(ws);
      if (isRecovery) {
        for (const fn of this.reconnectListeners) fn();
      }
      if (this.pingTimer) window.clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => {
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        try {
          ws.send(JSON.stringify({ kind: "control", type: "ping", ts: Date.now() }));
          this.schedulePingTimeout(ws);
        } catch {
          this.forceReconnect();
        }
      }, 20_000);
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.lastInboundAt = Date.now();
      this.resolvePongWaiters(true);
      void this.handleMessage(String(ev.data));
    };

    ws.onclose = () => {
      this.handleSocketDown(ws, true);
    };

    ws.onerror = () => {
      // close handler triggers reconnect; ensure cleanup if socket never transitions to close cleanly
      if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        this.handleSocketDown(ws, true);
      }
    };
  }

  destroy(): void {
    this.destroyed = true;
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearOfflineGraceTimer();
    this.clearAllDeviceOfflineTimers();
    this.clearHeartbeatTimers();
    this.resolvePongWaiters(false);
    this.resolveOpenWaiters(false);
    this.rejectAllPendingRpc("客户端已关闭");
    const cur = this.ws;
    this.ws = null;
    this.connected = false;
    this.uiConnected = false;
    try {
      cur?.close();
    } catch {
      // ignore
    }
  }

  forceReconnect(): void {
    if (this.destroyed) return;
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const old = this.ws;
    if (old) {
      this.handleSocketDown(old, false);
      try {
        old.close();
      } catch {
        // ignore
      }
    } else {
      this.connected = false;
      this.wasDisconnectedSinceLastOpen = true;
      this.clearHeartbeatTimers();
      this.resolvePongWaiters(false);
      this.holdOrRejectPendingRpc("正在重连中继服务器...", true);
      this.scheduleOfflineGraceOrEmitNow();
    }
    this.connect();
  }

  async ensureAliveAndResume(probeTimeoutMs = 650): Promise<boolean> {
    if (this.destroyed) return false;
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      if (this.reconnectTimer) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.connect();
      return this.waitForOpen(Math.max(probeTimeoutMs, 1500));
    }
    if (ws.readyState === WebSocket.CONNECTING) {
      return this.waitForOpen(Math.max(probeTimeoutMs, 1500));
    }
    if (
      ws.readyState === WebSocket.OPEN &&
      this.lastInboundAt > 0 &&
      Date.now() - this.lastInboundAt < 3000
    ) {
      return true;
    }

    try {
      ws.send(JSON.stringify({ kind: "control", type: "ping", ts: Date.now() }));
    } catch {
      this.forceReconnect();
      return this.waitForOpen(Math.max(probeTimeoutMs, 1500));
    }

    const alive = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        this.pongWaiters.delete(waiter);
        resolve(ok);
      };
      const waiter = (ok: boolean) => done(ok);
      const timer = window.setTimeout(() => done(false), probeTimeoutMs);
      this.pongWaiters.add(waiter);
    });

    if (!alive) {
      this.forceReconnect();
      return this.waitForOpen(Math.max(probeTimeoutMs, 1500));
    }
    return true;
  }

  private clearOfflineGraceTimer(): void {
    if (this.offlineGraceTimer) {
      window.clearTimeout(this.offlineGraceTimer);
      this.offlineGraceTimer = null;
    }
  }

  private clearAllDeviceOfflineTimers(): void {
    for (const t of this.deviceOfflineTimers.values()) {
      window.clearTimeout(t);
    }
    this.deviceOfflineTimers.clear();
  }

  private resolveOpenWaiters(opened: boolean): void {
    if (this.openWaiters.size === 0) return;
    const waiters = Array.from(this.openWaiters);
    this.openWaiters.clear();
    for (const w of waiters) w(opened);
  }

  private waitForOpen(timeoutMs = RPC_RECONNECT_WAIT_MS): Promise<boolean> {
    if (this.destroyed) return Promise.resolve(false);
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve(true);
    this.connect();
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        this.openWaiters.delete(waiter);
        resolve(ok);
      };
      const waiter = (ok: boolean) => finish(ok);
      const timer = window.setTimeout(() => finish(false), timeoutMs);
      this.openWaiters.add(waiter);
    });
  }

  private clearHeartbeatTimers(): void {
    if (this.pingTimer) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pingTimeoutTimer) {
      window.clearTimeout(this.pingTimeoutTimer);
      this.pingTimeoutTimer = null;
    }
  }

  private schedulePingTimeout(ws: WebSocket): void {
    if (this.pingTimeoutTimer) {
      window.clearTimeout(this.pingTimeoutTimer);
    }
    this.pingTimeoutTimer = window.setTimeout(() => {
      this.pingTimeoutTimer = null;
      if (this.ws === ws && !this.destroyed) {
        this.forceReconnect();
      }
    }, 6000);
  }

  private resolvePongWaiters(alive: boolean): void {
    if (this.pingTimeoutTimer) {
      window.clearTimeout(this.pingTimeoutTimer);
      this.pingTimeoutTimer = null;
    }
    if (this.pongWaiters.size === 0) return;
    const waiters = Array.from(this.pongWaiters);
    this.pongWaiters.clear();
    for (const w of waiters) w(alive);
  }

  private rejectAllPendingRpc(reason: string): void {
    if (this.pendingRpc.size === 0) return;
    const entries = Array.from(this.pendingRpc.values());
    this.pendingRpc.clear();
    for (const entry of entries) {
      if (entry.retryDeadlineTimer) {
        window.clearTimeout(entry.retryDeadlineTimer);
      }
      window.clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  }

  private holdOrRejectPendingRpc(reason: string, allowRetry: boolean): void {
    if (this.pendingRpc.size === 0) return;
    for (const [reqId, entry] of Array.from(this.pendingRpc.entries())) {
      if (allowRetry && !this.destroyed && !entry.retried) {
        entry.retried = true;
        entry.waitingForReconnect = true;
        if (!entry.retryDeadlineTimer) {
          entry.retryDeadlineTimer = window.setTimeout(() => {
            const cur = this.pendingRpc.get(reqId);
            if (!cur || !cur.waitingForReconnect) return;
            this.pendingRpc.delete(reqId);
            window.clearTimeout(cur.timer);
            cur.reject(new Error(reason));
          }, RPC_RECONNECT_WAIT_MS);
        }
      } else {
        this.pendingRpc.delete(reqId);
        if (entry.retryDeadlineTimer) {
          window.clearTimeout(entry.retryDeadlineTimer);
        }
        window.clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
    }
  }

  private async replayPendingRpcAfterOpen(ws: WebSocket): Promise<void> {
    const entries = Array.from(this.pendingRpc.entries()).filter(
      ([, entry]) => entry.waitingForReconnect
    );
    for (const [reqId, entry] of entries) {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (entry.retryDeadlineTimer) {
        window.clearTimeout(entry.retryDeadlineTimer);
        entry.retryDeadlineTimer = null;
      }
      entry.waitingForReconnect = false;
      const device = this.devices.find((d) => d.deviceId === entry.deviceId);
      if (!device) {
        this.pendingRpc.delete(reqId);
        window.clearTimeout(entry.timer);
        entry.reject(new Error("未找到已配对设备"));
        continue;
      }
      try {
        const aesKey = await getDeviceAesKey(this.profile, device);
        const aad = buildRoutedAad(device.deviceId, this.profile.clientId);
        const envelope = await encryptEnvelope(
          aesKey,
          {
            kind: "rpc.req",
            reqId,
            method: entry.method,
            params: entry.params
          },
          aad
        );
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
          entry.waitingForReconnect = true;
          continue;
        }
        ws.send(
          JSON.stringify({
            kind: "routed",
            fromRole: "client",
            fromId: this.profile.clientId,
            toRole: "daemon",
            toId: device.deviceId,
            envelope
          })
        );
      } catch (err) {
        this.pendingRpc.delete(reqId);
        window.clearTimeout(entry.timer);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private markAllPresenceOffline(): void {
    this.clearAllDeviceOfflineTimers();
    let changed = false;
    for (const devId of Object.keys(this.presence)) {
      if (this.presence[devId]?.online) {
        this.presence[devId] = {
          ...this.presence[devId],
          online: false,
          ts: Date.now()
        };
        changed = true;
      }
    }
    if (changed) {
      this.emitPresence();
    }
  }

  private scheduleOfflineGraceOrEmitNow(): void {
    if (!this.hasConnectedOnce || this.destroyed) {
      this.uiConnected = false;
      this.markAllPresenceOffline();
      this.emitStatus(false);
      return;
    }
    if (this.offlineGraceTimer) return;
    this.offlineGraceTimer = window.setTimeout(() => {
      this.offlineGraceTimer = null;
      if (this.connected || this.destroyed) return;
      this.uiConnected = false;
      this.markAllPresenceOffline();
      this.emitStatus(false);
    }, OFFLINE_GRACE_MS);
  }

  private handleSocketDown(ws: WebSocket, shouldScheduleReconnect: boolean): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.connected = false;
    this.wasDisconnectedSinceLastOpen = true;
    this.clearHeartbeatTimers();
    this.resolvePongWaiters(false);
    this.holdOrRejectPendingRpc("连接已断开，正在重连...", !this.destroyed);
    this.scheduleOfflineGraceOrEmitNow();
    if (shouldScheduleReconnect && !this.destroyed) {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.destroyed) return;
    const delay =
      RECONNECT_DELAYS_MS[
        Math.min(this.reconnectAttempt++, RECONNECT_DELAYS_MS.length - 1)
      ] ?? 2800;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private sendHello(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        kind: "control",
        type: "client.hello",
        clientId: this.profile.clientId,
        clientName: this.profile.clientName,
        publicJwk: this.profile.identityKeyPair.publicJwk,
        subscribedDeviceIds: this.devices.map((d) => d.deviceId)
      })
    );
  }

  private emitStatus(val: boolean): void {
    for (const fn of this.statusListeners) fn(val);
  }

  private emitPresence(): void {
    const snap = { ...this.presence };
    for (const fn of this.presenceListeners) fn(snap);
  }

  async pairWithCode(code: string): Promise<PairedDevice> {
    const cleanCode = code.trim().toUpperCase();
    if (!cleanCode) throw new Error("请输入配对码");

    const peekRes = await fetch(getApiUrl(`/api/pair/${encodeURIComponent(cleanCode)}`));
    const peekJson = (await peekRes.json()) as {
      ok: boolean;
      error?: string;
    };
    if (!peekRes.ok || !peekJson.ok) {
      throw new Error(peekJson.error || "配对码无效或已过期");
    }

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.connect();
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const check = () => {
          if (this.ws?.readyState === WebSocket.OPEN) return resolve();
          if (Date.now() > deadline) return reject(new Error("WebSocket 连接中继超时"));
          window.setTimeout(check, 100);
        };
        check();
      });
    }

    return new Promise<PairedDevice>((resolve, reject) => {
      if (this.pendingPairClaim) {
        window.clearTimeout(this.pendingPairClaim.timer);
      }
      const timer = window.setTimeout(() => {
        this.pendingPairClaim = null;
        reject(new Error("配对确认超时"));
      }, 8000);

      this.pendingPairClaim = { resolve, reject, timer };
      this.ws!.send(
        JSON.stringify({
          kind: "control",
          type: "pair.claim",
          code: cleanCode,
          clientId: this.profile.clientId,
          clientName: this.profile.clientName,
          publicJwk: this.profile.identityKeyPair.publicJwk
        })
      );
    });
  }

  async call<T = unknown>(
    deviceId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 25_000
  ): Promise<T> {
    const device = this.devices.find((d) => d.deviceId === deviceId);
    if (!device) throw new Error("未找到已配对设备");
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      const opened = await this.waitForOpen(RPC_RECONNECT_WAIT_MS);
      if (!opened || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        throw new Error("未连接到中继服务器");
      }
    }

    const reqId = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const aesKey = await getDeviceAesKey(this.profile, device);
    const aad = buildRoutedAad(device.deviceId, this.profile.clientId);
    const envelope = await encryptEnvelope(
      aesKey,
      {
        kind: "rpc.req",
        reqId,
        method,
        params
      },
      aad
    );

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      const opened = await this.waitForOpen(RPC_RECONNECT_WAIT_MS);
      if (!opened || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        throw new Error("未连接到中继服务器");
      }
    }

    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        const entry = this.pendingRpc.get(reqId);
        if (entry?.retryDeadlineTimer) {
          window.clearTimeout(entry.retryDeadlineTimer);
        }
        this.pendingRpc.delete(reqId);
        reject(new Error(`请求超时: ${method}`));
      }, timeoutMs);

      this.pendingRpc.set(reqId, {
        deviceId,
        method,
        params,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        retried: false,
        waitingForReconnect: false,
        retryDeadlineTimer: null
      });

      try {
        this.ws!.send(
          JSON.stringify({
            kind: "routed",
            fromRole: "client",
            fromId: this.profile.clientId,
            toRole: "daemon",
            toId: device.deviceId,
            envelope
          })
        );
      } catch {
        const entry = this.pendingRpc.get(reqId);
        if (entry && !this.destroyed) {
          entry.retried = true;
          entry.waitingForReconnect = true;
          entry.retryDeadlineTimer = window.setTimeout(() => {
            const cur = this.pendingRpc.get(reqId);
            if (!cur || !cur.waitingForReconnect) return;
            this.pendingRpc.delete(reqId);
            window.clearTimeout(cur.timer);
            cur.reject(new Error("连接已断开，正在重连..."));
          }, RPC_RECONNECT_WAIT_MS);
        }
        this.forceReconnect();
      }
    });
  }

  private async handleMessage(rawText: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.kind === "control") {
      if (msg.type === "pong") {
        return;
      }
      if (msg.type === "presence.update") {
        const deviceId = String(msg.deviceId ?? "");
        if (deviceId) {
          const online = Boolean(msg.online);
          const nextName =
            typeof msg.deviceName === "string"
              ? msg.deviceName
              : this.presence[deviceId]?.deviceName;
          const nextPlatform =
            typeof msg.platform === "string"
              ? (msg.platform as PlatformKind)
              : this.presence[deviceId]?.platform;
          const ts = Number(msg.ts ?? Date.now());

          const existingTimer = this.deviceOfflineTimers.get(deviceId);
          if (online) {
            if (existingTimer) {
              window.clearTimeout(existingTimer);
              this.deviceOfflineTimers.delete(deviceId);
            }
            this.presence[deviceId] = {
              online: true,
              deviceName: nextName,
              platform: nextPlatform,
              ts
            };
            this.emitPresence();
          } else if (this.presence[deviceId]?.online && !this.destroyed) {
            if (!existingTimer) {
              const t = window.setTimeout(() => {
                this.deviceOfflineTimers.delete(deviceId);
                this.presence[deviceId] = {
                  online: false,
                  deviceName: nextName,
                  platform: nextPlatform,
                  ts: Date.now()
                };
                this.emitPresence();
              }, DEVICE_OFFLINE_GRACE_MS);
              this.deviceOfflineTimers.set(deviceId, t);
            }
          } else {
            this.presence[deviceId] = {
              online: false,
              deviceName: nextName,
              platform: nextPlatform,
              ts
            };
            this.emitPresence();
          }
        }
        return;
      }

      if (msg.type === "ack" && msg.refType === "pair.claim" && this.pendingPairClaim) {
        const p = this.pendingPairClaim;
        this.pendingPairClaim = null;
        window.clearTimeout(p.timer);
        if (!msg.ok) {
          p.reject(new Error(String(msg.message ?? "配对失败")));
          return;
        }
        const d = msg.data as {
          deviceId: string;
          deviceName: string;
          platform: PlatformKind;
          publicJwk: JsonWebKey;
        };
        const paired = await buildPairedDevice(this.profile, d);
        p.resolve(paired);
        return;
      }
      return;
    }

    if (msg.kind !== "routed") return;
    const fromId = String(msg.fromId ?? "");
    const device = this.devices.find((d) => d.deviceId === fromId);
    if (!device) return;

    const prevChain = this.recvQueues.get(fromId) ?? Promise.resolve();
    const nextChain = prevChain
      .catch(() => undefined)
      .then(async () => {
        try {
          const aesKey = await getDeviceAesKey(this.profile, device);
          const aad = buildRoutedAad(device.deviceId, this.profile.clientId);
          const payload = await decryptEnvelope<RpcResponsePayload | RpcEventPayload>(
            aesKey,
            msg.envelope as Parameters<typeof decryptEnvelope>[1],
            aad
          );

          if (payload.kind === "rpc.res") {
            const waiter = this.pendingRpc.get(payload.reqId);
            if (!waiter) return;
            if (waiter.retryDeadlineTimer) {
              window.clearTimeout(waiter.retryDeadlineTimer);
            }
            window.clearTimeout(waiter.timer);
            this.pendingRpc.delete(payload.reqId);
            if (payload.ok) {
              waiter.resolve(payload.result);
            } else {
              waiter.reject(new Error(payload.error?.message || "RPC error"));
            }
            return;
          }

          if (payload.kind === "rpc.event") {
            for (const fn of this.eventListeners) {
              fn(fromId, payload.event, payload.data);
            }
          }
        } catch {
          // ignore corrupted or mismatched packets
        }
      });
    this.recvQueues.set(fromId, nextChain);
  }
}
