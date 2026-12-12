/**
 * WebCrypto E2EE primitives shared identically by browser PWA and Node 20+ Daemon.
 * Algorithm: ECDH (P-256) + HKDF (SHA-256) + AES-256-GCM with AAD binding.
 */

export interface SerializedKeyPair {
  publicJwk: JsonWebKey;
  privateJwk: JsonWebKey;
}

export interface EncryptedEnvelope {
  v: 1;
  iv: string; // base64 (12 bytes)
  ct: string; // base64 (ciphertext + 16-byte GCM tag)
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("WebCrypto SubtleCrypto is unavailable in this environment");
  }
  return subtle;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function canonicalJwkString(jwk: JsonWebKey): string {
  return JSON.stringify({
    kty: jwk.kty ?? "",
    crv: jwk.crv ?? "",
    x: jwk.x ?? "",
    y: jwk.y ?? ""
  });
}

export async function generateIdentityKeyPair(): Promise<SerializedKeyPair> {
  const subtle = getSubtle();
  const keyPair = await subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const publicJwk = await subtle.exportKey("jwk", keyPair.publicKey);
  const privateJwk = await subtle.exportKey("jwk", keyPair.privateKey);
  // Strip private fields from publicJwk just in case
  const cleanPub: JsonWebKey = {
    kty: publicJwk.kty,
    crv: publicJwk.crv,
    x: publicJwk.x,
    y: publicJwk.y,
    ext: true
  };
  return { publicJwk: cleanPub, privateJwk };
}

export async function deriveSessionKey(
  myPrivateJwk: JsonWebKey,
  peerPublicJwk: JsonWebKey,
  contextInfo = "agy-link-e2ee-v1"
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const privateKey = await subtle.importKey(
    "jwk",
    myPrivateJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );
  const peerPublicKey = await subtle.importKey(
    "jwk",
    {
      kty: peerPublicJwk.kty,
      crv: peerPublicJwk.crv,
      x: peerPublicJwk.x,
      y: peerPublicJwk.y,
      ext: true
    },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  const sharedBits = await subtle.deriveBits(
    { name: "ECDH", public: peerPublicKey },
    privateKey,
    256
  );

  const hkdfKey = await subtle.importKey("raw", sharedBits, "HKDF", false, [
    "deriveKey"
  ]);

  const saltBytes = textEncoder.encode("agy-link-salt-v1");
  const infoBytes = textEncoder.encode(contextInfo);

  return subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: saltBytes,
      info: infoBytes
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/**
 * Symmetric human-verifiable safety code derived from both public keys.
 * Matches on both phone and desktop so MITM on the relay can be detected.
 */
export async function computeSafetyCode(
  pubA: JsonWebKey,
  pubB: JsonWebKey
): Promise<string> {
  const subtle = getSubtle();
  const pair = [canonicalJwkString(pubA), canonicalJwkString(pubB)].sort();
  const input = textEncoder.encode(`agy-link-safety:${pair[0]}|${pair[1]}`);
  const digest = new Uint8Array(await subtle.digest("SHA-256", input));
  const hex = Array.from(digest.slice(0, 4))
    .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
    .join("");
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}`;
}

export async function encryptEnvelope(
  aesKey: CryptoKey,
  payload: unknown,
  aad = ""
): Promise<EncryptedEnvelope> {
  const subtle = getSubtle();
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const plaintext = textEncoder.encode(JSON.stringify(payload));
  const aadBytes = textEncoder.encode(aad);
  const cipherBuffer = await subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(aadBytes),
      tagLength: 128
    },
    aesKey,
    toArrayBuffer(plaintext)
  );
  return {
    v: 1,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuffer))
  };
}

export async function decryptEnvelope<T = unknown>(
  aesKey: CryptoKey,
  envelope: EncryptedEnvelope,
  aad = ""
): Promise<T> {
  if (!envelope || envelope.v !== 1 || !envelope.iv || !envelope.ct) {
    throw new Error("Invalid encrypted envelope format");
  }
  const subtle = getSubtle();
  const iv = base64ToBytes(envelope.iv);
  const ct = base64ToBytes(envelope.ct);
  const aadBytes = textEncoder.encode(aad);

  const plainBuffer = await subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(aadBytes),
      tagLength: 128
    },
    aesKey,
    toArrayBuffer(ct)
  );
  const jsonText = textDecoder.decode(new Uint8Array(plainBuffer));
  return JSON.parse(jsonText) as T;
}
