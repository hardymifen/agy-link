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

test("enrollBiometricLock prefers non-discoverable residentKey 'discouraged' and verifyBiometricUnlock pins transports to ['internal']", async () => {
  const { enrollBiometricLock, verifyBiometricUnlock } = await import(
    "../src/store/webauthn-lock.ts"
  );
  const kp = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const spki = await webcrypto.subtle.exportKey("spki", kp.publicKey);
  const rawId = new Uint8Array([11, 22, 33, 44, 55, 66, 77, 88]).buffer;

  const store = new Map<string, string>();
  const createCalls: ResidentKeyRequirement[] = [];
  let capturedGetOptions: PublicKeyCredentialRequestOptions | null = null;

  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevLocalStorage = g.localStorage;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  try {
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      }
    };
    g.window = {
      PublicKeyCredential: function PublicKeyCredential() {},
      location: {
        hostname: "example.local",
        origin: "https://example.local"
      }
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        credentials: {
          create: async (opts: CredentialCreationOptions) => {
            const rk = opts.publicKey?.authenticatorSelection?.residentKey;
            if (rk) createCalls.push(rk);
            return {
              rawId,
              response: {
                getPublicKey: () => spki
              }
            };
          },
          get: async (opts: CredentialRequestOptions) => {
            capturedGetOptions = opts.publicKey ?? null;
            const challengeBytes = new Uint8Array(opts.publicKey!.challenge as Uint8Array);
            const clientDataJSON = new TextEncoder().encode(
              JSON.stringify({
                type: "webauthn.get",
                challenge: bufToB64u(challengeBytes),
                origin: "https://example.local"
              })
            );
            const rpHash = new Uint8Array(
              await webcrypto.subtle.digest(
                "SHA-256",
                new TextEncoder().encode("example.local")
              )
            );
            const authData = new Uint8Array(37);
            authData.set(rpHash, 0);
            authData[32] = 0x05; // UP + UV
            const cdHash = new Uint8Array(
              await webcrypto.subtle.digest("SHA-256", clientDataJSON)
            );
            const signedMsg = new Uint8Array(authData.length + cdHash.length);
            signedMsg.set(authData, 0);
            signedMsg.set(cdHash, authData.length);
            const p1363 = new Uint8Array(
              await webcrypto.subtle.sign(
                { name: "ECDSA", hash: "SHA-256" },
                kp.privateKey,
                signedMsg
              )
            );
            const encInt = (bytes: Uint8Array): number[] => {
              let idx = 0;
              while (idx < bytes.length - 1 && bytes[idx] === 0) idx += 1;
              const trimmed = Array.from(bytes.slice(idx));
              if (trimmed[0] & 0x80) trimmed.unshift(0x00);
              return [0x02, trimmed.length, ...trimmed];
            };
            const rPart = encInt(p1363.slice(0, 32));
            const sPart = encInt(p1363.slice(32, 64));
            const derSig = new Uint8Array([0x30, rPart.length + sPart.length, ...rPart, ...sPart]);
            return {
              rawId,
              response: {
                clientDataJSON: clientDataJSON.buffer,
                authenticatorData: authData.buffer,
                signature: derSig.buffer
              }
            };
          }
        }
      }
    });

    const enrolled = await enrollBiometricLock();
    assert.equal(enrolled.rpId, "example.local");
    assert.deepEqual(createCalls, ["discouraged"]);
    assert.equal(store.get("agy_link_last_unlocked_at_v1"), String(enrolled.createdAt));

    store.delete("agy_link_last_unlocked_at_v1");
    const verified = await verifyBiometricUnlock();
    assert.equal(verified, true);
    assert.ok(Number(store.get("agy_link_last_unlocked_at_v1")) > 0);
    assert.ok(capturedGetOptions);
    assert.deepEqual(
      (capturedGetOptions as PublicKeyCredentialRequestOptions).allowCredentials?.[0]?.transports,
      ["internal"]
    );

    // Fallback test: when "discouraged" rejects with NotSupportedError, enroll falls back to "preferred"
    createCalls.length = 0;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        credentials: {
          create: async (opts: CredentialCreationOptions) => {
            const rk = opts.publicKey?.authenticatorSelection?.residentKey;
            if (rk) createCalls.push(rk);
            if (rk === "discouraged") {
              const unsupported = new Error("Unsupported residentKey");
              unsupported.name = "NotSupportedError";
              throw unsupported;
            }
            return {
              rawId,
              response: {
                getPublicKey: () => spki
              }
            };
          },
          get: async () => null
        }
      }
    });
    const fallbackEnrolled = await enrollBiometricLock();
    assert.equal(fallbackEnrolled.rpId, "example.local");
    assert.deepEqual(createCalls, ["discouraged", "preferred"]);

    // Cancellation test: NotAllowedError must rethrow immediately without retrying "preferred"
    createCalls.length = 0;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        credentials: {
          create: async (opts: CredentialCreationOptions) => {
            const rk = opts.publicKey?.authenticatorSelection?.residentKey;
            if (rk) createCalls.push(rk);
            const cancelled = new Error("User cancelled");
            cancelled.name = "NotAllowedError";
            throw cancelled;
          },
          get: async () => null
        }
      }
    });
    await assert.rejects(() => enrollBiometricLock(), { name: "NotAllowedError" });
    assert.deepEqual(createCalls, ["discouraged"]);
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (prevLocalStorage === undefined) delete g.localStorage;
    else g.localStorage = prevLocalStorage;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
  }
});
