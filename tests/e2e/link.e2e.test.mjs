// End-to-end check of the phone <-> relay <-> daemon path using the real code of all three:
// the relay and daemon from their build output, and the PWA's connection layer bundled for Node.
// Run with `pnpm test:e2e` (builds first).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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

  // Minimal browser environment for the PWA connection layer.
  const store = new Map();
  globalThis.window = globalThis;
  globalThis.location = { protocol: "http:", host: `127.0.0.1:${port}`, search: "", hash: "" };
  globalThis.__AGY_LINK_BASE__ = "";
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => void store.set(k, String(v)),
    removeItem: (k) => void store.delete(k)
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) =>
    realFetch(typeof url === "string" && url.startsWith("/") ? `http://127.0.0.1:${port}${url}` : url, init);

  const pwa = await bundlePwaClient();
  const homeDir = path.join(tmp, "home");
  process.env.AGY_LINK_RELAY_URL = `ws://127.0.0.1:${port}/ws`;
  process.env.AGY_LINK_HOME = homeDir;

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
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(path.join(root, "apps/pwa/node_modules/.e2e-link-client.mjs"), { force: true });
  }
});
