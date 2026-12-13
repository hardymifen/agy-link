import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import WebSocket from "ws";
import {
  generateIdentityKeyPair,
  deriveSessionKey,
  encryptEnvelope,
  decryptEnvelope,
  buildRoutedAad,
  computeHelloProof
} from "@agy-link/protocol";
import { createRelayServer, acceptsGzipHeader } from "../server.js";

type Msg = Record<string, unknown>;

/** Buffers every frame so tests can wait for a specific one regardless of arrival order. */
function collect(ws: WebSocket) {
  const buffer: Msg[] = [];
  const waiters: Array<{ pred: (m: Msg) => boolean; resolve: (m: Msg) => void }> = [];
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString("utf8")) as Msg;
    const idx = waiters.findIndex((w) => w.pred(msg));
    if (idx >= 0) {
      waiters.splice(idx, 1)[0].resolve(msg);
    } else {
      buffer.push(msg);
    }
  });
  return (pred: (m: Msg) => boolean, timeoutMs = 5000): Promise<Msg> => {
    const idx = buffer.findIndex(pred);
    if (idx >= 0) return Promise.resolve(buffer.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("ws timeout")), timeoutMs);
      waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        }
      });
    });
  };
}

async function openWs(url: string, headers?: Record<string, string>) {
  const ws = new WebSocket(url, { headers });
  const next = collect(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return { ws, next };
}

const isType = (type: string, refType?: string) => (m: Msg) =>
  m.type === type && (refType === undefined || m.refType === refType);

async function startRelay(overrides: Parameters<typeof createRelayServer>[0] = {}) {
  const handle = createRelayServer({ port: 0, host: "127.0.0.1", ...overrides });
  await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", resolve));
  const addr = handle.server.address();
  assert.ok(addr && typeof addr === "object");
  return { handle, port: addr.port };
}

test("relay supports BASE_PATH=/agy, pairing lookup, and opaque E2EE routing", async () => {
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), "agy-relay-test-"));
  fs.writeFileSync(
    path.join(tmpDist, "index.html"),
    '<html><head><link rel="manifest" href="./manifest.webmanifest" /><script type="module" src="./assets/app.js"></script></head><body>OK</body></html>',
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpDist, "sw.js"),
    'const CACHE_NAME = "agy-link-shell-test";',
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpDist, "version.json"),
    JSON.stringify({ shellVersion: "agy-link-shell-test", buildId: "test-1234" }),
    "utf8"
  );

  const handle = createRelayServer({
    port: 0,
    host: "127.0.0.1",
    basePath: "/agy",
    pwaDistDir: tmpDist
  });

  await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", resolve));
  const addr = handle.server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}/agy`;
  const wsUrl = `ws://127.0.0.1:${addr.port}/agy/ws`;

  try {
    // 1. Health & Manifest & Base injection
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; basePath: string };
    assert.equal(health.ok, true);
    assert.equal(health.basePath, "/agy");

    const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    const manifest = (await manifestRes.json()) as { start_url: string; scope: string };
    assert.equal(manifest.start_url, "/agy/");
    assert.equal(manifest.scope, "/agy/");

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.ok(htmlRes.headers.get("cache-control")?.includes("no-store"));
    const html = await htmlRes.text();
    assert.ok(html.includes('window.__AGY_LINK_BASE__="/agy"'));
    assert.ok(html.includes('href="/agy/manifest.webmanifest"'));
    assert.ok(html.includes('src="/agy/assets/app.js"'));

    const swRes = await fetch(`${baseUrl}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.ok(swRes.headers.get("cache-control")?.includes("no-store"));

    const versionRes = await fetch(`${baseUrl}/version.json`);
    assert.equal(versionRes.status, 200);
    assert.ok(versionRes.headers.get("cache-control")?.includes("no-store"));
    const versionJson = (await versionRes.json()) as { buildId: string };
    assert.equal(versionJson.buildId, "test-1234");

    // Also verify prefix-stripped requests (as sent by Tailscale Funnel --set-path=/agy)
    const strippedOrigin = `http://127.0.0.1:${addr.port}`;
    const strippedHealth = await fetch(`${strippedOrigin}/api/health`);
    assert.equal(strippedHealth.status, 200);
    const strippedManifest = await fetch(`${strippedOrigin}/manifest.webmanifest`);
    assert.equal(strippedManifest.status, 200);
    const strippedWs = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
    await new Promise<void>((resolve) => strippedWs.once("open", resolve));
    strippedWs.close();

    // 2. Connect daemon & register pairing code
    const daemonKeys = await generateIdentityKeyPair();
    const phoneKeys = await generateIdentityKeyPair();

    const { ws: daemonWs, next: daemonNext } = await openWs(wsUrl);
    daemonWs.send(
      JSON.stringify({
        kind: "control",
        type: "daemon.hello",
        deviceId: "dev-mac",
        deviceName: "Mac mini",
        platform: "darwin",
        publicJwk: daemonKeys.publicJwk
      })
    );
    const dHelloAck = await daemonNext(isType("ack", "daemon.hello"));
    assert.equal(dHelloAck.ok, true);

    daemonWs.send(
      JSON.stringify({
        kind: "control",
        type: "pair.register",
        code: "998877",
        deviceId: "dev-mac",
        deviceName: "Mac mini",
        platform: "darwin",
        publicJwk: daemonKeys.publicJwk
      })
    );
    const regAck = await daemonNext(isType("ack", "pair.register"));
    assert.equal(regAck.ok, true);

    // 3. Peek pair info over HTTP
    const peekRes = await fetch(`${baseUrl}/api/pair/998877`);
    assert.equal(peekRes.status, 200);
    const peekJson = (await peekRes.json()) as { ok: boolean; deviceId?: string; deviceName: string };
    assert.equal(peekJson.ok, true);
    assert.equal(peekJson.deviceName, "Mac mini");
    // the lookup no longer hands out the device id or key to whoever guesses a code
    assert.equal(peekJson.deviceId, undefined);

    // 4. Connect phone client & claim pairing
    const { ws: phoneWs, next: phoneNext } = await openWs(wsUrl);
    phoneWs.send(
      JSON.stringify({
        kind: "control",
        type: "client.hello",
        clientId: "phone-1",
        clientName: "iPhone",
        publicJwk: phoneKeys.publicJwk,
        subscribedDeviceIds: []
      })
    );
    await phoneNext(isType("ack", "client.hello"));

    const daemonPairPromise = daemonNext(isType("pair.accepted"));
    const phoneClaimPromise = phoneNext(isType("ack", "pair.claim"));
    phoneWs.send(
      JSON.stringify({
        kind: "control",
        type: "pair.claim",
        code: "998877",
        clientId: "phone-1",
        clientName: "iPhone",
        publicJwk: phoneKeys.publicJwk,
        proof: "opaque-proof",
        mode: "qr"
      })
    );

    const daemonPairEvent = await daemonPairPromise;
    // the relay forwards the phone's proof untouched for the daemon to verify
    assert.equal(daemonPairEvent.proof, "opaque-proof");
    assert.equal(daemonPairEvent.mode, "qr");
    const phoneClaimAck = await phoneClaimPromise;
    assert.equal(daemonPairEvent.type, "pair.accepted");
    assert.equal(phoneClaimAck.ok, true);

    // 5. E2EE routed message through relay
    const dAes = await deriveSessionKey(daemonKeys.privateJwk, phoneKeys.publicJwk);
    const pAes = await deriveSessionKey(phoneKeys.privateJwk, daemonKeys.publicJwk);
    const aad = buildRoutedAad("dev-mac", "phone-1");

    const env = await encryptEnvelope(pAes, { kind: "rpc.req", reqId: "r1", method: "device.ping" }, aad);
    const daemonRx = daemonNext((m) => m.kind === "routed");
    phoneWs.send(
      JSON.stringify({
        kind: "routed",
        fromRole: "client",
        fromId: "phone-1",
        toRole: "daemon",
        toId: "dev-mac",
        envelope: env
      })
    );

    const forwarded = await daemonRx;
    assert.equal(forwarded.kind, "routed");
    const decoded = await decryptEnvelope<{ method: string }>(
      dAes,
      forwarded.envelope as Parameters<typeof decryptEnvelope>[1],
      aad
    );
    assert.equal(decoded.method, "device.ping");

    // 6. A frame for a phone that is not connected tells the daemon so
    daemonWs.send(
      JSON.stringify({
        kind: "routed",
        fromRole: "daemon",
        fromId: "dev-mac",
        toRole: "client",
        toId: "phone-gone",
        envelope: env
      })
    );
    const offline = await daemonNext(isType("peer.offline"));
    assert.equal(offline.clientId, "phone-gone");

    daemonWs.close();
    phoneWs.close();
  } finally {
    await handle.close();
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }
});

test("malformed URLs and percent-encoding do not crash the relay", async () => {
  const { handle, port } = await startRelay();
  try {
    const bad = await fetch(`http://127.0.0.1:${port}/api/pair/%`);
    assert.equal(bad.status, 400);
    const odd = await fetch(`http://127.0.0.1:${port}/api/pair/%E0%A4%A`);
    assert.equal(odd.status, 400);
    // raw request line that the URL parser rejects
    const net = await import("node:net");
    const raw = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(port, "127.0.0.1", () => {
        sock.write("GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
      });
      let out = "";
      sock.on("data", (d) => (out += d.toString("utf8")));
      sock.on("end", () => resolve(out));
      sock.on("error", reject);
    });
    assert.match(raw, /^HTTP\/1\.1 400/);
    const post = await fetch(`http://127.0.0.1:${port}/api/health`, { method: "POST" });
    assert.equal(post.status, 405);
    // still alive
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health.status, 200);
  } finally {
    await handle.close();
  }
});

test("pairing lookups are rate limited per IP", async () => {
  const { handle, port } = await startRelay({ pairLookupsPerMinute: 3 });
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/api/pair/00000${i}`);
      statuses.push(r.status);
    }
    assert.deepEqual(statuses, [404, 404, 404, 429, 429]);
  } finally {
    await handle.close();
  }
});

test("cross-origin browsers are refused, same-origin and allow-listed ones accepted", async () => {
  const { handle, port } = await startRelay({ allowedOrigins: ["https://ok.example"] });
  const url = `ws://127.0.0.1:${port}/ws`;
  try {
    await assert.rejects(() => openWs(url, { Origin: "https://evil.example" }), /403/);
    const same = await openWs(url, { Origin: `http://127.0.0.1:${port}` });
    same.ws.close();
    const listed = await openWs(url, { Origin: "https://ok.example" });
    listed.ws.close();
  } finally {
    await handle.close();
  }
});

test("an id is bound to the first key that proves it; routed frames need hello; claims need hello", async () => {
  const { handle, port } = await startRelay();
  const url = `ws://127.0.0.1:${port}/ws`;
  try {
    const owner = await generateIdentityKeyPair();
    const thief = await generateIdentityKeyPair();

    const a = await openWs(url);
    const chA = await a.next(isType("hello.challenge"));
    const proofA = await computeHelloProof(
      owner.privateJwk,
      chA.publicJwk as JsonWebKey,
      String(chA.nonce),
      "daemon",
      "dev-1"
    );
    const hello = (publicJwk: JsonWebKey, proof?: string) =>
      JSON.stringify({
        kind: "control",
        type: "daemon.hello",
        deviceId: "dev-1",
        deviceName: "PC",
        platform: "win32",
        publicJwk,
        proof
      });
    a.ws.send(hello(owner.publicJwk, proofA));
    assert.equal((await a.next(isType("ack", "daemon.hello"))).ok, true);

    // without proof: refused once the id is bound
    const b = await openWs(url);
    b.ws.send(hello(thief.publicJwk));
    assert.equal((await b.next(isType("error"))).code, "IDENTITY_MISMATCH");

    // with a valid proof for a different key: still refused
    const c = await openWs(url);
    const chC = await c.next(isType("hello.challenge"));
    const proofC = await computeHelloProof(
      thief.privateJwk,
      chC.publicJwk as JsonWebKey,
      String(chC.nonce),
      "daemon",
      "dev-1"
    );
    c.ws.send(hello(thief.publicJwk, proofC));
    assert.equal((await c.next(isType("error"))).code, "IDENTITY_MISMATCH");

    // a proof captured from another socket does not verify (per-socket nonce)
    const d = await openWs(url);
    d.ws.send(hello(owner.publicJwk, proofA));
    assert.equal((await d.next(isType("error"))).code, "IDENTITY_MISMATCH");

    // the rightful owner was not disturbed
    a.ws.send(JSON.stringify({ kind: "control", type: "ping", ts: 1 }));
    await a.next(isType("pong"));

    // unauthenticated sockets can neither route nor claim
    const e = await openWs(url);
    e.ws.send(
      JSON.stringify({
        kind: "routed",
        fromRole: "client",
        fromId: "x",
        toRole: "daemon",
        toId: "dev-1",
        envelope: { v: 2, iv: "AA", ct: "AA" }
      })
    );
    assert.equal((await e.next(isType("error"))).code, "UNAUTHENTICATED");
    e.ws.send(
      JSON.stringify({
        kind: "control",
        type: "pair.claim",
        code: "123456",
        clientId: "x",
        clientName: "x",
        publicJwk: thief.publicJwk
      })
    );
    assert.equal((await e.next(isType("ack", "pair.claim"))).ok, false);

    for (const s of [a, b, c, d, e]) s.ws.close();
  } finally {
    await handle.close();
  }
});

test("sockets that never say hello are closed", async () => {
  const { handle, port } = await startRelay();
  try {
    // shorten the deadline for the test through the hub's limits
    (handle.hub as unknown as { limits: { helloTimeoutMs: number } }).limits.helloTimeoutMs = 150;
    const { ws } = await openWs(`ws://127.0.0.1:${port}/ws`);
    const code = await new Promise<number>((resolve) => ws.once("close", (c) => resolve(c)));
    assert.equal(code, 4001);
  } finally {
    await handle.close();
  }
});

test("relay gzips compressible static assets and HTML when Accept-Encoding includes gzip", async () => {
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), "agy-relay-gzip-"));
  const assetDir = path.join(tmpDist, "assets");
  fs.mkdirSync(assetDir, { recursive: true });
  const jsBody = `export const msg = ${JSON.stringify("Antigravity gzip check ".repeat(180))};\n`;
  fs.writeFileSync(path.join(assetDir, "index-abc123.js"), jsBody, "utf8");
  fs.writeFileSync(
    path.join(tmpDist, "index.html"),
    `<!doctype html><html><head><title>Test</title><!-- ${"pad ".repeat(300)} --></head><body><script type="module" src="./assets/index-abc123.js"></script></body></html>`,
    "utf8"
  );

  const { handle, port } = await startRelay({ basePath: "/agy", pwaDistDir: tmpDist });
  const rawGet = (urlPath: string, headers: Record<string, string>) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port, path: urlPath, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
        );
      });
      req.on("error", reject);
    });

  try {
    const gzAsset = await rawGet("/agy/assets/index-abc123.js", { "Accept-Encoding": "gzip, br" });
    assert.equal(gzAsset.status, 200);
    assert.equal(gzAsset.headers["content-encoding"], "gzip");
    assert.match(String(gzAsset.headers.vary), /Accept-Encoding/i);
    assert.ok(gzAsset.body.length < Buffer.byteLength(jsBody) * 0.5);
    assert.equal(zlib.gunzipSync(gzAsset.body).toString("utf8"), jsBody);

    // Repeat fetch hits immutable asset cache cleanly
    const gzAssetCached = await rawGet("/agy/assets/index-abc123.js", { "Accept-Encoding": "gzip" });
    assert.equal(gzAssetCached.status, 200);
    assert.equal(gzAssetCached.headers["content-encoding"], "gzip");
    assert.deepEqual(gzAssetCached.body, gzAsset.body);

    // Identity request without gzip still serves plain JS with Vary header
    const plainAsset = await rawGet("/agy/assets/index-abc123.js", {});
    assert.equal(plainAsset.status, 200);
    assert.equal(plainAsset.headers["content-encoding"], undefined);
    assert.match(String(plainAsset.headers.vary), /Accept-Encoding/i);
    assert.equal(plainAsset.body.toString("utf8"), jsBody);

    // HTML shell also compresses cleanly
    const gzHtml = await rawGet("/agy/", { "Accept-Encoding": "gzip" });
    assert.equal(gzHtml.status, 200);
    assert.equal(gzHtml.headers["content-encoding"], "gzip");
    assert.ok(zlib.gunzipSync(gzHtml.body).toString("utf8").includes("window.__AGY_LINK_BASE__=\"/agy\""));

    // Explicit q=0 refusal must NOT receive gzip
    assert.equal(acceptsGzipHeader("gzip;q=0, identity;q=1"), false);
    assert.equal(acceptsGzipHeader("*;q=0"), false);
    assert.equal(acceptsGzipHeader("br, gzip;q=0.8"), true);
    const forbiddenGz = await rawGet("/agy/assets/index-abc123.js", {
      "Accept-Encoding": "gzip;q=0, identity;q=1"
    });
    assert.equal(forbiddenGz.status, 200);
    assert.equal(forbiddenGz.headers["content-encoding"], undefined);
    assert.equal(forbiddenGz.body.toString("utf8"), jsBody);
  } finally {
    await handle.close();
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }
});

test("pairing hardening: bounds names, prevents cross-device collisions, rejects proofless claims without burning code, and retires on pair.confirmed", async () => {
  const { handle, port } = await startRelay();
  const url = `ws://127.0.0.1:${port}/ws`;
  try {
    const d1Keys = await generateIdentityKeyPair();
    const d2Keys = await generateIdentityKeyPair();
    const pKeys = await generateIdentityKeyPair();

    const d1 = await openWs(url);
    d1.ws.send(
      JSON.stringify({
        kind: "control",
        type: "daemon.hello",
        deviceId: "dev-1",
        deviceName: "Mac mini",
        platform: "darwin",
        publicJwk: d1Keys.publicJwk
      })
    );
    await d1.next(isType("ack", "daemon.hello"));

    // Oversized deviceName in pair.register is rejected by schema
    d1.ws.send(
      JSON.stringify({
        kind: "control",
        type: "pair.register",
        code: "112233",
        deviceId: "dev-1",
        deviceName: "X".repeat(500),
        platform: "darwin",
        publicJwk: d1Keys.publicJwk
      })
    );
    assert.equal((await d1.next(isType("error"))).code, "BAD_PAIR_REGISTER");

    // Register code 112233, then replace with 223344 for same daemon -> 112233 retired automatically
    d1.ws.send(
      JSON.stringify({
        kind: "control",
        type: "pair.register",
        code: "112233",
        deviceId: "dev-1",
        deviceName: "Mac mini",
        platform: "darwin",
        publicJwk: d1Keys.publicJwk
      })
    );
    assert.equal((await d1.next(isType("ack", "pair.register"))).ok, true);
    d1.ws.send(
      JSON.stringify({
        kind: "control",
        type: "pair.register",
        code: "223344",
        deviceId: "dev-1",
        deviceName: "Mac mini",
        platform: "darwin",
        publicJwk: d1Keys.publicJwk
      })
    );
    assert.equal((await d1.next(isType("ack", "pair.register"))).ok, true);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/pair/112233`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/pair/223344`)).status, 200);

    // Second daemon trying to register the same live code 223344 gets collision failure without overwriting d1
    const d2 = await openWs(url);
    d2.ws.send(
      JSON.stringify({
        kind: "control",
        type: "daemon.hello",
        deviceId: "dev-2",
        deviceName: "Windows PC",
        platform: "win32",
        publicJwk: d2Keys.publicJwk
      })
    );
    await d2.next(isType("ack", "daemon.hello"));
    d2.ws.send(
      JSON.stringify({
        kind: "control",
        type: "pair.register",
        code: "223344",
        deviceId: "dev-2",
        deviceName: "Windows PC",
        platform: "win32",
        publicJwk: d2Keys.publicJwk
      })
    );
    const collAck = await d2.next(isType("ack", "pair.register"));
    assert.equal(collAck.ok, false);
    assert.equal(collAck.code, "CODE_COLLISION");
    const peekStillD1 = (await (await fetch(`http://127.0.0.1:${port}/api/pair/223344`)).json()) as {
      deviceName: string;
    };
    assert.equal(peekStillD1.deviceName, "Mac mini");

    // Authenticated client sending proofless claim is rejected and does NOT burn 223344
    const phone = await openWs(url);
    phone.ws.send(
      JSON.stringify({
        kind: "control",
        type: "client.hello",
        clientId: "phone-a",
        clientName: "iPhone",
        publicJwk: pKeys.publicJwk,
        subscribedDeviceIds: []
      })
    );
    await phone.next(isType("ack", "client.hello"));
    phone.ws.send(
      JSON.stringify({
        kind: "control",
        type: "pair.claim",
        code: "223344",
        clientId: "phone-a",
        clientName: "iPhone",
        publicJwk: pKeys.publicJwk
      })
    );
    assert.equal((await phone.next(isType("ack", "pair.claim"))).ok, false);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/pair/223344`)).status, 200);

    // Valid claim with proof succeeds, and owning daemon's pair.confirmed immediately retires the code
    phone.ws.send(
      JSON.stringify({
        kind: "control",
        type: "pair.claim",
        code: "223344",
        clientId: "phone-a",
        clientName: "iPhone",
        publicJwk: pKeys.publicJwk,
        proof: "valid-proof-token",
        mode: "qr"
      })
    );
    assert.equal((await phone.next(isType("ack", "pair.claim"))).ok, true);
    await d1.next(isType("pair.accepted"));
    d1.ws.send(
      JSON.stringify({
        kind: "control",
        type: "pair.confirmed",
        code: "223344",
        deviceId: "dev-1"
      })
    );
    // Give control queue a tick
    d1.ws.send(JSON.stringify({ kind: "control", type: "ping", ts: 1 }));
    await d1.next(isType("pong"));
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/pair/223344`)).status, 404);

    for (const s of [d1, d2, phone]) s.ws.close();
  } finally {
    await handle.close();
  }
});

test("routing authorization, supersession close code 4009, DEVICE_OFFLINE deviceId, and proxy/loopback quota isolation", async () => {
  const { handle, port } = await startRelay({
    trustProxy: true,
    maxConnectionsPerIp: 2
  });
  const url = `ws://127.0.0.1:${port}/ws`;
  try {
    const pKeys = await generateIdentityKeyPair();
    const rogueKeys = await generateIdentityKeyPair();

    // 1. Two external connections from same X-Forwarded-For IP fill that IP's quota (2),
    // while a third from a DIFFERENT X-Forwarded-For IP AND local loopback daemon (no Origin/XFF) both succeed!
    const ext1 = await openWs(url, { "X-Forwarded-For": "203.0.113.10" });
    const ext2 = await openWs(url, { "X-Forwarded-For": "203.0.113.10" });
    await assert.rejects(
      () => openWs(url, { "X-Forwarded-For": "203.0.113.10" }),
      /503/
    );
    const otherIp = await openWs(url, { "X-Forwarded-For": "198.51.100.7" });
    const localDaemon = await openWs(url); // direct loopback without X-Forwarded-* or Origin

    // 2. Client supersession closes older tab with 4009 instead of 1000
    ext1.ws.send(
      JSON.stringify({
        kind: "control",
        type: "client.hello",
        clientId: "shared-tab",
        clientName: "Tab 1",
        publicJwk: pKeys.publicJwk,
        subscribedDeviceIds: ["offline-dev"]
      })
    );
    await ext1.next(isType("ack", "client.hello"));
    const closedCodePromise = new Promise<number>((resolve) =>
      ext1.ws.once("close", (code) => resolve(code))
    );
    ext2.ws.send(
      JSON.stringify({
        kind: "control",
        type: "client.hello",
        clientId: "shared-tab",
        clientName: "Tab 2",
        publicJwk: pKeys.publicJwk,
        subscribedDeviceIds: ["offline-dev"]
      })
    );
    await ext2.next(isType("ack", "client.hello"));
    assert.equal(await closedCodePromise, 4009);

    // 3. DEVICE_OFFLINE includes structured deviceId
    ext2.ws.send(
      JSON.stringify({
        kind: "routed",
        fromRole: "client",
        fromId: "shared-tab",
        toRole: "daemon",
        toId: "offline-dev",
        envelope: { v: 2, iv: "AA", ct: "AA" }
      })
    );
    const offErr = await ext2.next(isType("error"));
    assert.equal(offErr.code, "DEVICE_OFFLINE");
    assert.equal(offErr.deviceId, "offline-dev");

    // 4. Unsubscribed daemon cannot route packets to client (`FORBIDDEN_ROUTE`)
    localDaemon.ws.send(
      JSON.stringify({
        kind: "control",
        type: "daemon.hello",
        deviceId: "rogue-dev",
        deviceName: "Rogue",
        platform: "linux",
        publicJwk: rogueKeys.publicJwk
      })
    );
    await localDaemon.next(isType("ack", "daemon.hello"));
    localDaemon.ws.send(
      JSON.stringify({
        kind: "routed",
        fromRole: "daemon",
        fromId: "rogue-dev",
        toRole: "client",
        toId: "shared-tab",
        envelope: { v: 2, iv: "AA", ct: "AA" }
      })
    );
    const routeErr = await localDaemon.next(isType("error"));
    assert.equal(routeErr.code, "FORBIDDEN_ROUTE");

    for (const s of [ext2, otherIp, localDaemon]) s.ws.close();
  } finally {
    await handle.close();
  }
});
