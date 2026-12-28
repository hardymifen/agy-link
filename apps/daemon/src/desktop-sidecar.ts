import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { PromptImage } from "@agy-link/protocol";
import { UUID_RE } from "./brain-watcher.js";

const execFileAsync = promisify(execFile);

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_ATTACHED_IMAGES = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MODEL_ID_RE = /^[A-Za-z0-9._-]+$/;

class ReadOnlyFlagUnsupportedError extends Error {
  readonly code = "READ_ONLY_UNSUPPORTED";
  constructor() {
    super("Read-only CLI prompt execution is not supported by agentapi");
    this.name = "ReadOnlyFlagUnsupportedError";
  }
}

function isReadOnlyFlagUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /flag provided but not defined:\s*-*read-?only|unknown\s+flag:\s*-*read-?only/i.test(
    msg
  );
}

async function runAgentApiSendMessage(
  runAgentApi: (args: string[], projectId?: string) => Promise<string>,
  conversationId: string,
  content: string,
  options: { model?: string; readOnly: boolean }
): Promise<void> {
  const args = ["send-message", "--as-user"];
  if (options.readOnly) {
    args.push("--read-only");
  }
  if (options.model) {
    args.push(`--model=${options.model}`);
  }
  args.push("--", conversationId, content);
  try {
    await runAgentApi(args);
  } catch (err) {
    if (options.readOnly && isReadOnlyFlagUnsupportedError(err)) {
      throw new ReadOnlyFlagUnsupportedError();
    }
    throw err;
  }
}

function sendReadOnlyUnsupportedIfMatched(res: http.ServerResponse, err: unknown): boolean {
  if (!(err instanceof ReadOnlyFlagUnsupportedError)) return false;
  sendJson(res, 400, {
    ok: false,
    code: err.code,
    error: err.message
  });
  return true;
}

const MIME_EXT_MAP: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif"
};

export interface AgentApiCommandSpec {
  file: string;
  prefix: string[];
}

export interface DesktopSidecarOptions {
  homeDir?: string;
  antigravityDir?: string;
  lsAddress?: string;
  csrfToken?: string;
  agentApiBin?: string | AgentApiCommandSpec;
  host?: string;
  port?: number;
}

export interface DesktopBridgeLockInfo {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
  hasAgentApi: boolean;
  hasConversationService: boolean;
}

export interface DesktopSidecarHandle {
  port: number;
  token: string;
  lockPath: string;
  close: () => Promise<void>;
}

export function resolveAgentApiSpec(
  override?: string | AgentApiCommandSpec
): AgentApiCommandSpec {
  if (override) {
    if (typeof override === "string") {
      return { file: override, prefix: [] };
    }
    return { file: override.file, prefix: override.prefix ?? [] };
  }
  const exe = (process.env.ANTIGRAVITY_AGENTAPI_EXE || "").trim();
  if (exe) {
    return { file: exe, prefix: ["agentapi"] };
  }
  if (process.platform === "win32") {
    return { file: "agentapi.bat", prefix: [] };
  }
  const macBin = path.join(os.homedir(), ".gemini", "antigravity", "bin", "agentapi");
  if (fs.existsSync(macBin)) {
    return { file: macBin, prefix: [] };
  }
  return { file: "agentapi", prefix: [] };
}

function timingSafeBearerMatch(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length);
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function checkAgentApiAvailable(spec: AgentApiCommandSpec): boolean {
  if (spec.file.includes(path.sep) || spec.file.includes("/")) {
    return fs.existsSync(spec.file);
  }
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    if (fs.existsSync(path.join(dir, spec.file))) return true;
  }
  return false;
}

class BadRequestError extends Error {}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new BadRequestError("Request body exceeds maximum size");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new BadRequestError("Invalid JSON request body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BadRequestError("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(payload);
}

function writeLockAtomic(lockPath: string, data: DesktopBridgeLockInfo): void {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.desktop-bridge.lock.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600
  });
  fs.renameSync(tmpPath, lockPath);
}

function removeOwnLockFile(lockPath: string, expectedPid: number): void {
  try {
    if (!fs.existsSync(lockPath)) return;
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number };
    if (parsed?.pid === expectedPid) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // ignore cleanup error
  }
}

export async function startDesktopSidecarServer(
  options: DesktopSidecarOptions = {}
): Promise<DesktopSidecarHandle> {
  const homeDir = path.resolve(
    options.homeDir ?? process.env.AGY_LINK_HOME ?? path.join(os.homedir(), ".agy-link")
  );
  const antigravityDir = path.resolve(
    options.antigravityDir ?? path.join(os.homedir(), ".gemini", "antigravity")
  );
  const lsAddress = (options.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? "").trim();
  const csrfToken = (options.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? "").trim();
  const agentApiSpec = resolveAgentApiSpec(options.agentApiBin);
  const lockPath = path.join(homeDir, "desktop-bridge.lock.json");
  const token = crypto.randomBytes(32).toString("hex");
  const startedAt = new Date().toISOString();

  const hasConversationService = Boolean(lsAddress && csrfToken);
  const hasAgentApi = Boolean(options.agentApiBin) || checkAgentApiAvailable(agentApiSpec);

  const redactSecrets = (text: string): string => {
    let out = String(text ?? "");
    if (csrfToken) out = out.split(csrfToken).join("[REDACTED]");
    if (lsAddress) out = out.split(lsAddress).join("[REDACTED]");
    return out;
  };

  const callConversationService = async (
    method: string,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    if (!lsAddress || !csrfToken) {
      throw new Error("ConversationService is not available in current environment");
    }
    const url = `http://${lsAddress}/product.v1.ConversationService/${method}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      const text = await resp.text();
      let parsed: Record<string, unknown> = {};
      if (text) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          // ignore non-JSON body
        }
      }
      if (!resp.ok) {
        const code = String(parsed.code ?? resp.status);
        const msg = redactSecrets(
          String(parsed.message ?? (text.slice(0, 200) || `HTTP ${resp.status}`))
        );
        const err = new Error(`ConversationService/${method} failed (${code}): ${msg}`);
        (err as Error & { status?: number; connectCode?: string }).status = resp.status;
        (err as Error & { status?: number; connectCode?: string }).connectCode = code;
        throw err;
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  };

  const runAgentApi = async (args: string[], projectId?: string): Promise<string> => {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (
        v !== undefined &&
        (k.startsWith("ANTIGRAVITY_") ||
          [
            "PATH",
            "HOME",
            "USER",
            "LOGNAME",
            "TMPDIR",
            "TERM",
            "LANG",
            "LC_ALL"
          ].includes(k))
      ) {
        env[k] = v;
      }
    }
    if (lsAddress) env.ANTIGRAVITY_LS_ADDRESS = lsAddress;
    if (csrfToken) env.ANTIGRAVITY_CSRF_TOKEN = csrfToken;
    if (projectId) env.ANTIGRAVITY_PROJECT_ID = projectId;
    try {
      const { stdout } = await execFileAsync(
        agentApiSpec.file,
        [...agentApiSpec.prefix, ...args],
        {
          encoding: "utf8",
          env,
          timeout: 25_000,
          maxBuffer: 2 * 1024 * 1024
        }
      );
      return String(stdout ?? "").trim();
    } catch (err) {
      const e = err as Error & { stderr?: string; stdout?: string; code?: unknown };
      const detail = redactSecrets(
        String(e.stderr || e.stdout || e.message || "agentapi failed").trim()
      ).slice(0, 400);
      throw new Error(`agentapi ${args[0] ?? ""} failed (${String(e.code ?? "err")}): ${detail}`);
    }
  };

  const server = http.createServer(async (req, res) => {
    if (!timingSafeBearerMatch(req.headers.authorization, token)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }

    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    try {
      if (req.method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          startedAt,
          hasAgentApi,
          hasConversationService
        });
        return;
      }

      if (req.method === "GET" && pathname === "/list-conversations") {
        if (!hasConversationService) {
          sendJson(res, 503, {
            ok: false,
            error: "ConversationService is unavailable"
          });
          return;
        }
        const limitParam = Number.parseInt(reqUrl.searchParams.get("limit") ?? "150", 10);
        const maxItems = Number.isFinite(limitParam) && limitParam > 0
          ? Math.min(limitParam, 200)
          : 150;
        const includeArchived = reqUrl.searchParams.get("includeArchived") !== "false";

        const items: Array<Record<string, unknown>> = [];
        let pageToken: string | undefined;
        let pages = 0;
        while (items.length < maxItems && pages < 3) {
          pages++;
          const reqBody: Record<string, unknown> = {
            pageSize: Math.min(100, maxItems - items.length),
            parentConversationId: "",
            includeArchived
          };
          if (pageToken) reqBody.pageToken = pageToken;
          const raw = await callConversationService("ListConversations", reqBody);
          const convs = Array.isArray(raw.conversations)
            ? (raw.conversations as Array<Record<string, unknown>>)
            : [];
          for (const conv of convs) {
            const id = String(conv.id ?? "");
            if (!UUID_RE.test(id)) continue;
            const metadata = (conv.metadata ?? {}) as Record<string, unknown>;
            const annotations = (conv.annotations ?? {}) as Record<string, unknown>;
            const state = (conv.state ?? {}) as Record<string, unknown>;
            items.push({
              id,
              projectId:
                typeof metadata.projectId === "string" ? metadata.projectId : undefined,
              title:
                typeof annotations.title === "string" && annotations.title.trim()
                  ? annotations.title
                  : undefined,
              summary:
                typeof state.summary === "string" && state.summary.trim()
                  ? state.summary
                  : undefined,
              archived:
                typeof annotations.archived === "boolean"
                  ? annotations.archived
                  : undefined,
              pinned:
                typeof annotations.pinned === "boolean" ? annotations.pinned : undefined,
              starred:
                typeof annotations.starred === "boolean"
                  ? annotations.starred
                  : undefined,
              runState:
                typeof state.runState === "string" ? state.runState : undefined,
              updateTime:
                typeof state.updateTime === "string" ? state.updateTime : undefined
            });
          }
          pageToken =
            typeof raw.nextPageToken === "string" && raw.nextPageToken.trim()
              ? raw.nextPageToken.trim()
              : undefined;
          if (!pageToken) break;
        }

        sendJson(res, 200, { ok: true, conversations: items });
        return;
      }

      if (req.method === "GET" && pathname === "/conversation-state") {
        const convId = (reqUrl.searchParams.get("id") ?? "").trim();
        if (!UUID_RE.test(convId)) {
          sendJson(res, 400, { ok: false, error: "Invalid conversation id" });
          return;
        }

        if (hasConversationService) {
          try {
            const raw = await callConversationService("GetConversation", {
              conversationId: convId
            });
            const conv = ((raw.conversation as Record<string, unknown> | undefined) ?? raw) as Record<
              string,
              unknown
            >;
            const metadata = (conv.metadata ?? {}) as Record<string, unknown>;
            const annotations = (conv.annotations ?? {}) as Record<string, unknown>;
            const state = (conv.state ?? {}) as Record<string, unknown>;
            sendJson(res, 200, {
              ok: true,
              exists: true,
              conversationId: String(conv.id ?? convId),
              runState: typeof state.runState === "string" ? state.runState : undefined,
              projectId:
                typeof metadata.projectId === "string" ? metadata.projectId : undefined,
              title:
                typeof annotations.title === "string" && annotations.title.trim()
                  ? annotations.title
                  : typeof state.summary === "string"
                    ? state.summary
                    : undefined,
              updateTime:
                typeof state.updateTime === "string" ? state.updateTime : undefined
            });
            return;
          } catch (err) {
            const e = err as Error & { status?: number; connectCode?: string };
            const lower = e.message.toLowerCase();
            if (
              e.status === 404 ||
              e.connectCode === "not_found" ||
              lower.includes("not_found") ||
              lower.includes("not found")
            ) {
              sendJson(res, 200, { ok: true, exists: false, conversationId: convId });
              return;
            }
            throw err;
          }
        }

        // Fallback when ConversationService env is unavailable
        try {
          const out = await runAgentApi(["get-conversation-metadata", "--", convId]);
          let meta: Record<string, unknown> = {};
          try {
            meta = JSON.parse(out) as Record<string, unknown>;
          } catch {
            // non-JSON output still indicates metadata exists
          }
          const conv = ((meta.conversation as Record<string, unknown> | undefined) ??
            meta) as Record<string, unknown>;
          const state = (conv.state ?? {}) as Record<string, unknown>;
          const metadata = (conv.metadata ?? {}) as Record<string, unknown>;
          const annotations = (conv.annotations ?? {}) as Record<string, unknown>;
          sendJson(res, 200, {
            ok: true,
            exists: true,
            conversationId: convId,
            runState: typeof state.runState === "string" ? state.runState : undefined,
            projectId:
              typeof metadata.projectId === "string" ? metadata.projectId : undefined,
            title:
              typeof annotations.title === "string"
                ? annotations.title
                : typeof state.summary === "string"
                  ? state.summary
                  : undefined,
            updateTime:
              typeof state.updateTime === "string" ? state.updateTime : undefined
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message.toLowerCase() : "";
          if (msg.includes("not found") || msg.includes("not_found")) {
            sendJson(res, 200, { ok: true, exists: false, conversationId: convId });
            return;
          }
          throw err;
        }
        return;
      }

      if (req.method === "POST" && pathname === "/create-conversation") {
        const body = await readJsonBody(req);
        const projectId =
          typeof body.projectId === "string" && body.projectId.trim()
            ? body.projectId.trim()
            : undefined;
        const title =
          typeof body.title === "string" && body.title.trim()
            ? body.title.trim()
            : undefined;
        const model =
          typeof body.model === "string" && MODEL_ID_RE.test(body.model.trim())
            ? body.model.trim()
            : undefined;
        const prompt =
          typeof body.prompt === "string" && body.prompt.trim()
            ? body.prompt
            : undefined;
        const tags = Array.isArray(body.tags)
          ? body.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          : undefined;
        const readOnly = body.readOnly === true;

        if (hasConversationService) {
          const reqBody: Record<string, unknown> = {};
          if (projectId) reqBody.projectId = projectId;
          if (title) reqBody.title = title;
          if (model) reqBody.model = model;
          if (tags && tags.length > 0) reqBody.tags = tags;
          if (prompt) reqBody.prompt = [{ text: prompt }];

          let raw: Record<string, unknown>;
          let deferredReadOnlyPrompt = false;
          if (readOnly) {
            try {
              raw = await callConversationService("CreateConversation", {
                ...reqBody,
                readOnly: true
              });
            } catch (err) {
              const e = err as Error & { status?: number; connectCode?: string };
              const isUnknownField =
                e.status === 400 ||
                e.connectCode === "invalid_argument" ||
                /\breadOnly\b|\bread_only\b|unknown\s+field|invalid\s+argument|unrecognized|HTTP\s+400/i.test(
                  e.message
                );
              if (!isUnknownField) {
                throw err;
              }
              if (prompt) {
                if (!hasAgentApi) {
                  sendJson(res, 400, {
                    ok: false,
                    error: "Read-only prompt execution is not supported by ConversationService without agentapi"
                  });
                  return;
                }
                // Never dispatch an unguarded writable prompt via CreateConversation when readOnly was requested.
                // Instead create an empty stub conversation and execute the prompt via `send-message --read-only`.
                const { prompt: _omitPrompt, ...stubBody } = reqBody;
                raw = await callConversationService("CreateConversation", stubBody);
                deferredReadOnlyPrompt = true;
              } else {
                raw = await callConversationService("CreateConversation", reqBody);
              }
            }
          } else {
            raw = await callConversationService("CreateConversation", reqBody);
          }
          const conv = ((raw.conversation as Record<string, unknown> | undefined) ??
            raw) as Record<string, unknown>;
          const convId = String(conv.id ?? "");
          if (!UUID_RE.test(convId)) {
            throw new Error("CreateConversation did not return a valid conversation id");
          }
          if (deferredReadOnlyPrompt && prompt) {
            try {
              await runAgentApiSendMessage(runAgentApi, convId, prompt, {
                model,
                readOnly: true
              });
            } catch (err) {
              if (sendReadOnlyUnsupportedIfMatched(res, err)) return;
              throw err;
            }
          }
          const metadata = (conv.metadata ?? {}) as Record<string, unknown>;
          sendJson(res, 200, {
            ok: true,
            conversationId: convId,
            projectId:
              typeof metadata.projectId === "string" ? metadata.projectId : projectId
          });
          return;
        }

        if (!prompt) {
          sendJson(res, 400, {
            ok: false,
            error: "Creating an empty conversation requires ConversationService"
          });
          return;
        }

        const args = ["new-conversation"];
        if (readOnly) args.push("--read-only");
        if (model) args.push(`--model=${model}`);
        if (title) args.push(`--title=${title}`);
        args.push("--", prompt);
        const out = await runAgentApi(args, projectId);
        const idMatch = out.match(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
        );
        sendJson(res, 200, {
          ok: true,
          conversationId: idMatch?.[0] ?? "",
          projectId
        });
        return;
      }

      if (req.method === "POST" && pathname === "/send-message") {
        const body = await readJsonBody(req);
        const conversationId =
          typeof body.conversationId === "string" ? body.conversationId.trim() : "";
        if (!UUID_RE.test(conversationId)) {
          sendJson(res, 400, { ok: false, error: "Invalid conversationId" });
          return;
        }

        const rawText = typeof body.text === "string" ? body.text : "";
        const rawImages = Array.isArray(body.images)
          ? (body.images as PromptImage[])
          : [];
        if (!rawText.trim() && rawImages.length === 0) {
          sendJson(res, 400, {
            ok: false,
            error: "Message must contain non-empty text or at least one image"
          });
          return;
        }

        const attachedPaths: string[] = [];
        if (rawImages.length > 0) {
          const slice = rawImages.slice(0, MAX_ATTACHED_IMAGES);
          const uploadDir = path.join(
            antigravityDir,
            "brain",
            path.basename(conversationId),
            ".user_uploaded"
          );
          fs.mkdirSync(uploadDir, { recursive: true });
          const ts = Date.now();
          for (let i = 0; i < slice.length; i++) {
            const img = slice[i];
            const mime = String(img?.mimeType ?? "").toLowerCase().trim();
            const ext = MIME_EXT_MAP[mime];
            if (!ext) {
              sendJson(res, 400, {
                ok: false,
                error: `Unsupported image mimeType: ${mime || "unknown"}`
              });
              return;
            }
            const b64 = String(img?.dataBase64 ?? "").trim();
            if (!b64) {
              sendJson(res, 400, { ok: false, error: "Empty image payload" });
              return;
            }
            const buf = Buffer.from(b64, "base64");
            if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
              sendJson(res, 400, {
                ok: false,
                error: "Image size is empty or exceeds 10MB limit"
              });
              return;
            }
            const fileName = `pwa_${ts}_${i}${ext}`;
            const absPath = path.join(uploadDir, fileName);
            fs.writeFileSync(absPath, buf, { mode: 0o600 });
            attachedPaths.push(absPath);
          }
        }

        const contentParts: string[] = [];
        if (rawText.trim()) contentParts.push(rawText);
        for (const p of attachedPaths) {
          contentParts.push(`[Attached image: ${p}]`);
        }
        const content = contentParts.join("\n\n");

        const model =
          typeof body.model === "string" && MODEL_ID_RE.test(body.model.trim())
            ? body.model.trim()
            : undefined;
        const readOnly = body.readOnly === true;

        try {
          await runAgentApiSendMessage(runAgentApi, conversationId, content, {
            model,
            readOnly
          });
        } catch (err) {
          if (sendReadOnlyUnsupportedIfMatched(res, err)) return;
          throw err;
        }
        sendJson(res, 200, {
          ok: true,
          conversationId,
          attachedPaths
        });
        return;
      }

      if (req.method === "POST" && pathname === "/update-conversation") {
        const body = await readJsonBody(req);
        const conversationId =
          typeof body.conversationId === "string" ? body.conversationId.trim() : "";
        if (!UUID_RE.test(conversationId)) {
          sendJson(res, 400, { ok: false, error: "Invalid conversationId" });
          return;
        }
        const rawAnn = (body.annotations ?? {}) as Record<string, unknown>;
        const annotations: Record<string, unknown> = {};
        if (typeof rawAnn.title === "string") annotations.title = rawAnn.title;
        if (typeof rawAnn.pinned === "boolean") annotations.pinned = rawAnn.pinned;
        if (typeof rawAnn.starred === "boolean") annotations.starred = rawAnn.starred;
        if (typeof rawAnn.archived === "boolean") annotations.archived = rawAnn.archived;

        if (!hasConversationService) {
          sendJson(res, 503, {
            ok: false,
            error: "ConversationService is unavailable"
          });
          return;
        }
        if (Object.keys(annotations).length > 0) {
          await callConversationService("UpdateConversation", {
            conversationId,
            annotations
          });
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/delete-conversation") {
        const body = await readJsonBody(req);
        const conversationId =
          typeof body.conversationId === "string" ? body.conversationId.trim() : "";
        if (!UUID_RE.test(conversationId)) {
          sendJson(res, 400, { ok: false, error: "Invalid conversationId" });
          return;
        }
        if (!hasConversationService) {
          sendJson(res, 503, {
            ok: false,
            error: "ConversationService is unavailable"
          });
          return;
        }
        await callConversationService("DeleteConversation", { conversationId });
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const status = err instanceof BadRequestError ? 400 : 500;
      sendJson(res, status, { ok: false, error: msg });
    }
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        reject(new Error("Failed to resolve listening port for desktop sidecar"));
        return;
      }
      resolve(addr.port);
    });
  });

  writeLockAtomic(lockPath, {
    pid: process.pid,
    port,
    token,
    startedAt,
    hasAgentApi,
    hasConversationService
  });

  const close = async () => {
    removeOwnLockFile(lockPath, process.pid);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return { port, token, lockPath, close };
}

async function runCli(): Promise<void> {
  const handle = await startDesktopSidecarServer();
  console.log(
    `[agy-link-desktop-sidecar] listening on 127.0.0.1:${handle.port} (pid ${process.pid})`
  );

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await handle.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.on("exit", () => {
    try {
      const parsed = fs.existsSync(handle.lockPath)
        ? (JSON.parse(fs.readFileSync(handle.lockPath, "utf8")) as { pid?: number })
        : null;
      if (parsed?.pid === process.pid) {
        fs.unlinkSync(handle.lockPath);
      }
    } catch {
      // ignore
    }
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  runCli().catch((err) => {
    console.error("[agy-link-desktop-sidecar] fatal error:", err);
    process.exit(1);
  });
}
