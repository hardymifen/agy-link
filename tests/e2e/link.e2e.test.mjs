// End-to-end check of the phone <-> relay <-> daemon path using the real code of all three:
// the relay and daemon from their build output, and the PWA's connection layer bundled for Node.
// Run with `pnpm test:e2e` (builds first).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-"));

async function bundlePwaClient() {
  const pwaRequire = createRequire(path.join(root, "apps/pwa/package.json"));
  const viteRequire = createRequire(pwaRequire.resolve("vite"));
  const esbuild = viteRequire("esbuild");
  // Next to the sources so the bundle's bare imports (zod) resolve like the app's own.
  const outfile = path.join(root, "apps/pwa/node_modules/.e2e-link-client.mjs");
  await esbuild.build({
    stdin: {
      contents:
        'export * from "./src/store/link-client.ts"; export * from "./src/store/crypto-store.ts";',
      resolveDir: path.join(root, "apps/pwa"),
      loader: "ts"
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    outfile,
    logLevel: "silent"
  });
  return import(pathToFileURL(outfile).href + `?t=${Date.now()}`);
}

const nativeFetch = globalThis.fetch;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Minimal browser environment for the PWA connection layer, pointed at `port`. */
function installBrowserEnv(port) {
  const store = new Map();
  globalThis.window = globalThis;
  globalThis.location = { protocol: "http:", host: `127.0.0.1:${port}`, search: "", hash: "" };
  globalThis.__AGY_LINK_BASE__ = "";
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => void store.set(k, String(v)),
    removeItem: (k) => void store.delete(k)
  };
  globalThis.fetch = (url, init) =>
    nativeFetch(
      typeof url === "string" && url.startsWith("/") ? `http://127.0.0.1:${port}${url}` : url,
      init
    );
}

/**
 * A TCP proxy in front of the relay for the phone to connect through. `freeze()` stops all
 * traffic on the connections that exist at that moment without closing them: what a phone is
 * left with after a network switch or a long sleep. Connections made afterwards work normally.
 */
async function startFreezableProxy(targetPort) {
  const pairs = [];
  let bytesToPhone = 0;
  const server = net.createServer((c) => {
    const u = net.connect(targetPort, "127.0.0.1");
    const pair = { c, u, frozen: false };
    pairs.push(pair);
    c.on("data", (d) => {
      if (!pair.frozen) u.write(d);
    });
    u.on("data", (d) => {
      if (pair.frozen) return;
      bytesToPhone += d.length;
      c.write(d);
    });
    c.on("error", () => u.destroy());
    u.on("error", () => c.destroy());
    c.on("close", () => u.destroy());
    u.on("close", () => c.destroy());
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: server.address().port,
    bytesToPhone: () => bytesToPhone,
    freeze: () => {
      for (const p of pairs) p.frozen = true;
    },
    close: async () => {
      for (const p of pairs) {
        p.c.destroy();
        p.u.destroy();
      }
      await new Promise((r) => server.close(r));
    }
  };
}

function until(check, what, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let v;
      try {
        v = check();
      } catch (err) {
        reject(err);
        return;
      }
      if (v) return resolve(v);
      if (Date.now() - started > timeoutMs) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(tick, 25);
    };
    tick();
  });
}

test("phone pairs (QR and typed code), talks over a secure session and survives a daemon restart", async () => {
  const { createRelayServer } = await import(
    pathToFileURL(path.join(root, "apps/relay/dist/server.js")).href
  );
  const { DaemonRuntime } = await import(
    pathToFileURL(path.join(root, "apps/daemon/dist/daemon-runtime.js")).href
  );

  const relay = createRelayServer({ port: 0, host: "127.0.0.1", pwaDistDir: path.join(tmp, "no-dist") });
  await new Promise((r) => relay.server.listen(0, "127.0.0.1", r));
  const port = relay.server.address().port;

  installBrowserEnv(port);

  const pwa = await bundlePwaClient();
  const homeDir = path.join(tmp, "home");
  const brainDir = path.join(tmp, "brain");
  fs.mkdirSync(brainDir, { recursive: true });
  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  process.env.AGY_LINK_RELAY_URL = `ws://127.0.0.1:${port}/ws`;
  process.env.AGY_LINK_HOME = homeDir;
  process.env.AGY_BRAIN_DIR = brainDir;

  let daemon = new DaemonRuntime(homeDir);
  const profile = await pwa.loadOrCreateClientProfile();
  assert.equal(profile.privateKey.extractable, false, "identity key must not be extractable");
  const client = new pwa.AgyLinkClient(profile);
  const events = [];
  client.onEvent((deviceId, event) => events.push(event));

  try {
    const info = await daemon.start({ disableAcp: true });
    await until(() => relay.hub.getOnlineDaemonCount() === 1, "daemon online at relay");
    client.connect();

    // --- 1. A typed code alone must not pair without confirmation on the computer ---
    const typed = await daemon.requestPairingCode();
    let shownSafetyCode = "";
    const typedPairing = client.pairWithCode(typed.code, (p) => {
      if (p.stage === "await-confirm") shownSafetyCode = p.safetyCode;
    });
    const status = await until(() => {
      const st = daemon.getPairStatus();
      return st.state === "confirm" ? st : null;
    }, "daemon to ask for confirmation");
    assert.equal(daemon.identity.pairedClients.length, 0, "not paired before confirmation");
    await until(() => shownSafetyCode, "phone to show the safety code");
    assert.equal(shownSafetyCode, status.safetyCode, "both sides show the same safety code");
    assert.equal(daemon.confirmPendingPair(true), true);
    const pairedTyped = await typedPairing;
    assert.equal(pairedTyped.deviceId, info.deviceId);
    assert.equal(daemon.identity.pairedClients.length, 1);

    client.setDevices([pairedTyped]);
    const pong = await client.call(info.deviceId, "device.ping");
    assert.ok(pong && typeof pong === "object");

    // --- 2. Daemon -> phone events flow over the session ---
    await daemon.broadcastEvent("sessions.changed", { ts: 1 });
    await until(() => events.includes("sessions.changed"), "event delivery");

    // --- 3. Scanned QR pairs straight away (re-pairing the same phone) ---
    const qr = await daemon.requestPairingCode();
    const link = `http://127.0.0.1:${port}/?pair=${qr.code}#ps=${qr.secret}&fp=${qr.keyFingerprint}`;
    assert.equal(pwa.rememberPairLink(link), qr.code);
    const pairedQr = await client.pairWithCode(qr.code);
    assert.equal(daemon.getPairStatus().state, "paired");
    assert.equal(daemon.identity.pairedClients.length, 1);
    client.setDevices([pairedQr]);
    await client.call(info.deviceId, "device.ping");

    // --- 4. A QR whose fingerprint does not match the relay's answer is refused by the phone ---
    const qr2 = await daemon.requestPairingCode();
    pwa.rememberPairLink(
      `http://127.0.0.1:${port}/?pair=${qr2.code}#ps=${qr2.secret}&fp=${"A".repeat(22)}`
    );
    await assert.rejects(() => client.pairWithCode(qr2.code), /指纹/);
    assert.equal(daemon.getPairStatus().state, "waiting", "the code was not even claimed");

    // --- 5. After a daemon restart the phone re-handshakes transparently ---
    await daemon.stop();
    await until(() => relay.hub.getOnlineDaemonCount() === 0, "daemon offline");
    daemon = new DaemonRuntime(homeDir);
    await daemon.start({ disableAcp: true });
    await until(() => relay.hub.getOnlineDaemonCount() === 1, "daemon back online");
    const again = await client.call(info.deviceId, "device.ping");
    assert.ok(again && typeof again === "object");

    // --- 6. Unpairing on the computer cuts the phone off ---
    daemon.revokeClientAuth(profile.clientId);
    await assert.rejects(() => client.call(info.deviceId, "device.ping", {}, 1500));
  } finally {
    client.destroy();
    await daemon.stop();
    await relay.close();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(path.join(root, "apps/pwa/node_modules/.e2e-link-client.mjs"), { force: true });
  }
});

test("compression is negotiated end to end, and a dead-but-open connection is replaced quickly", async () => {
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-"));
  const { createRelayServer } = await import(
    pathToFileURL(path.join(root, "apps/relay/dist/server.js")).href
  );
  const { DaemonRuntime } = await import(
    pathToFileURL(path.join(root, "apps/daemon/dist/daemon-runtime.js")).href
  );
  const relay = createRelayServer({ port: 0, host: "127.0.0.1", pwaDistDir: path.join(tmp2, "no-dist") });
  await new Promise((r) => relay.server.listen(0, "127.0.0.1", r));
  const relayPort = relay.server.address().port;
  const proxy = await startFreezableProxy(relayPort);
  installBrowserEnv(proxy.port);

  const pwa = await bundlePwaClient();
  const homeDir = path.join(tmp2, "home");
  const brainDir = path.join(tmp2, "brain");
  fs.mkdirSync(brainDir, { recursive: true });
  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  process.env.AGY_LINK_RELAY_URL = `ws://127.0.0.1:${relayPort}/ws`;
  process.env.AGY_LINK_HOME = homeDir;
  process.env.AGY_BRAIN_DIR = brainDir;
  const daemon = new DaemonRuntime(homeDir);
  const profile = await pwa.loadOrCreateClientProfile();
  const client = new pwa.AgyLinkClient(profile);
  const received = [];
  client.onEvent((deviceId, event, data) => received.push({ event, data }));

  try {
    const info = await daemon.start({ disableAcp: true });
    await until(() => relay.hub.getOnlineDaemonCount() === 1, "daemon online at relay");
    client.connect();
    const qr = await daemon.requestPairingCode();
    pwa.rememberPairLink(
      `http://127.0.0.1:${proxy.port}/?pair=${qr.code}#ps=${qr.secret}&fp=${qr.keyFingerprint}`
    );
    client.setDevices([await client.pairWithCode(qr.code)]);
    await client.call(info.deviceId, "device.ping");

    // --- 1. Both ends announced gzip in the handshake, so both compress for each other ---
    assert.equal(client.sessions.get(info.deviceId).session.compressesOutbound, true);
    assert.equal(daemon.clientSessions.get(profile.clientId).current.compressesOutbound, true);
    // A long request travels compressed phone -> computer and is understood there.
    const pong = await client.call(info.deviceId, "device.ping", {
      pad: "手机发往电脑的一条很长的请求。".repeat(400)
    });
    assert.ok(pong && typeof pong === "object");
    // A long event travels compressed computer -> phone and arrives intact.
    const text = "电脑发往手机的一条很长的事件内容。".repeat(1500);
    const wireBefore = proxy.bytesToPhone();
    await daemon.broadcastEvent("probe.big", { text });
    const got = await until(() => received.find((e) => e.event === "probe.big"), "large event");
    assert.equal(got.data.text, text);
    const wireBytes = proxy.bytesToPhone() - wireBefore;
    assert.ok(
      wireBytes < Buffer.byteLength(text) / 4,
      `expected the event to be compressed on the wire (${wireBytes} bytes for ${Buffer.byteLength(text)})`
    );

    // --- 2. The connection dies silently while a request is pending ---
    // Recently heard from (within the limit passed here): it gets the benefit of the doubt, in
    // case a large reply is still downloading, but only until the silence reaches the limit.
    await sleep(6000); // past the "heard from the relay a moment ago" shortcut
    proxy.freeze();
    let t0 = Date.now();
    let answered = client.call(info.deviceId, "device.ping", {}, 40_000).then(() => Date.now() - t0);
    assert.equal(await client.ensureAliveAndResume(600, 10_000), true);
    const afterGrace = await answered;
    assert.ok(afterGrace > 2000, `should have waited for the silence limit, answered after ${afterGrace} ms`);
    assert.ok(afterGrace < 15_000, `a dead link must not linger, answered after ${afterGrace} ms`);

    // Already silent for longer than the limit (the usual case after the app was in the
    // background): replaced at once.
    await sleep(6000);
    proxy.freeze();
    t0 = Date.now();
    answered = client.call(info.deviceId, "device.ping", {}, 40_000).then(() => Date.now() - t0);
    assert.equal(await client.ensureAliveAndResume(600, 3000), true);
    const immediate = await answered;
    assert.ok(immediate < 5000, `expected an immediate reconnect, answered after ${immediate} ms`);
  } finally {
    client.destroy();
    await daemon.stop();
    await proxy.close();
    await relay.close();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp2, { recursive: true, force: true });
    fs.rmSync(path.join(root, "apps/pwa/node_modules/.e2e-link-client.mjs"), { force: true });
  }
});

test("pending approvals survive a reconnect, and a removed pairing is announced to the phone", async () => {
  const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-"));
  const { createRelayServer } = await import(
    pathToFileURL(path.join(root, "apps/relay/dist/server.js")).href
  );
  const { DaemonRuntime } = await import(
    pathToFileURL(path.join(root, "apps/daemon/dist/daemon-runtime.js")).href
  );
  const relay = createRelayServer({ port: 0, host: "127.0.0.1", pwaDistDir: path.join(tmp3, "no-dist") });
  await new Promise((r) => relay.server.listen(0, "127.0.0.1", r));
  const port = relay.server.address().port;
  installBrowserEnv(port);

  const pwa = await bundlePwaClient();
  const homeDir = path.join(tmp3, "home");
  const brainDir = path.join(tmp3, "brain");
  fs.mkdirSync(brainDir, { recursive: true });
  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  process.env.AGY_LINK_RELAY_URL = `ws://127.0.0.1:${port}/ws`;
  process.env.AGY_LINK_HOME = homeDir;
  process.env.AGY_BRAIN_DIR = brainDir;
  const daemon = new DaemonRuntime(homeDir);
  const profile = await pwa.loadOrCreateClientProfile();
  let client = new pwa.AgyLinkClient(profile);
  const received = [];
  const revoked = [];
  client.onEvent((deviceId, event, data) => received.push({ event, data }));
  client.onRevoked((deviceId) => revoked.push(deviceId));
  const pairByQr = async (c) => {
    const qr = await daemon.requestPairingCode();
    pwa.rememberPairLink(
      `http://127.0.0.1:${port}/?pair=${qr.code}#ps=${qr.secret}&fp=${qr.keyFingerprint}`
    );
    return c.pairWithCode(qr.code);
  };

  try {
    const info = await daemon.start({ disableAcp: true });
    await until(() => relay.hub.getOnlineDaemonCount() === 1, "daemon online at relay");
    client.connect();
    const paired = await pairByQr(client);
    client.setDevices([paired]);
    await client.call(info.deviceId, "device.ping");

    // --- 1. A request announced while the phone was not listening can still be fetched ---
    const pending = new Map();
    const request = {
      requestId: "req-1",
      sessionId: "11111111-1111-4111-8111-111111111111",
      title: "运行命令",
      commandOrPath: "pnpm install",
      options: [{ optionId: "allow_once", name: "允许一次", kind: "allow_once" }],
      createdAt: Date.now()
    };
    pending.set(request.requestId, request);
    daemon.acpBridges.set("e2e", {
      isRunningSession: () => false,
      stop: () => undefined,
      listPendingPermissions: () => Array.from(pending.values()),
      respondPermission(requestId, optionId) {
        const ev = pending.get(requestId);
        if (!ev) return false;
        pending.delete(requestId);
        void daemon.broadcastEvent("permission.resolved", {
          requestId,
          sessionId: ev.sessionId,
          outcome: optionId ? "selected" : "cancelled"
        });
        return true;
      }
    });
    const listed = await client.call(info.deviceId, "permission.list", {});
    assert.deepEqual(listed.pending, [request]);
    const answer = await client.call(info.deviceId, "permission.respond", {
      requestId: "req-1",
      optionId: "allow_once"
    });
    assert.equal(answer.ok, true);
    const settled = await until(
      () => received.find((e) => e.event === "permission.resolved"),
      "permission.resolved event"
    );
    assert.deepEqual(settled.data, {
      requestId: "req-1",
      sessionId: request.sessionId,
      outcome: "selected"
    });
    assert.deepEqual((await client.call(info.deviceId, "permission.list", {})).pending, []);

    // --- 2. The computer removes the pairing while the phone is connected ---
    assert.equal(await daemon.removePairedClient(profile.clientId), true);
    await until(() => revoked.includes(info.deviceId), "revoked notice for the connected phone");
    assert.equal(client.isRevoked(info.deviceId), true);
    let t0 = Date.now();
    await assert.rejects(() => client.call(info.deviceId, "device.ping", {}, 20_000), /取消这台手机的配对/);
    assert.ok(Date.now() - t0 < 1000, "a removed pairing fails at once instead of timing out");

    // --- 3. The phone was away: a freshly started app learns it on its first attempt ---
    client.destroy();
    client = new pwa.AgyLinkClient(profile);
    const revokedLater = [];
    client.onRevoked((deviceId) => revokedLater.push(deviceId));
    client.setDevices([paired]);
    client.connect();
    t0 = Date.now();
    await assert.rejects(() => client.call(info.deviceId, "device.ping", {}, 20_000), /取消这台手机的配对/);
    assert.ok(Date.now() - t0 < 8000, `expected a prompt answer, took ${Date.now() - t0} ms`);
    assert.deepEqual(revokedLater, [info.deviceId]);

    // --- 4. Pairing again clears it on both sides ---
    const again = await pairByQr(client);
    assert.equal(client.isRevoked(info.deviceId), false);
    client.setDevices([again]);
    assert.ok(await client.call(info.deviceId, "device.ping"));
    assert.equal((daemon.identity.revokedClients ?? []).length, 0);
  } finally {
    client.destroy();
    await daemon.stop();
    await relay.close();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp3, { recursive: true, force: true });
    fs.rmSync(path.join(root, "apps/pwa/node_modules/.e2e-link-client.mjs"), { force: true });
  }
});
