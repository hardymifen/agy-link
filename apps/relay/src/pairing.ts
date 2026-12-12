import type { PlatformKind } from "@agy-link/protocol";

export interface PairingEntry {
  code: string;
  deviceId: string;
  deviceName: string;
  platform: PlatformKind;
  publicJwk: JsonWebKey;
  createdAt: number;
  expiresAt: number;
}

export class PairingRegistry {
  private entries = new Map<string, PairingEntry>();

  constructor(private readonly ttlMs: number) {}

  register(entry: Omit<PairingEntry, "createdAt" | "expiresAt">): PairingEntry {
    this.prune();
    const normalized = entry.code.trim().toUpperCase();
    const now = Date.now();
    const record: PairingEntry = {
      ...entry,
      code: normalized,
      createdAt: now,
      expiresAt: now + this.ttlMs
    };
    this.entries.set(normalized, record);
    return record;
  }

  peek(code: string): PairingEntry | null {
    this.prune();
    const normalized = code.trim().toUpperCase();
    const entry = this.entries.get(normalized);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.entries.delete(normalized);
      return null;
    }
    return entry;
  }

  consume(code: string): PairingEntry | null {
    const entry = this.peek(code);
    if (!entry) return null;
    this.entries.delete(entry.code);
    return entry;
  }

  removeByDevice(deviceId: string): void {
    for (const [k, v] of this.entries.entries()) {
      if (v.deviceId === deviceId) {
        this.entries.delete(k);
      }
    }
  }

  prune(): void {
    const now = Date.now();
    for (const [k, v] of this.entries.entries()) {
      if (v.expiresAt <= now) {
        this.entries.delete(k);
      }
    }
  }
}
