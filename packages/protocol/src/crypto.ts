/**
 * WebCrypto E2EE primitives shared identically by browser PWA and Node 20+ Daemon.
 * Algorithm: ECDH (P-256) + HKDF (SHA-256) + AES-256-GCM with AAD binding.
 */

export interface SerializedKeyPair {
  publicJwk: JsonWebKey;
  privateJwk: JsonWebKey;
}

export interface EncryptedEnvelope {
  /** 1 = legacy static-key frame (no longer accepted), 2 = session/handshake frame. */
  v: 1 | 2;
  iv: string; // base64 (12 bytes)
  ct: string; // base64 (ciphertext + 16-byte GCM tag)
  /** v2 only: "hs" handshake frame (static key) or "d" data frame (session key). */
  k?: "hs" | "d";
  /** v2 data frames: session id chosen by the phone. */
  s?: string;
  /** v2 data frames: per-direction message counter, bound into the AAD. */
  n?: number;
}

/** A private identity key: a (non-extractable) CryptoKey, or the legacy exported JWK. */
export type PrivateKeyLike = CryptoKey | JsonWebKey;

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

function isCryptoKey(v: PrivateKeyLike): v is CryptoKey {
  return typeof (v as CryptoKey).type === "string" && "algorithm" in (v as object);
}

/** Import an ECDH P-256 private JWK. Non-extractable unless asked otherwise. */
export async function importPrivateKey(
  privateJwk: JsonWebKey,
  extractable = false
): Promise<CryptoKey> {
  return getSubtle().importKey(
    "jwk",
    privateJwk,
    { name: "ECDH", namedCurve: "P-256" },
    extractable,
    ["deriveBits"]
  );
}

function assertP256Public(jwk: JsonWebKey): void {
  if (
    !jwk ||
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    typeof jwk.x !== "string" ||
    typeof jwk.y !== "string" ||
    jwk.x.length > 64 ||
    jwk.y.length > 64
  ) {
    throw new Error("Invalid P-256 public key");
  }
}

/** Raw ECDH shared secret (256 bits). WebCrypto validates that the peer point is on the curve. */
export async function ecdhSharedBits(
  myPrivate: PrivateKeyLike,
  peerPublicJwk: JsonWebKey
): Promise<ArrayBuffer> {
  const subtle = getSubtle();
  assertP256Public(peerPublicJwk);
  const privateKey = isCryptoKey(myPrivate) ? myPrivate : await importPrivateKey(myPrivate);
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
  return subtle.deriveBits({ name: "ECDH", public: peerPublicKey }, privateKey, 256);
}

/** Fresh ECDH key pair for one session; the private half never leaves WebCrypto. */
export async function generateEphemeralKeyPair(): Promise<{
  publicJwk: JsonWebKey;
  privateKey: CryptoKey;
}> {
  const subtle = getSubtle();
  const kp = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
    "deriveBits"
  ]);
  const pub = await subtle.exportKey("jwk", kp.publicKey);
  return {
    publicJwk: { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y, ext: true },
    privateKey: kp.privateKey
  };
}

export function randomToken(bytes = 16): string {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  return bytesToBase64(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Stable short identifier of a public key (first 16 bytes of SHA-256, base64url). */
export async function publicKeyThumbprint(jwk: JsonWebKey): Promise<string> {
  const digest = new Uint8Array(
    await getSubtle().digest("SHA-256", textEncoder.encode(canonicalJwkString(jwk)))
  );
  return bytesToBase64(digest.slice(0, 16))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function hmacFromSecret(
  secret: ArrayBuffer,
  salt: string,
  info: string,
  message: string
): Promise<string> {
  const subtle = getSubtle();
  const hkdfKey = await subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  const macKey = await subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(textEncoder.encode(salt)),
      info: toArrayBuffer(textEncoder.encode(info))
    },
    hkdfKey,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"]
  );
  const sig = await subtle.sign("HMAC", macKey, toArrayBuffer(textEncoder.encode(message)));
  return bytesToBase64(new Uint8Array(sig));
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Proof sent by the phone with `pair.claim`. It can only be computed by somebody who holds
 * the phone's private key AND knows the pairing code (plus the QR secret when the QR was
 * scanned). The relay never sees the QR secret, so it cannot mint a proof for its own key.
 */
export async function computePairProof(
  myPrivate: PrivateKeyLike,
  peerPublicJwk: JsonWebKey,
  input: {
    code: string;
    secret: string;
    clientId: string;
    clientPublicJwk: JsonWebKey;
    devicePublicJwk: JsonWebKey;
  }
): Promise<string> {
  const shared = await ecdhSharedBits(myPrivate, peerPublicJwk);
  return hmacFromSecret(
    shared,
    "agy-link-pair-v2",
    `${input.code}|${input.secret}`,
    `${input.clientId}|${canonicalJwkString(input.clientPublicJwk)}|${canonicalJwkString(
      input.devicePublicJwk
    )}`
  );
}

/**
 * Proof of possession of an identity key towards the relay: the relay sends a one-off ECDH
 * public key and nonce, the peer answers with an HMAC keyed by the shared secret.
 */
export async function computeHelloProof(
  myPrivate: PrivateKeyLike,
  challengePublicJwk: JsonWebKey,
  nonce: string,
  role: "daemon" | "client",
  id: string
): Promise<string> {
  const shared = await ecdhSharedBits(myPrivate, challengePublicJwk);
  return hmacFromSecret(shared, "agy-link-hello-v1", nonce, `${role}|${id}`);
}

export async function deriveSessionKey(
  myPrivate: PrivateKeyLike,
  peerPublicJwk: JsonWebKey,
  contextInfo = "agy-link-e2ee-v1"
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const sharedBits = await ecdhSharedBits(myPrivate, peerPublicJwk);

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
  // 60 bits: long enough that a relay cannot grind a second key pair to the same code.
  const hex = Array.from(digest.slice(0, 8))
    .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
    .join("")
    .slice(0, 15);
  return `${hex.slice(0, 5)}-${hex.slice(5, 10)}-${hex.slice(10, 15)}`;
}

const GZIP_MIN_BYTES = 1024;
const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;

function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function maybeGzipBytes(raw: Uint8Array): Promise<Uint8Array> {
  if (raw.byteLength < GZIP_MIN_BYTES || typeof CompressionStream !== "function") {
    return raw;
  }
  try {
    const stream = new Blob([toArrayBuffer(raw)]).stream().pipeThrough(
      new CompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>
    );
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += chunk.byteLength;
        if (total >= raw.byteLength) {
          await reader.cancel().catch(() => undefined);
          return raw;
        }
        chunks.push(chunk);
      }
    }
    return concatChunks(chunks, total);
  } catch {
    return raw;
  }
}

async function gunzipBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") {
    throw new Error("DecompressionStream is unavailable in this runtime");
  }
  const stream = new Blob([toArrayBuffer(compressed)]).stream().pipeThrough(
    new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>
  );
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > MAX_DECOMPRESSED_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Decompressed payload exceeds limit");
      }
      chunks.push(chunk);
    }
  }
  return concatChunks(chunks, total);
}

/** This runtime can read gzip-compressed envelopes. */
export function canDecompressEnvelopes(): boolean {
  return typeof DecompressionStream === "function";
}

/** This runtime can produce gzip-compressed envelopes. */
export function canCompressEnvelopes(): boolean {
  return typeof CompressionStream === "function";
}

export interface EncryptOptions {
  /**
   * Gzip the plaintext before encrypting when that makes it smaller.
   *
   * Off by default, because a receiver that does not know about compression (an older build,
   * or a browser without DecompressionStream) cannot read such an envelope at all. Only set
   * it when the receiver has said it can: sessions negotiate this in their handshake.
   */
  compress?: boolean;
}

export async function encryptEnvelope(
  aesKey: CryptoKey,
  payload: unknown,
  aad = "",
  version: 1 | 2 = 1,
  options: EncryptOptions = {}
): Promise<EncryptedEnvelope> {
  const subtle = getSubtle();
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const rawPlaintext = textEncoder.encode(JSON.stringify(payload));
  const plaintext = options.compress ? await maybeGzipBytes(rawPlaintext) : rawPlaintext;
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
    v: version,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuffer))
  };
}

export async function decryptEnvelope<T = unknown>(
  aesKey: CryptoKey,
  envelope: EncryptedEnvelope,
  aad = ""
): Promise<T> {
  if (
    !envelope ||
    (envelope.v !== 1 && envelope.v !== 2) ||
    typeof envelope.iv !== "string" ||
    typeof envelope.ct !== "string" ||
    !envelope.iv ||
    !envelope.ct
  ) {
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
  const rawBytes = new Uint8Array(plainBuffer);
  const plainBytes = isGzipBytes(rawBytes) ? await gunzipBytes(rawBytes) : rawBytes;
  const jsonText = textDecoder.decode(plainBytes);
  return JSON.parse(jsonText) as T;
}
