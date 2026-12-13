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

export type RegisterPairingResult =
  | { ok: true; entry: PairingEntry }
  | { ok: false; reason: "collision" | "capacity" };

export const DEFAULT_MAX_PAIRING_ENTRIES = 1024;

export class PairingRegistry {
  private entries = new Map<string, PairingEntry>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = DEFAULT_MAX_PAIRING_ENTRIES
  ) {}

  register(entry: Omit<PairingEntry, "createdAt" | "expiresAt">): RegisterPairingResult {
    this.prune();
    const normalized = entry.code.trim().toUpperCase();
    const now = Date.now();
    const existing = this.entries.get(normalized);
    if (existing && existing.expiresAt > now && existing.deviceId !== entry.deviceId) {
      return { ok: false, reason: "collision" };
    }
    // Keep at most one active pairing code per computer so one daemon cannot exhaust registry slots.
    this.removeByDevice(entry.deviceId);
    if (!this.entries.has(normalized) && this.entries.size >= this.maxEntries) {
      return { ok: false, reason: "capacity" };
    }
    const record: PairingEntry = {
      ...entry,
      deviceName: entry.deviceName.slice(0, 128),
      code: normalized,
      createdAt: now,
      expiresAt: now + this.ttlMs
    };
    this.entries.set(normalized, record);
    return { ok: true, entry: record };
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

  consume(code: string, expectedDeviceId?: string): PairingEntry | null {
    const entry = this.peek(code);
    if (!entry) return null;
    if (expectedDeviceId && entry.deviceId !== expectedDeviceId) return null;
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

  size(): number {
    this.prune();
    return this.entries.size;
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
