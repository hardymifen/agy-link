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

export interface DeviceIdentityFile {
  deviceId: string;
  deviceName: string;
  identityKeyPair: SerializedKeyPair;
  pairedClients: PairedClientRecord[];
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

function writePrivateJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), {
    encoding: "utf8",
    mode: 0o600
  });
}

export async function loadOrCreateDeviceIdentity(
  homeDir = getAgyLinkHome()
): Promise<DeviceIdentityFile> {
  const filePath = path.join(homeDir, "device.json");
  if (fs.existsSync(filePath)) {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as DeviceIdentityFile;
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
  const defaultRoots = [process.cwd(), os.homedir()]
    .map((p) => path.resolve(p))
    .filter((v, idx, arr) => arr.indexOf(v) === idx && fs.existsSync(v));

  const defaults: DaemonConfigFile = {
    relayUrl: process.env.AGY_LINK_RELAY_URL || "ws://127.0.0.1:8796/ws",
    agyBin: detectAgyBinary(),
    workspaceRoots: defaultRoots,
    defaultCwd: defaultRoots[0] || os.homedir(),
    defaultExecPolicy: "auto",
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
    const saved = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<DaemonConfigFile>;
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
