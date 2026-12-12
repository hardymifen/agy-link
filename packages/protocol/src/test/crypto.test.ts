import test from "node:test";
import assert from "node:assert/strict";
import {
  generateIdentityKeyPair,
  deriveSessionKey,
  computeSafetyCode,
  encryptEnvelope,
  decryptEnvelope
} from "../crypto.js";

test("ECDH + HKDF + AES-GCM roundtrip across two peers", async () => {
  const desktop = await generateIdentityKeyPair();
  const phone = await generateIdentityKeyPair();

  const desktopKey = await deriveSessionKey(desktop.privateJwk, phone.publicJwk);
  const phoneKey = await deriveSessionKey(phone.privateJwk, desktop.publicJwk);

  const safetyA = await computeSafetyCode(desktop.publicJwk, phone.publicJwk);
  const safetyB = await computeSafetyCode(phone.publicJwk, desktop.publicJwk);
  assert.equal(safetyA, safetyB);
  assert.match(safetyA, /^[0-9A-F]{5}-[0-9A-F]{5}-[0-9A-F]{5}$/);

  const aad = "agy-link:dev1:cli1";
  const secretMsg = { kind: "rpc.req", reqId: "1", method: "session.prompt", params: { text: "你好 Antigravity" } };
  const envelope = await encryptEnvelope(phoneKey, secretMsg, aad);

  assert.equal(envelope.v, 1);
  assert.ok(envelope.ct.length > 0);

  const decrypted = await decryptEnvelope<typeof secretMsg>(desktopKey, envelope, aad);
  assert.deepEqual(decrypted, secretMsg);
});

test("decrypt rejects tampered AAD or tampered ciphertext", async () => {
  const a = await generateIdentityKeyPair();
  const b = await generateIdentityKeyPair();
  const keyA = await deriveSessionKey(a.privateJwk, b.publicJwk);
  const keyB = await deriveSessionKey(b.privateJwk, a.publicJwk);

  const env = await encryptEnvelope(keyA, { hello: "world" }, "aad-1");

  await assert.rejects(() => decryptEnvelope(keyB, env, "aad-2"));

  const tampered = { ...env, ct: env.ct.slice(0, -4) + "AAAA" };
  await assert.rejects(() => decryptEnvelope(keyB, tampered, "aad-1"));
});
