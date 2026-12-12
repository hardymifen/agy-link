import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { b64uToBuf, bufToB64u, derSigToP1363 } from "../src/store/webauthn-lock.ts";

test("bufToB64u and b64uToBuf roundtrip arbitrary bytes", () => {
  const sample = new Uint8Array([0, 1, 2, 253, 254, 255, 42, 99]);
  const enc = bufToB64u(sample);
  assert.equal(enc.includes("="), false);
  assert.equal(enc.includes("+"), false);
  assert.equal(enc.includes("/"), false);
  assert.deepEqual(b64uToBuf(enc), sample);
});

test("derSigToP1363 converts DER ECDSA signature with padding and verifies with WebCrypto", async () => {
  const kp = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const msg = new TextEncoder().encode("agy-link-webauthn-test");
  const p1363 = new Uint8Array(
    await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, msg)
  );
  // Build canonical DER from P1363 (r || s)
  const encInt = (bytes: Uint8Array): number[] => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i += 1;
    const trimmed = Array.from(bytes.slice(i));
    if (trimmed[0] & 0x80) trimmed.unshift(0x00);
    return [0x02, trimmed.length, ...trimmed];
  };
  const rPart = encInt(p1363.slice(0, 32));
  const sPart = encInt(p1363.slice(32, 64));
  const der = new Uint8Array([0x30, rPart.length + sPart.length, ...rPart, ...sPart]);

  const roundtripped = derSigToP1363(der);
  assert.deepEqual(roundtripped, p1363);

  const ok = await webcrypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    kp.publicKey,
    roundtripped,
    msg
  );
  assert.equal(ok, true);
});
