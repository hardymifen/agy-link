import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import crypto from "node:crypto";
import type {
  ExecPolicy,
  ModelOption,
  PermissionRequestEvent,
  PermissionResolvedEvent,
  PromptImage,
  SessionConfigState,
  SlashCommandItem,
  ThoughtLevel
} from "@agy-link/protocol";
import { SessionMetaStore } from "./config.js";
import { NotifierService } from "./notifier.js";

export interface AcpSessionInfo {
  sessionId: string;
  cwd: string;
  title: string;
  updatedAt: string;
}

interface PendingRpc {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingPermission {
  rpcId: number | string;
  sessionId: string;
  processGen: number;
  /** What the phones were shown, kept so a phone that connects later can still be told. */
  event: PermissionRequestEvent;
  resolveChoice: (optionId: string | null) => void;
  timer: NodeJS.Timeout;
}

interface DesiredSessionConfig {
  model?: string;
  thoughtLevel?: ThoughtLevel;
  execPolicy?: ExecPolicy;
}

const NORMAL_ACP_STOP_REASONS = new Set(["end_turn", "stop", "completed"]);

export interface AcpBridgeHooks {
  onSessionEvent: (eventName: string, data: unknown) => void;
  getInstalledSkills: (cwd?: string) => SlashCommandItem[];
  defaultExecPolicy: () => ExecPolicy;
  getDeepLinkUrl?: (sessionId: string) => string | undefined;
}

function mapAcpModeToExecPolicy(modeId: unknown): ExecPolicy | null {
  const clean = String(modeId ?? "").trim().toLowerCase();
  if (!clean) return null;
  if (clean === "plan" || clean === "readonly" || clean === "read-only") return "plan";
  if (clean === "auto" || clean === "bypasspermissions" || clean === "yolo") return "auto";
  if (clean === "default" || clean === "ask" || clean === "accept-edits" || clean === "acceptedits") {
    return "ask";
  }
  return null;
}

export function decodeCwd(raw: string): string {
  if (!raw || !raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export class AcpBridge {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private processGen = 0;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private pendingPermissions = new Map<string, PendingPermission>();
  private loadedSessions = new Set<string>();
  private desiredConfigs = new Map<string, DesiredSessionConfig>();
  private sessionPolicies = new Map<string, ExecPolicy>();
  private sessionConfigs = new Map<string, SessionConfigState>();
  private sessionCwds = new Map<string, string>();
  private sessionModeOptions = new Map<string, string[]>();
  private sessionBackendModes = new Map<string, string>();
  private runningSessions = new Set<string>();
  private activeTurnStates = new Map<string, { cancelled: boolean }>();
  private acpCommands = new Map<string, SlashCommandItem[]>();

  private get child(): ChildProcessWithoutNullStreams | null {
    return this.proc;
  }

  private set child(val: ChildProcessWithoutNullStreams | null) {
    this.proc = val;
  }

  constructor(
    private readonly getAgyBin: () => string,
    private readonly metaStore: SessionMetaStore,
    private readonly notifier: NotifierService,
    private readonly hooks: AcpBridgeHooks,
    private readonly appDataDir = "antigravity"
  ) {}

  async ensureStarted(): Promise<void> {
    if (this.proc && this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = this.startInternal().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async startInternal(): Promise<void> {
    const bin = this.getAgyBin();
    const proc = spawn(
      bin,
      ["acp", "--stdio", "--app-data-dir", this.appDataDir],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env
      }
    );
    this.processGen++;
    this.proc = proc;
    this.initialized = false;
    this.loadedSessions.clear();
    this.sessionBackendModes.clear();

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => this.handleLine(line));

    proc.stderr.on("data", (chunk: Buffer) => {
      const msg = chunk.toString("utf8").trim();
      if (msg) {
        // Keep stderr non-intrusive
        console.warn(`[agy-acp stderr] ${msg.slice(0, 400)}`);
      }
    });

    let goneHandled = false;
    const onGone = (reason: string) => {
      if (goneHandled) return;
      goneHandled = true;
      this.processGen++;
      if (this.proc === proc) {
        this.proc = null;
        this.initialized = false;
      }
      this.loadedSessions.clear();
      this.sessionBackendModes.clear();
      this.runningSessions.clear();
      for (const [id, p] of this.pending.entries()) {
        clearTimeout(p.timer);
        p.reject(new Error(reason));
        this.pending.delete(id);
      }
      for (const [reqId, perm] of Array.from(this.pendingPermissions.entries())) {
        clearTimeout(perm.timer);
        this.pendingPermissions.delete(reqId);
        this.announcePermissionResolved(reqId, perm.sessionId, "cancelled");
        perm.resolveChoice(null);
      }
    };
    proc.on("exit", (code, signal) => onGone(`agy acp exited (${code ?? signal})`));
    // A failed spawn (for example `agy` is not installed or not on PATH) is reported as an
    // "error" event, with no "exit". Unhandled, it used to take the whole daemon down.
    proc.on("error", (err) => {
      console.warn(`[agy-link-daemon] could not run "${bin}": ${err.message}`);
      onGone(`无法启动 agy（${err.message}）。请确认已安装 Antigravity CLI，或在配置中设置 agyBin`);
    });
    proc.stdin.on("error", () => undefined);

    await this.rawRpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false }
      },
      clientInfo: { name: "agy-link-daemon", version: "0.1.0" }
    });
    this.initialized = true;
  }

  stop(): void {
    this.processGen++;
    if (this.proc) {
      this.proc.kill("SIGTERM");
      this.proc = null;
    }
    this.initialized = false;
    this.loadedSessions.clear();
    this.sessionBackendModes.clear();
    this.runningSessions.clear();
    for (const [reqId, perm] of Array.from(this.pendingPermissions.entries())) {
      clearTimeout(perm.timer);
      this.pendingPermissions.delete(reqId);
      this.announcePermissionResolved(reqId, perm.sessionId, "cancelled");
      perm.resolveChoice(null);
    }
  }

  isRunningSession(sessionId: string): boolean {
    return this.runningSessions.has(sessionId);
  }

  hasSessionLoaded(sessionId: string): boolean {
    return Boolean(this.child && this.loadedSessions.has(sessionId));
  }

  getAppliedBackendExecPolicy(sessionId: string): ExecPolicy | undefined {
    return mapAcpModeToExecPolicy(this.sessionBackendModes.get(sessionId)) ?? undefined;
  }

  private tryWriteForGen(expectedGen: number, obj: unknown): void {
    if (this.processGen !== expectedGen) return;
    try {
      this.writeJsonLine(obj);
    } catch {
      // Child exited or stdin closed before reply could be sent
    }
  }

  private writeJsonLine(obj: unknown): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error("agy acp stdin is not writable");
    }
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  private rawRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30_000
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP RPC timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writeJsonLine({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30_000
  ): Promise<unknown> {
    await this.ensureStarted();
    return this.rawRpc(method, params, timeoutMs);
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to our RPC request
    if ("id" in msg && !("method" in msg)) {
      const id = Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { message?: string; code?: unknown };
        pending.reject(
          new Error(errObj.message || `ACP error ${String(errObj.code ?? "")}`)
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server-to-client request (e.g. session/request_permission)
    if ("id" in msg && typeof msg.method === "string") {
      const rpcId = msg.id as number | string;
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const reqGen = this.processGen;
      void this.handleServerRequest(rpcId, msg.method, params, reqGen).catch(() => undefined);
      return;
    }

    // Server notification (session/update)
    if (msg.method === "session/update" && msg.params && typeof msg.params === "object") {
      this.handleSessionUpdate(msg.params as Record<string, unknown>);
    }
  }

  private async handleServerRequest(
    rpcId: number | string,
    method: string,
    params: Record<string, unknown>,
    reqGen = this.processGen
  ): Promise<void> {
    if (method === "session/request_permission") {
      await this.handlePermissionRequest(rpcId, params, reqGen);
      return;
    }
    this.tryWriteForGen(reqGen, {
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32601, message: `Unsupported client method: ${method}` }
    });
  }

  private async handlePermissionRequest(
    rpcId: number | string,
    params: Record<string, unknown>,
    reqGen = this.processGen
  ): Promise<void> {
    const sessionId = String(params.sessionId ?? "");
    const optionsRaw = Array.isArray(params.options) ? params.options : [];
    const options = optionsRaw.map((o) => {
      const rec = (o ?? {}) as Record<string, unknown>;
      return {
        optionId: String(rec.optionId ?? rec.id ?? ""),
        name: String(rec.name ?? rec.label ?? rec.optionId ?? "Allow"),
        kind: typeof rec.kind === "string" ? rec.kind : undefined
      };
    });

    const meta = this.metaStore.get(sessionId);
    const policy =
      this.sessionPolicies.get(sessionId) ??
      meta.execPolicy ??
      this.hooks.defaultExecPolicy();

    const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
    const title = String(
      toolCall.title ?? params.title ?? toolCall.name ?? "请求执行操作"
    );

    if (meta.isSideQuestion) {
      this.tryWriteForGen(reqGen, {
        jsonrpc: "2.0",
        id: rpcId,
        result: { outcome: { outcome: "cancelled" } }
      });
      return;
    }

    const backendMode = (this.sessionBackendModes.get(sessionId) ?? "").trim().toLowerCase();
    const isEscalatedRequest = Boolean(
      params.escalated === true ||
        params.isEscalation === true ||
        params.escalation ||
        params.escalationReason ||
        toolCall.escalated === true ||
        toolCall.isEscalation === true ||
        toolCall.escalation ||
        toolCall.escalationReason
    );

    if (policy === "auto" && backendMode !== "auto" && !isEscalatedRequest) {
      const preferred =
        options.find((o) => o.optionId.includes("allow_once")) ??
        options.find((o) => o.kind === "allow_once" || o.kind === "allow") ??
        options.find((o) => o.optionId.toLowerCase().includes("allow")) ??
        options[0];
      if (preferred) {
        this.tryWriteForGen(reqGen, {
          jsonrpc: "2.0",
          id: rpcId,
          result: { outcome: { outcome: "selected", optionId: preferred.optionId } }
        });
        this.hooks.onSessionEvent("session.event", {
          sessionId,
          kind: "permission_auto_approved",
          title,
          optionId: preferred.optionId
        });
        return;
      }
    }

    const requestId = crypto.randomUUID();
    const reqEvent: PermissionRequestEvent = {
      requestId,
      sessionId,
      title,
      toolName: typeof toolCall.name === "string" ? toolCall.name : undefined,
      commandOrPath:
        typeof toolCall.rawInput === "string"
          ? toolCall.rawInput
          : toolCall.rawInput
            ? JSON.stringify(toolCall.rawInput).slice(0, 300)
            : undefined,
      description:
        typeof params.description === "string" ? params.description : undefined,
      options:
        options.length > 0
          ? options
          : [
              { optionId: "allow_once", name: "允许一次", kind: "allow_once" },
              { optionId: "reject_once", name: "拒绝", kind: "reject_once" }
            ],
      createdAt: Date.now()
    };

    this.hooks.onSessionEvent("permission.request", reqEvent);
    void this.notifier.send({
      event: "permission",
      sessionId,
      title: `等待手机核准: ${title}`,
      body: reqEvent.commandOrPath || "请在手机端点击允许或拒绝"
    });

    const chosen = await new Promise<string | null>((resolveChoice) => {
      if (this.processGen !== reqGen) {
        resolveChoice(null);
        return;
      }
      const timer = setTimeout(() => {
        this.pendingPermissions.delete(requestId);
        this.announcePermissionResolved(requestId, sessionId, "expired");
        resolveChoice(null);
      }, 5 * 60 * 1000);
      this.pendingPermissions.set(requestId, {
        rpcId,
        sessionId,
        processGen: reqGen,
        event: reqEvent,
        resolveChoice,
        timer
      });
    });

    if (this.processGen !== reqGen) {
      return;
    }

    if (chosen) {
      this.tryWriteForGen(reqGen, {
        jsonrpc: "2.0",
        id: rpcId,
        result: { outcome: { outcome: "selected", optionId: chosen } }
      });
    } else {
      this.tryWriteForGen(reqGen, {
        jsonrpc: "2.0",
        id: rpcId,
        result: { outcome: { outcome: "cancelled" } }
      });
    }
  }

  respondPermission(requestId: string, optionId: string | null): boolean {
    const entry = this.pendingPermissions.get(requestId);
    if (!entry || entry.processGen !== this.processGen) {
      if (entry) {
        clearTimeout(entry.timer);
        this.pendingPermissions.delete(requestId);
      }
      return false;
    }
    clearTimeout(entry.timer);
    this.pendingPermissions.delete(requestId);
    this.announcePermissionResolved(requestId, entry.sessionId, optionId ? "selected" : "cancelled");
    entry.resolveChoice(optionId);
    return true;
  }

  private cancelPendingPermissionsForSession(sessionId: string): void {
    for (const [reqId, perm] of Array.from(this.pendingPermissions.entries())) {
      if (perm.sessionId !== sessionId) continue;
      clearTimeout(perm.timer);
      this.pendingPermissions.delete(reqId);
      this.announcePermissionResolved(reqId, perm.sessionId, "cancelled");
      perm.resolveChoice(null);
    }
  }

  /** Approval requests that are still waiting for an answer, oldest first. */
  listPendingPermissions(): PermissionRequestEvent[] {
    return Array.from(this.pendingPermissions.values(), (p) => p.event).sort(
      (a, b) => a.createdAt - b.createdAt
    );
  }

  /**
   * Tells every phone that a request no longer needs an answer, so the card disappears on the
   * phones that did not answer it (and on all of them when it timed out).
   */
  private announcePermissionResolved(
    requestId: string,
    sessionId: string,
    outcome: PermissionResolvedEvent["outcome"]
  ): void {
    const event: PermissionResolvedEvent = { requestId, sessionId, outcome };
    this.hooks.onSessionEvent("permission.resolved", event);
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = String(params.sessionId ?? "");
    const update = (params.update ?? {}) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? "");

    switch (kind) {
      case "agent_message_chunk": {
        const content = (update.content ?? {}) as Record<string, unknown>;
        const text = typeof content.text === "string" ? content.text : "";
        if (text) {
          this.hooks.onSessionEvent("session.event", {
            sessionId,
            kind: "text_delta",
            text,
            messageId: update.messageId
          });
        }
        break;
      }
      case "agent_thought_chunk": {
        const content = (update.content ?? {}) as Record<string, unknown>;
        const text = typeof content.text === "string" ? content.text : "";
        if (text) {
          this.hooks.onSessionEvent("session.event", {
            sessionId,
            kind: "thought_delta",
            text,
            messageId: update.messageId
          });
        }
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        this.hooks.onSessionEvent("session.event", {
          sessionId,
          kind,
          toolCallId: update.toolCallId ?? update.id,
          title: update.title,
          toolKind: update.kind,
          status: update.status,
          rawInput: update.rawInput,
          rawOutput: update.rawOutput,
          content: update.content
        });
        break;
      }
      case "available_commands_update": {
        const rawCmds = Array.isArray(update.availableCommands)
          ? update.availableCommands
          : [];
        const cmds: SlashCommandItem[] = rawCmds.map((c) => {
          const rec = (c ?? {}) as Record<string, unknown>;
          return {
            name: String(rec.name ?? ""),
            description: String(rec.description ?? ""),
            source: "acp"
          };
        });
        this.acpCommands.set(sessionId, cmds);
        this.hooks.onSessionEvent("session.event", {
          sessionId,
          kind: "commands_update",
          commands: this.mergeCommands(sessionId)
        });
        break;
      }
      case "config_option_update": {
        const options = Array.isArray(update.configOptions)
          ? (update.configOptions as Array<Record<string, unknown>>)
          : [];
        const existing = this.sessionConfigs.get(sessionId);
        if (existing) {
          this.applyConfigOptionsToState(existing, options);
          this.hooks.onSessionEvent("session.event", {
            sessionId,
            kind: "config_update",
            config: existing
          });
        }
        break;
      }
      case "session_info_update": {
        this.hooks.onSessionEvent("session.event", {
          sessionId,
          kind: "session_info",
          title: update.title
        });
        break;
      }
      case "usage_update": {
        const used = typeof update.used === "number" ? update.used : undefined;
        const size = typeof update.size === "number" ? update.size : undefined;
        const existing = this.sessionConfigs.get(sessionId);
        if (existing && (used !== undefined || size !== undefined)) {
          existing.contextUsage = { used, size };
        }
        this.hooks.onSessionEvent("session.event", {
          sessionId,
          kind: "usage_update",
          used,
          size
        });
        break;
      }
      case "current_mode_update": {
        const rawModeId =
          typeof update.currentModeId === "string" ? update.currentModeId.trim() : "";
        if (rawModeId) {
          this.sessionBackendModes.set(sessionId, rawModeId);
        }
        const mapped = mapAcpModeToExecPolicy(update.currentModeId);
        const existing = this.sessionConfigs.get(sessionId);
        if (mapped) {
          this.sessionPolicies.set(sessionId, mapped);
          this.recordDesiredConfig(sessionId, { execPolicy: mapped });
          this.metaStore.update(sessionId, { execPolicy: mapped });
          if (existing) {
            existing.execPolicy = mapped;
          }
        }
        this.hooks.onSessionEvent("session.event", {
          sessionId,
          kind: "mode_update",
          modeId: update.currentModeId,
          ...(mapped ? { execPolicy: mapped } : {})
        });
        if (existing && mapped) {
          this.hooks.onSessionEvent("session.event", {
            sessionId,
            kind: "config_update",
            config: existing
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private mergeCommands(sessionId: string): SlashCommandItem[] {
    const map = new Map<string, SlashCommandItem>();
    for (const c of this.acpCommands.get(sessionId) ?? []) {
      map.set(c.name, c);
    }
    const cwd = this.sessionCwds.get(sessionId) || this.metaStore.get(sessionId).projectPath;
    for (const s of this.hooks.getInstalledSkills(cwd)) {
      if (!map.has(s.name)) map.set(s.name, s);
    }
    return Array.from(map.values());
  }

  getSessionConfig(sessionId: string): SessionConfigState | undefined {
    return this.sessionConfigs.get(sessionId);
  }

  private buildSessionConfigState(
    sessionId: string,
    rawResult: Record<string, unknown>
  ): SessionConfigState {
    const savedPolicy =
      this.sessionPolicies.get(sessionId) ??
      this.metaStore.get(sessionId).execPolicy ??
      this.hooks.defaultExecPolicy();

    this.sessionPolicies.set(sessionId, savedPolicy);

    const state: SessionConfigState = {
      sessionId,
      model: "gemini-4-neon",
      thoughtLevel: "high",
      execPolicy: savedPolicy,
      executionChannel: "acp",
      availableModels: [],
      availableThoughtLevels: [
        { id: "low", name: "Low" },
        { id: "medium", name: "Medium" },
        { id: "high", name: "High" },
        { id: "xhigh", name: "Extra" }
      ],
      availableCommands: this.mergeCommands(sessionId)
    };

    if (Array.isArray(rawResult.configOptions)) {
      this.applyConfigOptionsToState(
        state,
        rawResult.configOptions as Array<Record<string, unknown>>
      );
    } else if (rawResult.models && typeof rawResult.models === "object") {
      const mObj = rawResult.models as {
        currentModelId?: string;
        availableModels?: Array<{ modelId: string; name: string }>;
      };
      if (mObj.currentModelId) state.model = mObj.currentModelId;
      if (Array.isArray(mObj.availableModels)) {
        state.availableModels = mObj.availableModels.map((m) => ({
          id: m.modelId,
          name: m.name
        }));
      }
    }

    this.sessionConfigs.set(sessionId, state);
    return state;
  }

  private applyConfigOptionsToState(
    state: SessionConfigState,
    options: Array<Record<string, unknown>>
  ): void {
    for (const opt of options) {
      const id = String(opt.id ?? "");
      if (id === "model") {
        if (typeof opt.currentValue === "string") state.model = opt.currentValue;
        if (Array.isArray(opt.options)) {
          state.availableModels = opt.options.map((o) => {
            const r = o as Record<string, unknown>;
            return {
              id: String(r.value ?? ""),
              name: String(r.name ?? r.value ?? "")
            } satisfies ModelOption;
          });
        }
      } else if (id === "thought_level") {
        if (typeof opt.currentValue === "string") {
          state.thoughtLevel = opt.currentValue as ThoughtLevel;
        }
        if (Array.isArray(opt.options)) {
          state.availableThoughtLevels = opt.options.map((o) => {
            const r = o as Record<string, unknown>;
            return {
              id: String(r.value ?? "high") as ThoughtLevel,
              name: String(r.name ?? r.value ?? "")
            };
          });
        }
      } else if (id === "mode") {
        if (Array.isArray(opt.options)) {
          const vals = opt.options
            .map((o) => String((o as Record<string, unknown>)?.value ?? "").trim())
            .filter(Boolean);
          if (vals.length > 0) {
            this.sessionModeOptions.set(state.sessionId, vals);
          }
        }
        const rawModeVal =
          typeof opt.currentValue === "string" ? opt.currentValue.trim() : "";
        if (rawModeVal) {
          this.sessionBackendModes.set(state.sessionId, rawModeVal);
        }
        const mapped = mapAcpModeToExecPolicy(opt.currentValue);
        if (mapped) {
          state.execPolicy = mapped;
          this.sessionPolicies.set(state.sessionId, mapped);
        }
      }
    }
  }

  private resolveAcpModeValue(sessionId: string, policy: ExecPolicy): string {
    const known = this.sessionModeOptions.get(sessionId) ?? [];
    const activeBackendMode = (this.sessionBackendModes.get(sessionId) ?? "").toLowerCase();
    if (policy === "plan") {
      return (
        known.find((v) => v.toLowerCase() === "plan") ??
        known.find((v) => mapAcpModeToExecPolicy(v) === "plan") ??
        "plan"
      );
    }
    if (policy === "ask") {
      if (
        (activeBackendMode === "accept-edits" || activeBackendMode === "acceptedits") &&
        known.some((v) => v.toLowerCase() === activeBackendMode)
      ) {
        return known.find((v) => v.toLowerCase() === activeBackendMode)!;
      }
      return (
        known.find((v) => v.toLowerCase() === "default" || v.toLowerCase() === "ask") ??
        known.find((v) => mapAcpModeToExecPolicy(v) === "ask") ??
        "default"
      );
    }
    return (
      known.find((v) => v.toLowerCase() === "auto") ??
      known.find((v) => mapAcpModeToExecPolicy(v) === "auto") ??
      "auto"
    );
  }

  async listSessions(): Promise<AcpSessionInfo[]> {
    const res = (await this.rpc("session/list", {})) as {
      sessions?: AcpSessionInfo[];
    };
    return (res.sessions ?? []).map((s) => ({
      ...s,
      cwd: decodeCwd(s.cwd || "")
    }));
  }

  private recordDesiredConfig(sessionId: string, patch: DesiredSessionConfig): void {
    const prev = this.desiredConfigs.get(sessionId) ?? {};
    this.desiredConfigs.set(sessionId, {
      ...prev,
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.thoughtLevel !== undefined ? { thoughtLevel: patch.thoughtLevel } : {}),
      ...(patch.execPolicy !== undefined ? { execPolicy: patch.execPolicy } : {})
    });
  }

  async createSession(
    cwd: string,
    execPolicy?: ExecPolicy
  ): Promise<SessionConfigState> {
    const cleanCwd = decodeCwd(cwd);
    const res = (await this.rpc("session/new", {
      cwd: cleanCwd,
      mcpServers: []
    })) as Record<string, unknown>;
    const sessionId = String(res.sessionId);
    this.sessionCwds.set(sessionId, cleanCwd);
    this.loadedSessions.add(sessionId);
    const chosenPolicy = execPolicy ?? this.hooks.defaultExecPolicy();
    if (execPolicy) {
      this.recordDesiredConfig(sessionId, { execPolicy: chosenPolicy });
    }
    const initialState = this.buildSessionConfigState(sessionId, res);
    if (execPolicy && initialState.execPolicy !== chosenPolicy) {
      try {
        return await this.setConfig(
          sessionId,
          { execPolicy: chosenPolicy },
          { strictMode: chosenPolicy === "plan" }
        );
      } catch (err) {
        if (chosenPolicy === "plan") throw err;
      }
    }
    this.metaStore.update(sessionId, { execPolicy: initialState.execPolicy });
    return initialState;
  }

  async loadOrResumeSession(
    sessionId: string,
    cwd: string
  ): Promise<SessionConfigState> {
    const cleanCwd = decodeCwd(cwd);
    this.sessionCwds.set(sessionId, cleanCwd);
    try {
      const res = (await this.rpc("session/resume", {
        sessionId,
        cwd: cleanCwd,
        mcpServers: []
      })) as Record<string, unknown>;
      this.loadedSessions.add(sessionId);
      return this.buildSessionConfigState(sessionId, res);
    } catch {
      const res = (await this.rpc("session/load", {
        sessionId,
        cwd: cleanCwd,
        mcpServers: []
      })) as Record<string, unknown>;
      this.loadedSessions.add(sessionId);
      return this.buildSessionConfigState(sessionId, res);
    }
  }

  private async ensureSessionLoadedAndConfigured(
    sessionId: string,
    cwdHint?: string,
    skipKeys?: { model?: boolean; thoughtLevel?: boolean; execPolicy?: boolean }
  ): Promise<void> {
    const usesNativeRpc = this.rpc === AcpBridge.prototype.rpc;
    if (usesNativeRpc && !this.child) {
      await this.ensureStarted();
    }
    if (this.loadedSessions.has(sessionId) && (!usesNativeRpc || Boolean(this.child))) {
      return;
    }
    this.loadedSessions.delete(sessionId);
    const cwd = decodeCwd(
      cwdHint ||
        this.sessionCwds.get(sessionId) ||
        this.metaStore.get(sessionId).projectPath ||
        process.cwd()
    );
    await this.loadOrResumeSession(sessionId, cwd);
    const desired = this.desiredConfigs.get(sessionId);
    if (desired) {
      const reapplyPatch: DesiredSessionConfig = {
        ...(!skipKeys?.execPolicy && desired.execPolicy
          ? { execPolicy: desired.execPolicy }
          : {}),
        ...(!skipKeys?.model && desired.model ? { model: desired.model } : {}),
        ...(!skipKeys?.thoughtLevel && desired.thoughtLevel
          ? { thoughtLevel: desired.thoughtLevel }
          : {})
      };
      if (reapplyPatch.execPolicy || reapplyPatch.model || reapplyPatch.thoughtLevel) {
        await this.applyConfigPatch(sessionId, reapplyPatch, {
          strictMode: reapplyPatch.execPolicy === "plan"
        });
      }
    }
  }

  private async applyConfigPatch(
    sessionId: string,
    patch: {
      model?: string;
      thoughtLevel?: ThoughtLevel;
      execPolicy?: ExecPolicy;
    },
    opts?: { strictMode?: boolean }
  ): Promise<SessionConfigState> {
    const current =
      this.sessionConfigs.get(sessionId) ??
      this.buildSessionConfigState(sessionId, {});

    let appliedPolicy: ExecPolicy | undefined;
    if (patch.execPolicy) {
      const effectivePolicy: ExecPolicy = this.metaStore.get(sessionId).isSideQuestion
        ? "plan"
        : patch.execPolicy;
      const acpMode = this.resolveAcpModeValue(sessionId, effectivePolicy);
      const strict = opts?.strictMode ?? true;
      try {
        await this.rpc("session/set_config_option", {
          sessionId,
          configId: "mode",
          value: acpMode
        });
        this.sessionBackendModes.set(sessionId, acpMode);
        appliedPolicy = effectivePolicy;
      } catch (err) {
        if (strict) {
          throw err instanceof Error ? err : new Error("ACP mode switch failed");
        }
      }
    }

    if (patch.model) {
      await this.rpc("session/set_config_option", {
        sessionId,
        configId: "model",
        value: patch.model
      });
      current.model = patch.model;
      this.recordDesiredConfig(sessionId, { model: patch.model });
    }

    if (patch.thoughtLevel) {
      await this.rpc("session/set_config_option", {
        sessionId,
        configId: "thought_level",
        value: patch.thoughtLevel
      });
      current.thoughtLevel = patch.thoughtLevel;
      this.recordDesiredConfig(sessionId, { thoughtLevel: patch.thoughtLevel });
    }

    if (appliedPolicy) {
      current.execPolicy = appliedPolicy;
      this.sessionPolicies.set(sessionId, appliedPolicy);
      this.recordDesiredConfig(sessionId, { execPolicy: appliedPolicy });
      this.metaStore.update(sessionId, { execPolicy: appliedPolicy });
    }

    current.executionChannel = "acp";
    this.sessionConfigs.set(sessionId, current);
    return current;
  }

  async setConfig(
    sessionId: string,
    patch: {
      model?: string;
      thoughtLevel?: ThoughtLevel;
      execPolicy?: ExecPolicy;
    },
    opts?: { strictMode?: boolean }
  ): Promise<SessionConfigState> {
    await this.ensureSessionLoadedAndConfigured(sessionId, undefined, {
      model: Boolean(patch.model),
      thoughtLevel: Boolean(patch.thoughtLevel),
      execPolicy: Boolean(patch.execPolicy)
    });
    return this.applyConfigPatch(sessionId, patch, opts);
  }

  async sendPrompt(
    sessionId: string,
    input: { text: string; images?: PromptImage[]; cwd?: string }
  ): Promise<{ stopReason: string; usage?: Record<string, unknown>; elapsedMs: number }> {
    await this.ensureSessionLoadedAndConfigured(sessionId, input.cwd);

    const promptBlocks: Array<Record<string, unknown>> = [];
    if (input.text.trim()) {
      promptBlocks.push({ type: "text", text: input.text });
    }
    for (const img of input.images ?? []) {
      promptBlocks.push({
        type: "image",
        mimeType: img.mimeType,
        data: img.dataBase64
      });
    }
    if (promptBlocks.length === 0) {
      throw new Error("Prompt must contain text or at least one image");
    }

    const turnState = { cancelled: false };
    this.activeTurnStates.set(sessionId, turnState);
    this.runningSessions.add(sessionId);
    const t0 = Date.now();
    this.hooks.onSessionEvent("session.event", {
      sessionId,
      kind: "turn_start",
      ts: t0
    });

    try {
      const result = (await this.rpc(
        "session/prompt",
        { sessionId, prompt: promptBlocks },
        30 * 60 * 1000 // allow long running tasks up to 30m
      )) as {
        stopReason?: string;
        usage?: { totalTokens?: number; inputTokens?: number; outputTokens?: number };
      } | undefined;
      const elapsedMs = Date.now() - t0;
      const totalTokens = result?.usage?.totalTokens ?? 0;
      const model = this.sessionConfigs.get(sessionId)?.model;
      this.metaStore.recordTurnStats(sessionId, {
        tokens: totalTokens,
        durationMs: elapsedMs,
        model
      });

      const rawStopReason =
        typeof result?.stopReason === "string" ? result.stopReason.trim() : "";
      const normalizedStop = rawStopReason.toLowerCase();
      const wasLocallyCancelled = turnState.cancelled;
      const effectiveStopReason =
        wasLocallyCancelled && (!normalizedStop || NORMAL_ACP_STOP_REASONS.has(normalizedStop))
          ? "cancelled"
          : (rawStopReason || "end_turn");
      const completedNormally =
        !wasLocallyCancelled &&
        (!normalizedStop || NORMAL_ACP_STOP_REASONS.has(normalizedStop));

      this.hooks.onSessionEvent("session.event", {
        sessionId,
        kind: "turn_done",
        stopReason: effectiveStopReason,
        usage: result?.usage,
        elapsedMs
      });

      if (completedNormally && !this.metaStore.get(sessionId).isSideQuestion) {
        void this.notifier.send({
          event: "done",
          sessionId,
          deepLinkUrl: this.hooks.getDeepLinkUrl?.(sessionId),
          title: "任务已完成",
          body: `耗时 ${(elapsedMs / 1000).toFixed(1)}s · Tokens ${totalTokens}`
        });
      }

      return {
        stopReason: effectiveStopReason,
        usage: result?.usage as Record<string, unknown> | undefined,
        elapsedMs
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (turnState.cancelled) {
        this.hooks.onSessionEvent("session.event", {
          sessionId,
          kind: "turn_done",
          stopReason: "cancelled",
          elapsedMs: Date.now() - t0
        });
        return {
          stopReason: "cancelled",
          elapsedMs: Date.now() - t0
        };
      }
      this.hooks.onSessionEvent("session.event", {
        sessionId,
        kind: "error",
        message: msg
      });
      if (!this.metaStore.get(sessionId).isSideQuestion) {
        void this.notifier.send({
          event: "error",
          sessionId,
          deepLinkUrl: this.hooks.getDeepLinkUrl?.(sessionId),
          title: "任务执行出错",
          body: msg.slice(0, 200)
        });
      }
      throw err;
    } finally {
      this.runningSessions.delete(sessionId);
      if (this.activeTurnStates.get(sessionId) === turnState) {
        this.activeTurnStates.delete(sessionId);
      }
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    const activeTurn = this.activeTurnStates.get(sessionId);
    if (activeTurn) {
      activeTurn.cancelled = true;
    }
    this.cancelPendingPermissionsForSession(sessionId);

    if (this.proc && this.proc.stdin?.writable) {
      this.tryWriteForGen(this.processGen, {
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId }
      });
      return;
    }
    if (this.writeJsonLine !== AcpBridge.prototype.writeJsonLine) {
      this.tryWriteForGen(this.processGen, {
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId }
      });
      return;
    }
    if (this.initPromise || this.runningSessions.has(sessionId)) {
      await this.ensureStarted();
      this.tryWriteForGen(this.processGen, {
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId }
      });
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    this.cancelPendingPermissionsForSession(sessionId);
    this.loadedSessions.delete(sessionId);
    this.sessionConfigs.delete(sessionId);
    this.sessionBackendModes.delete(sessionId);
    if (!this.proc || !this.initialized) return;
    await this.rpc("session/close", { sessionId }, 5000).catch(() => undefined);
  }
}
