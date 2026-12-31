import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NotifierConfig } from "@agy-link/protocol";
import { NotifierService, type NotifyMessage } from "../notifier.js";
import {
  WebPushService,
  encryptPushPayload,
  isAllowedPushEndpoint,
  vapidAuthorization
} from "../web-push.js";

const u = (s: string): Buffer => Buffer.from(s, "base64url");

// RFC 8291, Appendix A.
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  uaPublic:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
};

/** What the phone's browser does with the body (RFC 8291 section 3.4 / RFC 8188). */
function decrypt(body: Buffer, uaPrivate: Buffer, auth: string): Buffer {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const data = body.subarray(21 + idlen);
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.setPrivateKey(uaPrivate);
  const secret = ecdh.computeSecret(asPublic);
  const ikm = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      secret,
      u(auth),
      Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), asPublic]),
      32
    )
  );
  const cek = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12)
  );
  const d = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
  assert.equal(plain.at(-1), 2);
  return plain.subarray(0, -1);
}

test("web push encrypts exactly like the RFC 8291 example", () => {
  const body = encryptPushPayload(Buffer.from(RFC.plaintext), RFC.uaPublic, RFC.auth, {
    salt: u(RFC.salt),
    ephemeralPrivateKey: u(RFC.asPrivate)
  });
  assert.equal(body.toString("base64url"), RFC.body);
});

test("a fresh web push message decrypts on the phone side and differs every time", () => {
  const text = '{"title":"任务完成"}';
  const a = encryptPushPayload(Buffer.from(text), RFC.uaPublic, RFC.auth);
  const b = encryptPushPayload(Buffer.from(text), RFC.uaPublic, RFC.auth);
  assert.equal(a.equals(b), false);
  assert.equal(decrypt(a, u(RFC.uaPrivate), RFC.auth).toString(), text);
  assert.throws(() => encryptPushPayload(Buffer.from("x"), "AAAA", RFC.auth));
  assert.throws(() => encryptPushPayload(Buffer.from("x"), RFC.uaPublic, "AAAA"));
});

test("web push only sends to the browsers' push services", () => {
  assert.equal(isAllowedPushEndpoint("https://web.push.apple.com/QH0abc"), true);
  assert.equal(isAllowedPushEndpoint("https://fcm.googleapis.com/fcm/send/x"), true);
  assert.equal(isAllowedPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x"), true);
  for (const bad of [
    "http://web.push.apple.com/x",
    "https://evil.example/x",
    "https://web.push.apple.com.evil.example/x",
    "https://127.0.0.1/x",
    "https://localhost/x",
    "https://a:b@web.push.apple.com/x",
    "https://web.push.apple.com:8443/x",
    "nope",
    42,
    null
  ]) {
    assert.equal(isAllowedPushEndpoint(bad), false, String(bad));
  }
});

test("WebPushService signs VAPID, keeps its key, honours pairing and drops dead subscriptions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-webpush-"));
  try {
    const sent: Array<{ url: string; headers: Record<string, string>; body: Uint8Array }> = [];
    let status = 201;
    const fakeFetch = (async (
      url: string,
      init: { headers: Record<string, string>; body: Uint8Array }
    ) => {
      sent.push({ url, headers: init.headers, body: init.body });
      return new Response(status === 201 ? "" : "gone", { status });
    }) as unknown as typeof fetch;
    const paired = new Set(["phone-a", "phone-b"]);
    const make = () =>
      new WebPushService({
        homeDir: dir,
        subject: () => "https://relay.example.net/app/",
        isPaired: (id) => paired.has(id),
        fetch: fakeFetch
      });
    const push = make();
    const pub = push.publicKey();
    assert.equal(u(pub).length, 65);

    const ua = crypto.createECDH("prime256v1");
    ua.generateKeys();
    const endpoint = "https://web.push.apple.com/QH0-TOKEN-A";
    const keys = { p256dh: ua.getPublicKey().toString("base64url"), auth: RFC.auth };
    assert.throws(() => push.subscribe("phone-a", { endpoint: "https://evil.example/x", ...keys }));
    assert.throws(() => push.subscribe("phone-a", { endpoint, p256dh: "AAAA", auth: RFC.auth }));
    push.subscribe("phone-a", { endpoint, ...keys });
    push.subscribe("phone-b", { endpoint: "https://fcm.googleapis.com/fcm/send/B", ...keys });
    assert.equal(push.has("phone-a", endpoint), true);
    assert.equal(push.has("phone-b", endpoint), false);
    assert.equal(push.count(), 2);

    // The key and the subscriptions survive a restart; nothing readable by other users.
    const again = make();
    assert.equal(again.publicKey(), pub);
    assert.equal(again.count("phone-a"), 1);

    const alert = { title: "任务完成", body: "已改完 3 个文件", sessionId: "s-1", deviceId: "d-1", tag: "done:s-1" };
    // phone-b has the app on screen: only phone-a is notified.
    const first = await again.send(alert, { skip: (id) => id === "phone-b" });
    assert.deepEqual(first, { sent: 1, errors: [] });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, endpoint);
    assert.equal(sent[0]!.headers["Content-Encoding"], "aes128gcm");
    assert.equal("Topic" in sent[0]!.headers, false);
    assert.deepEqual(
      JSON.parse(decrypt(Buffer.from(sent[0]!.body), ua.getPrivateKey(), RFC.auth).toString()),
      alert
    );

    // The Authorization header is a JWT the push service can verify with the announced key.
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(sent[0]!.headers.Authorization!);
    assert.ok(m);
    assert.equal(m![4], pub);
    const claims = JSON.parse(u(m![2]!).toString()) as { aud: string; exp: number; sub: string };
    assert.equal(claims.aud, "https://web.push.apple.com");
    assert.equal(claims.sub, "https://relay.example.net/app/");
    assert.ok(claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 24 * 3600);
    const raw = u(pub);
    const publicKey = crypto.createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: raw.subarray(1, 33).toString("base64url"),
        y: raw.subarray(33).toString("base64url")
      },
      format: "jwk"
    });
    assert.equal(
      crypto.verify(
        "sha256",
        Buffer.from(`${m![1]}.${m![2]}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        u(m![3]!)
      ),
      true
    );

    // A phone whose pairing was removed is never sent anything, subscription or not.
    paired.delete("phone-b");
    sent.length = 0;
    assert.deepEqual(await again.send(alert), { sent: 1, errors: [] });
    assert.equal(sent.length, 1);

    // 410 from the push service: the subscription is forgotten.
    status = 410;
    const gone = await again.send(alert, { onlyClient: "phone-a" });
    assert.equal(gone.sent, 0);
    assert.equal(gone.errors.length, 1);
    assert.equal(gone.errors[0]!.includes("QH0-TOKEN-A"), false, "endpoint tokens are not reported");
    assert.equal(again.count("phone-a"), 0);

    again.unsubscribe("phone-b");
    assert.equal(make().count(), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("vapidAuthorization binds the token to the push service origin", () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const publicRaw = Buffer.concat([Buffer.from([4]), u(String(jwk.x)), u(String(jwk.y))]);
  const header = vapidAuthorization(
    "https://fcm.googleapis.com/fcm/send/abc",
    { privateKey, publicRaw },
    "https://example.net",
    1_700_000_000_000
  );
  const claims = JSON.parse(u(header.split(".")[1]!).toString()) as { aud: string; exp: number };
  assert.equal(claims.aud, "https://fcm.googleapis.com");
  assert.equal(claims.exp, 1_700_000_000 + 12 * 3600);
});

test("NotifierService sends system notifications independently of the webhook switch", async () => {
  const cfg: NotifierConfig = {
    enabled: false,
    notifyOnDone: true,
    notifyOnError: true,
    notifyOnPermission: false,
    feishuWebhook: "",
    wecomWebhook: "",
    barkUrl: "",
    customWebhook: ""
  };
  const pushed: NotifyMessage[] = [];
  const notifier = new NotifierService(
    () => cfg,
    async (msg) => {
      pushed.push(msg);
      return { sent: 1, errors: [] };
    }
  );

  // Webhooks are off, the event is wanted: the phone is still notified.
  assert.deepEqual(await notifier.send({ event: "done", title: "完成", body: "ok" }), {
    sent: ["webpush"],
    errors: []
  });
  // The event switch applies to system notifications too.
  assert.deepEqual(await notifier.send({ event: "permission", title: "审批", body: "rm" }), {
    sent: [],
    errors: []
  });
  // The webhook form's test message is not sent to phones.
  const testRes = await notifier.send({ event: "test", title: "测试", body: "t" });
  assert.equal(testRes.sent.includes("webpush"), false);
  assert.deepEqual(
    pushed.map((m) => m.event),
    ["done"]
  );

  const failing = new NotifierService(
    () => cfg,
    async () => {
      throw new Error("boom");
    }
  );
  assert.deepEqual(await failing.send({ event: "error", title: "报错", body: "x" }), {
    sent: [],
    errors: ["webpush: boom"]
  });
});

test("WebPushService honors per-phone channel preferences and lock-screen privacy toggle", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-webpush-prefs-"));
  const sent: Array<{ url: string; body: Uint8Array }> = [];
  const fetchMock = (async (url: string, init: { body: Uint8Array }) => {
    sent.push({ url, body: init.body });
    return { ok: true, status: 201, text: async () => "" };
  }) as unknown as typeof fetch;

  try {
    const push = new WebPushService({
      homeDir: dir,
      subject: () => "https://relay.example.net/app/",
      isPaired: () => true,
      fetch: fetchMock
    });
    const uaA = crypto.createECDH("prime256v1");
    uaA.generateKeys();
    const uaB = crypto.createECDH("prime256v1");
    uaB.generateKeys();
    const epA = "https://web.push.apple.com/PREFS-A";
    const epB = "https://web.push.apple.com/PREFS-B";
    push.subscribe("phone-a", {
      endpoint: epA,
      p256dh: uaA.getPublicKey().toString("base64url"),
      auth: RFC.auth
    });
    push.subscribe("phone-b", {
      endpoint: epB,
      p256dh: uaB.getPublicKey().toString("base64url"),
      auth: RFC.auth
    });

    // Defaults: all 3 event channels ON, lock-screen details OFF.
    assert.deepEqual(push.getPrefs("phone-a", epA), {
      notifyOnDone: true,
      notifyOnPermission: true,
      notifyOnError: true,
      showDetailsOnLockScreen: false
    });

    // Mute "done" on phone-a; enable lock-screen details on phone-b.
    push.setPrefs("phone-a", { notifyOnDone: false }, epA);
    push.setPrefs("phone-b", { showDetailsOnLockScreen: true }, epB);

    // Reload from disk to verify persistence.
    const reloaded = new WebPushService({
      homeDir: dir,
      subject: () => "https://relay.example.net/app/",
      isPaired: () => true,
      fetch: fetchMock
    });
    assert.equal(reloaded.getPrefs("phone-a", epA).notifyOnDone, false);
    assert.equal(reloaded.getPrefs("phone-b", epB).showDetailsOnLockScreen, true);

    // Done event: phone-a muted, phone-b receives detailed payload.
    const doneRes = await reloaded.send(
      { title: "完成", body: "敏感项目", tag: "done:s1" },
      {
        event: "done",
        resolvePayload: (_sub, prefs) => ({
          title: prefs.showDetailsOnLockScreen ? "详细标题" : "脱敏标题",
          body: prefs.showDetailsOnLockScreen ? "详细正文" : "脱敏正文",
          tag: "done:s1"
        })
      }
    );
    assert.deepEqual(doneRes, { sent: 1, errors: [] });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, epB);
    assert.deepEqual(
      JSON.parse(decrypt(Buffer.from(sent[0]!.body), uaB.getPrivateKey(), RFC.auth).toString()),
      { title: "详细标题", body: "详细正文", tag: "done:s1" }
    );

    // Permission event: both receive it, phone-a redacted, phone-b detailed.
    sent.length = 0;
    const permRes = await reloaded.send(
      { title: "审批", body: "敏感命令", tag: "perm:s1" },
      {
        event: "permission",
        resolvePayload: (_sub, prefs) => ({
          title: prefs.showDetailsOnLockScreen ? "详细审批" : "脱敏审批",
          body: prefs.showDetailsOnLockScreen ? "详细命令" : "脱敏提示",
          tag: "perm:s1"
        })
      }
    );
    assert.deepEqual(permRes, { sent: 2, errors: [] });
    const msgA = JSON.parse(
      decrypt(Buffer.from(sent.find((x) => x.url === epA)!.body), uaA.getPrivateKey(), RFC.auth).toString()
    );
    const msgB = JSON.parse(
      decrypt(Buffer.from(sent.find((x) => x.url === epB)!.body), uaB.getPrivateKey(), RFC.auth).toString()
    );
    assert.equal(msgA.title, "脱敏审批");
    assert.equal(msgB.title, "详细审批");

    // Re-subscribing same client/endpoint preserves saved prefs.
    reloaded.subscribe("phone-a", {
      endpoint: epA,
      p256dh: uaA.getPublicKey().toString("base64url"),
      auth: RFC.auth
    });
    assert.equal(reloaded.getPrefs("phone-a", epA).notifyOnDone, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
