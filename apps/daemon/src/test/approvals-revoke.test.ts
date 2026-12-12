import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  deriveSessionKey,
  generateEphemeralKeyPair,
  generateIdentityKeyPair,
  openHandshake,
  randomToken,
  sealHandshake,
  type EncryptedEnvelope,
  type PermissionRequestEvent
} from "@agy-link/protocol";
import { AcpBridge } from "../acp-bridge.js";
import { SessionMetaStore } from "../config.js";
import { DaemonRuntime } from "../daemon-runtime.js";
import { NotifierService } from "../notifier.js";

type KeyPair = { publicJwk: JsonWebKey; privateJwk: JsonWebKey };

interface RuntimeInternals {
  identity: {
    deviceId: string;
    identityKeyPair: { publicJwk: JsonWebKey };
    pairedClients: Array<{
      clientId: string;
      clientName: string;
      publicJwk: JsonWebKey;
      pairedAt: string;
    }>;
    revokedClients?: Array<{ clientId: string; revokedAt: number }>;
  };
  acpBridges: Map<string, unknown>;
  lastRevokedNoticeAt: Map<string, number>;
  pairWindow: unknown;
  handleWsMessage: (text: string) => Promise<void>;
  sendRoutedEnvelope: (clientId: string, envelope: EncryptedEnvelope) => boolean;
  removePairedClient: (clientId: string) => Promise<boolean>;
  commitPairedClient: (
    clientId: string,
    clientName: string,
    publicJwk: JsonWebKey,
    safetyCode: string
  ) => void;
  dispatchRpc: (
    method: string,
    params: Record<string, unknown>,
    fromClientId?: string
  ) => Promise<unknown>;
}

/** A phone as the daemon sees it: seals frames with its pairing key and records the replies. */
async function makePhone(rt: RuntimeInternals, clientId: string, kp: KeyPair) {
  const staticKey = await deriveSessionKey(kp.privateJwk, rt.identity.identityKeyPair.publicJwk);
  const deviceId = rt.identity.deviceId;
  const wrap = (envelope: unknown) =>
    JSON.stringify({
      kind: "routed",
      fromRole: "client",
      fromId: clientId,
      toRole: "daemon",
      toId: deviceId,
      envelope
    });
  return {
    staticKey,
    /** Sends a hello and returns the session id it carried. */
    async knock(): Promise<string> {
      const sid = randomToken(16);
      const eph = await generateEphemeralKeyPair();
      await rt.handleWsMessage(
        wrap(
          await sealHandshake(
            staticKey,
            { t: "hello", sid, eph: eph.publicJwk },
            deviceId,
            clientId,
            "c2d"
          )
        )
      );
      return sid;
    },
    /** A data frame of some earlier session: only its session id is readable by the daemon. */
    async sendStaleData(sid: string): Promise<void> {
      await rt.handleWsMessage(
        wrap({ v: 2, k: "d", s: sid, n: 1, iv: "AAAAAAAAAAAAAAAA", ct: "AAAA" })
      );
    },
    open: (envelope: EncryptedEnvelope) =>
      openHandshake(staticKey, envelope, deviceId, clientId, "d2c")
  };
}

test("a phone whose pairing was removed is told so, in a notice only this computer can make", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-revoked-"));
  const runtime = new DaemonRuntime(path.join(tmp, "home"));
  try {
    await runtime.start({ disableAcp: true });
    const rt = runtime as unknown as RuntimeInternals;
    const outbox: Array<{ to: string; envelope: EncryptedEnvelope }> = [];
    rt.sendRoutedEnvelope = (to, envelope) => {
      outbox.push({ to, envelope });
      return true;
    };

    const clientId = "phone-revoked";
    const kp = await generateIdentityKeyPair();
    rt.identity.pairedClients.push({
      clientId,
      clientName: "iPhone",
      publicJwk: kp.publicJwk,
      pairedAt: new Date().toISOString()
    });
    const phone = await makePhone(rt, clientId, kp);

    // Connected phone: the handshake is answered, and removing the pairing notifies it at once.
    const liveSid = await phone.knock();
    assert.equal((await phone.open(outbox.at(-1)!.envelope)).t, "ack");
    outbox.length = 0;
    assert.equal(await rt.removePairedClient(clientId), true);
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0]!.to, clientId);
    assert.deepEqual(await phone.open(outbox[0]!.envelope), { t: "revoked", sid: liveSid });
    assert.equal(
      rt.identity.pairedClients.some((c) => c.clientId === clientId),
      false
    );
    assert.equal(rt.identity.revokedClients?.length, 1);

    // The removal is remembered across a restart of the computer side (it is in the identity file).
    const saved = JSON.parse(
      fs.readFileSync(path.join(tmp, "home", "device.json"), "utf8")
    ) as { revokedClients?: Array<{ clientId: string }> };
    assert.equal(saved.revokedClients?.[0]?.clientId, clientId);

    // Phone that was away: its next knock is answered with a notice for that very attempt.
    outbox.length = 0;
    rt.lastRevokedNoticeAt.clear();
    const laterSid = await phone.knock();
    assert.equal(outbox.length, 1);
    assert.deepEqual(await phone.open(outbox[0]!.envelope), { t: "revoked", sid: laterSid });

    // Not an amplifier: a second knock right away gets nothing.
    await phone.knock();
    assert.equal(outbox.length, 1);

    // A frame of a session from before the removal is answered too, never served.
    outbox.length = 0;
    rt.lastRevokedNoticeAt.clear();
    await phone.sendStaleData(liveSid);
    assert.equal(outbox.length, 1);
    assert.deepEqual(await phone.open(outbox[0]!.envelope), { t: "revoked", sid: liveSid });

    // Someone else using the removed phone's id cannot make the computer answer.
    outbox.length = 0;
    rt.lastRevokedNoticeAt.clear();
    const stranger = await makePhone(rt, clientId, await generateIdentityKeyPair());
    await stranger.knock();
    assert.equal(outbox.length, 0);

    // A phone that was never paired gets no notice either.
    const unknown = await makePhone(rt, "phone-unknown", await generateIdentityKeyPair());
    await unknown.knock();
    assert.equal(outbox.length, 0);

    // Pairing again clears the record: the phone is served normally.
    rt.commitPairedClient(clientId, "iPhone", kp.publicJwk, "0000 0000");
    assert.equal(rt.identity.revokedClients?.length ?? 0, 0);
    await phone.knock();
    assert.equal((await phone.open(outbox.at(-1)!.envelope)).t, "ack");
  } finally {
    await runtime.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pending approvals can be listed, and every phone hears when one is settled", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-approvals-"));
  const runtime = new DaemonRuntime(path.join(tmp, "home"));
  try {
    await runtime.start({ disableAcp: true });
    const rt = runtime as unknown as RuntimeInternals;

    const events: Array<{ name: string; data: Record<string, unknown> }> = [];
    const written: Array<Record<string, unknown>> = [];
    const bridge = new AcpBridge(
      () => "agy",
      new SessionMetaStore(path.join(tmp, "home")),
      new NotifierService(() => ({
        enabled: false,
        notifyOnDone: false,
        notifyOnError: false,
        notifyOnPermission: false,
        feishuWebhook: "",
        wecomWebhook: "",
        barkUrl: "",
        customWebhook: ""
      })),
      {
        onSessionEvent: (name, data) => events.push({ name, data: data as Record<string, unknown> }),
        getInstalledSkills: () => [],
        defaultExecPolicy: () => "ask"
      }
    );
    const internals = bridge as unknown as {
      proc: { stdin: { writable: boolean; write: (s: string) => void }; kill: () => void };
      handlePermissionRequest: (rpcId: number, params: Record<string, unknown>) => Promise<void>;
    };
    internals.proc = {
      stdin: { writable: true, write: (s) => written.push(JSON.parse(s) as Record<string, unknown>) },
      kill: () => undefined
    };
    rt.acpBridges.set("test", bridge);

    const ask = (rpcId: number, sessionId: string, title: string) =>
      internals.handlePermissionRequest(rpcId, {
        sessionId,
        options: [
          { optionId: "allow_once", name: "允许一次", kind: "allow_once" },
          { optionId: "reject_once", name: "拒绝", kind: "reject_once" }
        ],
        toolCall: { title, rawInput: "rm -rf build" }
      });

    const first = ask(11, "session-a", "删除 build 目录");
    await new Promise((r) => setTimeout(r, 5));
    const second = ask(12, "session-b", "推送到远端");
    await new Promise((r) => setTimeout(r, 5));

    const listed = (await rt.dispatchRpc("permission.list", {}, "phone-1")) as {
      pending: PermissionRequestEvent[];
    };
    assert.deepEqual(
      listed.pending.map((p) => [p.sessionId, p.title]),
      [
        ["session-a", "删除 build 目录"],
        ["session-b", "推送到远端"]
      ]
    );
    assert.equal(listed.pending[0]!.commandOrPath, "rm -rf build");
    assert.deepEqual(
      events.filter((e) => e.name === "permission.request").map((e) => e.data.requestId),
      listed.pending.map((p) => p.requestId)
    );

    // Answered from a phone: the agent gets the choice, the phones are told it is settled.
    assert.equal(bridge.respondPermission(listed.pending[0]!.requestId, "allow_once"), true);
    await first;
    assert.deepEqual(written.at(-1), {
      jsonrpc: "2.0",
      id: 11,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } }
    });
    assert.deepEqual(events.at(-1), {
      name: "permission.resolved",
      data: { requestId: listed.pending[0]!.requestId, sessionId: "session-a", outcome: "selected" }
    });
    // Answering twice (two phones racing) does nothing the second time.
    assert.equal(bridge.respondPermission(listed.pending[0]!.requestId, "reject_once"), false);

    // Rejected: reported as cancelled.
    assert.equal(bridge.respondPermission(listed.pending[1]!.requestId, null), true);
    await second;
    assert.deepEqual(events.at(-1)?.data, {
      requestId: listed.pending[1]!.requestId,
      sessionId: "session-b",
      outcome: "cancelled"
    });
    assert.deepEqual(
      ((await rt.dispatchRpc("permission.list", {}, "phone-1")) as { pending: unknown[] }).pending,
      []
    );
  } finally {
    await runtime.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("presence and push calls are per phone, and a test notification needs a subscription", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pushrpc-"));
  const runtime = new DaemonRuntime(path.join(tmp, "home"));
  try {
    await runtime.start({ disableAcp: true });
    const rt = runtime as unknown as RuntimeInternals & {
      isClientOnScreen: (clientId: string) => boolean;
      clientSessions: Map<string, { online: boolean }>;
    };
    const info = (await rt.dispatchRpc("push.info", {}, "phone-1")) as {
      publicKey: string;
      subscribed: boolean;
    };
    assert.equal(Buffer.from(info.publicKey, "base64url").length, 65);
    assert.equal(info.subscribed, false);
    await assert.rejects(() => rt.dispatchRpc("push.test", {}, "phone-1"), /还没有开启系统通知/);
    await assert.rejects(
      () =>
        rt.dispatchRpc(
          "push.subscribe",
          { endpoint: "https://evil.example/hook", p256dh: "x", auth: "y" },
          "phone-1"
        ),
      /推送服务/
    );

    // "On screen" needs both a recent report and a live connection.
    assert.deepEqual(await rt.dispatchRpc("app.presence", { visible: true }, "phone-1"), {
      ok: true
    });
    assert.equal(rt.isClientOnScreen("phone-1"), false, "no live session yet");
    rt.clientSessions.set("phone-1", {
      online: true,
      current: null,
      bySid: new Map(),
      lastResetSentAt: 0
    } as never);
    assert.equal(rt.isClientOnScreen("phone-1"), true);
    await rt.dispatchRpc("app.presence", { visible: false }, "phone-1");
    assert.equal(rt.isClientOnScreen("phone-1"), false);
  } finally {
    await runtime.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
