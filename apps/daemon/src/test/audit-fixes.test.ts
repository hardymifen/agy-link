import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { computePairProof, generateIdentityKeyPair } from "@agy-link/protocol";
import { AcpBridge } from "../acp-bridge.js";
import { CodexBridge, CodexTurnError } from "../codex-bridge.js";
import { SessionMetaStore } from "../config.js";
import { DaemonRuntime } from "../daemon-runtime.js";
import { DesktopBridgeClient } from "../desktop-bridge-client.js";
import { startDesktopSidecarServer } from "../desktop-sidecar.js";
import { NotifierService } from "../notifier.js";
import { UsageCollector } from "../usage-collector.js";
import { WorkspaceService, normalizeLocalFilePath } from "../workspace.js";

function createSilentNotifier(sink?: Array<{ event: string; title: string; body: string }>) {
  const notifier = new NotifierService(() => ({
    enabled: false,
    notifyOnDone: false,
    notifyOnError: false,
    notifyOnPermission: false,
    feishuWebhook: "",
    wecomWebhook: "",
    barkUrl: "",
    customWebhook: ""
  }));
  if (sink) {
    (
      notifier as unknown as {
        send: (msg: { event: string; title: string; body: string }) => Promise<unknown>;
      }
    ).send = async (msg) => {
      sink.push(msg);
      return {};
    };
  }
  return notifier;
}

class MockRelaySocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  sent: string[] = [];
  pingCalls = 0;
  terminated = false;
  closed = false;

  send(data: string): void {
    this.sent.push(String(data));
  }

  ping(): void {
    this.pingCalls += 1;
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
  }

  close(): void {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
  }
}

test("Defect 1: Relay WebSocket enforces connect timeout & silence/pong deadline, emits pair.confirmed, and retries CODE_COLLISION", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix1-relay-"));
  const runtime = new DaemonRuntime(path.join(tmp, "home"));
  const sockets: MockRelaySocket[] = [];
  let reconnectScheduled = 0;

  try {
    const priv = runtime as unknown as {
      identity: {
        deviceId: string;
        identityKeyPair: { publicJwk: JsonWebKey };
        pairedClients: Array<{ clientId: string }>;
      };
      ws: unknown;
      relayConnectTimeoutMs: number;
      relayHeartbeatIntervalMs: number;
      relaySilenceDeadlineMs: number;
      lastRelayInboundAt: number;
      pairWindow: {
        code: string;
        secret: string;
        expiresAt: number;
        confirmedToRelay?: boolean;
        pending?: unknown;
      } | null;
      createRelayWebSocket: (url: string) => unknown;
      connectRelay: () => void;
      scheduleReconnect: () => void;
      checkRelayHeartbeat: (now?: number) => boolean;
      handleWsMessage: (raw: string) => Promise<void>;
      generatePairingCode: () => string;
    };

    priv.relayConnectTimeoutMs = 40;
    priv.relayHeartbeatIntervalMs = 25_000;
    priv.relaySilenceDeadlineMs = 45_000;

    await runtime.start({ disableAcp: true });

    const origScheduleReconnect = priv.scheduleReconnect.bind(runtime);
    priv.createRelayWebSocket = () => {
      const sock = new MockRelaySocket();
      sockets.push(sock);
      return sock;
    };
    priv.scheduleReconnect = () => {
      reconnectScheduled += 1;
      origScheduleReconnect();
    };

    // 1a. Connect establishment timeout while stuck in CONNECTING terminates socket & schedules reconnect
    const baseReconnects = reconnectScheduled;
    priv.connectRelay();
    const stuckConnecting = sockets.at(-1)!;
    assert.equal(stuckConnecting.readyState, WebSocket.CONNECTING);
    await new Promise((r) => setTimeout(r, 75));
    assert.equal(stuckConnecting.terminated, true);
    assert.ok(reconnectScheduled > baseReconnects, "connect timeout must schedule reconnect");

    // 1b. Heartbeat sends JSON ping + ws.ping(), updates inbound timestamp on pong/message, and drops silent sockets
    priv.connectRelay();
    const liveSock = sockets.at(-1)!;
    liveSock.readyState = WebSocket.OPEN;
    liveSock.emit("open");
    const tOpen = priv.lastRelayInboundAt;
    assert.ok(tOpen > 0);

    // First tick at +25s sends both control ping and ws.ping()
    assert.equal(priv.checkRelayHeartbeat(tOpen + 25_000), true);
    assert.equal(liveSock.pingCalls, 1);
    assert.equal(
      liveSock.sent.some((s) => {
        const p = JSON.parse(s) as { kind?: string; type?: string };
        return p.kind === "control" && p.type === "ping";
      }),
      true
    );

    // Receiving WS pong refreshes lastRelayInboundAt
    liveSock.emit("pong");
    const afterPongAt = priv.lastRelayInboundAt;
    assert.ok(afterPongAt >= tOpen);

    // Silence beyond 45_000ms terminates socket and schedules reconnect
    const reconnectsBeforeSilence = reconnectScheduled;
    assert.equal(priv.checkRelayHeartbeat(afterPongAt + 46_000), false);
    assert.equal(liveSock.terminated, true);
    assert.equal(reconnectScheduled, reconnectsBeforeSilence + 1);

    // 1c. requestPairingCode retries up to 3 times on CODE_COLLISION and succeeds
    const pairSock = new MockRelaySocket();
    pairSock.readyState = WebSocket.OPEN;
    priv.ws = pairSock;
    const generatedSeq = ["111111", "222222", "333333", "444444"];
    let seqIdx = 0;
    priv.generatePairingCode = () => generatedSeq[seqIdx++] ?? "999999";

    let registerAttempts = 0;
    pairSock.send = (raw: string) => {
      pairSock.sent.push(raw);
      const parsed = JSON.parse(raw) as { kind?: string; type?: string; code?: string };
      if (parsed.kind === "control" && parsed.type === "pair.register") {
        registerAttempts += 1;
        setImmediate(() => {
          if (registerAttempts <= 3) {
            void priv.handleWsMessage(
              JSON.stringify({
                kind: "control",
                type: "ack",
                refType: "pair.register",
                ok: false,
                code: "CODE_COLLISION",
                message: "Code already active"
              })
            );
          } else {
            void priv.handleWsMessage(
              JSON.stringify({
                kind: "control",
                type: "ack",
                refType: "pair.register",
                ok: true,
                data: { code: parsed.code, expiresAt: Date.now() + 120_000 }
              })
            );
          }
        });
      }
    };

    const pairInfo = await runtime.requestPairingCode();
    assert.equal(registerAttempts, 4);
    assert.equal(pairInfo.code, "444444");

    // Exhausting all 3 retries (4 consecutive collisions) rejects with CODE_COLLISION
    let failAttempts = 0;
    pairSock.send = (raw: string) => {
      pairSock.sent.push(raw);
      const parsed = JSON.parse(raw) as { kind?: string; type?: string };
      if (parsed.kind === "control" && parsed.type === "pair.register") {
        failAttempts += 1;
        setImmediate(() => {
          void priv.handleWsMessage(
            JSON.stringify({
              kind: "control",
              type: "ack",
              refType: "pair.register",
              ok: false,
              code: "CODE_COLLISION"
            })
          );
        });
      }
    };
    await assert.rejects(() => runtime.requestPairingCode());
    assert.equal(failAttempts, 4);

    // 1d. pair.accepted emits pair.confirmed after proof verification (QR & typed-code), never on bad proof
    const confirmSock = new MockRelaySocket();
    confirmSock.readyState = WebSocket.OPEN;
    priv.ws = confirmSock;
    const devicePub = priv.identity.identityKeyPair.publicJwk;
    const qrPhone = await generateIdentityKeyPair();
    const typedPhone = await generateIdentityKeyPair();

    // Invalid proof -> NO pair.confirmed
    priv.pairWindow = { code: "654321", secret: "qr-sec-1", expiresAt: Date.now() + 60_000 };
    await priv.handleWsMessage(
      JSON.stringify({
        kind: "control",
        type: "pair.accepted",
        code: "654321",
        clientId: "bad-phone",
        clientName: "Bad",
        publicJwk: qrPhone.publicJwk,
        proof: "invalid-proof"
      })
    );
    assert.equal(confirmSock.sent.length, 0);

    // QR proof -> immediate pair.confirmed
    priv.pairWindow = { code: "777888", secret: "qr-sec-2", expiresAt: Date.now() + 60_000 };
    const qrProof = await computePairProof(qrPhone.privateJwk, devicePub, {
      code: "777888",
      secret: "qr-sec-2",
      clientId: "qr-phone",
      clientPublicJwk: qrPhone.publicJwk,
      devicePublicJwk: devicePub
    });
    await priv.handleWsMessage(
      JSON.stringify({
        kind: "control",
        type: "pair.accepted",
        code: "777888",
        clientId: "qr-phone",
        clientName: "iPhone QR",
        publicJwk: qrPhone.publicJwk,
        proof: qrProof
      })
    );
    assert.equal(confirmSock.sent.length, 1);
    assert.deepEqual(JSON.parse(confirmSock.sent[0]!), {
      kind: "control",
      type: "pair.confirmed",
      code: "777888",
      deviceId: priv.identity.deviceId
    });

    // Typed-code proof -> pair.confirmed emitted after proof verification & client paired upon confirm
    priv.pairWindow = { code: "888999", secret: "qr-sec-3", expiresAt: Date.now() + 60_000 };
    const typedProof = await computePairProof(typedPhone.privateJwk, devicePub, {
      code: "888999",
      secret: "",
      clientId: "typed-phone",
      clientPublicJwk: typedPhone.publicJwk,
      devicePublicJwk: devicePub
    });
    await priv.handleWsMessage(
      JSON.stringify({
        kind: "control",
        type: "pair.accepted",
        code: "888999",
        clientId: "typed-phone",
        clientName: "iPhone Typed",
        publicJwk: typedPhone.publicJwk,
        proof: typedProof
      })
    );
    assert.equal(runtime.getPairStatus().state, "confirm");
    assert.equal(runtime.confirmPendingPair(true), true);
    const typedConfirmedFrames = confirmSock.sent
      .map((s) => JSON.parse(s) as { type?: string; code?: string; deviceId?: string })
      .filter((m) => m.type === "pair.confirmed" && m.code === "888999");
    assert.equal(typedConfirmedFrames.length, 1);
    assert.equal(typedConfirmedFrames[0]?.deviceId, priv.identity.deviceId);
  } finally {
    await runtime.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Defect 2 & 9: Read-only execution for /btw & execPolicy=plan, plus Desktop-to-ACP fallback config sync", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix2-9-readonly-"));
  const homeDir = path.join(tmp, "home");
  const agDir = path.join(tmp, "ag");
  const brainDir = path.join(agDir, "brain");
  const projDir = path.join(tmp, "proj");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  // 2a. DesktopSidecar + DesktopBridgeClient forward readOnly: true to ConversationService (with fallback) and agentapi --read-only
  const lsCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let rejectReadOnlyField = true;
  const fakeSid = "11111111-2222-4333-8444-555555555555";
  const mockLs = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
      string,
      unknown
    >;
    const method = (req.url || "").split("/").pop() || "";
    lsCalls.push({ method, body });
    if (method === "CreateConversation" && rejectReadOnlyField && "readOnly" in body) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "invalid_argument", message: 'unknown field "readOnly"' }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ conversation: { id: fakeSid, metadata: { projectId: "p1" } } }));
  });
  const lsPort = await new Promise<number>((resolve) => {
    mockLs.listen(0, "127.0.0.1", () => resolve((mockLs.address() as { port: number }).port));
  });

  const agentApiLog = path.join(tmp, "agentapi.jsonl");
  const mockAgentApi = path.join(tmp, "mock-agentapi.mjs");
  fs.writeFileSync(
    mockAgentApi,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(agentApiLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log("${fakeSid}");
`,
    "utf8"
  );

  let sidecar1: Awaited<ReturnType<typeof startDesktopSidecarServer>> | null = null;
  let sidecar2: Awaited<ReturnType<typeof startDesktopSidecarServer>> | null = null;
  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  process.env.AGY_BRAIN_DIR = brainDir;
  const runtime = new DaemonRuntime(path.join(tmp, "rt-home"));

  try {
    sidecar1 = await startDesktopSidecarServer({
      homeDir,
      antigravityDir: agDir,
      lsAddress: `127.0.0.1:${lsPort}`,
      csrfToken: "csrf-test",
      agentApiBin: { file: process.execPath, prefix: [mockAgentApi] }
    });
    const bridgeClient = new DesktopBridgeClient(homeDir);

    // ConversationService rejects readOnly -> sidecar falls back cleanly while keeping tags: ["side-question"]
    const created1 = await bridgeClient.createConversation({
      projectId: "p1",
      title: "旁路：只读测试",
      tags: ["side-question"],
      readOnly: true,
      prompt: "只读提问"
    });
    assert.equal(created1.conversationId, fakeSid);
    assert.equal(lsCalls.length, 2);
    assert.equal(lsCalls[0]?.body.readOnly, true);
    assert.deepEqual(lsCalls[0]?.body.tags, ["side-question"]);
    assert.equal("readOnly" in (lsCalls[1]?.body ?? {}), false);
    assert.equal(
      "prompt" in (lsCalls[1]?.body ?? {}),
      false,
      "fallback CreateConversation without readOnly must omit prompt and dispatch via --read-only CLI"
    );
    assert.deepEqual(lsCalls[1]?.body.tags, ["side-question"]);

    await bridgeClient.sendMessage({
      conversationId: fakeSid,
      text: "只读消息",
      model: "gemini-4-neon-high",
      readOnly: true
    });
    await sidecar1.close();
    sidecar1 = null;

    // Without ConversationService, new-conversation passes --read-only to agentapi
    const homeDirNoLs = path.join(tmp, "home-nols");
    fs.mkdirSync(homeDirNoLs, { recursive: true });
    sidecar2 = await startDesktopSidecarServer({
      homeDir: homeDirNoLs,
      antigravityDir: agDir,
      lsAddress: "",
      csrfToken: "",
      agentApiBin: { file: process.execPath, prefix: [mockAgentApi] }
    });
    const bridgeNoLs = new DesktopBridgeClient(homeDirNoLs);
    await bridgeNoLs.createConversation({
      title: "CLI ReadOnly",
      prompt: "只读创建",
      readOnly: true
    });
    await sidecar2.close();
    sidecar2 = null;

    const loggedArgs = fs
      .readFileSync(agentApiLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    assert.deepEqual(loggedArgs[0], [
      "send-message",
      "--as-user",
      "--read-only",
      "--",
      fakeSid,
      "只读提问"
    ]);
    assert.deepEqual(loggedArgs[1]?.slice(0, 4), [
      "send-message",
      "--as-user",
      "--read-only",
      "--model=gemini-4-neon-high"
    ]);
    assert.deepEqual(loggedArgs[2]?.slice(0, 2), ["new-conversation", "--read-only"]);

    // 2b & 9. DaemonRuntime:
    // - /btw via desktop passes readOnly: true on createConversation & sendMessage
    // - Regular session with execPolicy="plan" routes through AcpBridge (strictMode: true) when ACP is enabled (!disableAcp)
    // - Desktop-to-ACP fallback syncs saved model, thoughtLevel, and execPolicy before sendPrompt
    await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      disableAcp: boolean;
      desktopBridge: unknown;
      acpBridges: Map<string, AcpBridge>;
      metaStore: SessionMetaStore;
      dispatchRpc: (m: string, p: Record<string, unknown>, c?: string) => Promise<unknown>;
      sendPromptSmart: (
        sid: string,
        inp: { text: string; cwd: string; images?: Array<{ mimeType: string; dataBase64: string }> }
      ) => Promise<void>;
    };
    priv.disableAcp = false; // Enable ACP routing while substituting a controlled mock AcpBridge

    let desktopOnline = true;
    const desktopCreateCalls: Array<Record<string, unknown>> = [];
    const desktopSendCalls: Array<Record<string, unknown>> = [];
    const regSid = "22222222-3333-4444-8555-666666666666";
    const btwSid = "33333333-4444-4555-8666-777777777777";

    priv.desktopBridge = {
      isAvailable: async () => desktopOnline,
      listConversations: async () => [],
      getConversationState: async (id: string) => ({
        ok: true,
        exists: true,
        conversationId: id,
        runState: "RUN_STATE_IDLE",
        updateTime: "2026-12-13T10:00:00Z"
      }),
      createConversation: async (inp: Record<string, unknown>) => {
        desktopCreateCalls.push(inp);
        return { ok: true, conversationId: btwSid, projectId: "p1" };
      },
      sendMessage: async (inp: Record<string, unknown>) => {
        desktopSendCalls.push(inp);
        return { ok: true, conversationId: String(inp.conversationId), attachedPaths: [] };
      },
      updateConversation: async () => ({ ok: true }),
      deleteConversation: async () => ({ ok: true })
    };

    const acpRpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const mockAcp = new AcpBridge(
      () => "/usr/bin/true",
      priv.metaStore,
      createSilentNotifier(),
      {
        onSessionEvent: () => undefined,
        getInstalledSkills: () => [],
        defaultExecPolicy: () => "auto"
      }
    );
    (
      mockAcp as unknown as {
        proc: unknown;
        rpc: (m: string, p: Record<string, unknown>) => Promise<unknown>;
      }
    ).proc = { stdin: { writable: true, write: () => undefined }, kill: () => undefined };
    (
      mockAcp as unknown as {
        rpc: (m: string, p: Record<string, unknown>) => Promise<unknown>;
      }
    ).rpc = async (method, params) => {
      acpRpcCalls.push({ method, params });
      if (method === "session/resume") {
        return { sessionId: params.sessionId };
      }
      if (method === "session/prompt") {
        return { stopReason: "end_turn", usage: { totalTokens: 12 } };
      }
      return {};
    };
    priv.acpBridges.set("antigravity", mockAcp);

    // /btw with image attachment passes readOnly: true to both createConversation and sendMessage
    const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString(
      "base64"
    );
    const btwRes = (await priv.dispatchRpc("session.btw", {
      parentSessionId: regSid,
      question: "检查只读旁路",
      images: [{ mimeType: "image/png", dataBase64: tinyPng }],
      cwd: projDir
    })) as { via: string };
    assert.equal(btwRes.via, "desktop");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(desktopCreateCalls[0]?.readOnly, true);
    assert.deepEqual(desktopCreateCalls[0]?.tags, ["side-question"]);
    assert.equal(desktopSendCalls[0]?.readOnly, true);

    // Regular session: selecting model/effort on Desktop, then switching execPolicy="plan" routes through AcpBridge!
    await priv.dispatchRpc("session.setConfig", {
      sessionId: regSid,
      model: "claude-opus-5-5",
      thoughtLevel: "medium",
      execPolicy: "auto"
    });
    assert.equal(acpRpcCalls.length, 0, "auto config while Desktop is online stays on Desktop");

    const planCfgRes = (await priv.dispatchRpc("session.setConfig", {
      sessionId: regSid,
      execPolicy: "plan"
    })) as { config: { execPolicy: string; executionChannel: string } };
    assert.equal(planCfgRes.config.execPolicy, "plan");
    assert.equal(planCfgRes.config.executionChannel, "acp");
    assert.equal(
      acpRpcCalls.some(
        (c) =>
          c.method === "session/set_config_option" &&
          c.params.configId === "mode" &&
          c.params.value === "plan"
      ),
      true
    );

    // Dispatched prompt while execPolicy === "plan" uses AcpBridge, NOT Desktop sendMessage!
    const desktopSendsBeforePlanPrompt = desktopSendCalls.length;
    await priv.sendPromptSmart(regSid, { text: "只读分析架构", cwd: projDir });
    assert.equal(
      desktopSendCalls.length,
      desktopSendsBeforePlanPrompt,
      "plan mode must not bypass ACP via unrestricted Desktop sendMessage"
    );
    assert.equal(
      acpRpcCalls.some((c) => c.method === "session/prompt" && c.params.sessionId === regSid),
      true
    );

    // Defect 9: Desktop session with saved model + effort + execPolicy="auto" falls back to ACP when Desktop goes offline
    const fallbackSid = "44444444-5555-4666-8777-888888888888";
    desktopOnline = true;
    await priv.dispatchRpc("session.setConfig", {
      sessionId: fallbackSid,
      model: "claude-sonnet-5-5",
      thoughtLevel: "low",
      execPolicy: "auto"
    });
    acpRpcCalls.length = 0;
    desktopOnline = false;

    await priv.sendPromptSmart(fallbackSid, { text: "桌面离线回退执行", cwd: projDir });
    const promptCallIdx = acpRpcCalls.findIndex((c) => c.method === "session/prompt");
    assert.ok(promptCallIdx > 0, "session/prompt must run after config sync");
    const prePromptSetCalls = acpRpcCalls
      .slice(0, promptCallIdx)
      .filter((c) => c.method === "session/set_config_option");
    assert.equal(
      prePromptSetCalls.some(
        (c) => c.params.configId === "model" && c.params.value === "claude-sonnet-5-5-low"
      ),
      true,
      "fallback must apply saved full model ID before prompt"
    );
    assert.equal(
      prePromptSetCalls.some(
        (c) => c.params.configId === "thought_level" && c.params.value === "low"
      ),
      true,
      "fallback must apply saved thoughtLevel before prompt"
    );
    assert.equal(
      prePromptSetCalls.some((c) => c.params.configId === "mode" && c.params.value === "auto"),
      true,
      "fallback must apply saved execPolicy before prompt"
    );
  } finally {
    if (sidecar1) await sidecar1.close();
    if (sidecar2) await sidecar2.close();
    await runtime.stop();
    await new Promise<void>((resolve) => mockLs.close(() => resolve()));
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Defect 3, 4, 5, 6: AcpBridge handles child exit during approval, reloads desiredConfigs on restart, cancels approvals on cancel/close, and suppresses false done alerts", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix3456-acp-"));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    const rpcLogPath = path.join(tmp, "acp-rpc.jsonl");
    const pidLogPath = path.join(tmp, "acp-pids.txt");
    const mockAgyBin = path.join(tmp, "mock-agy");
    fs.writeFileSync(
      mockAgyBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
fs.appendFileSync(${JSON.stringify(pidLogPath)}, String(process.pid) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(rpcLogPath)}, JSON.stringify({ pid: process.pid, msg }) + "\\n");
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s1" } }) + "\\n");
    return;
  }
  if (msg.method === "session/resume" || msg.method === "session/load") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } }) + "\\n");
    return;
  }
  if (msg.method === "session/set_config_option") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text || "";
    if (text === "CRASH_DURING_APPROVAL") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 901,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          title: "Run deploy",
          options: [{ optionId: "allow_once", name: "Allow" }]
        }
      }) + "\\n");
      setTimeout(() => process.exit(1), 30);
      return;
    }
    if (text.startsWith("STOP_REASON:")) {
      const stopReason = text.slice("STOP_REASON:".length);
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason, usage: { totalTokens: 5 } } }) + "\\n");
      return;
    }
    if (text === "WAIT_FOR_CANCEL") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 902,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          title: "Pending before cancel",
          options: [{ optionId: "allow_once", name: "Allow" }]
        }
      }) + "\\n");
      global.__pendingPromptId = msg.id;
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { totalTokens: 10 } } }) + "\\n");
    return;
  }
  if (msg.method === "session/cancel") {
    if (global.__pendingPromptId !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: global.__pendingPromptId, result: { stopReason: "end_turn" } }) + "\\n");
      global.__pendingPromptId = undefined;
    }
    return;
  }
  if (msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
      { mode: 0o755 }
    );

    const store = new SessionMetaStore(tmp);
    const notifications: Array<{ event: string; title: string; body: string }> = [];
    const sessionEvents: Array<{ eventName: string; data: Record<string, unknown> }> = [];
    const bridge = new AcpBridge(
      () => mockAgyBin,
      store,
      createSilentNotifier(notifications),
      {
        onSessionEvent: (eventName, data) =>
          sessionEvents.push({ eventName, data: (data ?? {}) as Record<string, unknown> }),
        getInstalledSkills: () => [],
        defaultExecPolicy: () => "ask"
      }
    );

    // Create session & configure desired model/effort/execPolicy on Child 1
    const created = await bridge.createSession(tmp, "plan");
    const sid = created.sessionId;
    await bridge.setConfig(sid, {
      model: "claude-opus-5-5-medium",
      thoughtLevel: "medium",
      execPolicy: "plan"
    });
    assert.equal(bridge.hasSessionLoaded(sid), true);

    // Defect 3: Child exits while tool approval is pending -> no unhandled rejection, approval cancelled cleanly
    await assert.rejects(() => bridge.sendPrompt(sid, { text: "CRASH_DURING_APPROVAL", cwd: tmp }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(unhandled.length, 0, "ACP exit during pending permission must not produce unhandled rejection");
    assert.equal(bridge.listPendingPermissions().length, 0);
    assert.equal(bridge.hasSessionLoaded(sid), false, "child exit must clear loadedSessions");

    // Defect 4: Next sendPrompt spawns Child 2, reloads session, and re-applies desiredConfigs before session/prompt!
    notifications.length = 0;
    const okRes = await bridge.sendPrompt(sid, { text: "NORMAL_AFTER_RESTART", cwd: tmp });
    assert.equal(okRes.stopReason, "end_turn");
    assert.equal(bridge.hasSessionLoaded(sid), true);
    assert.equal(
      notifications.filter((n) => n.event === "done" && n.title === "任务已完成").length,
      1
    );

    const pids = fs.readFileSync(pidLogPath, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(pids.length, 2, "second child process must have spawned");
    const child2Pid = Number(pids[1]);
    const child2Calls = fs
      .readFileSync(rpcLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { pid: number; msg: { method?: string; params?: Record<string, unknown> } })
      .filter((entry) => entry.pid === child2Pid && entry.msg.method);
    const child2Methods = child2Calls.map((c) => c.msg.method);
    const resumeIdx = child2Methods.indexOf("session/resume");
    const promptIdx = child2Methods.indexOf("session/prompt");
    assert.ok(resumeIdx >= 0 && promptIdx > resumeIdx, "Child 2 must reload session before prompt");
    const reappliedConfigs = child2Calls
      .slice(resumeIdx + 1, promptIdx)
      .filter((c) => c.msg.method === "session/set_config_option")
      .map((c) => `${String(c.msg.params?.configId)}=${String(c.msg.params?.value)}`);
    assert.deepEqual(reappliedConfigs, [
      "mode=plan",
      "model=claude-opus-5-5-medium",
      "thought_level=medium"
    ]);

    // Defect 5 & 6: cancelSession cancels pending tool approvals, rejects late respondPermission,
    // AND suppresses false "任务已完成" notifications even if ACP resolves prompt after cancel!
    notifications.length = 0;
    sessionEvents.length = 0;
    const cancelTurnPromise = bridge.sendPrompt(sid, { text: "WAIT_FOR_CANCEL", cwd: tmp });
    const deadline = Date.now() + 1500;
    while (bridge.listPendingPermissions().length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const pendingBeforeCancel = bridge.listPendingPermissions();
    assert.equal(pendingBeforeCancel.length, 1);
    const cancelReqId = pendingBeforeCancel[0]!.requestId;

    await bridge.cancelSession(sid);
    assert.equal(bridge.listPendingPermissions().length, 0);
    assert.equal(
      bridge.respondPermission(cancelReqId, "allow_once"),
      false,
      "late respondPermission after cancelSession must be rejected"
    );
    assert.equal(
      sessionEvents.some(
        (e) =>
          e.eventName === "permission.resolved" &&
          e.data.requestId === cancelReqId &&
          e.data.outcome === "cancelled"
      ),
      true
    );
    const cancelTurnRes = await cancelTurnPromise;
    assert.equal(cancelTurnRes.stopReason, "cancelled");
    assert.equal(
      notifications.some((n) => n.event === "done"),
      false,
      "cancelled ACP turn must NOT trigger 任务已完成 push"
    );

    // Defect 6: Abnormal stopReasons ("cancelled", "aborted", "error", "failed") never trigger "任务已完成"
    for (const abnormal of ["cancelled", "canceled", "aborted", "error", "failed"]) {
      notifications.length = 0;
      const res = await bridge.sendPrompt(sid, { text: `STOP_REASON:${abnormal}`, cwd: tmp });
      assert.equal(res.stopReason, abnormal);
      assert.equal(
        notifications.some((n) => n.event === "done"),
        false,
        `stopReason=${abnormal} must not send done notification`
      );
    }

    // Defect 5: closeSession also cancels any pending permissions for that session
    const privBridge = bridge as unknown as {
      handlePermissionRequest: (rpcId: number, params: Record<string, unknown>) => Promise<void>;
    };
    const closePermTask = privBridge.handlePermissionRequest(999, {
      sessionId: sid,
      title: "Pending before close",
      options: [{ optionId: "allow_once", name: "Allow" }]
    });
    await new Promise((r) => setTimeout(r, 15));
    const closePending = bridge.listPendingPermissions();
    assert.equal(closePending.length, 1);
    const closeReqId = closePending[0]!.requestId;
    await bridge.closeSession(sid);
    await closePermTask;
    assert.equal(bridge.listPendingPermissions().length, 0);
    assert.equal(bridge.respondPermission(closeReqId, "allow_once"), false);

    bridge.stop();
  } finally {
    process.off("unhandledRejection", onUnhandled);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Defect 7: Rejects overlapping concurrent session.prompt and treats Codex nonzero exit after partial output as error without done notification", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix7-codex-"));
  const homeDir = path.join(tmp, "home");
  const brainDir = path.join(tmp, "brain");
  const codexHome = path.join(tmp, "codex-home");
  const projDir = path.join(tmp, "proj");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const mockCodexBin = path.join(tmp, "mock-codex");
  fs.writeFileSync(
    mockCodexBin,
    `#!/usr/bin/env node
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "th-partial-1" }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "item.updated",
    item: { id: "msg-1", type: "agent_message", text: "Partial streamed answer before crash" }
  }) + "\\n");
  if (input.includes("SLOW_CRASH")) {
    setTimeout(() => {
      process.stderr.write("fatal upstream network reset\\n");
      process.exit(2);
    }, 180);
  } else {
    process.stderr.write("unexpected panic\\n");
    process.exit(1);
  }
});
`,
    { mode: 0o755 }
  );
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    'model_provider = "custom"\nmodel = "gpt-6-codex"\n',
    "utf8"
  );

  const prevCodexBin = process.env.AGY_LINK_CODEX_BIN;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  process.env.AGY_LINK_CODEX_BIN = mockCodexBin;
  process.env.CODEX_HOME = codexHome;
  process.env.AGY_BRAIN_DIR = brainDir;

  const runtime = new DaemonRuntime(homeDir);
  const notifications: Array<{ event: string; title: string; body: string }> = [];

  try {
    // 7a. Direct CodexBridge.runTurn: nonzero exit after partial assistantText rejects with CodexTurnError & emits stopReason="error"
    const directBridge = new CodexBridge();
    const directEvents: Array<Record<string, unknown>> = [];
    let caughtErr: unknown;
    try {
      await directBridge.runTurn({
        sessionId: "direct-s1",
        cwd: projDir,
        prompt: "FAST_CRASH",
        thoughtLevel: "high",
        execPolicy: "auto",
        hooks: {
          onSessionEvent: (_name, data) => directEvents.push(data as Record<string, unknown>)
        }
      });
    } catch (err) {
      caughtErr = err;
    }
    assert.ok(caughtErr instanceof CodexTurnError);
    assert.equal(caughtErr.stopReason, "error");
    assert.equal(caughtErr.partialResult.assistantText, "Partial streamed answer before crash");
    const doneEv = directEvents.find((e) => e.kind === "turn_done");
    assert.equal(doneEv?.stopReason, "error");

    // 7b. DaemonRuntime: concurrent overlapping session.prompt rejected; crashed Codex preserves partial output & never notifies "任务已完成"
    await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      metaStore: SessionMetaStore;
      notifier: { send: (msg: { event: string; title: string; body: string }) => Promise<unknown> };
      codexTranscripts: { readItems: (sid: string) => Array<{ role: string; content: string }> };
      isSessionActivelyRunning: (sid: string) => boolean;
      dispatchRpc: (m: string, p: Record<string, unknown>, c?: string) => Promise<unknown>;
    };
    priv.notifier.send = async (msg) => {
      notifications.push(msg);
      return {};
    };

    const sid = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    priv.metaStore.update(sid, {
      lastModel: "codex",
      lastThoughtLevel: "high",
      lastModelUpdatedAt: Date.now(),
      projectPath: projDir
    });

    await priv.dispatchRpc(
      "session.prompt",
      { sessionId: sid, text: "SLOW_CRASH", cwd: projDir },
      "client-a"
    );
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(priv.isSessionActivelyRunning(sid), true);

    // Overlapping prompt from another client while turn 1 is still running MUST be rejected!
    await assert.rejects(
      () =>
        priv.dispatchRpc(
          "session.prompt",
          { sessionId: sid, text: "OVERLAPPING_PROMPT", cwd: projDir },
          "client-b"
        ),
      /当前会话正在执行上一轮任务/
    );

    // Wait for SLOW_CRASH to finish exiting with code 2
    const waitUntil = Date.now() + 1500;
    while (priv.isSessionActivelyRunning(sid) && Date.now() < waitUntil) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(
      notifications.some((n) => n.event === "done"),
      false,
      "failed Codex turn must never send 任务已完成 notification"
    );
    assert.equal(
      notifications.some((n) => n.event === "error"),
      true,
      "failed Codex turn sends error notification"
    );
    const persisted = priv.codexTranscripts.readItems(sid);
    assert.equal(
      persisted.some(
        (it) =>
          it.role === "assistant" && it.content.includes("Partial streamed answer before crash")
      ),
      true,
      "partial streamed output must be preserved in transcript"
    );
    assert.equal(
      persisted.some((it) => it.role === "system" && it.content.includes("Codex 执行失败")),
      true
    );
  } finally {
    await runtime.stop();
    if (prevCodexBin === undefined) delete process.env.AGY_LINK_CODEX_BIN;
    else process.env.AGY_LINK_CODEX_BIN = prevCodexBin;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Defect 8: pollDesktopTurnCompletion does not falsely report completion on unchanged IDLE state and completes when activity occurs", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix8-poll-"));
  const homeDir = path.join(tmp, "home");
  const brainDir = path.join(tmp, "brain");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  process.env.AGY_BRAIN_DIR = brainDir;
  const runtime = new DaemonRuntime(homeDir);
  const notifications: Array<{ event: string; title: string }> = [];
  const turnDoneEvents: Array<Record<string, unknown>> = [];

  try {
    await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      desktopBridge: unknown;
      notifier: { send: (msg: { event: string; title: string }) => Promise<unknown> };
      desktopRunningSessions: Map<string, { startedAt: number; timer: NodeJS.Timeout | null }>;
      broadcastEvent: (ev: string, data: Record<string, unknown>) => Promise<void>;
      pollDesktopTurnCompletion: (
        sid: string,
        entry: { startedAt: number; timer: NodeJS.Timeout | null },
        preUpdateTime?: string,
        options?: {
          notify?: boolean;
          pollIntervalMs?: number;
          pickupTimeoutMs?: number;
        }
      ) => void;
    };

    priv.notifier.send = async (msg) => {
      notifications.push(msg);
      return {};
    };
    const origBroadcast = priv.broadcastEvent.bind(runtime);
    priv.broadcastEvent = async (ev, data) => {
      if (ev === "session.event" && data.kind === "turn_done") {
        turnDoneEvents.push(data);
      }
      return origBroadcast(ev, data);
    };

    // 8a. Unchanged IDLE across >10 polls until pickupTimeout -> NO "任务已完成" notification, stopReason="pickup_timeout"
    const sidUnchanged = "88888888-9999-4aaa-8bbb-cccccccccccc";
    let pollCalls = 0;
    let mockRunState = "RUN_STATE_IDLE";
    let mockUpdateTime = "2026-12-13T10:00:00Z";
    priv.desktopBridge = {
      isAvailable: async () => true,
      listConversations: async () => [],
      getConversationState: async (cid: string) => {
        pollCalls += 1;
        return {
          ok: true,
          exists: true,
          conversationId: cid,
          runState: mockRunState,
          updateTime: mockUpdateTime
        };
      }
    };

    const entry1 = { startedAt: Date.now(), timer: null as NodeJS.Timeout | null };
    priv.desktopRunningSessions.set(sidUnchanged, entry1);
    priv.pollDesktopTurnCompletion(sidUnchanged, entry1, "2026-12-13T10:00:00Z", {
      notify: true,
      pollIntervalMs: 12,
      pickupTimeoutMs: 160
    });

    // After ~105ms (>8 polls), still inside pickup window and NOT falsely completed!
    await new Promise((r) => setTimeout(r, 105));
    assert.ok(pollCalls >= 6);
    assert.equal(notifications.length, 0);
    assert.equal(turnDoneEvents.length, 0);
    assert.equal(priv.desktopRunningSessions.has(sidUnchanged), true);

    // Wait past pickupTimeoutMs (160ms) -> cleans up quietly with uncertain pickup_timeout, 0 done notifications
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(priv.desktopRunningSessions.has(sidUnchanged), false);
    assert.equal(notifications.length, 0, "unchanged IDLE must never send 任务已完成");
    assert.equal(turnDoneEvents.length, 1);
    assert.equal(turnDoneEvents[0]?.stopReason, "pickup_timeout");
    assert.equal(turnDoneEvents[0]?.uncertain, true);

    // 8b. Queued turn that transitions IDLE -> RUNNING -> IDLE within pickup window DOES complete & notify!
    const sidPickedUp = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
    notifications.length = 0;
    turnDoneEvents.length = 0;
    pollCalls = 0;
    mockRunState = "RUN_STATE_IDLE";
    priv.desktopBridge = {
      isAvailable: async () => true,
      listConversations: async () => [],
      getConversationState: async (cid: string) => {
        pollCalls += 1;
        if (pollCalls === 4 || pollCalls === 5) {
          mockRunState = "RUN_STATE_RUNNING";
        } else if (pollCalls >= 6) {
          mockRunState = "RUN_STATE_IDLE";
          mockUpdateTime = "2026-12-13T10:01:00Z";
        }
        return {
          ok: true,
          exists: true,
          conversationId: cid,
          runState: mockRunState,
          updateTime: mockUpdateTime
        };
      }
    };

    const entry2 = { startedAt: Date.now(), timer: null as NodeJS.Timeout | null };
    priv.desktopRunningSessions.set(sidPickedUp, entry2);
    priv.pollDesktopTurnCompletion(sidPickedUp, entry2, "2026-12-13T10:00:00Z", {
      notify: true,
      pollIntervalMs: 12,
      pickupTimeoutMs: 400
    });

    await new Promise((r) => setTimeout(r, 160));
    assert.equal(priv.desktopRunningSessions.has(sidPickedUp), false);
    assert.equal(turnDoneEvents.length, 1);
    assert.equal(turnDoneEvents[0]?.stopReason, "end_turn");
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.title, "任务已完成");
  } finally {
    await runtime.stop();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Defect 10: UsageCollector detects equal-size and larger file replacements (brain & Codex) and normalizeLocalFilePath preserves # filenames", async () => {
  // 10a. normalizeLocalFilePath + WorkspaceService.previewFile with # in filename
  assert.deepEqual(normalizeLocalFilePath("/work/C#Guide.md"), {
    filePath: "/work/C#Guide.md",
    lineRange: undefined
  });
  assert.deepEqual(normalizeLocalFilePath("D:\\work\\C#Guide.md"), {
    filePath: "D:\\work\\C#Guide.md",
    lineRange: undefined
  });
  assert.deepEqual(normalizeLocalFilePath("/work/C#Guide.md#L10-L20"), {
    filePath: "/work/C#Guide.md",
    lineRange: "L10-L20"
  });
  assert.deepEqual(normalizeLocalFilePath("/work/C#Guide.md#L12C3-L15C9"), {
    filePath: "/work/C#Guide.md",
    lineRange: "L12-L15"
  });
  assert.deepEqual(normalizeLocalFilePath("file:///work/C%23Guide.md#L10-L20"), {
    filePath: "/work/C#Guide.md",
    lineRange: "L10-L20"
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix10-usage-ws-"));
  try {
    const wsRoot = path.join(tmp, "ws");
    fs.mkdirSync(path.join(wsRoot, "docs"), { recursive: true });
    const csharpDoc = path.join(wsRoot, "docs", "C#Guide.md");
    fs.writeFileSync(csharpDoc, "Line 1\nLine 2\nLine 3\n", "utf8");
    const ws = new WorkspaceService(() => [wsRoot]);
    const preview1 = ws.previewFile(csharpDoc);
    assert.equal(preview1.name, "C#Guide.md");
    assert.match(preview1.content, /Line 1/);
    const preview2 = ws.previewFile(`${csharpDoc}#L2-L3`);
    assert.equal(preview2.name, "C#Guide.md");
    assert.equal(preview2.lineRange, "L2-L3");

    // 10b. UsageCollector equal-size & larger file replacement for BOTH Brain and Codex logs
    const brainDir = path.join(tmp, "brain");
    const codexHome = path.join(tmp, "codex");
    const convId = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
    const brainLogDir = path.join(brainDir, convId, ".system_generated", "logs");
    const codexSessDir = path.join(codexHome, "sessions", "2026", "12");
    fs.mkdirSync(brainLogDir, { recursive: true });
    fs.mkdirSync(codexSessDir, { recursive: true });

    const brainFile = path.join(brainLogDir, "transcript.jsonl");
    const codexFile = path.join(codexSessDir, "rollout-1.jsonl");
    const nowIso = new Date().toISOString();

    const makeBrainLine = (inp: number, out: number, padLen: number) =>
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        created_at: nowIso,
        input_tokens: inp,
        output_tokens: out,
        cache_read_tokens: 0,
        pad: "x".repeat(padLen)
      }) + "\n";

    const makeCodexLine = (inp: number, out: number, padLen: number) =>
      JSON.stringify({
        timestamp: nowIso,
        type: "event_msg",
        pad: "y".repeat(padLen),
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: inp,
              output_tokens: out,
              cached_input_tokens: 0
            }
          }
        }
      }) + "\n";

    const brainInitial = makeBrainLine(500, 100, 40);
    const codexInitial = makeCodexLine(300, 60, 40);
    fs.writeFileSync(brainFile, brainInitial, "utf8");
    fs.writeFileSync(codexFile, codexInitial, "utf8");

    const collector = new UsageCollector({
      getAgyBin: () => "agy",
      getBrainDir: () => brainDir,
      getAvailableModels: () => [],
      getCodexStatus: () => ({ available: true, bin: "codex", configuredModel: "gpt-test", modelOption: null }),
      codexHome,
      execUsage: async () => "{}"
    });

    const r1 = await collector.getUsage();
    assert.equal(r1.windows.month.inputTokens, 800);
    assert.equal(r1.windows.month.outputTokens, 160);

    // Replace BOTH files in-place with DIFFERENT content of the EXACT SAME BYTE LENGTH!
    let brainEqual = makeBrainLine(120, 30, 40);
    const brainDelta = Buffer.byteLength(brainInitial) - Buffer.byteLength(brainEqual);
    brainEqual = makeBrainLine(120, 30, 40 + brainDelta);
    assert.equal(Buffer.byteLength(brainEqual), Buffer.byteLength(brainInitial));

    let codexEqual = makeCodexLine(200, 50, 40);
    const codexDelta = Buffer.byteLength(codexInitial) - Buffer.byteLength(codexEqual);
    codexEqual = makeCodexLine(200, 50, 40 + codexDelta);
    assert.equal(Buffer.byteLength(codexEqual), Buffer.byteLength(codexInitial));

    fs.writeFileSync(brainFile, brainEqual, "utf8");
    fs.writeFileSync(codexFile, codexEqual, "utf8");

    const r2 = await collector.getUsage();
    assert.equal(
      r2.windows.month.inputTokens,
      320,
      "equal-size replacement must discard old buckets and rescan from offset 0"
    );
    assert.equal(r2.windows.month.outputTokens, 80);

    // Replace BOTH files via atomic rename (new inode) with LARGER files!
    const brainTmp = `${brainFile}.tmp`;
    const codexTmp = `${codexFile}.tmp`;
    fs.writeFileSync(brainTmp, makeBrainLine(900, 90, 120), "utf8");
    fs.writeFileSync(codexTmp, makeCodexLine(700, 70, 120), "utf8");
    fs.renameSync(brainTmp, brainFile);
    fs.renameSync(codexTmp, codexFile);

    const r3 = await collector.getUsage();
    assert.equal(
      r3.windows.month.inputTokens,
      1600,
      "larger replacement must discard old buckets and rescan from offset 0"
    );
    assert.equal(r3.windows.month.outputTokens, 160);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Atomic concurrent session.prompt reservation and resilient pairWindow on bogus proof", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-atomic-pair-"));
  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  process.env.AGY_BRAIN_DIR = path.join(tmp, "brain");
  const runtime = new DaemonRuntime(path.join(tmp, "home"));
  try {
    await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      desktopBridge: {
        isAvailable: () => Promise<boolean>;
        getConversationState: (id: string) => Promise<Record<string, unknown>>;
        sendMessage: (inp: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };
      pairWindow: {
        code: string;
        secret: string;
        expiresAt: number;
        failedProofs?: number;
      } | null;
      handlePairAccepted: (msg: Record<string, unknown>) => Promise<void>;
      dispatchRpc: (m: string, p: Record<string, unknown>, c?: string) => Promise<unknown>;
    };

    // 1. Two concurrent session.prompt calls racing across async desktopBridge.isAvailable()
    let sendCalls = 0;
    priv.desktopBridge = {
      isAvailable: async () => {
        await new Promise((r) => setTimeout(r, 25));
        return true;
      },
      getConversationState: async (id) => ({
        ok: true,
        exists: true,
        conversationId: id,
        runState: "RUN_STATE_IDLE",
        updateTime: "2026-12-13T10:00:00Z"
      }),
      sendMessage: async (inp) => {
        sendCalls += 1;
        return { ok: true, conversationId: String(inp.conversationId), attachedPaths: [] };
      }
    };

    const sid = "99999999-8888-4777-8666-555555555555";
    const [r1, r2] = await Promise.allSettled([
      priv.dispatchRpc("session.prompt", { sessionId: sid, text: "First" }, "phone-1"),
      priv.dispatchRpc("session.prompt", { sessionId: sid, text: "Second" }, "phone-2")
    ]);
    assert.equal(r1.status, "fulfilled");
    assert.equal(r2.status, "rejected", "second simultaneous prompt must be rejected atomically");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sendCalls, 1);

    // 2. One invalid pairing proof does NOT wipe pairWindow
    const attackerKp = await generateIdentityKeyPair();
    priv.pairWindow = {
      code: "654321",
      secret: "qr-secret-abc",
      expiresAt: Date.now() + 60_000
    };
    await priv.handlePairAccepted({
      kind: "control",
      type: "pair.accepted",
      code: "654321",
      clientId: "attacker-1",
      clientName: "Attacker",
      publicJwk: attackerKp.publicJwk,
      proof: "bogus-proof",
      mode: "qr"
    });
    assert.ok(priv.pairWindow !== null, "single bogus proof must not destroy live pairWindow");
    assert.equal(priv.pairWindow?.failedProofs, 1);
  } finally {
    await runtime.stop();
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
