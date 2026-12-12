import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import {
  generateIdentityKeyPair,
  deriveSessionKey,
  encryptEnvelope,
  decryptEnvelope,
  buildRoutedAad
} from "@agy-link/protocol";
import { createRelayServer } from "../server.js";

function onceMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ws timeout")), 5000);
    ws.once("message", (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
    });
  });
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

    const daemonWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => daemonWs.once("open", resolve));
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
    const dHelloAck = await onceMessage(daemonWs);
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
    const regAck = await onceMessage(daemonWs);
    assert.equal(regAck.ok, true);

    // 3. Peek pair info over HTTP
    const peekRes = await fetch(`${baseUrl}/api/pair/998877`);
    assert.equal(peekRes.status, 200);
    const peekJson = (await peekRes.json()) as { deviceId: string };
    assert.equal(peekJson.deviceId, "dev-mac");

    // 4. Connect phone client & claim pairing
    const phoneWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => phoneWs.once("open", resolve));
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
    await onceMessage(phoneWs);

    const daemonPairPromise = onceMessage(daemonWs);
    const phoneClaimPromise = onceMessage(phoneWs);
    phoneWs.send(
      JSON.stringify({
        kind: "control",
        type: "pair.claim",
        code: "998877",
        clientId: "phone-1",
        clientName: "iPhone",
        publicJwk: phoneKeys.publicJwk
      })
    );

    const daemonPairEvent = await daemonPairPromise;
    const phoneClaimAck = await phoneClaimPromise;
    assert.equal(daemonPairEvent.type, "pair.accepted");
    assert.equal(phoneClaimAck.ok, true);

    // 5. E2EE routed message through relay
    const dAes = await deriveSessionKey(daemonKeys.privateJwk, phoneKeys.publicJwk);
    const pAes = await deriveSessionKey(phoneKeys.privateJwk, daemonKeys.publicJwk);
    const aad = buildRoutedAad("dev-mac", "phone-1");

    const env = await encryptEnvelope(pAes, { kind: "rpc.req", reqId: "r1", method: "device.ping" }, aad);
    const daemonRx = onceMessage(daemonWs);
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

    daemonWs.close();
    phoneWs.close();
  } finally {
    await handle.close();
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }
});
