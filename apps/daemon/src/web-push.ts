/**
 * System notifications on the phone through Web Push (RFC 8030), next to the webhook channels.
 *
 * - The payload is encrypted for the phone's browser (RFC 8291, aes128gcm): Apple / Google /
 *   Mozilla only carry ciphertext.
 * - Requests are signed with this computer's own VAPID key (RFC 8292), kept in the data folder.
 * - Only endpoints of the browsers' push services are accepted, so a phone cannot make the
 *   computer send requests to arbitrary hosts. Endpoint URLs carry a per-phone token and are
 *   never logged.
 */
import crypto, { type KeyObject } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WebPushPrefs } from "@agy-link/protocol";

export const DEFAULT_WEB_PUSH_PREFS: WebPushPrefs = {
  notifyOnDone: true,
  notifyOnPermission: true,
  notifyOnError: true,
  showDetailsOnLockScreen: false
};

export function normalizeWebPushPrefs(input?: Partial<WebPushPrefs>): WebPushPrefs {
  return {
    notifyOnDone:
      typeof input?.notifyOnDone === "boolean"
        ? input.notifyOnDone
        : DEFAULT_WEB_PUSH_PREFS.notifyOnDone,
    notifyOnPermission:
      typeof input?.notifyOnPermission === "boolean"
        ? input.notifyOnPermission
        : DEFAULT_WEB_PUSH_PREFS.notifyOnPermission,
    notifyOnError:
      typeof input?.notifyOnError === "boolean"
        ? input.notifyOnError
        : DEFAULT_WEB_PUSH_PREFS.notifyOnError,
    showDetailsOnLockScreen:
      typeof input?.showDetailsOnLockScreen === "boolean"
        ? input.showDetailsOnLockScreen
        : DEFAULT_WEB_PUSH_PREFS.showDetailsOnLockScreen
  };
}

const b64u = (b: Buffer | Uint8Array): string => Buffer.from(b).toString("base64url");
const unb64u = (s: string): Buffer => Buffer.from(s, "base64url");

/** Hosts of the browsers' push services (Apple, Google/Chrome, Mozilla, Microsoft). */
const PUSH_HOSTS = [
  /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/
];

export function isAllowedPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string" || endpoint.length > 1024) return false;
  try {
    const u = new URL(endpoint);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      (u.port === "" || u.port === "443") &&
      PUSH_HOSTS.some((re) => re.test(u.hostname))
    );
  } catch {
    return false;
  }
}

export interface WebPushSubscriptionRecord {
  clientId: string;
  endpoint: string;
  /** The browser's P-256 public key (65 bytes, base64url). */
  p256dh: string;
  /** The browser's auth secret (16 bytes, base64url). */
  auth: string;
  createdAt: number;
  prefs?: WebPushPrefs;
}

/** RFC 8291 message encryption: returns the request body (header + one record). */
export function encryptPushPayload(
  plaintext: Buffer,
  p256dh: string,
  auth: string,
  opts: { salt?: Buffer; ephemeralPrivateKey?: Buffer } = {}
): Buffer {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("bad p256dh");
  if (authSecret.length !== 16) throw new Error("bad auth");
  const ecdh = crypto.createECDH("prime256v1");
  if (opts.ephemeralPrivateKey) ecdh.setPrivateKey(opts.ephemeralPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", secret, authSecret, keyInfo, 32));
  const salt = opts.salt ?? crypto.randomBytes(16);
  const cek = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12)
  );
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  // One record: the data, then the 0x02 "last record" delimiter.
  const body = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag()
  ]);
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

/** RFC 8292 VAPID: the Authorization header for one push service. */
export function vapidAuthorization(
  endpoint: string,
  key: { privateKey: KeyObject; publicRaw: Buffer },
  subject: string,
  now = Date.now()
): string {
  const aud = new URL(endpoint).origin;
  const head = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(
    Buffer.from(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }))
  );
  const sig = crypto.sign("sha256", Buffer.from(`${head}.${claims}`), {
    key: key.privateKey,
    dsaEncoding: "ieee-p1363"
  });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${b64u(key.publicRaw)}`;
}

export interface WebPushAlert {
  title: string;
  body: string;
  /** Opened when the notification is tapped. */
  sessionId?: string;
  deviceId?: string;
  /** Alerts with the same tag replace each other on the phone instead of stacking. */
  tag: string;
}

interface StoredPushState {
  vapid: { privateJwk: crypto.JsonWebKey; publicRaw: string };
  subscriptions: WebPushSubscriptionRecord[];
}

const MAX_SUBSCRIPTIONS = 20;

export class WebPushService {
  private readonly file: string;
  private key!: { privateKey: KeyObject; publicRaw: Buffer; privateJwk: crypto.JsonWebKey };
  private subs: WebPushSubscriptionRecord[] = [];

  constructor(
    private readonly deps: {
      homeDir: string;
      /** VAPID `sub`: how a push service can reach the sender (the app's own https address). */
      subject: () => string;
      /** Is this phone still paired? */
      isPaired: (clientId: string) => boolean;
      fetch?: typeof fetch;
    }
  ) {
    this.file = path.join(deps.homeDir, "web-push.json");
    this.load();
  }

  private load(): void {
    let stored: StoredPushState | null = null;
    try {
      stored = JSON.parse(fs.readFileSync(this.file, "utf8")) as StoredPushState;
    } catch {
      // first run
    }
    if (stored?.vapid?.privateJwk && stored.vapid.publicRaw) {
      this.key = {
        privateKey: crypto.createPrivateKey({ key: stored.vapid.privateJwk, format: "jwk" }),
        publicRaw: unb64u(stored.vapid.publicRaw),
        privateJwk: stored.vapid.privateJwk
      };
      this.subs = Array.isArray(stored.subscriptions)
        ? stored.subscriptions.filter((s) => isAllowedPushEndpoint(s?.endpoint))
        : [];
      return;
    }
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
      namedCurve: "prime256v1"
    });
    const jwk = publicKey.export({ format: "jwk" });
    const publicRaw = Buffer.concat([
      Buffer.from([4]),
      unb64u(String(jwk.x)),
      unb64u(String(jwk.y))
    ]);
    this.key = { privateKey, publicRaw, privateJwk: privateKey.export({ format: "jwk" }) };
    this.save();
  }

  /** The key phones subscribe with (`applicationServerKey`). */
  publicKey(): string {
    return b64u(this.key.publicRaw);
  }

  has(clientId: string, endpoint: unknown): boolean {
    return this.subs.some((s) => s.clientId === clientId && s.endpoint === endpoint);
  }

  count(clientId?: string): number {
    return this.subs.filter((s) => !clientId || s.clientId === clientId).length;
  }

  subscribe(
    clientId: string,
    sub: { endpoint: unknown; p256dh: unknown; auth: unknown; prefs?: Partial<WebPushPrefs> }
  ): void {
    if (!isAllowedPushEndpoint(sub.endpoint)) {
      throw new Error("不是已知的浏览器推送服务地址");
    }
    const p256dh = typeof sub.p256dh === "string" ? sub.p256dh : "";
    const auth = typeof sub.auth === "string" ? sub.auth : "";
    if (unb64u(p256dh).length !== 65 || unb64u(auth).length !== 16) {
      throw new Error("推送订阅的密钥格式不正确");
    }
    const existing = this.subs.find((s) => s.endpoint === sub.endpoint && s.clientId === clientId);
    const prefs = normalizeWebPushPrefs({ ...existing?.prefs, ...sub.prefs });
    // One browser has one endpoint: replace whatever this endpoint was before.
    this.subs = this.subs.filter((s) => s.endpoint !== sub.endpoint);
    this.subs.push({
      clientId,
      endpoint: sub.endpoint,
      p256dh,
      auth,
      createdAt: Date.now(),
      prefs
    });
    while (this.subs.length > MAX_SUBSCRIPTIONS) this.subs.shift();
    this.save();
  }

  getPrefs(clientId: string, endpoint?: unknown): WebPushPrefs {
    const match =
      this.subs.find(
        (s) =>
          s.clientId === clientId &&
          (typeof endpoint === "string" && endpoint ? s.endpoint === endpoint : true)
      ) ?? null;
    return normalizeWebPushPrefs(match?.prefs);
  }

  setPrefs(clientId: string, patch: Partial<WebPushPrefs>, endpoint?: unknown): WebPushPrefs {
    let updated: WebPushPrefs | null = null;
    let changed = false;
    for (const s of this.subs) {
      if (s.clientId !== clientId) continue;
      if (typeof endpoint === "string" && endpoint && s.endpoint !== endpoint) continue;
      const prev = normalizeWebPushPrefs(s.prefs);
      const next = normalizeWebPushPrefs({
        notifyOnDone: patch.notifyOnDone ?? prev.notifyOnDone,
        notifyOnPermission: patch.notifyOnPermission ?? prev.notifyOnPermission,
        notifyOnError: patch.notifyOnError ?? prev.notifyOnError,
        showDetailsOnLockScreen: patch.showDetailsOnLockScreen ?? prev.showDetailsOnLockScreen
      });
      s.prefs = next;
      updated = next;
      changed = true;
    }
    if (changed) this.save();
    return updated ?? normalizeWebPushPrefs(patch);
  }

  unsubscribe(clientId: string, endpoint?: unknown): void {
    const before = this.subs.length;
    this.subs = this.subs.filter(
      (s) => !(s.clientId === clientId && (endpoint === undefined || s.endpoint === endpoint))
    );
    if (this.subs.length !== before) this.save();
  }

  /**
   * Sends to the paired phones that turned system notifications on. `skip` leaves out phones
   * that do not need it (the app is on screen there). Returns how many were accepted.
   */
  async send(
    alert: WebPushAlert,
    opts: {
      onlyClient?: string;
      event?: "done" | "error" | "permission" | "test";
      skip?: (clientId: string) => boolean;
      resolvePayload?: (sub: WebPushSubscriptionRecord, prefs: WebPushPrefs) => WebPushAlert;
    } = {}
  ): Promise<{ sent: number; errors: string[] }> {
    const targets = this.subs.filter((s) => {
      if (!this.deps.isPaired(s.clientId)) return false;
      if (opts.onlyClient && s.clientId !== opts.onlyClient) return false;
      if (opts.skip?.(s.clientId)) return false;
      const prefs = normalizeWebPushPrefs(s.prefs);
      if (opts.event === "done" && !prefs.notifyOnDone) return false;
      if (opts.event === "permission" && !prefs.notifyOnPermission) return false;
      if (opts.event === "error" && !prefs.notifyOnError) return false;
      return true;
    });
    const results = await Promise.all(
      targets.map((s) => {
        const prefs = normalizeWebPushPrefs(s.prefs);
        const targetAlert = opts.resolvePayload ? opts.resolvePayload(s, prefs) : alert;
        return this.deliver(s, Buffer.from(JSON.stringify(targetAlert)));
      })
    );
    return {
      sent: results.filter((r) => r === null).length,
      errors: results.filter((r): r is string => typeof r === "string")
    };
  }

  /** Null when the push service accepted the message, otherwise a short reason. */
  private async deliver(s: WebPushSubscriptionRecord, payload: Buffer): Promise<string | null> {
    const host = new URL(s.endpoint).hostname;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await (this.deps.fetch ?? fetch)(s.endpoint, {
        method: "POST",
        headers: {
          TTL: "3600",
          Urgency: "high",
          // No Topic header: Apple refuses some values (BadWebPushTopic). Alerts of one kind
          // still replace each other on the phone through the notification tag.
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          Authorization: vapidAuthorization(s.endpoint, this.key, this.deps.subject())
        },
        body: new Uint8Array(encryptPushPayload(payload, s.p256dh, s.auth)),
        signal: controller.signal
      });
      if (res.status === 404 || res.status === 410) {
        // The phone dropped this subscription (notifications turned off, app removed).
        this.subs = this.subs.filter((x) => x !== s);
        this.save();
        return `${host}: 订阅已失效`;
      }
      if (!res.ok) {
        const reason = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 80);
        return `${host}: HTTP ${res.status}${reason ? ` ${reason}` : ""}`;
      }
      return null;
    } catch (err) {
      return `${host}: ${err instanceof Error ? err.name : "请求失败"}`;
    } finally {
      clearTimeout(timer);
    }
  }

  private save(): void {
    const data: StoredPushState = {
      vapid: { privateJwk: this.key.privateJwk, publicRaw: b64u(this.key.publicRaw) },
      subscriptions: this.subs
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
