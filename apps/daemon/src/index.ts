#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import qrcode from "qrcode-terminal";
import {
  detectAgyBinary,
  getAgyLinkHome,
  loadOrCreateDaemonConfig,
  loadOrCreateDeviceIdentity
} from "./config.js";
import { DaemonRuntime, type DaemonLockInfo } from "./daemon-runtime.js";

function readLock(): DaemonLockInfo | null {
  const lockPath = path.join(getAgyLinkHome(), "daemon.lock.json");
  if (!fs.existsSync(lockPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(lockPath, "utf8")) as DaemonLockInfo;
  } catch {
    return null;
  }
}

import readline from "node:readline";
import type { PairStatus } from "./daemon-runtime.js";

interface PairTicket {
  code: string;
  secret?: string;
  keyFingerprint?: string;
}

function relayWsToHttpPairUrl(relayUrl: string, ticket: PairTicket): string {
  const u = new URL(relayUrl);
  u.protocol = u.protocol === "wss:" ? "https:" : "http:";
  u.pathname = u.pathname.replace(/\/ws$/, "/");
  u.searchParams.set("pair", ticket.code);
  // The fragment never reaches the relay. It carries a one-time secret and this computer's
  // key fingerprint, which is what lets a scanned QR code pair without a manual check.
  if (ticket.secret && ticket.keyFingerprint) {
    u.hash = `ps=${ticket.secret}&fp=${ticket.keyFingerprint}`;
  }
  return u.toString();
}

function printPairQr(ticket: PairTicket, relayUrl: string, deviceName: string): void {
  const pairUrl = relayWsToHttpPairUrl(relayUrl, ticket);
  console.log("\n==========================================");
  console.log(`设备名称 : ${deviceName}`);
  console.log(`6 位配对码: ${ticket.code} (5 分钟内有效)`);
  console.log("==========================================\n");
  qrcode.generate(pairUrl, { small: true });
  console.log("\n推荐：用手机扫描上方二维码，扫码后直接完成端到端加密配对。");
  console.log("也可在 PWA 中手动输入 6 位配对码，此时需要在本终端核对安全码并确认。");
  console.log("（二维码含一次性密钥，请勿截图外传。）\n");
}

function askYesNo(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^\s*(y|yes|是)\s*$/i.test(answer));
    });
  });
}

/** Follows one pairing attempt until it is finished, asking for confirmation when needed. */
async function watchPairing(
  getStatus: () => Promise<PairStatus>,
  confirm: (accept: boolean) => Promise<void>
): Promise<void> {
  for (;;) {
    await new Promise((r) => setTimeout(r, 800));
    let st: PairStatus;
    try {
      st = await getStatus();
    } catch {
      console.log("守护进程已停止，配对结束。");
      return;
    }
    if (st.state === "waiting") continue;
    if (st.state === "confirm") {
      console.log(`\n手机「${st.clientName}」请求配对（手动输入配对码）。`);
      console.log(`安全码: ${st.safetyCode}`);
      if (!process.stdin.isTTY) {
        console.log("当前终端不可交互，无法确认。请改用扫码配对，或在可交互终端运行 `agy-link pair`。");
        await confirm(false);
        return;
      }
      const ok = await askYesNo("手机上显示的安全码与上面完全一致吗？[y/N] ");
      await confirm(ok);
      console.log(ok ? "已确认，配对完成。" : "已拒绝该配对请求。");
      return;
    }
    if (st.state === "paired") {
      console.log(`已与「${st.clientName ?? "手机"}」完成配对。`);
    } else if (st.state === "rejected") {
      console.log("配对请求未通过校验，已拒绝。请重新生成配对码。");
    } else if (st.state === "expired") {
      console.log("配对码已过期。");
    }
    return;
  }
}

async function cmdStart(args: string[]): Promise<void> {
  const autoPair = args.includes("--pair");
  const runtime = new DaemonRuntime();
  const info = await runtime.start();
  console.log(
    `[agy-link] Daemon started: "${info.deviceName}" (${info.deviceId})`
  );
  console.log(`[agy-link] Relay: ${info.relayUrl}`);

  if (autoPair) {
    setTimeout(async () => {
      try {
        const pair = await runtime.requestPairingCode();
        printPairQr(pair, info.relayUrl, info.deviceName);
        await watchPairing(
          async () => runtime.getPairStatus(),
          async (accept) => {
            runtime.confirmPendingPair(accept);
          }
        );
      } catch (err) {
        console.warn(
          "[agy-link] auto-pair failed:",
          err instanceof Error ? err.message : err
        );
      }
    }, 1200);
  }

  const shutdown = async () => {
    await runtime.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function cmdPair(): Promise<void> {
  const lock = readLock();
  if (!lock) {
    console.error(
      "未检测到运行中的 agy-link 守护进程。请先运行 `agy-link start`（或 `agy-link start --pair`）。"
    );
    process.exit(1);
  }

  const res = await fetch(`http://127.0.0.1:${lock.port}/pair`, {
    method: "POST",
    headers: { Authorization: `Bearer ${lock.token}` }
  });
  const data = (await res.json()) as {
    ok: boolean;
    code?: string;
    secret?: string;
    keyFingerprint?: string;
    relayUrl?: string;
    deviceName?: string;
    error?: string;
  };
  if (!res.ok || !data.ok || !data.code) {
    console.error("生成配对码失败:", data.error || res.statusText);
    process.exit(1);
  }
  printPairQr(
    { code: data.code, secret: data.secret, keyFingerprint: data.keyFingerprint },
    data.relayUrl ?? lock.relayUrl,
    data.deviceName ?? "Desktop"
  );
  const headers = { Authorization: `Bearer ${lock.token}` };
  await watchPairing(
    async () => {
      const r = await fetch(`http://127.0.0.1:${lock.port}/pair/status`, { headers });
      return ((await r.json()) as { status: PairStatus }).status;
    },
    async (accept) => {
      await fetch(`http://127.0.0.1:${lock.port}/pair/confirm?accept=${accept ? "1" : "0"}`, {
        method: "POST",
        headers
      });
    }
  );
}

async function cmdDevices(args: string[]): Promise<void> {
  const lock = readLock();
  if (lock) {
    if (args[0] === "remove" && args[1]) {
      const res = await fetch(
        `http://127.0.0.1:${lock.port}/devices/${encodeURIComponent(args[1])}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${lock.token}` }
        }
      );
      console.log(res.ok ? "已解绑该手机设备" : "解绑失败");
      return;
    }

    const res = await fetch(`http://127.0.0.1:${lock.port}/devices`, {
      headers: { Authorization: `Bearer ${lock.token}` }
    });
    const data = (await res.json()) as {
      devices: Array<{
        clientId: string;
        clientName: string;
        pairedAt: string;
        safetyCode: string;
      }>;
    };
    if (data.devices.length === 0) {
      console.log("暂无已配对手机客户端。运行 `agy-link pair` 生成配对码。");
      return;
    }
    console.table(data.devices);
    return;
  }

  const id = await loadOrCreateDeviceIdentity();
  console.table(
    id.pairedClients.map((c) => ({
      clientId: c.clientId,
      clientName: c.clientName,
      pairedAt: c.pairedAt
    }))
  );
}

async function cmdDoctor(): Promise<void> {
  const home = getAgyLinkHome();
  const cfg = loadOrCreateDaemonConfig(home);
  const id = await loadOrCreateDeviceIdentity(home);
  const agyBin = detectAgyBinary();

  console.log("=== AgyLink Daemon 自检 ===");
  console.log("配置目录   :", home);
  console.log("设备 ID    :", id.deviceId);
  console.log("设备名称   :", id.deviceName);
  console.log("已配对手机 :", id.pairedClients.length);
  console.log("Relay WS   :", cfg.relayUrl);
  console.log("agy 可执行 :", agyBin);
  console.log("默认工作区 :", cfg.defaultCwd);
  console.log("默认策略   :", cfg.defaultExecPolicy);

  try {
    const httpUrl = cfg.relayUrl
      .replace(/^wss:/, "https:")
      .replace(/^ws:/, "http:")
      .replace(/\/ws$/, "/api/health");
    const r = await fetch(httpUrl);
    console.log("Relay 健康 :", r.status, await r.text());
  } catch (err) {
    console.log("Relay 健康 : 无法连接 -", err instanceof Error ? err.message : err);
  }
}

async function main(): Promise<void> {
  const [cmd = "start", ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "start":
      await cmdStart(rest);
      break;
    case "pair":
      await cmdPair();
      break;
    case "devices":
      await cmdDevices(rest);
      break;
    case "doctor":
      await cmdDoctor();
      break;
    default:
      console.log(`AgyLink Daemon CLI

用法:
  agy-link start [--pair]      启动守护进程并连接 Relay（可附带生成配对二维码）
  agy-link pair                为运行中的守护进程生成 6 位配对码与二维码
  agy-link devices [remove ID] 查看或解绑已配对手机
  agy-link doctor              检查本机 agy 与 Relay 连通性
`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
