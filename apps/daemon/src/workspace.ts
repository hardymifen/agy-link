import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FilePreviewResult, WorkspaceEntry } from "@agy-link/protocol";

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".turbo",
  "__pycache__",
  ".venv",
  "venv"
]);

const SENSITIVE_DIR_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".agy-link",
  "keychains",
  ".kube",
  ".docker",
  ".azure",
  ".gcloud",
  "gcloud",
  ".password-store",
  ".1password",
  ".config/gh",
  ".terraform.d",
  // browser profiles: cookies, saved logins, session tokens
  "user data",
  "google/chrome",
  "microsoft/edge",
  "bravesoftware",
  ".mozilla",
  "firefox/profiles",
  "login data"
]);

const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
  ".git-credentials",
  ".npmrc",
  ".netrc",
  "_netrc",
  ".envrc",
  ".pgpass",
  ".my.cnf",
  ".htpasswd",
  ".pypirc",
  ".yarnrc.yml",
  "hosts.yml",
  "kubeconfig",
  "terraform.tfstate",
  "terraform.tfvars",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "cookies",
  "cookies.sqlite",
  "login data",
  "daemon.lock.json",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "credentials.json",
  "service-account.json"
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".keystore",
  ".jks",
  ".ppk",
  ".asc",
  ".gpg",
  ".ovpn",
  ".tfstate",
  ".kdbx"
]);

const IMAGE_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml"
};

const CODE_LANGUAGE_MAP: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".sh": "bash",
  ".zsh": "bash",
  ".bash": "bash",
  ".json": "json",
  ".css": "css",
  ".scss": "css",
  ".xml": "xml",
  ".sql": "sql",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".diff": "diff",
  ".patch": "diff",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".swift": "swift",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".hpp": "cpp",
  ".toml": "toml",
  ".ini": "ini",
  ".conf": "ini"
};

export function isSensitivePath(targetPath: string): boolean {
  const parts = targetPath
    .split(/[\\/]+/)
    .map((p) => p.toLowerCase())
    .filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    if (SENSITIVE_DIR_SEGMENTS.has(parts[i])) return true;
    if (i > 0 && SENSITIVE_DIR_SEGMENTS.has(`${parts[i - 1]}/${parts[i]}`)) return true;
  }
  const base = path.basename(targetPath).toLowerCase();
  if (SENSITIVE_BASENAMES.has(base)) return true;
  // .env, .env.local, .env-prod, .env_backup ... but not .envoy or .environment.ts
  if (/^\.env([._-].*)?$/.test(base)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/.test(base) && !base.endsWith(".pub")) return true;
  const ext = path.extname(base);
  if (SENSITIVE_EXTENSIONS.has(ext)) return true;
  return false;
}

export function normalizeLocalFilePath(rawPath: string): {
  filePath: string;
  lineRange?: string;
} {
  let trimmed = rawPath.trim();
  let lineRange: string | undefined;

  const hashIdx = trimmed.indexOf("#");
  if (hashIdx >= 0) {
    const fragment = trimmed.slice(hashIdx + 1).trim();
    trimmed = trimmed.slice(0, hashIdx);
    const rangeMatch = fragment.match(/^L?(\d+)(?:-L?(\d+))?$/i);
    if (rangeMatch) {
      lineRange = rangeMatch[2]
        ? `L${rangeMatch[1]}-L${rangeMatch[2]}`
        : `L${rangeMatch[1]}`;
    }
  }

  if (/^file:\/\/localhost\//i.test(trimmed)) {
    trimmed = trimmed.slice("file://localhost".length);
  } else if (/^file:\/\//i.test(trimmed)) {
    trimmed = trimmed.slice("file://".length);
  }

  try {
    trimmed = decodeURIComponent(trimmed);
  } catch {
    // Keep raw if malformed percent encoding
  }

  if (/^\/[A-Za-z]:[\\/]/.test(trimmed)) {
    trimmed = trimmed.slice(1);
  }

  if (trimmed === "~") {
    trimmed = os.homedir();
  } else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    trimmed = path.join(os.homedir(), trimmed.slice(2));
  }

  return { filePath: trimmed, lineRange };
}

export function assertSafePath(
  targetPath: string,
  allowedRoots: string[]
): string {
  const resolved = path.resolve(targetPath);
  if (isSensitivePath(resolved)) {
    throw new Error("Access denied: sensitive credential file");
  }
  const realTarget = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  if (isSensitivePath(realTarget)) {
    throw new Error("Access denied: sensitive credential file");
  }

  const normalizedRoots = allowedRoots
    .filter((r) => fs.existsSync(r))
    .map((r) => fs.realpathSync(path.resolve(r)));

  const allowed = normalizedRoots.some(
    (root) =>
      realTarget === root ||
      realTarget.startsWith(root + path.sep) ||
      (root === path.parse(root).root && realTarget.startsWith(root))
  );

  if (!allowed) {
    throw new Error(`Access denied: path is outside workspaceRoots (${realTarget})`);
  }
  return realTarget;
}

export class WorkspaceService {
  constructor(private getRoots: () => string[]) {}

  getAllowedRoots(): string[] {
    return this.getRoots().filter((r) => fs.existsSync(r));
  }

  listTree(dirPath: string): WorkspaceEntry[] {
    const safeDir = assertSafePath(dirPath, this.getAllowedRoots());
    const stat = fs.statSync(safeDir);
    if (!stat.isDirectory()) {
      throw new Error("Not a directory");
    }

    const dirents = fs.readdirSync(safeDir, { withFileTypes: true });
    const entries: WorkspaceEntry[] = [];

    for (const d of dirents) {
      if (d.isDirectory() && IGNORED_DIRS.has(d.name)) continue;
      const fullPath = path.join(safeDir, d.name);
      if (isSensitivePath(fullPath)) continue;
      try {
        if (d.isDirectory()) {
          entries.push({ name: d.name, path: fullPath, type: "dir" });
        } else if (d.isFile()) {
          const st = fs.statSync(fullPath);
          entries.push({
            name: d.name,
            path: fullPath,
            type: "file",
            size: st.size
          });
        }
      } catch {
        // skip unreadable entry
      }
    }

    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return entries.slice(0, 500);
  }

  readFile(filePath: string, maxBytes = 512 * 1024): {
    path: string;
    content: string;
    truncated: boolean;
    size: number;
  } {
    const safeFile = assertSafePath(filePath, this.getAllowedRoots());
    const st = fs.statSync(safeFile);
    if (!st.isFile()) throw new Error("Not a regular file");

    const readLen = Math.min(st.size, maxBytes);
    const fd = fs.openSync(safeFile, "r");
    try {
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, 0);
      // Simple binary check (null byte in first 4KB)
      const checkSlice = buf.subarray(0, Math.min(4096, buf.length));
      if (checkSlice.includes(0)) {
        throw new Error("Binary file cannot be previewed as text");
      }
      return {
        path: safeFile,
        content: buf.toString("utf8"),
        truncated: st.size > maxBytes,
        size: st.size
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  previewFile(
    rawPath: string,
    options?: {
      lineRange?: string;
      extraAllowedRoots?: string[];
      maxTextBytes?: number;
      maxImageBytes?: number;
    }
  ): FilePreviewResult {
    const normalized = normalizeLocalFilePath(rawPath);
    if (!normalized.filePath) {
      throw new Error("文件路径不能为空");
    }

    const lineRange = options?.lineRange || normalized.lineRange;
    const allowedRoots = [
      ...this.getAllowedRoots(),
      ...(options?.extraAllowedRoots ?? [])
    ];
    const safeFile = assertSafePath(normalized.filePath, allowedRoots);

    if (!fs.existsSync(safeFile)) {
      throw new Error(`文件不存在: ${path.basename(safeFile)}`);
    }
    const st = fs.statSync(safeFile);
    if (!st.isFile()) {
      throw new Error("目标不是普通文件");
    }

    const name = path.basename(safeFile);
    const ext = path.extname(safeFile).toLowerCase();
    const imageMime = IMAGE_MIME_MAP[ext];
    if (imageMime) {
      const maxImageBytes = options?.maxImageBytes ?? 8 * 1024 * 1024;
      if (st.size > maxImageBytes) {
        throw new Error("图片体积超过 8MB 预览上限");
      }
      return {
        path: safeFile,
        name,
        kind: "image",
        mimeType: imageMime,
        content: fs.readFileSync(safeFile).toString("base64"),
        isBase64: true,
        size: st.size,
        truncated: false,
        lineRange
      };
    }

    const maxTextBytes = options?.maxTextBytes ?? 512 * 1024;
    const readLen = Math.min(st.size, maxTextBytes);
    const fd = fs.openSync(safeFile, "r");
    let content = "";
    try {
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, 0);
      const checkSlice = buf.subarray(0, Math.min(4096, buf.length));
      if (checkSlice.includes(0)) {
        throw new Error(`暂不支持预览二进制文件 (${ext || "binary"})`);
      }
      content = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }

    let kind: FilePreviewResult["kind"] = "text";
    let mimeType = "text/plain";
    let language: string | undefined;

    if (ext === ".md" || ext === ".markdown" || ext === ".mdx") {
      kind = "markdown";
      mimeType = "text/markdown";
      language = "markdown";
    } else if (ext === ".html" || ext === ".htm") {
      kind = "html";
      mimeType = "text/html";
      language = "html";
    } else if (CODE_LANGUAGE_MAP[ext]) {
      kind = "code";
      language = CODE_LANGUAGE_MAP[ext];
    }

    return {
      path: safeFile,
      name,
      kind,
      mimeType,
      language,
      content,
      isBase64: false,
      size: st.size,
      truncated: st.size > maxTextBytes,
      lineRange
    };
  }

  async gitDiff(cwdPath: string): Promise<{
    isGitRepo: boolean;
    branch: string;
    statusLines: string[];
    diff: string;
    truncated: boolean;
  }> {
    const safeDir = assertSafePath(cwdPath, this.getAllowedRoots());
    try {
      const { stdout: branchOut } = await execFileAsync(
        "git",
        ["rev-parse", "--abbrev-ref", "HEAD"],
        { cwd: safeDir, timeout: 8000 }
      );
      const { stdout: statusOut } = await execFileAsync(
        "git",
        ["status", "--porcelain"],
        { cwd: safeDir, timeout: 8000 }
      );
      const { stdout: unstaged } = await execFileAsync(
        "git",
        ["diff", "--no-color"],
        { cwd: safeDir, timeout: 10000, maxBuffer: 2 * 1024 * 1024 }
      );
      const { stdout: staged } = await execFileAsync(
        "git",
        ["diff", "--cached", "--no-color"],
        { cwd: safeDir, timeout: 10000, maxBuffer: 2 * 1024 * 1024 }
      );
      const combined = [
        staged ? `# Staged Changes\n${staged}` : "",
        unstaged ? `# Unstaged Changes\n${unstaged}` : ""
      ]
        .filter(Boolean)
        .join("\n\n");

      const maxDiff = 200_000;
      const truncated = combined.length > maxDiff;
      return {
        isGitRepo: true,
        branch: branchOut.trim(),
        statusLines: statusOut
          .split(/\r?\n/)
          .map((s) => s.trimEnd())
          .filter(Boolean),
        diff: truncated ? combined.slice(0, maxDiff) + "\n... [truncated]" : combined,
        truncated
      };
    } catch {
      return {
        isGitRepo: false,
        branch: "",
        statusLines: [],
        diff: "",
        truncated: false
      };
    }
  }
}
