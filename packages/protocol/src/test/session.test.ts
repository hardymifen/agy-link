import test from "node:test";
import assert from "node:assert/strict";
import {
  computeHelloProof,
  computePairProof,
  deriveSessionKey,
  generateEphemeralKeyPair,
  generateIdentityKeyPair,
  importPrivateKey,
  randomToken
} from "../crypto.js";
import { SecureSession, openHandshake, sealHandshake } from "../session.js";

async function pairOfSessions() {
  const desktop = await generateIdentityKeyPair();
  const phone = await generateIdentityKeyPair();
  const phonePriv = await importPrivateKey(phone.privateJwk);
  const staticPhone = await deriveSessionKey(phonePriv, desktop.publicJwk);
  const staticDesktop = await deriveSessionKey(desktop.privateJwk, phone.publicJwk);

  const sid = randomToken(16);
  const ephC = await generateEphemeralKeyPair();
  const hello = await sealHandshake(staticPhone, { t: "hello", sid, eph: ephC.publicJwk }, "dev", "cli", "c2d");
  const gotHello = await openHandshake(staticDesktop, hello, "dev", "cli", "c2d");
  assert.equal(gotHello.t, "hello");

  const ephD = await generateEphemeralKeyPair();
  const ack = await sealHandshake(staticDesktop, { t: "ack", sid, eph: ephD.publicJwk }, "dev", "cli", "d2c");
  const gotAck = await openHandshake(staticPhone, ack, "dev", "cli", "d2c");
  assert.equal(gotAck.t, "ack");

  const client = await SecureSession.establish({
    role: "client",
    sid,
    deviceId: "dev",
    clientId: "cli",
    myEphemeralPrivate: ephC.privateKey,
    peerEphemeralPublic: ephD.publicJwk
  });
  const daemon = await SecureSession.establish({
    role: "daemon",
    sid,
    deviceId: "dev",
    clientId: "cli",
    myEphemeralPrivate: ephD.privateKey,
    peerEphemeralPublic: ephC.publicJwk
  });
  return { client, daemon, hello, staticPhone, staticDesktop };
}

test("session roundtrip in both directions", async () => {
  const { client, daemon } = await pairOfSessions();
  const up = await client.seal({ hello: "桌面" });
  assert.equal(up.v, 2);
  assert.equal(up.k, "d");
  assert.deepEqual(await daemon.open(up), { hello: "桌面" });
  const down = await daemon.seal({ ok: true });
  assert.deepEqual(await client.open(down), { ok: true });
});

test("replayed, reflected and re-numbered frames are rejected", async () => {
  const { client, daemon } = await pairOfSessions();
  const f1 = await client.seal({ n: 1 });
  const f2 = await client.seal({ n: 2 });
  // out-of-order delivery inside the window is fine
  assert.deepEqual(await daemon.open(f2), { n: 2 });
  assert.deepEqual(await daemon.open(f1), { n: 1 });
  await assert.rejects(() => daemon.open(f1), /Replayed/);
  await assert.rejects(() => daemon.open(f2), /Replayed/);
  // a frame cannot be bounced back to the side that sent it
  await assert.rejects(() => client.open(f1));
  // changing the visible counter breaks authentication
  const f3 = await client.seal({ n: 3 });
  await assert.rejects(() => daemon.open({ ...f3, n: 99 }));
  assert.deepEqual(await daemon.open(f3), { n: 3 });
});

test("frames from another session do not decrypt", async () => {
  const a = await pairOfSessions();
  const b = await pairOfSessions();
  const frame = await a.client.seal({ x: 1 });
  await assert.rejects(() => b.daemon.open(frame));
  await assert.rejects(() => b.daemon.open({ ...frame, s: b.daemon.sid }));
});

test("handshake frames are bound to direction and peer ids", async () => {
  const { hello, staticDesktop, staticPhone } = await pairOfSessions();
  await assert.rejects(() => openHandshake(staticPhone, hello, "dev", "cli", "d2c"));
  await assert.rejects(() => openHandshake(staticDesktop, hello, "dev", "other", "c2d"));
});

test("pair proof depends on code, secret and keys", async () => {
  const desktop = await generateIdentityKeyPair();
  const phone = await generateIdentityKeyPair();
  const base = {
    code: "123456",
    secret: "s3cret",
    clientId: "cli",
    clientPublicJwk: phone.publicJwk,
    devicePublicJwk: desktop.publicJwk
  };
  const fromPhone = await computePairProof(phone.privateJwk, desktop.publicJwk, base);
  const fromDesktop = await computePairProof(desktop.privateJwk, phone.publicJwk, base);
  assert.equal(fromPhone, fromDesktop);
  const wrongCode = await computePairProof(desktop.privateJwk, phone.publicJwk, { ...base, code: "654321" });
  const noSecret = await computePairProof(desktop.privateJwk, phone.publicJwk, { ...base, secret: "" });
  assert.notEqual(fromPhone, wrongCode);
  assert.notEqual(fromPhone, noSecret);
  // an attacker with its own key cannot produce the proof for the phone's key
  const mallory = await generateIdentityKeyPair();
  const forged = await computePairProof(mallory.privateJwk, desktop.publicJwk, base);
  assert.notEqual(fromPhone, forged);
});

test("hello proof is verifiable by the challenger only for the right key", async () => {
  const peer = await generateIdentityKeyPair();
  const challenge = await generateEphemeralKeyPair();
  const nonce = randomToken(16);
  const proof = await computeHelloProof(peer.privateJwk, challenge.publicJwk, nonce, "daemon", "dev-1");
  const expected = await computeHelloProof(challenge.privateKey, peer.publicJwk, nonce, "daemon", "dev-1");
  assert.equal(proof, expected);
  const other = await generateIdentityKeyPair();
  const wrong = await computeHelloProof(challenge.privateKey, other.publicJwk, nonce, "daemon", "dev-1");
  assert.notEqual(proof, wrong);
});
