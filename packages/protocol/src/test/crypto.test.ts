import test from "node:test";
import assert from "node:assert/strict";
import {
  generateIdentityKeyPair,
  deriveSessionKey,
  computeSafetyCode,
  encryptEnvelope,
  decryptEnvelope,
  bytesToBase64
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

test("encryptEnvelope gzips large compressible payloads and stays backward compatible with raw frames", async () => {
  const a = await generateIdentityKeyPair();
  const b = await generateIdentityKeyPair();
  const keyA = await deriveSessionKey(a.privateJwk, b.publicJwk);
  const keyB = await deriveSessionKey(b.privateJwk, a.publicJwk);
  const aad = "agy-link:dev1:cli1";

  const largePayload = {
    kind: "rpc.res",
    reqId: "req-big",
    result: {
      items: Array.from({ length: 40 }, (_, i) => ({
        id: `turn-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: "这是用于端到端压缩测试的重复会话文本段落。".repeat(8)
      }))
    }
  };
  const rawJsonLen = new TextEncoder().encode(JSON.stringify(largePayload)).byteLength;
  const env = await encryptEnvelope(keyA, largePayload, aad, 2, { compress: true });
  assert.equal(env.v, 2);
  assert.ok(env.ct.length < rawJsonLen * 0.25, `expected compressed ct.length (${env.ct.length}) < 25% of ${rawJsonLen}`);

  const decoded = await decryptEnvelope<typeof largePayload>(keyB, env, aad);
  assert.deepEqual(decoded, largePayload);

  // Without the option nothing is compressed, so receivers that cannot gunzip stay compatible.
  const plainEnv = await encryptEnvelope(keyA, largePayload, aad, 2);
  assert.ok(plainEnv.ct.length > rawJsonLen, "default envelopes must not be compressed");
  assert.deepEqual(await decryptEnvelope<typeof largePayload>(keyB, plainEnv, aad), largePayload);

  // Simulate a legacy uncompressed AES-GCM envelope (without gzip pre-pass)
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const legacyObj = { kind: "legacy", note: "uncompressed-" + "x".repeat(1500) };
  const rawBytes = new TextEncoder().encode(JSON.stringify(legacyObj));
  const ctBuf = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad), tagLength: 128 },
    keyA,
    rawBytes
  );
  const decodedLegacy = await decryptEnvelope<typeof legacyObj>(
    keyB,
    { v: 1, iv: bytesToBase64(iv), ct: bytesToBase64(new Uint8Array(ctBuf)) },
    aad
  );
  assert.deepEqual(decodedLegacy, legacyObj);
});
