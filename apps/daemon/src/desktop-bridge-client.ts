import fs from "node:fs";
import path from "node:path";
import type { PromptImage } from "@agy-link/protocol";
import type { DesktopBridgeLockInfo } from "./desktop-sidecar.js";

export interface DesktopHealthResult {
  ok: boolean;
  pid: number;
  startedAt: string;
  hasAgentApi: boolean;
  hasConversationService: boolean;
}

export interface DesktopConversationSummary {
  id: string;
  projectId?: string;
  title?: string;
  summary?: string;
  archived?: boolean;
  pinned?: boolean;
  starred?: boolean;
  runState?: string;
  updateTime?: string;
}

export interface DesktopConversationState {
  ok: boolean;
  exists: boolean;
  conversationId: string;
  runState?: string;
  projectId?: string;
  title?: string;
  updateTime?: string;
}

export interface DesktopCreateConversationResult {
  ok: boolean;
  conversationId: string;
  projectId?: string;
}

export interface DesktopSendMessageResult {
  ok: boolean;
  conversationId: string;
  attachedPaths: string[];
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === "object" && "code" in err && err.code === "EPERM");
  }
}

export class DesktopBridgeClient {
  private readonly lockPath: string;
  private cachedHealth: { ok: boolean; checkedAt: number; port: number; pid: number } | null =
    null;

  constructor(homeDir: string) {
    this.lockPath = path.join(path.resolve(homeDir), "desktop-bridge.lock.json");
  }

  private readValidLock(): DesktopBridgeLockInfo | null {
    if (!fs.existsSync(this.lockPath)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.lockPath, "utf8")) as Partial<DesktopBridgeLockInfo>;
      if (
        typeof raw.pid !== "number" ||
        typeof raw.port !== "number" ||
        raw.port <= 0 ||
        typeof raw.token !== "string" ||
        !raw.token
      ) {
        return null;
      }
      if (!isPidAlive(raw.pid)) {
        return null;
      }
      return raw as DesktopBridgeLockInfo;
    } catch {
      return null;
    }
  }

  private async requestJson<T>(
    lock: DesktopBridgeLockInfo,
    method: "GET" | "POST",
    urlPath: string,
    body?: unknown,
    timeoutMs = 15_000
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(`http://127.0.0.1:${lock.port}${urlPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${lock.token}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {})
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
      const text = await resp.text();
      let parsed: Record<string, unknown> = {};
      if (text) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          // ignore parse failure
        }
      }
      if (!resp.ok) {
        const msg =
          typeof parsed.error === "string"
            ? parsed.error
            : text.slice(0, 200) || `HTTP ${resp.status}`;
        throw new Error(`DesktopBridge ${method} ${urlPath} failed (${resp.status}): ${msg}`);
      }
      return parsed as T;
    } catch (err) {
      // Invalidate health cache on connection-level failure
      if (
        err instanceof Error &&
        (err.name === "AbortError" ||
          err.message.includes("fetch failed") ||
          err.message.includes("ECONNREFUSED"))
      ) {
        this.cachedHealth = null;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async checkHealth(force = false): Promise<DesktopHealthResult | null> {
    const lock = this.readValidLock();
    if (!lock) {
      this.cachedHealth = null;
      return null;
    }

    const now = Date.now();
    if (
      !force &&
      this.cachedHealth &&
      this.cachedHealth.pid === lock.pid &&
      this.cachedHealth.port === lock.port &&
      now - this.cachedHealth.checkedAt < 3000
    ) {
      return this.cachedHealth.ok
        ? {
            ok: true,
            pid: lock.pid,
            startedAt: lock.startedAt,
            hasAgentApi: lock.hasAgentApi,
            hasConversationService: lock.hasConversationService
          }
        : null;
    }

    try {
      const health = await this.requestJson<DesktopHealthResult>(
        lock,
        "GET",
        "/health",
        undefined,
        1500
      );
      this.cachedHealth = {
        ok: Boolean(health.ok),
        checkedAt: now,
        port: lock.port,
        pid: lock.pid
      };
      return health.ok ? health : null;
    } catch {
      this.cachedHealth = {
        ok: false,
        checkedAt: now,
        port: lock.port,
        pid: lock.pid
      };
      return null;
    }
  }

  async isAvailable(): Promise<boolean> {
    const res = await this.checkHealth(false);
    return Boolean(res?.ok && (res.hasAgentApi || res.hasConversationService));
  }

  private requireLock(): DesktopBridgeLockInfo {
    const lock = this.readValidLock();
    if (!lock) {
      this.cachedHealth = null;
      throw new Error("Antigravity Desktop Sidecar is not running");
    }
    return lock;
  }

  async listConversations(limit = 150): Promise<DesktopConversationSummary[]> {
    const lock = this.requireLock();
    const res = await this.requestJson<{ ok: boolean; conversations?: DesktopConversationSummary[] }>(
      lock,
      "GET",
      `/list-conversations?limit=${limit}&includeArchived=true`,
      undefined,
      20_000
    );
    return Array.isArray(res.conversations) ? res.conversations : [];
  }

  async getConversationState(conversationId: string): Promise<DesktopConversationState> {
    const lock = this.requireLock();
    return this.requestJson<DesktopConversationState>(
      lock,
      "GET",
      `/conversation-state?id=${encodeURIComponent(conversationId)}`,
      undefined,
      8000
    );
  }

  async createConversation(input: {
    projectId?: string;
    title?: string;
    model?: string;
    prompt?: string;
    tags?: string[];
    readOnly?: boolean;
  }): Promise<DesktopCreateConversationResult> {
    const lock = this.requireLock();
    return this.requestJson<DesktopCreateConversationResult>(
      lock,
      "POST",
      "/create-conversation",
      input,
      15_000
    );
  }

  async sendMessage(input: {
    conversationId: string;
    text: string;
    model?: string;
    images?: PromptImage[];
    readOnly?: boolean;
  }): Promise<DesktopSendMessageResult> {
    const lock = this.requireLock();
    return this.requestJson<DesktopSendMessageResult>(
      lock,
      "POST",
      "/send-message",
      input,
      30_000
    );
  }

  async updateConversation(
    conversationId: string,
    annotations: {
      title?: string;
      pinned?: boolean;
      starred?: boolean;
      archived?: boolean;
    }
  ): Promise<{ ok: boolean }> {
    const lock = this.requireLock();
    return this.requestJson<{ ok: boolean }>(
      lock,
      "POST",
      "/update-conversation",
      { conversationId, annotations },
      10_000
    );
  }

  async deleteConversation(conversationId: string): Promise<{ ok: boolean }> {
    const lock = this.requireLock();
    return this.requestJson<{ ok: boolean }>(
      lock,
      "POST",
      "/delete-conversation",
      { conversationId },
      10_000
    );
  }
}
