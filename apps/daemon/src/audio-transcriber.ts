import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { AudioTranscribeResult } from "@agy-link/protocol";

const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const IDLE_UNLOAD_MS = 10 * 60 * 1000;
const TRANSCRIBE_TIMEOUT_MS = 60_000;

const SIMPLIFIED_CHINESE_PROMPT =
  "以下是简体中文和英文技术词汇混合的语音指令，请始终使用简体中文输出，例如：PWA、Antigravity、Git、Claude、Windows、侧边栏、未读、缓存、队列。";

const WORKER_SCRIPT = `
import json, sys, os
from faster_whisper import WhisperModel

model_name = os.environ.get("AGY_LINK_STT_MODEL", "small")
compute_type = os.environ.get("AGY_LINK_STT_COMPUTE", "int8")
try:
    model = WhisperModel(model_name, device="cpu", compute_type=compute_type, local_files_only=True)
except Exception:
    model = WhisperModel(model_name, device="cpu", compute_type=compute_type)

sys.stdout.write(json.dumps({"ready": True, "model": model_name}) + "\\n")
sys.stdout.flush()

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    req_id = ""
    try:
        req = json.loads(line)
        req_id = str(req.get("id", ""))
        audio_path = req["audioPath"]
        language = req.get("language") or "zh"
        initial_prompt = req.get("initialPrompt") or ""
        segments, info = model.transcribe(
            audio_path,
            language=language if language != "auto" else None,
            beam_size=3,
            vad_filter=True,
            condition_on_previous_text=False,
            initial_prompt=initial_prompt or None
        )
        text = "".join(s.text for s in segments).strip()
        resp = {
            "id": req_id,
            "ok": True,
            "text": text,
            "language": getattr(info, "language", language)
        }
    except Exception as e:
        resp = {"id": req_id, "ok": False, "error": str(e)}
    sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\\n")
    sys.stdout.flush()
`;

function extFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("mp4") || lower.includes("m4a") || lower.includes("aac")) return ".m4a";
  if (lower.includes("webm")) return ".webm";
  if (lower.includes("ogg") || lower.includes("opus")) return ".ogg";
  if (lower.includes("wav")) return ".wav";
  if (lower.includes("mpeg") || lower.includes("mp3")) return ".mp3";
  return ".m4a";
}

function detectPythonWithFasterWhisper(): string | null {
  const home = os.homedir();
  const candidates: string[] = [];
  if (process.env.AGY_LINK_STT_PYTHON) {
    candidates.push(process.env.AGY_LINK_STT_PYTHON);
  }
  if (process.platform === "win32") {
    candidates.push(
      path.join(home, ".hermes", "hermes-agent", "venv", "Scripts", "python.exe"),
      "python",
      "python3"
    );
  } else {
    candidates.push(
      path.join(home, ".hermes", "hermes-agent", "venv", "bin", "python3"),
      "/opt/homebrew/bin/python3",
      "/usr/local/bin/python3",
      "python3"
    );
  }

  const seen = new Set<string>();
  for (const bin of candidates) {
    if (!bin || seen.has(bin)) continue;
    seen.add(bin);
    if (path.isAbsolute(bin) && !fs.existsSync(bin)) continue;
    try {
      const probe = spawnSync(bin, ["-c", "import faster_whisper"], {
        stdio: "ignore",
        timeout: 4000,
        windowsHide: true
      });
      if (probe.status === 0) {
        return bin;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

interface PendingJob {
  id: string;
  resolve: (value: { text: string; language?: string }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class AudioTranscriber {
  private pythonBin: string | null | undefined = undefined;
  private worker: ChildProcessWithoutNullStreams | null = null;
  private workerReady: Promise<void> | null = null;
  private pending = new Map<string, PendingJob>();
  private idleTimer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private modelName = process.env.AGY_LINK_STT_MODEL || "small";

  private resolvePython(): string | null {
    if (this.pythonBin === undefined) {
      this.pythonBin = detectPythonWithFasterWhisper();
    }
    return this.pythonBin;
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        this.stopWorker();
      }
    }, IDLE_UNLOAD_MS);
    this.idleTimer.unref();
  }

  private stopWorker(reason?: Error): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const proc = this.worker;
    this.worker = null;
    this.workerReady = null;
    if (proc) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    if (this.pending.size > 0) {
      const err = reason ?? new Error("本地语音识别进程已关闭");
      for (const job of this.pending.values()) {
        clearTimeout(job.timer);
        job.reject(err);
      }
      this.pending.clear();
    }
  }

  private ensureWorker(): Promise<void> {
    if (this.worker && this.workerReady) {
      return this.workerReady;
    }
    const py = this.resolvePython();
    if (!py) {
      return Promise.reject(
        new Error(
          "STT_UNAVAILABLE: 当前电脑未安装本地语音识别引擎（faster-whisper）"
        )
      );
    }

    const child = spawn(py, ["-u", "-c", WORKER_SCRIPT], {
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        AGY_LINK_STT_MODEL: this.modelName
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    this.worker = child;

    let stderrBuf = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf = (stderrBuf + chunk.toString("utf8")).slice(-1000);
    });

    const rl = readline.createInterface({ input: child.stdout });

    this.workerReady = new Promise<void>((resolveReady, rejectReady) => {
      let settled = false;
      const readyTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.stopWorker(new Error("本地语音模型初始化超时"));
          rejectReady(new Error("本地语音模型初始化超时"));
        }
      }, 90_000);
      readyTimer.unref();

      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.ready === true) {
          if (!settled) {
            settled = true;
            clearTimeout(readyTimer);
            resolveReady();
          }
          return;
        }
        const id = typeof msg.id === "string" ? msg.id : "";
        const job = this.pending.get(id);
        if (!job) return;
        this.pending.delete(id);
        clearTimeout(job.timer);
        if (msg.ok === true) {
          job.resolve({
            text: typeof msg.text === "string" ? msg.text : "",
            language: typeof msg.language === "string" ? msg.language : undefined
          });
        } else {
          job.reject(
            new Error(
              typeof msg.error === "string" ? msg.error : "语音识别失败"
            )
          );
        }
      });

      child.once("exit", (code) => {
        rl.close();
        const err = new Error(
          `本地语音识别进程退出 (code=${code ?? "null"})${stderrBuf ? `: ${stderrBuf.trim().slice(-160)}` : ""}`
        );
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          this.worker = null;
          this.workerReady = null;
          rejectReady(err);
        } else {
          this.stopWorker(err);
        }
      });

      child.once("error", (err) => {
        rl.close();
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          this.worker = null;
          this.workerReady = null;
          rejectReady(err);
        } else {
          this.stopWorker(err);
        }
      });
    });

    return this.workerReady;
  }

  async transcribe(input: {
    dataBase64: string;
    mimeType?: string;
    language?: string;
  }): Promise<AudioTranscribeResult> {
    const run = async (): Promise<AudioTranscribeResult> => {
      const started = Date.now();
      const rawB64 = String(input.dataBase64 ?? "").trim();
      if (!rawB64) {
        throw new Error("语音数据为空");
      }
      const buf = Buffer.from(rawB64, "base64");
      if (buf.length === 0 || buf.length > MAX_AUDIO_BYTES) {
        throw new Error("语音文件为空或超过 8MB 限制");
      }

      const ext = extFromMime(input.mimeType || "audio/mp4");
      const tempPath = path.join(
        os.tmpdir(),
        `agylink-stt-${crypto.randomUUID()}${ext}`
      );
      fs.writeFileSync(tempPath, buf, { mode: 0o600 });

      try {
        await this.ensureWorker();
        if (!this.worker) {
          throw new Error("本地语音识别进程未就绪");
        }
        const reqId = crypto.randomUUID();
        const language = (input.language || "zh").trim() || "zh";

        const result = await new Promise<{ text: string; language?: string }>(
          (resolve, reject) => {
            const timer = setTimeout(() => {
              this.pending.delete(reqId);
              reject(new Error("语音转写超时，请缩短录音后重试"));
            }, TRANSCRIBE_TIMEOUT_MS);
            timer.unref();

            this.pending.set(reqId, { id: reqId, resolve, reject, timer });
            const payload = JSON.stringify({
              id: reqId,
              audioPath: tempPath,
              language,
              initialPrompt: language.startsWith("zh")
                ? SIMPLIFIED_CHINESE_PROMPT
                : ""
            });
            this.worker!.stdin.write(payload + "\n");
          }
        );

        this.resetIdleTimer();
        return {
          text: result.text,
          language: result.language,
          durationMs: Date.now() - started,
          engine: `faster-whisper:${this.modelName}`
        };
      } finally {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // ignore cleanup failure
        }
      }
    };

    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  dispose(): void {
    this.stopWorker();
  }
}
