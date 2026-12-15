import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  generateIdentityKeyPair,
  type ExecPolicy,
  type NotifierConfig,
  type PlatformKind,
  type SerializedKeyPair,
  type SessionMeta
} from "@agy-link/protocol";

export interface PairedClientRecord {
  clientId: string;
  clientName: string;
  publicJwk: JsonWebKey;
  pairedAt: string;
}

/**
 * A phone whose pairing was removed on this computer. Only its public key is kept, for a
 * while, so the phone can be told "you were removed" in a message it can verify instead of
 * waiting forever for an answer. Nothing else is accepted from it.
 */
export interface RevokedClientRecord {
  clientId: string;
  publicJwk: JsonWebKey;
  revokedAt: number;
}

export const REVOKED_CLIENT_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
export const REVOKED_CLIENT_MAX = 32;

export interface DeviceIdentityFile {
  deviceId: string;
  deviceName: string;
  identityKeyPair: SerializedKeyPair;
  pairedClients: PairedClientRecord[];
  revokedClients?: RevokedClientRecord[];
}

export interface DaemonConfigFile {
  relayUrl: string;
  agyBin: string;
  workspaceRoots: string[];
  defaultCwd: string;
  defaultExecPolicy: ExecPolicy;
  notifier: NotifierConfig;
}

export function getAgyLinkHome(): string {
  return process.env.AGY_LINK_HOME
    ? path.resolve(process.env.AGY_LINK_HOME)
    : path.join(os.homedir(), ".agy-link");
}

export function detectPlatform(): PlatformKind {
  const p = process.platform;
  if (p === "darwin" || p === "win32" || p === "linux") return p;
  return "unknown";
}

export function detectAgyBinary(): string {
  if (process.env.AGY_LINK_BIN) return process.env.AGY_LINK_BIN;
  const candidates =
    process.platform === "win32"
      ? ["agy.cmd", "agy.exe", "agy"]
      : ["/opt/homebrew/bin/agy", "/usr/local/bin/agy", "agy"];

  for (const bin of candidates) {
    if (path.isAbsolute(bin)) {
      if (fs.existsSync(bin)) return bin;
    } else {
      try {
        const locator = process.platform === "win32" ? "where" : "which";
        const out = execFileSync(locator, [bin], { encoding: "utf8" }).trim();
        if (out) return out.split(/\r?\n/)[0];
      } catch {
        // continue
      }
    }
  }
  return "agy";
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Write-then-rename, so a crash mid-write cannot leave a truncated identity or config file. */
function writePrivateJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), {
    encoding: "utf8",
    mode: 0o600
  });
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function readJsonFile<T>(filePath: string, what: string): T {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`无法读取${what} ${filePath}: ${err instanceof Error ? err.message : err}`);
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(
      `${what} ${filePath} 不是合法的 JSON（可能已损坏）。请修复该文件，或将其移走后重新启动以生成新文件。`
    );
  }
}

export async function loadOrCreateDeviceIdentity(
  homeDir = getAgyLinkHome()
): Promise<DeviceIdentityFile> {
  const filePath = path.join(homeDir, "device.json");
  if (fs.existsSync(filePath)) {
    const parsed = readJsonFile<DeviceIdentityFile>(filePath, "设备身份文件");
    if (!parsed.deviceId || !parsed.identityKeyPair?.privateJwk || !parsed.identityKeyPair?.publicJwk) {
      throw new Error(`设备身份文件 ${filePath} 缺少必要字段，请移走后重新启动并重新配对。`);
    }
    if (!Array.isArray(parsed.pairedClients)) parsed.pairedClients = [];
    if (process.env.AGY_LINK_DEVICE_NAME) {
      parsed.deviceName = process.env.AGY_LINK_DEVICE_NAME;
    }
    return parsed;
  }

  const identityKeyPair = await generateIdentityKeyPair();
  const identity: DeviceIdentityFile = {
    deviceId: crypto.randomUUID(),
    deviceName: process.env.AGY_LINK_DEVICE_NAME || os.hostname() || "Desktop",
    identityKeyPair,
    pairedClients: []
  };
  writePrivateJson(filePath, identity);
  return identity;
}

export function saveDeviceIdentity(
  identity: DeviceIdentityFile,
  homeDir = getAgyLinkHome()
): void {
  writePrivateJson(path.join(homeDir, "device.json"), identity);
}

export function loadOrCreateDaemonConfig(
  homeDir = getAgyLinkHome()
): DaemonConfigFile {
  const filePath = path.join(homeDir, "config.json");
  // Only the folder the daemon was started in is browsable by default. The whole home
  // directory used to be included, which exposed far more than a project needs; add further
  // roots to `workspaceRoots` in config.json deliberately.
  const cwd = path.resolve(process.cwd());
  const home = path.resolve(os.homedir());
  const isFsRoot = cwd === path.parse(cwd).root;
  const defaultRoots = cwd !== home && !isFsRoot && fs.existsSync(cwd) ? [cwd] : [];

  const defaults: DaemonConfigFile = {
    relayUrl: process.env.AGY_LINK_RELAY_URL || "ws://127.0.0.1:8796/ws",
    agyBin: detectAgyBinary(),
    workspaceRoots: defaultRoots,
    defaultCwd: defaultRoots[0] || os.homedir(),
    // New installs ask before running tools; switch to "auto" in config.json or from the phone.
    defaultExecPolicy: "ask",
    notifier: {
      enabled: false,
      notifyOnDone: true,
      notifyOnError: true,
      notifyOnPermission: true,
      feishuWebhook: "",
      wecomWebhook: "",
      barkUrl: "",
      customWebhook: ""
    }
  };

  if (fs.existsSync(filePath)) {
    const saved = readJsonFile<Partial<DaemonConfigFile>>(filePath, "配置文件");
    const merged: DaemonConfigFile = {
      ...defaults,
      ...saved,
      relayUrl: process.env.AGY_LINK_RELAY_URL || saved.relayUrl || defaults.relayUrl,
      agyBin: process.env.AGY_LINK_BIN || saved.agyBin || defaults.agyBin,
      notifier: {
        ...defaults.notifier,
        ...(saved.notifier ?? {})
      }
    };
    return merged;
  }

  writePrivateJson(filePath, defaults);
  return defaults;
}

export function saveDaemonConfig(
  cfg: DaemonConfigFile,
  homeDir = getAgyLinkHome()
): void {
  writePrivateJson(path.join(homeDir, "config.json"), cfg);
}

export class SessionMetaStore {
  private map = new Map<string, SessionMeta>();
  private readonly filePath: string;

  constructor(homeDir = getAgyLinkHome()) {
    this.filePath = path.join(homeDir, "sessions-meta.json");
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Record<
        string,
        SessionMeta
      >;
      for (const [k, v] of Object.entries(raw)) {
        this.map.set(k, v);
      }
    } catch {
      // ignore corrupted metadata file
    }
  }

  private persist(): void {
    const obj: Record<string, SessionMeta> = {};
    for (const [k, v] of this.map.entries()) {
      obj[k] = v;
    }
    writePrivateJson(this.filePath, obj);
  }

  get(sessionId: string): SessionMeta {
    return this.map.get(sessionId) ?? { sessionId };
  }

  update(sessionId: string, patch: Partial<SessionMeta>): SessionMeta {
    const prev = this.get(sessionId);
    const next: SessionMeta = {
      ...prev,
      ...patch,
      sessionId
    };
    if ("autoTitle" in patch && !patch.autoTitle) {
      delete next.autoTitle;
    }
    // Remember what "plan" replaced, so approving the plan can put it back.
    if (patch.execPolicy === "plan" && prev.execPolicy && prev.execPolicy !== "plan") {
      next.execPolicyBeforePlan = prev.execPolicy;
    }
    this.map.set(sessionId, next);
    this.persist();
    return next;
  }

  recordTurnStats(
    sessionId: string,
    stats: { tokens?: number; durationMs?: number; model?: string }
  ): SessionMeta {
    const prev = this.get(sessionId);
    return this.update(sessionId, {
      totalTokens: (prev.totalTokens ?? 0) + (stats.tokens ?? 0),
      totalDurationMs: (prev.totalDurationMs ?? 0) + (stats.durationMs ?? 0),
      turnCount: (prev.turnCount ?? 0) + 1,
      lastModel: stats.model ?? prev.lastModel
    });
  }

  listAll(): SessionMeta[] {
    return Array.from(this.map.values());
  }
}
