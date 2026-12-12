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
import {
  CAP_GZIP,
  SecureSession,
  localCapabilities,
  openHandshake,
  sealHandshake
} from "../session.js";

/**
 * Runs the handshake. `phoneCaps` / `desktopCaps` are what each side announces: `undefined`
 * stands for a build that predates capabilities and sends no `caps` field at all.
 */
async function pairOfSessions(
  phoneCaps: string[] | undefined = undefined,
  desktopCaps: string[] | undefined = undefined
) {
  const desktop = await generateIdentityKeyPair();
  const phone = await generateIdentityKeyPair();
  const phonePriv = await importPrivateKey(phone.privateJwk);
  const staticPhone = await deriveSessionKey(phonePriv, desktop.publicJwk);
  const staticDesktop = await deriveSessionKey(desktop.privateJwk, phone.publicJwk);

  const sid = randomToken(16);
  const ephC = await generateEphemeralKeyPair();
  const hello = await sealHandshake(
    staticPhone,
    { t: "hello", sid, eph: ephC.publicJwk, ...(phoneCaps ? { caps: phoneCaps } : {}) },
    "dev",
    "cli",
    "c2d"
  );
  const gotHello = await openHandshake(staticDesktop, hello, "dev", "cli", "c2d");
  assert.equal(gotHello.t, "hello");

  const ephD = await generateEphemeralKeyPair();
  const ack = await sealHandshake(
    staticDesktop,
    { t: "ack", sid, eph: ephD.publicJwk, ...(desktopCaps ? { caps: desktopCaps } : {}) },
    "dev",
    "cli",
    "d2c"
  );
  const gotAck = await openHandshake(staticPhone, ack, "dev", "cli", "d2c");
  assert.equal(gotAck.t, "ack");

  const client = await SecureSession.establish({
    role: "client",
    sid,
    deviceId: "dev",
    clientId: "cli",
    myEphemeralPrivate: ephC.privateKey,
    peerEphemeralPublic: ephD.publicJwk,
    peerCaps: gotAck.t === "ack" ? gotAck.caps : undefined
  });
  const daemon = await SecureSession.establish({
    role: "daemon",
    sid,
    deviceId: "dev",
    clientId: "cli",
    myEphemeralPrivate: ephD.privateKey,
    peerEphemeralPublic: ephC.publicJwk,
    peerCaps: gotHello.t === "hello" ? gotHello.caps : undefined
  });
  return { client, daemon, hello, gotHello, gotAck, staticPhone, staticDesktop };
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

const bigPayload = {
  kind: "rpc.res",
  items: Array.from({ length: 40 }, (_, i) => ({
    id: `turn-${i}`,
    content: "这是一段用于检验压缩协商的会话文本，重复出现以便能被明显压缩。".repeat(6)
  }))
};
const bigPayloadBytes = new TextEncoder().encode(JSON.stringify(bigPayload)).byteLength;
const ctBytes = (env: { ct: string }) => Math.floor((env.ct.length * 3) / 4);

test("compression is used only towards a peer that announced it can read it", async () => {
  assert.deepEqual(localCapabilities(), [CAP_GZIP], "this runtime has DecompressionStream");

  // Both sides are current builds: each compresses for the other.
  const both = await pairOfSessions(localCapabilities(), localCapabilities());
  assert.equal(both.client.compressesOutbound, true);
  assert.equal(both.daemon.compressesOutbound, true);
  const down = await both.daemon.seal(bigPayload);
  assert.ok(ctBytes(down) < bigPayloadBytes * 0.25, "frame to a capable peer is compressed");
  assert.deepEqual(await both.client.open(down), bigPayload);
  const up = await both.client.seal(bigPayload);
  assert.ok(ctBytes(up) < bigPayloadBytes * 0.25);
  assert.deepEqual(await both.daemon.open(up), bigPayload);

  // The phone is an older build (or a browser without DecompressionStream): it announces
  // nothing, so the desktop must send plain frames it can read. The phone may still compress
  // for the desktop, which did announce it.
  const oldPhone = await pairOfSessions(undefined, localCapabilities());
  assert.equal(oldPhone.daemon.compressesOutbound, false);
  assert.equal(oldPhone.client.compressesOutbound, true);
  const plainDown = await oldPhone.daemon.seal(bigPayload);
  assert.ok(ctBytes(plainDown) >= bigPayloadBytes, "frame to a peer without caps is not compressed");
  assert.deepEqual(await oldPhone.client.open(plainDown), bigPayload);

  // And the other way round: an older desktop gets plain frames from a current phone.
  const oldDesktop = await pairOfSessions(localCapabilities(), undefined);
  assert.equal(oldDesktop.client.compressesOutbound, false);
  const plainUp = await oldDesktop.client.seal(bigPayload);
  assert.ok(ctBytes(plainUp) >= bigPayloadBytes);
  assert.deepEqual(await oldDesktop.daemon.open(plainUp), bigPayload);
});

test("malformed capability lists count as none announced", async () => {
  const junk = await pairOfSessions(
    ["x".repeat(200), 7 as unknown as string, CAP_GZIP.toUpperCase()],
    "gzip" as unknown as string[]
  );
  assert.deepEqual(junk.gotHello.t === "hello" ? junk.gotHello.caps : null, ["GZIP"]);
  assert.equal(junk.gotAck.t === "ack" ? junk.gotAck.caps : null, undefined);
  assert.equal(junk.client.compressesOutbound, false);
  assert.equal(junk.daemon.compressesOutbound, false);
});

test("a revoked notice opens only with the pairing key, in its direction, for its session id", async () => {
  const desktop = await generateIdentityKeyPair();
  const phone = await generateIdentityKeyPair();
  const desktopKey = await deriveSessionKey(desktop.privateJwk, phone.publicJwk);
  const phoneKey = await deriveSessionKey(phone.privateJwk, desktop.publicJwk);
  const sid = randomToken(16);

  const notice = await sealHandshake(desktopKey, { t: "revoked", sid }, "dev", "cli", "d2c");
  assert.deepEqual(await openHandshake(phoneKey, notice, "dev", "cli", "d2c"), {
    t: "revoked",
    sid
  });

  // Not for another phone or computer, and a phone's own frame cannot be bounced back as one.
  await assert.rejects(() => openHandshake(phoneKey, notice, "dev", "other-cli", "d2c"));
  await assert.rejects(() => openHandshake(phoneKey, notice, "other-dev", "cli", "d2c"));
  await assert.rejects(() => openHandshake(phoneKey, notice, "dev", "cli", "c2d"));

  // The relay does not have the pairing key, so it cannot make one.
  const stranger = await generateIdentityKeyPair();
  const strangerKey = await deriveSessionKey(stranger.privateJwk, phone.publicJwk);
  const forged = await sealHandshake(strangerKey, { t: "revoked", sid }, "dev", "cli", "d2c");
  await assert.rejects(() => openHandshake(phoneKey, forged, "dev", "cli", "d2c"));

  // A notice without a usable session id is refused outright.
  const noSid = await sealHandshake(
    desktopKey,
    { t: "revoked", sid: "" } as never,
    "dev",
    "cli",
    "d2c"
  );
  await assert.rejects(() => openHandshake(phoneKey, noSid, "dev", "cli", "d2c"), /Malformed/);
});
