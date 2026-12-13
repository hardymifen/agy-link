import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { generateIdentityKeyPair } from "@agy-link/protocol";

const pwaRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function loadBundledLinkAndPush() {
  const pwaRequire = createRequire(path.join(pwaRoot, "package.json"));
  const viteRequire = createRequire(pwaRequire.resolve("vite"));
  const esbuild = viteRequire("esbuild");
  const res = await esbuild.build({
    stdin: {
      contents:
        'export * from "./src/store/link-client.ts"; export * from "./src/store/push-client.ts";',
      resolveDir: pwaRoot,
      loader: "ts"
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    logLevel: "silent"
  });
  const code = res.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return import(dataUrl);
}

async function makeDummyProfile() {
  const kp = await generateIdentityKeyPair();
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { ...kp.privateJwk, key_ops: ["deriveKey", "deriveBits"] },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveKey", "deriveBits"]
  );
  return {
    clientId: "client-test-1",
    clientName: "Test Phone",
    identityKeyPair: { publicJwk: kp.publicJwk },
    privateKey
  };
}

async function makeDummyDevice(deviceId = "dev-test-1") {
  const kp = await generateIdentityKeyPair();
  return {
    deviceId,
    deviceName: "Test Mac",
    platform: "darwin",
    publicJwk: kp.publicJwk,
    safetyCode: "123456",
    pairedAt: Date.now()
  };
}

test("syncPush retries immediately after a transient failure and only applies 10-min cooldown after success", async () => {
  const mod = await loadBundledLinkAndPush();
  mod.resetPushSyncState();
  const keyB64 = "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U";
  const keyBytes = mod.decodeBase64Url(keyB64);

  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevNavigator = (globalThis as Record<string, unknown>).navigator;
  const prevNotification = (globalThis as Record<string, unknown>).Notification;

  const fakeSub = {
    endpoint: "https://web.push.apple.com/Q123",
    options: { applicationServerKey: keyBytes.buffer },
    toJSON: () => ({ keys: { p256dh: "p-key", auth: "a-key" } })
  };

  Object.defineProperty(globalThis, "window", {
    value: { PushManager: function () {}, Notification: { permission: "granted" } },
    configurable: true
  });
  Object.defineProperty(globalThis, "navigator", {
    value: {
      serviceWorker: {
        ready: Promise.resolve({
          pushManager: {
            getSubscription: async () => fakeSub
          }
        })
      }
    },
    configurable: true
  });
  Object.defineProperty(globalThis, "Notification", {
    value: { permission: "granted" },
    configurable: true
  });

  try {
    const calls: string[] = [];
    let shouldFailFirst = true;
    const mockClient = {
      async call(_devId: string, method: string) {
        calls.push(method);
        if (method === "push.info") {
          if (shouldFailFirst) {
            shouldFailFirst = false;
            throw new Error("transient disconnect");
          }
          return { publicKey: keyB64, subscribed: false };
        }
        if (method === "push.subscribe") {
          return { ok: true };
        }
        throw new Error(`unexpected ${method}`);
      }
    };

    await assert.rejects(() => mod.syncPush(mockClient, "dev-1"), /transient disconnect/);
    assert.deepEqual(calls, ["push.info"]);

    // Immediate retry must NOT be suppressed by 10-minute cooldown!
    await mod.syncPush(mockClient, "dev-1");
    assert.deepEqual(calls, ["push.info", "push.info", "push.subscribe"]);

    // Subsequent call within 10 minutes IS suppressed after genuine success
    await mod.syncPush(mockClient, "dev-1");
    assert.deepEqual(calls, ["push.info", "push.info", "push.subscribe"]);
  } finally {
    mod.resetPushSyncState();
    Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
    Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
    Object.defineProperty(globalThis, "Notification", { value: prevNotification, configurable: true });
  }
});

test("AgyLinkClient pauses automatic reconnect loop on 4009 supersession, guards stale liveness probes, and fails fast on DEVICE_OFFLINE", async () => {
  const mod = await loadBundledLinkAndPush();
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevWS = (globalThis as Record<string, unknown>).WebSocket;

  const createdSockets: FakeWS[] = [];
  class FakeWS {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = FakeWS.CONNECTING;
    sent: string[] = [];
    url: string;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(url: string) {
      this.url = url;
      createdSockets.push(this);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close(code = 1000, reason = "") {
      this.readyState = FakeWS.CLOSED;
      this.onclose?.({ code, reason });
    }
  }

  Object.defineProperty(globalThis, "window", {
    value: {
      location: { protocol: "https:", host: "relay.example.net" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis)
    },
    configurable: true
  });
  Object.defineProperty(globalThis, "WebSocket", {
    value: FakeWS,
    configurable: true
  });

  try {
    const profile = await makeDummyProfile();
    const device = await makeDummyDevice("dev-offline-1");
    const client = new mod.AgyLinkClient(profile);
    client.setDevices([device]);
    client.connect();
    assert.equal(createdSockets.length, 1);

    const ws1 = createdSockets[0]!;
    ws1.readyState = FakeWS.OPEN;
    ws1.onopen?.();
    ws1.readyState = FakeWS.CLOSED;
    ws1.onclose?.({ code: 4009, reason: "Superseded by new connection" });

    assert.equal(client.isSuperseded(), true);
    assert.equal(client.reconnectTimer, null);

    // Stale liveness probe in ensureAliveAndResume does NOT kill a newer replacement socket
    client.connect();
    assert.equal(createdSockets.length, 2);
    const ws2 = createdSockets[1]!;
    ws2.readyState = FakeWS.OPEN;
    ws2.onopen?.();

    const probePromise = client.ensureAliveAndResume(60, 100);
    const ws3 = new FakeWS("wss://relay.example.net/ws");
    ws3.readyState = FakeWS.OPEN;
    client.ws = ws3;
    client.helloSentOn = ws3;
    client.lastInboundAt = Date.now();

    let forceReconnectCount = 0;
    const origForce = client.forceReconnect.bind(client);
    client.forceReconnect = () => {
      forceReconnectCount += 1;
      origForce();
    };

    const aliveRes = await probePromise;
    assert.equal(aliveRes, true);
    assert.equal(forceReconnectCount, 0, "stale probe must not kill replacement healthy socket");

    // DEVICE_OFFLINE rejects promptly when device is already known offline
    client.presence[device.deviceId] = { online: false, ts: Date.now() };
    let rejectedErr: Error | null = null;
    const pendingPromise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("45s timeout")), 45_000) as unknown as number;
      client.pendingRpc.set("req-fast-fail", {
        deviceId: device.deviceId,
        method: "session.list",
        params: {},
        resolve,
        reject,
        timer,
        retried: false,
        waitingForReconnect: false,
        retryDeadlineTimer: null
      });
    }).catch((e) => {
      rejectedErr = e as Error;
    });

    await client.handleMessage(
      JSON.stringify({
        kind: "control",
        type: "error",
        code: "DEVICE_OFFLINE",
        message: `Target device ${device.deviceId} is offline`,
        deviceId: device.deviceId
      })
    );
    await pendingPromise;
    assert.ok(rejectedErr && /不在线/.test(rejectedErr.message));

    client.destroy();
  } finally {
    Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
    Object.defineProperty(globalThis, "WebSocket", { value: prevWS, configurable: true });
  }
});
