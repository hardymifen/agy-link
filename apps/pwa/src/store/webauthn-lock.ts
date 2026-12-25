const BIOMETRIC_LOCK_KEY = "agy_link_biometric_lock_v1";
const LAST_UNLOCKED_AT_KEY = "agy_link_last_unlocked_at_v1";

function recordVerifiedUnlock(now = Date.now()): void {
  if (typeof localStorage === "undefined") return;
  try {
    const clean = Number.isFinite(now) && now > 0 ? Math.floor(now) : Date.now();
    localStorage.setItem(LAST_UNLOCKED_AT_KEY, String(clean));
  } catch {
    // Ignore private-mode storage errors.
  }
}

export interface BiometricLockRecord {
  credIdB64: string;
  publicKeySpkiB64: string;
  rpId: string;
  createdAt: number;
}

export function bufToB64u(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64uToBuf(b64u: string): Uint8Array {
  const raw = b64u.replace(/-/g, "+").replace(/_/g, "/");
  const pad = raw + "=".repeat((4 - (raw.length % 4)) % 4);
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export function derSigToP1363(der: Uint8Array): Uint8Array {
  if (der.length < 8 || der[0] !== 0x30) {
    throw new Error("无效的签名格式");
  }
  let pos = 2;
  if (der[1] & 0x80) {
    const lenBytes = der[1] & 0x7f;
    pos = 2 + lenBytes;
  }
  const readPart = (): Uint8Array => {
    if (pos + 2 > der.length || der[pos] !== 0x02) {
      throw new Error("无效的签名整数段");
    }
    const len = der[pos + 1];
    pos += 2;
    if (pos + len > der.length) {
      throw new Error("签名整数长度越界");
    }
    let slice = der.slice(pos, pos + len);
    pos += len;
    while (slice.length > 32 && slice[0] === 0x00) {
      slice = slice.slice(1);
    }
    if (slice.length > 32) {
      throw new Error("签名整数超出 P-256 长度");
    }
    const padded = new Uint8Array(32);
    padded.set(slice, 32 - slice.length);
    return padded;
  };
  const r = readPart();
  const s = readPart();
  const out = new Uint8Array(64);
  out.set(r, 0);
  out.set(s, 32);
  return out;
}

export function isWebAuthnSupported(): boolean {
  return Boolean(
    typeof window !== "undefined" &&
      window.PublicKeyCredential &&
      navigator.credentials &&
      typeof navigator.credentials.create === "function" &&
      typeof navigator.credentials.get === "function"
  );
}

export function getSavedBiometricLock(): BiometricLockRecord | null {
  try {
    const raw = localStorage.getItem(BIOMETRIC_LOCK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<BiometricLockRecord>;
    if (!parsed || typeof parsed.credIdB64 !== "string" || typeof parsed.publicKeySpkiB64 !== "string") {
      return null;
    }
    return {
      credIdB64: parsed.credIdB64,
      publicKeySpkiB64: parsed.publicKeySpkiB64,
      rpId: typeof parsed.rpId === "string" ? parsed.rpId : "",
      createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now()
    };
  } catch {
    return null;
  }
}

export function clearBiometricLock(): void {
  localStorage.removeItem(BIOMETRIC_LOCK_KEY);
}

export async function enrollBiometricLock(): Promise<BiometricLockRecord> {
  if (!isWebAuthnSupported()) {
    throw new Error("当前浏览器不支持面容 ID / 通行密钥");
  }
  const rpId = window.location.hostname;
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userId = new TextEncoder().encode("agy-link-phone-lock-v1");

  const createWithResidentKey = (residentKey: ResidentKeyRequirement) =>
    navigator.credentials.create({
      publicKey: {
        challenge,
        rp: { name: "AGY Link", id: rpId },
        user: {
          id: userId,
          name: "agy-link-phone",
          displayName: "AGY Link 手机锁屏"
        },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: {
          authenticatorAttachment: "platform",
          residentKey,
          requireResidentKey: false,
          userVerification: "required"
        },
        attestation: "none",
        timeout: 90000
      }
    }) as Promise<PublicKeyCredential | null>;

  let cred: PublicKeyCredential | null = null;
  try {
    cred = await createWithResidentKey("discouraged");
  } catch (err) {
    const errName =
      err && typeof err === "object" && "name" in err
        ? String((err as { name?: unknown }).name || "")
        : "";
    if (errName === "NotAllowedError" || errName === "AbortError") {
      throw err;
    }
    cred = await createWithResidentKey("preferred");
  }

  if (!cred || !cred.response) {
    throw new Error("未获取到面容 ID 凭证");
  }
  const attResp = cred.response as AuthenticatorAttestationResponse;
  const spkiBuf = typeof attResp.getPublicKey === "function" ? attResp.getPublicKey() : null;
  if (!spkiBuf) {
    throw new Error("当前浏览器版本不支持导出通行密钥公钥，请升级 iOS / Safari 后重试");
  }

  const record: BiometricLockRecord = {
    credIdB64: bufToB64u(cred.rawId),
    publicKeySpkiB64: bufToB64u(spkiBuf),
    rpId,
    createdAt: Date.now()
  };
  localStorage.setItem(BIOMETRIC_LOCK_KEY, JSON.stringify(record));
  recordVerifiedUnlock(record.createdAt);
  return record;
}

export async function verifyBiometricUnlock(): Promise<boolean> {
  const saved = getSavedBiometricLock();
  if (!saved) return true;
  if (!isWebAuthnSupported()) {
    throw new Error("当前浏览器不支持面容 ID 验证");
  }
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const expectedChallengeB64 = bufToB64u(challenge);
  const rpId = saved.rpId || window.location.hostname;

  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge,
      rpId,
      allowCredentials: [
        {
          type: "public-key",
          id: toArrayBuffer(b64uToBuf(saved.credIdB64)),
          transports: ["internal"] as AuthenticatorTransport[]
        }
      ],
      userVerification: "required",
      timeout: 90000
    }
  })) as PublicKeyCredential | null;

  if (!assertion || !assertion.response) {
    return false;
  }
  const resp = assertion.response as AuthenticatorAssertionResponse;
  const cdText = new TextDecoder().decode(resp.clientDataJSON);
  const cd = JSON.parse(cdText) as { type?: string; challenge?: string; origin?: string };
  if (cd.type !== "webauthn.get" || cd.challenge !== expectedChallengeB64) {
    throw new Error("面容 ID 挑战校验失败");
  }
  if ((cd.origin || "").replace(/\/+$/, "") !== window.location.origin.replace(/\/+$/, "")) {
    throw new Error("来源校验失败");
  }

  const authData = new Uint8Array(resp.authenticatorData);
  if (authData.length < 37) {
    throw new Error("验证数据长度不足");
  }
  const expectedRpHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId))
  );
  const actualRpHash = authData.slice(0, 32);
  for (let i = 0; i < 32; i += 1) {
    if (expectedRpHash[i] !== actualRpHash[i]) {
      throw new Error("域名哈希校验失败");
    }
  }
  const flags = authData[32];
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) {
    throw new Error("未完成面容 ID 生物核验");
  }

  const cdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", resp.clientDataJSON));
  const signedMsg = new Uint8Array(authData.length + cdHash.length);
  signedMsg.set(authData, 0);
  signedMsg.set(cdHash, authData.length);

  const pubKey = await crypto.subtle.importKey(
    "spki",
    toArrayBuffer(b64uToBuf(saved.publicKeySpkiB64)),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"]
  );
  const p1363Sig = derSigToP1363(new Uint8Array(resp.signature));
  const verified = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    pubKey,
    toArrayBuffer(p1363Sig),
    toArrayBuffer(signedMsg)
  );
  if (verified) {
    recordVerifiedUnlock();
  }
  return verified;
}

export function formatBiometricError(err: unknown): string {
  if (err && typeof err === "object" && "name" in err) {
    const name = String((err as { name?: unknown }).name || "");
    if (name === "NotAllowedError") return "已取消面容 ID 验证或超时，请重试";
    if (name === "SecurityError") return "当前地址不支持通行密钥，请使用 HTTPS 访问";
  }
  return err instanceof Error ? err.message : "面容 ID 验证未通过";
}
