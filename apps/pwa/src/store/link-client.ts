import { RouteMeter, routeProtocols } from "./route-meter";
import {
  SecureSession,
  computeHelloProof,
  computePairProof,
  generateEphemeralKeyPair,
  localCapabilities,
  openHandshake,
  publicKeyThumbprint,
  randomToken,
  sealHandshake,
  type EncryptedEnvelope,
  type PlatformKind,
  type RpcEventPayload,
  type RpcResponsePayload
} from "@agy-link/protocol";
import {
  buildPairedDevice,
  clearDeviceKeyCache,
  getDeviceAesKey,
  type ClientProfile,
  type PairedDevice
} from "./crypto-store";
import { isNonRetryableError, recoveryPolicy } from "./rpc-policy";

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

/**
 * A scanned pairing QR carries, in the URL fragment (never sent to the relay), a one-time
 * secret and the fingerprint of the computer's key. They are remembered here by pairing code
 * until the claim is made.
 */
const pairLinkSecrets = new Map<string, { secret: string; fingerprint: string; at: number }>();

/** Extracts the 6-digit code from a pairing link and remembers its secret. Returns null if `raw` is not a link. */
export function rememberPairLink(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  const code = (url.searchParams.get("pair") ?? "").trim();
  if (!/^\d{6}$/.test(code)) return null;
  const frag = new URLSearchParams(url.hash.replace(/^#/, ""));
  const secret = frag.get("ps") ?? "";
  const fingerprint = frag.get("fp") ?? "";
  if (/^[A-Za-z0-9_-]{16,64}$/.test(secret) && /^[A-Za-z0-9_-]{16,64}$/.test(fingerprint)) {
    pairLinkSecrets.set(code, { secret, fingerprint, at: Date.now() });
  }
  return code;
}

export const DEVICE_REVOKED_MESSAGE = "电脑已取消这台手机的配对，请重新配对";

/** Thrown for calls to a computer that has removed this phone's pairing. */
export class DeviceRevokedError extends Error {
  constructor() {
    super(DEVICE_REVOKED_MESSAGE);
    this.name = "DeviceRevokedError";
  }
}

export type PairProgress =
  | { stage: "connecting" }
  | { stage: "await-confirm"; safetyCode: string; deviceName: string };

interface DeviceSessionState {
  state: "pending" | "ready";
  sid: string;
  ephPrivate?: CryptoKey;
  session?: SecureSession;
  startedAt: number;
  waiters: Array<(s: SecureSession | null) => void>;
}

export interface CallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

const HANDSHAKE_TIMEOUT_MS = 15_000;
const WS_CONNECT_TIMEOUT_MS = 6_000;
const WS_PUBLIC_CONNECT_TIMEOUT_MS = 10_000;
const HELLO_CHALLENGE_WAIT_MS = 4500;
const PAIR_CONFIRM_WAIT_MS = 150_000;

const RECONNECT_DELAYS_MS = [250, 600, 1400, 2800];
const OFFLINE_GRACE_MS = 3000;
const DEVICE_OFFLINE_GRACE_MS = 2500;
const DEVICE_OFFLINE_RECOVERY_MS = 3500;
const RPC_RECONNECT_WAIT_MS = 10_000;
const WS_CLOSE_SUPERSEDED = 4009;
/**
 * How long the relay connection may stay completely silent before it is treated as dead.
 * The relay answers a ping every 20 s, so a healthy idle link is never silent for longer.
 */
const LINK_SILENCE_LIMIT_MS = 45_000;
const LAN_PROBE_TIMEOUT_MS = 2000;
const LAN_CHECK_INTERVAL_MS = 45_000;
const LAN_RESUME_PROBE_DELAYS_MS = [1500, 6000, 15_000];
const MAX_LAN_UPGRADE_FAILURES = 2;

export class AgyLinkClient {
  readonly routeMeter = new RouteMeter();
  private retryPlain = false;
  private lanUpgradeTimers = new Set<number>();
  private lanCheckInterval: number | null = null;
  private lanProbeInFlight = false;
  private lanUpgradePending = false;
  private lanUpgradeFailures = 0;
  private connChangeCleanup: (() => void) | null = null;
  private ws: WebSocket | null = null;
  private connected = false;
  private uiConnected = false;
  private hasConnectedOnce = false;
  private wasDisconnectedSinceLastOpen = false;
  private supersededByAnotherTab = false;
  private reconnectAttempt = 0;
  private destroyed = false;
  private reconnectTimer: number | null = null;
  private connectTimeoutTimer: number | null = null;
  private connectStartedAt = 0;
  private connectTimeoutMs = WS_CONNECT_TIMEOUT_MS;
  private offlineGraceTimer: number | null = null;
  private pingTimer: number | null = null;
  private pingTimeoutTimer: number | null = null;
  private stallWatchdogTimer: number | null = null;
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
      waitingForDeviceOnline?: boolean;
      retryDeadlineTimer: number | null;
      aborted?: boolean;
      cleanupAbort?: () => void;
    }
  >();
  private pendingPairClaim: {
    resolve: (d: PairedDevice) => void;
    reject: (e: Error) => void;
    timer: number;
  } | null = null;

  private devices: PairedDevice[] = [];
  private presence: Record<string, DevicePresence> = {};
  /** Devices in the middle of pairing: not saved yet, but their frames must be understood. */
  private provisionalDevices = new Map<string, PairedDevice>();
  private sessions = new Map<string, DeviceSessionState>();
  /** The socket on which hello has been sent; RPC traffic waits for this. */
  private helloSentOn: WebSocket | null = null;
  /** "deviceId::sessionId" -> computer-clock time of the last full transcript snapshot we received. */
  private snapshotServerTimes = new Map<string, number>();
  private helloFallbackTimer: number | null = null;
  private challenge: { ws: WebSocket; nonce: string; publicJwk: JsonWebKey } | null = null;

  /** Computers that told us, in a sealed notice, that this phone's pairing was removed. */
  private revokedDevices = new Set<string>();
  private revokedListeners = new Set<(deviceId: string) => void>();

  private eventListeners = new Set<EventListener>();
  private statusListeners = new Set<StatusListener>();
  private presenceListeners = new Set<PresenceListener>();
  private reconnectListeners = new Set<ReconnectListener>();

  constructor(private readonly profile: ClientProfile) {}

  setDevices(devices: PairedDevice[]): void {
    const keep = new Set(devices.map((d) => d.deviceId));
    for (const id of Array.from(this.sessions.keys())) {
      if (!keep.has(id) && !this.provisionalDevices.has(id)) this.dropSession(id);
    }
    this.devices = devices;
    if (this.isReady()) {
      void this.sendHello();
    }
  }

  /** Restores what earlier runs learned (the app keeps the list across restarts). */
  setRevokedDevices(deviceIds: Iterable<string>): void {
    this.revokedDevices = new Set(deviceIds);
  }

  isRevoked(deviceId: string): boolean {
    return this.revokedDevices.has(deviceId);
  }

  onRevoked(fn: (deviceId: string) => void): () => void {
    this.revokedListeners.add(fn);
    return () => this.revokedListeners.delete(fn);
  }

  private markRevoked(deviceId: string): void {
    if (this.revokedDevices.has(deviceId)) return;
    this.revokedDevices.add(deviceId);
    this.dropSession(deviceId);
    for (const [reqId, entry] of Array.from(this.pendingRpc.entries())) {
      if (entry.deviceId !== deviceId) continue;
      this.pendingRpc.delete(reqId);
      window.clearTimeout(entry.timer);
      if (entry.retryDeadlineTimer) window.clearTimeout(entry.retryDeadlineTimer);
      entry.reject(new DeviceRevokedError());
    }
    for (const fn of this.revokedListeners) fn(deviceId);
  }

  /** The relay socket is open and hello has gone out, so routed frames will be accepted. */
  private isReady(): boolean {
    return Boolean(
      this.ws && this.ws.readyState === WebSocket.OPEN && this.helloSentOn === this.ws
    );
  }

  private findDevice(deviceId: string): PairedDevice | undefined {
    return (
      this.devices.find((d) => d.deviceId === deviceId) ?? this.provisionalDevices.get(deviceId)
    );
  }

  private dropSession(deviceId: string): void {
    const st = this.sessions.get(deviceId);
    if (!st) return;
    this.sessions.delete(deviceId);
    for (const w of st.waiters) w(null);
  }

  private sendRouted(deviceId: string, envelope: EncryptedEnvelope): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("未连接到中继服务器");
    }
    this.ws.send(
      JSON.stringify({
        kind: "routed",
        fromRole: "client",
        fromId: this.profile.clientId,
        toRole: "daemon",
        toId: deviceId,
        envelope
      })
    );
  }

  /**
   * Returns the secure session with a computer, running the handshake first if there is none.
   * The session outlives relay reconnects; it is redone when the computer says it no longer
   * knows it (for instance after the daemon restarted).
   */
  private async ensureSession(
    device: PairedDevice,
    timeoutMs = HANDSHAKE_TIMEOUT_MS
  ): Promise<SecureSession> {
    if (this.revokedDevices.has(device.deviceId)) throw new DeviceRevokedError();
    const existing = this.sessions.get(device.deviceId);
    if (existing?.state === "ready" && existing.session) return existing.session;

    let st = existing;
    if (!st || Date.now() - st.startedAt > 4000) {
      if (st) {
        // A stale attempt: let its waiters ride on the new one.
        const carried = st.waiters;
        st = { state: "pending", sid: randomToken(16), startedAt: Date.now(), waiters: carried };
      } else {
        st = { state: "pending", sid: randomToken(16), startedAt: Date.now(), waiters: [] };
      }
      this.sessions.set(device.deviceId, st);
      const eph = await generateEphemeralKeyPair();
      st.ephPrivate = eph.privateKey;
      const staticKey = await getDeviceAesKey(this.profile, device);
      const hello = await sealHandshake(
        staticKey,
        { t: "hello", sid: st.sid, eph: eph.publicJwk, caps: localCapabilities() },
        device.deviceId,
        this.profile.clientId,
        "c2d"
      );
      if (this.sessions.get(device.deviceId) === st) {
        try {
          this.sendRouted(device.deviceId, hello);
        } catch {
          // not connected: the waiter below times out and the caller retries after reconnect
        }
      }
    }

    const pending = st;
    const session = await new Promise<SecureSession | null>((resolve) => {
      let settled = false;
      const finish = (v: SecureSession | null) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(v);
      };
      const timer = window.setTimeout(() => {
        const idx = pending.waiters.indexOf(finish);
        if (idx >= 0) pending.waiters.splice(idx, 1);
        finish(null);
      }, timeoutMs);
      pending.waiters.push(finish);
    });
    if (!session) {
      const cur = this.sessions.get(device.deviceId);
      if (cur === pending && cur.state === "pending") this.sessions.delete(device.deviceId);
      if (this.revokedDevices.has(device.deviceId)) throw new DeviceRevokedError();
      throw new Error("电脑端未响应加密握手（电脑可能离线，或电脑端 Daemon 需要升级到新版本）");
    }
    return session;
  }

  private async handleHandshakeFrame(
    device: PairedDevice,
    envelope: EncryptedEnvelope
  ): Promise<void> {
    const staticKey = await getDeviceAesKey(this.profile, device);
    const frame = await openHandshake(
      staticKey,
      envelope,
      device.deviceId,
      this.profile.clientId,
      "d2c"
    );
    const st = this.sessions.get(device.deviceId);
    if (!st || frame.sid !== st.sid) return; // not about our current attempt: stale or replayed
    if (frame.t === "ack") {
      if (st.state !== "pending" || !st.ephPrivate) return;
      const session = await SecureSession.establish({
        role: "client",
        sid: st.sid,
        deviceId: device.deviceId,
        clientId: this.profile.clientId,
        myEphemeralPrivate: st.ephPrivate,
        peerEphemeralPublic: frame.eph,
        peerCaps: frame.caps
      });
      if (this.sessions.get(device.deviceId) !== st) return;
      st.state = "ready";
      st.session = session;
      st.ephPrivate = undefined;
      const waiters = st.waiters;
      st.waiters = [];
      for (const w of waiters) w(session);
      return;
    }
    if (frame.t === "reset") {
      // The computer does not know this session any more. Start over and resend what is in flight.
      this.dropSession(device.deviceId);
      void this.resendPendingForDevice(device.deviceId);
      return;
    }
    if (frame.t === "revoked") {
      // Sealed with the pairing key and naming our current session id: this really is the
      // computer saying the pairing is gone. Stop trying until the user pairs again.
      if (!this.provisionalDevices.has(device.deviceId)) this.markRevoked(device.deviceId);
    }
  }

  private async resendPendingForDevice(deviceId: string): Promise<void> {
    const device = this.findDevice(deviceId);
    if (!device) return;
    const entries = Array.from(this.pendingRpc.entries()).filter(
      ([, e]) => e.deviceId === deviceId && !e.waitingForReconnect
    );
    try {
      const session = await this.ensureSession(device);
      for (const [reqId, entry] of entries) {
        if (!this.pendingRpc.has(reqId)) continue;
        const envelope = await session.seal({
          kind: "rpc.req",
          reqId,
          method: entry.method,
          params: entry.params
        });
        this.sendRouted(deviceId, envelope);
      }
    } catch {
      // The individual RPC timers report the failure.
    }
  }

  /**
   * When the computer last produced a full transcript snapshot of this session for us, on the
   * computer's own clock. A list entry whose `updatedAt` is older than this is already
   * reflected in what the phone shows, so it does not need to be loaded again.
   */
  getSnapshotServerTime(deviceId: string, sessionId: string): number | undefined {
    return this.snapshotServerTimes.get(`${deviceId}::${sessionId}`);
  }

  getPresence(): Record<string, DevicePresence> {
    return this.presence;
  }

  isConnected(): boolean {
    return this.uiConnected;
  }

  isSuperseded(): boolean {
    return this.supersededByAnotherTab;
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
    this.supersededByAnotherTab = false;
    this.bindConnectionChangeListener();
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const url = getRelayWsUrl();
    // Leave installations without this gateway alone. A failed negotiation
    // retries without hints, so route display can never block a connection.
    const tag = !this.retryPlain && url.endsWith(".ts.net:10000/agy/ws");
    const ws = tag ? new WebSocket(url, routeProtocols) : new WebSocket(url);
    this.retryPlain = tag;
    this.ws = ws;
    this.connectStartedAt = Date.now();
    this.clearConnectTimeout();
    const effectiveConnectTimeoutMs =
      this.connectTimeoutMs === WS_CONNECT_TIMEOUT_MS && url.endsWith(".ts.net:10000/agy/ws")
        ? WS_PUBLIC_CONNECT_TIMEOUT_MS
        : this.connectTimeoutMs;
    if (typeof window !== "undefined") {
      this.connectTimeoutTimer = window.setTimeout(() => {
        this.connectTimeoutTimer = null;
        if (this.destroyed || this.ws !== ws) return;
        if (ws.readyState === WebSocket.CONNECTING) {
          this.handleSocketDown(ws, true);
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
      }, effectiveConnectTimeoutMs);
    }

    ws.onopen = () => {
      if (this.ws !== ws || this.destroyed) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      this.clearConnectTimeout();
      this.connected = true;
      this.retryPlain = false;
      this.routeMeter.open(ws.protocol);
      this.clearOfflineGraceTimer();
      if (ws.protocol === routeProtocols[1]) {
        this.lanUpgradePending = false;
        this.lanUpgradeFailures = 0;
        this.clearLanUpgradeTimers();
        this.clearLanMonitorInterval();
      } else if (this.supportsLanGatewayUrl()) {
        if (this.lanUpgradePending) {
          this.lanUpgradePending = false;
          this.lanUpgradeFailures += 1;
        }
        this.ensureLanMonitorInterval();
        if (
          this.lanUpgradeFailures < MAX_LAN_UPGRADE_FAILURES &&
          this.routeMeter.read()?.route === "unknown"
        ) {
          this.scheduleLanUpgradeChecks(1500);
        }
      }
      if (!this.uiConnected) {
        this.uiConnected = true;
        this.emitStatus(true);
      }
      // The relay sends `hello.challenge` first; hello (with proof) follows in handleMessage.
      // Relays that predate the challenge get a plain hello after a short wait.
      if (this.helloFallbackTimer) window.clearTimeout(this.helloFallbackTimer);
      this.helloFallbackTimer = window.setTimeout(() => {
        this.helloFallbackTimer = null;
        if (this.ws === ws && this.helloSentOn !== ws) void this.sendHello();
      }, HELLO_CHALLENGE_WAIT_MS);
      if (this.pingTimer) window.clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => {
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        try {
          this.sendPing(ws);
          this.schedulePingTimeout(ws);
        } catch {
          this.forceReconnect();
        }
      }, 20_000);
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastInboundAt = Date.now();
      this.resolvePongWaiters(true);
      void this.handleMessage(String(ev.data));
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      if (ev?.code === WS_CLOSE_SUPERSEDED) {
        // Another tab/window using the same browser client identity took the slot.
        // Pause automatic 250ms reconnect loop until this tab becomes active again.
        this.supersededByAnotherTab = true;
        this.handleSocketDown(ws, false);
        return;
      }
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
    this.clearConnectTimeout();
    this.clearLanUpgradeTimers();
    this.clearLanMonitorInterval();
    this.connChangeCleanup?.();
    this.connChangeCleanup = null;
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearOfflineGraceTimer();
    this.clearAllDeviceOfflineTimers();
    this.clearHeartbeatTimers();
    for (const id of Array.from(this.sessions.keys())) {
      this.dropSession(id);
    }
    this.resolvePongWaiters(false);
    this.resolveOpenWaiters(false);
    this.rejectAllPendingRpc("客户端已关闭");
    const cur = this.ws;
    this.ws = null;
    this.routeMeter.close();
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

  /**
   * Called when the app comes back to the foreground or the network changes: makes sure the
   * relay connection really works, reconnecting if it does not.
   *
   * `silenceLimitMs` is how long the link may have been silent and still get the benefit of the
   * doubt after a missed pong (see below); tests pass a shorter value.
   */
  async ensureAliveAndResume(
    probeTimeoutMs = 2500,
    silenceLimitMs = LINK_SILENCE_LIMIT_MS
  ): Promise<boolean> {
    if (this.destroyed) return false;
    const openWaitMs = Math.max(probeTimeoutMs, 6000);
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      if (this.reconnectTimer) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.connect();
      return this.waitForOpen(openWaitMs);
    }
    if (ws.readyState === WebSocket.CONNECTING) {
      const staleConnectMs = Math.min(this.connectTimeoutMs, Math.max(probeTimeoutMs, 4000));
      if (this.connectStartedAt > 0 && Date.now() - this.connectStartedAt >= staleConnectMs) {
        this.forceReconnect();
      }
      return this.waitForOpen(openWaitMs);
    }
    if (
      ws.readyState === WebSocket.OPEN &&
      this.lastInboundAt > 0 &&
      Date.now() - this.lastInboundAt < 5000
    ) {
      return true;
    }

    try {
      this.sendPing(ws);
    } catch {
      this.forceReconnect();
      return this.waitForOpen(openWaitMs);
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
      if (this.destroyed) return false;
      // If another recovery path already replaced `ws` while our probe was pending, never tear down the new socket.
      if (this.ws !== ws) {
        return this.isReady() ? true : this.waitForOpen(openWaitMs);
      }
      const silentFor =
        this.lastInboundAt > 0 ? Date.now() - this.lastInboundAt : Number.POSITIVE_INFINITY;
      if (
        this.pendingRpc.size > 0 &&
        this.ws === ws &&
        ws.readyState === WebSocket.OPEN &&
        silentFor < silenceLimitMs
      ) {
        this.armStallWatchdog(ws, silenceLimitMs - silentFor);
        return true;
      }
      this.forceReconnect();
      return this.waitForOpen(openWaitMs);
    }
    return true;
  }

  /** Reconnects if `ws` has still delivered nothing at all when `delayMs` has passed. */
  private armStallWatchdog(ws: WebSocket, delayMs: number): void {
    if (this.stallWatchdogTimer) window.clearTimeout(this.stallWatchdogTimer);
    const lastSeen = this.lastInboundAt;
    this.stallWatchdogTimer = window.setTimeout(() => {
      this.stallWatchdogTimer = null;
      if (this.destroyed || this.ws !== ws) return;
      if (this.lastInboundAt !== lastSeen) return; // something arrived: the link works
      this.forceReconnect();
    }, Math.max(0, delayMs));
  }

  /**
   * Re-probes whether the paired Mac mini LAN gateway is now reachable whenever the client
   * resumes to foreground or the device switches networks while still riding a public socket.
   */
  notifyNetworkResume(initialDelayMs = 1500): void {
    if (this.destroyed || !this.supportsLanGatewayUrl()) return;
    if (this.routeMeter.read()?.route === "lan") return;
    this.lanUpgradeFailures = 0;
    this.scheduleLanUpgradeChecks(initialDelayMs);
  }

  private supportsLanGatewayUrl(): boolean {
    return typeof window !== "undefined" && getRelayWsUrl().endsWith(".ts.net:10000/agy/ws");
  }

  private canAttemptLanUpgrade(): boolean {
    if (this.destroyed || !this.supportsLanGatewayUrl()) return false;
    if (this.lanUpgradeFailures >= MAX_LAN_UPGRADE_FAILURES) return false;
    if (typeof fetch !== "function") return false;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
    if (!this.connected || !this.isReady()) return false;
    const curRoute = this.routeMeter.read()?.route;
    if (curRoute !== "public" && curRoute !== "unknown") return false;
    if (this.pendingRpc.size > 0 || this.pendingPairClaim !== null) return false;
    return true;
  }

  private async tryUpgradeToLanOnce(): Promise<boolean> {
    if (this.lanProbeInFlight || !this.canAttemptLanUpgrade()) return false;
    this.lanProbeInFlight = true;
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const timer =
      ctrl && typeof window !== "undefined"
        ? window.setTimeout(() => ctrl.abort(), LAN_PROBE_TIMEOUT_MS)
        : null;
    try {
      const probeUrl = `${getApiUrl("/api/health")}?_lan_probe=${Date.now()}`;
      const res = await fetch(probeUrl, {
        cache: "no-store",
        ...(ctrl ? { signal: ctrl.signal } : {})
      });
      if (!res.ok) return false;
      const routeHeader = res.headers?.get?.("X-Agy-Route") ?? "";
      if (routeHeader.toLowerCase() !== "lan") return false;
      if (!this.canAttemptLanUpgrade()) return false;
      this.clearLanUpgradeTimers();
      this.lanUpgradePending = true;
      this.forceReconnect();
      return true;
    } catch {
      return false;
    } finally {
      if (timer !== null) window.clearTimeout(timer);
      this.lanProbeInFlight = false;
    }
  }

  private clearLanUpgradeTimers(): void {
    if (this.lanUpgradeTimers.size === 0) return;
    for (const id of this.lanUpgradeTimers) {
      window.clearTimeout(id);
    }
    this.lanUpgradeTimers.clear();
  }

  private clearLanMonitorInterval(): void {
    if (this.lanCheckInterval !== null) {
      window.clearInterval(this.lanCheckInterval);
      this.lanCheckInterval = null;
    }
  }

  private ensureLanMonitorInterval(): void {
    if (this.lanCheckInterval !== null || this.destroyed || typeof window === "undefined") return;
    this.lanCheckInterval = window.setInterval(() => {
      void this.tryUpgradeToLanOnce();
    }, LAN_CHECK_INTERVAL_MS);
  }

  private scheduleLanUpgradeChecks(initialDelayMs = 1500): void {
    if (this.destroyed || typeof window === "undefined") return;
    this.clearLanUpgradeTimers();
    const delays = Array.from(
      new Set([Math.max(0, initialDelayMs), ...LAN_RESUME_PROBE_DELAYS_MS])
    );
    for (const delay of delays) {
      const id = window.setTimeout(() => {
        this.lanUpgradeTimers.delete(id);
        void this.tryUpgradeToLanOnce();
      }, delay);
      this.lanUpgradeTimers.add(id);
    }
  }

  private bindConnectionChangeListener(): void {
    if (this.connChangeCleanup || typeof navigator === "undefined") return;
    const navConn = (
      navigator as unknown as {
        connection?: {
          addEventListener?: (t: string, fn: () => void) => void;
          removeEventListener?: (t: string, fn: () => void) => void;
        };
      }
    ).connection;
    if (!navConn?.addEventListener) return;
    const onChange = () => {
      this.notifyNetworkResume(1500);
    };
    navConn.addEventListener("change", onChange);
    this.connChangeCleanup = () => {
      navConn.removeEventListener?.("change", onChange);
    };
  }

  private clearConnectTimeout(): void {
    if (this.connectTimeoutTimer !== null) {
      window.clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }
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
    if (this.isReady()) return Promise.resolve(true);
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
    if (this.stallWatchdogTimer) {
      window.clearTimeout(this.stallWatchdogTimer);
      this.stallWatchdogTimer = null;
    }
  }

  private sendPing(ws: WebSocket): void {
    this.routeMeter.ping(performance.now());
    ws.send(JSON.stringify({ kind: "control", type: "ping", ts: Date.now() }));
  }

  private schedulePingTimeout(ws: WebSocket): void {
    // Keep the first unanswered ping's deadline; do NOT postpone it on subsequent pings.
    if (this.pingTimeoutTimer !== null) return;
    const graceMs = this.pendingRpc.size > 0 ? 45_000 : 18_000;
    const inboundAtArm = this.lastInboundAt;
    this.pingTimeoutTimer = window.setTimeout(() => {
      this.pingTimeoutTimer = null;
      if (this.ws !== ws || this.destroyed) return;
      if (this.lastInboundAt !== inboundAtArm) return;
      this.forceReconnect();
    }, graceMs);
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
      entry.cleanupAbort?.();
      window.clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  }

  private holdOrRejectPendingRpc(reason: string, allowRetry: boolean): void {
    if (this.pendingRpc.size === 0) return;
    for (const [reqId, entry] of Array.from(this.pendingRpc.entries())) {
      const canReplay =
        allowRetry &&
        !this.destroyed &&
        !entry.retried &&
        !entry.aborted &&
        !this.revokedDevices.has(entry.deviceId) &&
        recoveryPolicy(entry.method) === "retry-read";
      if (canReplay) {
        entry.retried = true;
        entry.waitingForReconnect = true;
        if (!entry.retryDeadlineTimer) {
          entry.retryDeadlineTimer = window.setTimeout(() => {
            const cur = this.pendingRpc.get(reqId);
            if (!cur || !cur.waitingForReconnect) return;
            this.pendingRpc.delete(reqId);
            cur.cleanupAbort?.();
            window.clearTimeout(cur.timer);
            cur.reject(new Error(reason));
          }, RPC_RECONNECT_WAIT_MS);
        }
      } else {
        this.pendingRpc.delete(reqId);
        if (entry.retryDeadlineTimer) {
          window.clearTimeout(entry.retryDeadlineTimer);
        }
        entry.cleanupAbort?.();
        window.clearTimeout(entry.timer);
        const msg =
          recoveryPolicy(entry.method) === "manual-confirm" && allowRetry && !this.destroyed
            ? "连接已中断，结果待确认，请刷新核对后再重试"
            : reason;
        entry.reject(new Error(msg));
      }
    }
  }

  private async replayPendingRpcAfterOpen(ws: WebSocket): Promise<void> {
    const entries = Array.from(this.pendingRpc.entries()).filter(
      ([, entry]) => entry.waitingForReconnect
    );
    for (const [reqId, entry] of entries) {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (entry.aborted || this.revokedDevices.has(entry.deviceId)) {
        this.pendingRpc.delete(reqId);
        if (entry.retryDeadlineTimer) window.clearTimeout(entry.retryDeadlineTimer);
        entry.cleanupAbort?.();
        window.clearTimeout(entry.timer);
        entry.reject(
          entry.aborted
            ? Object.assign(new Error("请求已取消"), { name: "AbortError" })
            : new DeviceRevokedError()
        );
        continue;
      }
      if (entry.retryDeadlineTimer) {
        window.clearTimeout(entry.retryDeadlineTimer);
        entry.retryDeadlineTimer = null;
      }
      entry.waitingForReconnect = false;
      const device = this.devices.find((d) => d.deviceId === entry.deviceId);
      if (!device) {
        this.pendingRpc.delete(reqId);
        entry.cleanupAbort?.();
        window.clearTimeout(entry.timer);
        entry.reject(new Error("未找到已配对设备"));
        continue;
      }
      try {
        const session = await this.ensureSession(device);
        const envelope = await session.seal({
          kind: "rpc.req",
          reqId,
          method: entry.method,
          params: entry.params
        });
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
          entry.waitingForReconnect = true;
          continue;
        }
        if (entry.aborted) {
          continue;
        }
        this.sendRouted(device.deviceId, envelope);
      } catch (err) {
        this.pendingRpc.delete(reqId);
        entry.cleanupAbort?.();
        window.clearTimeout(entry.timer);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private handleDeviceOfflineNotice(targetDeviceId?: string): void {
    const candidateIds = targetDeviceId
      ? [targetDeviceId]
      : Array.from(
          new Set([
            ...Array.from(this.pendingRpc.values()).map((e) => e.deviceId),
            ...Array.from(this.sessions.entries())
              .filter(([, s]) => s.state === "pending")
              .map(([id]) => id)
          ])
        );
    for (const devId of candidateIds) {
      const sess = this.sessions.get(devId);
      if (sess?.state === "pending") {
        this.dropSession(devId);
      }
      const thoughtOnline = Boolean(this.presence[devId]?.online);
      for (const [reqId, entry] of Array.from(this.pendingRpc.entries())) {
        if (entry.deviceId !== devId || entry.waitingForReconnect) continue;
        if (thoughtOnline && !this.destroyed && !entry.retried) {
          entry.retried = true;
          entry.waitingForDeviceOnline = true;
          if (!entry.retryDeadlineTimer) {
            entry.retryDeadlineTimer = window.setTimeout(() => {
              const cur = this.pendingRpc.get(reqId);
              if (!cur || !cur.waitingForDeviceOnline) return;
              this.pendingRpc.delete(reqId);
              window.clearTimeout(cur.timer);
              cur.reject(new Error("目标电脑当前不在线"));
            }, DEVICE_OFFLINE_RECOVERY_MS);
          }
        } else if (!entry.waitingForDeviceOnline) {
          this.pendingRpc.delete(reqId);
          if (entry.retryDeadlineTimer) {
            window.clearTimeout(entry.retryDeadlineTimer);
          }
          window.clearTimeout(entry.timer);
          entry.reject(new Error("目标电脑当前不在线"));
        }
      }
    }
  }

  private async replayPendingRpcForDevice(deviceId: string): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const device = this.findDevice(deviceId);
    if (!device) return;
    const entries = Array.from(this.pendingRpc.entries()).filter(
      ([, entry]) => entry.deviceId === deviceId && entry.waitingForDeviceOnline
    );
    if (entries.length === 0) return;
    for (const [, entry] of entries) {
      if (entry.retryDeadlineTimer) {
        window.clearTimeout(entry.retryDeadlineTimer);
        entry.retryDeadlineTimer = null;
      }
      entry.waitingForDeviceOnline = false;
    }
    try {
      const session = await this.ensureSession(device);
      for (const [reqId, entry] of entries) {
        if (!this.pendingRpc.has(reqId)) continue;
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
          entry.waitingForReconnect = true;
          continue;
        }
        const envelope = await session.seal({
          kind: "rpc.req",
          reqId,
          method: entry.method,
          params: entry.params
        });
        this.sendRouted(device.deviceId, envelope);
      }
    } catch (err) {
      for (const [reqId, entry] of entries) {
        if (!this.pendingRpc.has(reqId)) continue;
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
    this.clearConnectTimeout();
    this.connectStartedAt = 0;
    this.routeMeter.close();
    this.connected = false;
    this.helloSentOn = null;
    this.challenge = null;
    if (this.helloFallbackTimer) {
      window.clearTimeout(this.helloFallbackTimer);
      this.helloFallbackTimer = null;
    }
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

  /** Sends (or re-sends) hello on the current socket, with a proof when the relay asked for one. */
  private async sendHello(): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    let proof: string | undefined;
    const ch = this.challenge;
    if (ch && ch.ws === ws) {
      try {
        proof = await computeHelloProof(
          this.profile.privateKey,
          ch.publicJwk,
          ch.nonce,
          "client",
          this.profile.clientId
        );
      } catch {
        proof = undefined;
      }
    }
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        kind: "control",
        type: "client.hello",
        clientId: this.profile.clientId,
        clientName: this.profile.clientName,
        publicJwk: this.profile.identityKeyPair.publicJwk,
        subscribedDeviceIds: this.devices.map((d) => d.deviceId),
        proof
      })
    );
    if (this.helloSentOn === ws) return;
    this.helloSentOn = ws;
    try { this.sendPing(ws); } catch { this.forceReconnect(); return; }
    if (this.helloFallbackTimer) {
      window.clearTimeout(this.helloFallbackTimer);
      this.helloFallbackTimer = null;
    }
    const isRecovery = this.hasConnectedOnce && this.wasDisconnectedSinceLastOpen;
    this.hasConnectedOnce = true;
    this.wasDisconnectedSinceLastOpen = false;
    this.prewarmSessions();
    this.resolveOpenWaiters(true);
    void this.replayPendingRpcAfterOpen(ws);
    if (isRecovery) {
      // Let each computer know we are back (it pauses its event stream while we are away) and
      // find out early whether it still knows our session.
      for (const [deviceId, st] of this.sessions) {
        if (st.state === "ready") {
          void this.call(deviceId, "device.ping", {}, 6000).catch(() => undefined);
        }
      }
      for (const fn of this.reconnectListeners) fn();
    }
  }

  private prewarmSessions(): void {
    if (this.destroyed || !this.isReady() || this.devices.length === 0) return;
    for (const device of this.devices) {
      if (this.revokedDevices.has(device.deviceId)) continue;
      if (this.sessions.has(device.deviceId)) continue;
      void this.ensureSession(device).catch(() => undefined);
    }
  }

  private emitStatus(val: boolean): void {
    for (const fn of this.statusListeners) fn(val);
  }

  private emitPresence(): void {
    const snap = { ...this.presence };
    for (const fn of this.presenceListeners) fn(snap);
  }

  /**
   * Pairs with the computer showing `code`.
   *
   * The claim carries a proof that binds this phone's key to the code (and to the QR secret
   * when the code came from a scanned link), which the computer verifies itself, so the relay
   * cannot introduce a key of its own. With a scanned QR the computer's key is checked against
   * the fingerprint in the QR and pairing completes at once. With a typed code the user has to
   * confirm the safety code on the computer; `onProgress` reports it for display.
   */
  async pairWithCode(
    code: string,
    onProgress?: (p: PairProgress) => void
  ): Promise<PairedDevice> {
    const cleanCode = code.trim().toUpperCase();
    if (!cleanCode) throw new Error("请输入配对码");
    onProgress?.({ stage: "connecting" });

    const peekRes = await fetch(getApiUrl(`/api/pair/${encodeURIComponent(cleanCode)}`));
    const peekJson = (await peekRes.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      publicJwk?: JsonWebKey;
    };
    if (!peekRes.ok || !peekJson.ok) {
      throw new Error(peekJson.error || "配对码无效或已过期");
    }
    const devicePublicJwk = peekJson.publicJwk;
    if (!devicePublicJwk) {
      throw new Error("中继服务版本过旧，请先升级中继后再配对");
    }

    const link = pairLinkSecrets.get(cleanCode);
    const viaQr = Boolean(link && Date.now() - link.at < 10 * 60_000);
    if (viaQr && link) {
      const fp = await publicKeyThumbprint(devicePublicJwk);
      if (fp !== link.fingerprint) {
        throw new Error("电脑密钥指纹与二维码不一致，已中止配对（中继可能被篡改）");
      }
    }

    if (!this.isReady()) {
      const opened = await this.waitForOpen(5000);
      if (!opened) throw new Error("WebSocket 连接中继超时");
    }

    const proof = await computePairProof(this.profile.privateKey, devicePublicJwk, {
      code: cleanCode,
      secret: viaQr && link ? link.secret : "",
      clientId: this.profile.clientId,
      clientPublicJwk: this.profile.identityKeyPair.publicJwk,
      devicePublicJwk
    });

    const paired = await new Promise<PairedDevice>((resolve, reject) => {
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
          publicJwk: this.profile.identityKeyPair.publicJwk,
          proof,
          mode: viaQr ? "qr" : "code"
        })
      );
    });
    pairLinkSecrets.delete(cleanCode);

    // The relay must hand back the same key it showed us (and, for QR, the one in the QR).
    if (
      (await publicKeyThumbprint(paired.publicJwk)) !== (await publicKeyThumbprint(devicePublicJwk))
    ) {
      throw new Error("配对过程中电脑密钥发生变化，已中止配对");
    }

    // Pairing only counts once the computer itself answers an encrypted handshake.
    this.provisionalDevices.set(paired.deviceId, paired);
    clearDeviceKeyCache(paired.deviceId);
    this.dropSession(paired.deviceId);
    // Pairing again is how a removed phone comes back.
    this.revokedDevices.delete(paired.deviceId);
    try {
      if (viaQr) {
        await this.ensureSession(paired, 10_000);
      } else {
        onProgress?.({
          stage: "await-confirm",
          safetyCode: paired.safetyCode,
          deviceName: paired.deviceName
        });
        const deadline = Date.now() + PAIR_CONFIRM_WAIT_MS;
        for (;;) {
          try {
            await this.ensureSession(paired, 2500);
            break;
          } catch {
            if (this.destroyed || Date.now() > deadline) {
              throw new Error("电脑端未确认配对。请在电脑终端核对安全码并输入 y 确认后重试");
            }
          }
        }
      }
    } finally {
      this.provisionalDevices.delete(paired.deviceId);
    }
    return paired;
  }

  async call<T = unknown>(
    deviceId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutOrOptions: number | CallOptions = 45_000
  ): Promise<T> {
    const timeoutMs =
      typeof timeoutOrOptions === "number"
        ? timeoutOrOptions
        : (timeoutOrOptions.timeoutMs ?? 45_000);
    const signal =
      typeof timeoutOrOptions === "object" && timeoutOrOptions !== null
        ? timeoutOrOptions.signal
        : undefined;
    if (signal?.aborted) {
      throw Object.assign(new Error("请求已取消"), { name: "AbortError" });
    }
    const device = this.findDevice(deviceId);
    if (!device) throw new Error("未找到已配对设备");
    if (this.revokedDevices.has(deviceId)) throw new DeviceRevokedError();
    if (!this.isReady()) {
      const opened = await this.waitForOpen(RPC_RECONNECT_WAIT_MS);
      if (!opened || !this.isReady()) {
        throw new Error("未连接到中继服务器");
      }
    }
    if (signal?.aborted) {
      throw Object.assign(new Error("请求已取消"), { name: "AbortError" });
    }

    const reqId = randomToken(12);
    const session = await this.ensureSession(device);
    const envelope = await session.seal({
      kind: "rpc.req",
      reqId,
      method,
      params
    });

    if (signal?.aborted) {
      throw Object.assign(new Error("请求已取消"), { name: "AbortError" });
    }
    if (!this.isReady()) {
      const opened = await this.waitForOpen(RPC_RECONNECT_WAIT_MS);
      if (!opened || !this.isReady()) {
        throw new Error("未连接到中继服务器");
      }
    }

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pendingRpc.get(reqId);
        if (!entry) return;
        entry.aborted = true;
        this.pendingRpc.delete(reqId);
        if (entry.retryDeadlineTimer) {
          window.clearTimeout(entry.retryDeadlineTimer);
        }
        window.clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        entry.reject(Object.assign(new Error("请求已取消"), { name: "AbortError" }));
      };
      const cleanupAbort = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = window.setTimeout(() => {
        const entry = this.pendingRpc.get(reqId);
        if (entry?.retryDeadlineTimer) {
          window.clearTimeout(entry.retryDeadlineTimer);
        }
        entry?.cleanupAbort?.();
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
        retryDeadlineTimer: null,
        cleanupAbort
      });

      try {
        this.sendRouted(device.deviceId, envelope);
      } catch (sendErr) {
        const entry = this.pendingRpc.get(reqId);
        if (
          entry &&
          !this.destroyed &&
          !isNonRetryableError(sendErr) &&
          recoveryPolicy(method) === "retry-read"
        ) {
          entry.retried = true;
          entry.waitingForReconnect = true;
          entry.retryDeadlineTimer = window.setTimeout(() => {
            const cur = this.pendingRpc.get(reqId);
            if (!cur || !cur.waitingForReconnect) return;
            this.pendingRpc.delete(reqId);
            cur.cleanupAbort?.();
            window.clearTimeout(cur.timer);
            cur.reject(new Error("连接已断开，正在重连..."));
          }, RPC_RECONNECT_WAIT_MS);
        } else if (entry) {
          this.pendingRpc.delete(reqId);
          entry.cleanupAbort?.();
          window.clearTimeout(entry.timer);
          entry.reject(
            isNonRetryableError(sendErr)
              ? sendErr instanceof Error
                ? sendErr
                : new Error(String(sendErr))
              : new Error("连接已中断，结果待确认，请刷新核对后再重试")
          );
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
        this.routeMeter.pong(performance.now());
        return;
      }
      if (msg.type === "hello.challenge") {
        const ws = this.ws;
        if (ws && typeof msg.nonce === "string" && msg.publicJwk) {
          this.challenge = { ws, nonce: msg.nonce, publicJwk: msg.publicJwk as JsonWebKey };
          await this.sendHello();
        }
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
            const wasOfflineOrFlapping =
              Boolean(existingTimer) || this.presence[deviceId]?.online === false;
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
            void this.replayPendingRpcForDevice(deviceId);
            if (wasOfflineOrFlapping && this.findDevice(deviceId)) {
              const st = this.sessions.get(deviceId);
              if (st?.state === "ready") {
                void this.call(deviceId, "device.ping", {}, 6000).catch(() => undefined);
              }
              for (const fn of this.reconnectListeners) fn();
            }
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

      if (msg.type === "ack" && msg.refType === "client.hello") {
        if (msg.ok) {
          this.reconnectAttempt = 0;
        }
        return;
      }

      if (msg.type === "error") {
        if (msg.code === "DEVICE_OFFLINE") {
          const targetId =
            typeof msg.deviceId === "string" && msg.deviceId
              ? msg.deviceId
              : /^Target device (\S+) is offline$/.exec(String(msg.message ?? ""))?.[1];
          this.handleDeviceOfflineNotice(targetId);
        } else if (msg.code === "FORBIDDEN_ROUTE" || msg.code === "TARGET_BACKPRESSURE") {
          const targetId =
            typeof msg.deviceId === "string"
              ? msg.deviceId
              : typeof msg.targetId === "string"
                ? msg.targetId
                : undefined;
          if (targetId) {
            for (const [reqId, entry] of Array.from(this.pendingRpc.entries())) {
              if (entry.deviceId !== targetId) continue;
              this.pendingRpc.delete(reqId);
              if (entry.retryDeadlineTimer) window.clearTimeout(entry.retryDeadlineTimer);
              window.clearTimeout(entry.timer);
              entry.reject(
                new Error(
                  msg.code === "TARGET_BACKPRESSURE"
                    ? "目标电脑接收队列繁忙，请稍后重试"
                    : "目标电脑连接状态未同步，请稍后重试"
                )
              );
            }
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
    const device = this.findDevice(fromId);
    if (!device) return;
    const envelope = msg.envelope as EncryptedEnvelope | undefined;
    if (!envelope || envelope.v !== 2) return;

    const prevChain = this.recvQueues.get(fromId) ?? Promise.resolve();
    const nextChain = prevChain
      .catch(() => undefined)
      .then(async () => {
        try {
          if (envelope.k === "hs") {
            await this.handleHandshakeFrame(device, envelope);
            return;
          }
          const st = this.sessions.get(fromId);
          if (!st?.session || envelope.s !== st.sid) return;
          const payload = await st.session.open<RpcResponsePayload | RpcEventPayload>(envelope);

          if (payload.kind === "rpc.res") {
            const waiter = this.pendingRpc.get(payload.reqId);
            if (!waiter) return;
            if (waiter.retryDeadlineTimer) {
              window.clearTimeout(waiter.retryDeadlineTimer);
            }
            window.clearTimeout(waiter.timer);
            this.pendingRpc.delete(payload.reqId);
            if (payload.ok) {
              if (
                (waiter.method === "session.load" || waiter.method === "brain.watch") &&
                !waiter.params.skipInitial
              ) {
                const st = (payload.result as { serverTime?: unknown } | null)?.serverTime;
                const sid = waiter.params.sessionId;
                if (typeof st === "number" && typeof sid === "string") {
                  if (this.snapshotServerTimes.size > 200) this.snapshotServerTimes.clear();
                  this.snapshotServerTimes.set(`${waiter.deviceId}::${sid}`, st);
                }
              }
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
