import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  FilePreviewResult,
  WorkspaceDirBrowseResult,
  WorkspaceDirEntry,
  WorkspaceEntry,
  WorkspaceGitCloneResult,
  WorkspaceRuleItem,
  WorkspaceSearchEntry,
  WorkspaceWorktreeItem
} from "@agy-link/protocol";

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

const VIDEO_MIME_MAP: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime"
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

const LINE_RANGE_HASH_RE = /^#L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;

function parseLineRangeAnchor(anchor: string): string | undefined {
  const m = anchor.trim().match(LINE_RANGE_HASH_RE);
  if (!m) return undefined;
  return m[2] ? `L${m[1]}-L${m[2]}` : `L${m[1]}`;
}

export function normalizeLocalFilePath(rawPath: string): {
  filePath: string;
  lineRange?: string;
} {
  let trimmed = rawPath.trim();
  let lineRange: string | undefined;

  if (/^file:\/\//i.test(trimmed)) {
    let parsedViaUrl = false;
    try {
      const url = new URL(trimmed);
      if (url.hash) {
        lineRange = parseLineRangeAnchor(url.hash);
      }
      trimmed = url.pathname;
      try {
        trimmed = decodeURIComponent(trimmed);
      } catch {
        // Keep raw pathname if malformed percent encoding
      }
      parsedViaUrl = true;
    } catch {
      // Fallback for malformed file:// strings below
    }

    if (!parsedViaUrl) {
      const lastHashIdx = trimmed.lastIndexOf("#");
      if (lastHashIdx >= 0) {
        const parsedRange = parseLineRangeAnchor(trimmed.slice(lastHashIdx));
        if (parsedRange) {
          lineRange = parsedRange;
          trimmed = trimmed.slice(0, lastHashIdx);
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
    }
  } else {
    const lastHashIdx = trimmed.lastIndexOf("#");
    if (lastHashIdx >= 0) {
      const parsedRange = parseLineRangeAnchor(trimmed.slice(lastHashIdx));
      if (parsedRange) {
        lineRange = parsedRange;
        trimmed = trimmed.slice(0, lastHashIdx);
      }
    }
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

const WINDOWS_RESERVED_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;

function resolveWithRealAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  if (fs.existsSync(resolved)) {
    return fs.realpathSync(resolved);
  }
  const tail: string[] = [];
  let cur = resolved;
  for (;;) {
    const parent = path.dirname(cur);
    if (parent === cur) {
      return resolved;
    }
    tail.unshift(path.basename(cur));
    if (fs.existsSync(parent)) {
      return path.join(fs.realpathSync(parent), ...tail);
    }
    cur = parent;
  }
}

export function assertSafePath(
  targetPath: string,
  allowedRoots: string[]
): string {
  const resolved = path.resolve(targetPath);
  if (isSensitivePath(resolved)) {
    throw new Error("Access denied: sensitive credential file");
  }
  const realTarget = resolveWithRealAncestor(resolved);
  if (isSensitivePath(realTarget)) {
    throw new Error("Access denied: sensitive credential file");
  }

  const normalizedRoots = allowedRoots
    .filter((r) => fs.existsSync(r))
    .map((r) => fs.realpathSync(path.resolve(r)));

  const cmp = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const cmpTarget = cmp(realTarget);

  const allowed = normalizedRoots.some((root) => {
    const cmpRoot = cmp(root);
    return (
      cmpTarget === cmpRoot ||
      cmpTarget.startsWith(cmpRoot + path.sep) ||
      (cmpRoot === cmp(path.parse(root).root) && cmpTarget.startsWith(cmpRoot))
    );
  });

  if (!allowed) {
    throw new Error(`Access denied: path is outside workspaceRoots (${realTarget})`);
  }
  return realTarget;
}

interface WalkedEntry {
  name: string;
  relativePath: string;
  path: string;
  type: "dir" | "file";
}

const SEARCH_MAX_DEPTH = 10;
const SEARCH_MAX_ENTRIES = 12_000;
/** A walk is reused for this long: one per keystroke would re-read the whole project each time. */
const SEARCH_WALK_TTL_MS = 15_000;

/** Ranking shared by the blocking and the non-blocking file search. */
function buildFileScorer(rawQuery: string): {
  isDirPrefixQuery: boolean;
  dirPrefix: string;
  score: (name: string, relPath: string, type: "dir" | "file") => number | null;
} {
  const query = rawQuery.trim().toLowerCase().replace(/\\/g, "/").replace(/^\/+/, "");
  const isDirPrefixQuery = query.endsWith("/") && query.length > 1;
  const dirPrefix = isDirPrefixQuery ? query : "";
  const queryParts = query.split("/").filter(Boolean);
  const score = (name: string, relPath: string, type: "dir" | "file"): number | null => {
    if (!query) {
      const depth = relPath.split("/").length;
      return 100 - depth * 12 + (type === "file" ? 4 : 0);
    }
    const nameLow = name.toLowerCase();
    const relLow = relPath.toLowerCase();

    if (isDirPrefixQuery) {
      if (!relLow.startsWith(dirPrefix) || relLow.length <= dirPrefix.length) {
        return null;
      }
      const remainder = relLow.slice(dirPrefix.length);
      const relDepth = remainder.split("/").length;
      return 900 - relDepth * 40 + (type === "dir" ? 4 : 0) - remainder.length * 0.05;
    }

    if (nameLow === query) return 1000 - relPath.length * 0.1;
    if (nameLow.startsWith(query)) return 860 - relPath.length * 0.1;
    if (relLow === query) return 840;
    if (relLow.startsWith(query)) return 810 - relPath.length * 0.1;
    if (nameLow.includes(query)) return 700 - nameLow.indexOf(query) * 2 - relPath.length * 0.1;
    if (relLow.includes(query)) return 560 - relLow.indexOf(query) - relPath.length * 0.1;

    if (queryParts.length > 1) {
      let cursor = 0;
      let allMatched = true;
      for (const part of queryParts) {
        const idx = relLow.indexOf(part, cursor);
        if (idx < 0) {
          allMatched = false;
          break;
        }
        cursor = idx + part.length;
      }
      if (allMatched) {
        return 440 - relPath.length * 0.1;
      }
    }
    return null;
  };
  return { isDirPrefixQuery, dirPrefix, score };
}

export class WorkspaceService {
  constructor(private getRoots: () => string[]) {}

  getAllowedRoots(): string[] {
    return this.getRoots().filter((r) => fs.existsSync(r));
  }

  createProjectDirectory(
    parentDir: string,
    folderName: string
  ): { path: string; created: boolean } {
    const allowedRoots = this.getAllowedRoots();
    const safeParent = assertSafePath(parentDir, allowedRoots);
    if (!fs.existsSync(safeParent) || !fs.statSync(safeParent).isDirectory()) {
      throw new Error("Parent directory does not exist");
    }

    const trimmedName = folderName.trim();
    if (!trimmedName || trimmedName.length > 120) {
      throw new Error("Invalid project folder name");
    }
    if (
      trimmedName === "." ||
      trimmedName === ".." ||
      trimmedName.includes("..") ||
      /[\\/<>:"|?*\x00-\x1f]/.test(trimmedName) ||
      /[. ]$/.test(trimmedName) ||
      WINDOWS_RESERVED_NAME_RE.test(trimmedName)
    ) {
      throw new Error("Invalid project folder name");
    }

    const targetPath = path.join(safeParent, trimmedName);
    const safeTarget = assertSafePath(targetPath, allowedRoots);

    if (fs.existsSync(safeTarget)) {
      if (fs.statSync(safeTarget).isDirectory()) {
        return { path: fs.realpathSync(safeTarget), created: false };
      }
      throw new Error("A file with that name already exists");
    }

    fs.mkdirSync(safeTarget, { recursive: false });
    return { path: fs.realpathSync(safeTarget), created: true };
  }

  listTree(dirPath: string): WorkspaceEntry[] {
    const allowedRoots = this.getAllowedRoots();
    const safeDir = assertSafePath(dirPath, allowedRoots);
    const stat = fs.statSync(safeDir);
    if (!stat.isDirectory()) {
      throw new Error("Not a directory");
    }

    const dirents = fs.readdirSync(safeDir, { withFileTypes: true });
    const entries: WorkspaceEntry[] = [];

    for (const d of dirents) {
      const fullPath = path.join(safeDir, d.name);
      if (isSensitivePath(fullPath)) continue;
      try {
        let isDir = d.isDirectory();
        let isFile = d.isFile();
        let resolvedStat: fs.Stats | null = null;
        if (d.isSymbolicLink()) {
          const safeTarget = assertSafePath(fullPath, allowedRoots);
          resolvedStat = fs.statSync(safeTarget);
          isDir = resolvedStat.isDirectory();
          isFile = resolvedStat.isFile();
        }
        if (isDir && IGNORED_DIRS.has(d.name)) continue;
        if (isDir) {
          entries.push({ name: d.name, path: fullPath, type: "dir" });
        } else if (isFile) {
          const st = resolvedStat ?? fs.statSync(fullPath);
          entries.push({
            name: d.name,
            path: fullPath,
            type: "file",
            size: st.size
          });
        }
      } catch {
        // skip unreadable or outside-workspace symlink entry
      }
    }

    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return entries.slice(0, 500);
  }

  searchFiles(
    rootDir: string,
    rawQuery: string,
    limit = 60
  ): WorkspaceSearchEntry[] {
    const allowedRoots = this.getAllowedRoots();
    const safeRoot = assertSafePath(rootDir, allowedRoots);
    const rootStat = fs.statSync(safeRoot);
    if (!rootStat.isDirectory()) {
      throw new Error("Not a directory");
    }

    const cappedLimit = Math.max(1, Math.min(limit, 120));
    const scorer = buildFileScorer(rawQuery);
    const { isDirPrefixQuery, dirPrefix } = scorer;
    const maxDepth = 10;
    const maxCandidates = 12_000;

    const candidates: Array<{ entry: WorkspaceSearchEntry; score: number }> = [];
    const visitedRealDirs = new Set<string>([safeRoot]);
    let visited = 0;

    const scoreCandidate = scorer.score;

    const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [
      { dir: safeRoot, relPrefix: "", depth: 0 }
    ];

    while (queue.length > 0 && visited < maxCandidates) {
      const current = queue.shift()!;
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const d of dirents) {
        if (visited >= maxCandidates) break;
        if (d.name === ".DS_Store" || d.name === ".cache") continue;

        const fullPath = path.join(current.dir, d.name);
        if (isSensitivePath(fullPath)) continue;

        const relPath = current.relPrefix ? `${current.relPrefix}/${d.name}` : d.name;
        try {
          let isDir = d.isDirectory();
          let isFile = d.isFile();
          let resolvedReal: string | null = null;
          let resolvedStat: fs.Stats | null = null;
          if (d.isSymbolicLink()) {
            resolvedReal = assertSafePath(fullPath, allowedRoots);
            resolvedStat = fs.statSync(resolvedReal);
            isDir = resolvedStat.isDirectory();
            isFile = resolvedStat.isFile();
          }

          if (isDir) {
            if (IGNORED_DIRS.has(d.name)) continue;
            const relLowSlash = `${relPath.toLowerCase()}/`;
            if (
              isDirPrefixQuery &&
              !relLowSlash.startsWith(dirPrefix) &&
              !dirPrefix.startsWith(relLowSlash)
            ) {
              continue;
            }
            visited++;
            const sc = scoreCandidate(d.name, relPath, "dir");
            if (sc !== null) {
              candidates.push({
                entry: {
                  name: d.name,
                  relativePath: relPath,
                  path: fullPath,
                  type: "dir"
                },
                score: isDirPrefixQuery ? sc : sc - 5
              });
            }
            if (current.depth + 1 < maxDepth) {
              const realDir = resolvedReal ?? fs.realpathSync(fullPath);
              if (!visitedRealDirs.has(realDir)) {
                visitedRealDirs.add(realDir);
                queue.push({
                  dir: fullPath,
                  relPrefix: relPath,
                  depth: current.depth + 1
                });
              }
            }
          } else if (isFile) {
            visited++;
            const sc = scoreCandidate(d.name, relPath, "file");
            if (sc !== null) {
              const st = resolvedStat ?? fs.statSync(fullPath);
              candidates.push({
                entry: {
                  name: d.name,
                  relativePath: relPath,
                  path: fullPath,
                  type: "file",
                  size: st.size
                },
                score: sc
              });
            }
          }
        } catch {
          // skip unreadable or outside-workspace symlink entry
        }
      }
    }

    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.entry.relativePath.localeCompare(b.entry.relativePath);
    });

    return candidates.slice(0, cappedLimit).map((c) => c.entry);
  }

  private walkCache = new Map<string, { at: number; entries: Promise<WalkedEntry[]> }>();

  /**
   * Same results as `searchFiles`, without holding up the thread: the folders are read
   * asynchronously, one walk serves the keystrokes that follow it, and only the entries that
   * are returned get their size looked up.
   */
  async searchFilesAsync(
    rootDir: string,
    rawQuery: string,
    limit = 60
  ): Promise<WorkspaceSearchEntry[]> {
    const allowedRoots = this.getAllowedRoots();
    const safeRoot = assertSafePath(rootDir, allowedRoots);
    if (!(await fs.promises.stat(safeRoot)).isDirectory()) {
      throw new Error("Not a directory");
    }
    const cappedLimit = Math.max(1, Math.min(limit, 120));
    const scorer = buildFileScorer(rawQuery);

    // A "src/components/" query only descends into matching folders, so it gets its own walk.
    const cacheKey = `${safeRoot}\n${scorer.dirPrefix}\n${allowedRoots.join("|")}`;
    const now = Date.now();
    for (const [key, hit] of this.walkCache) {
      if (now - hit.at > SEARCH_WALK_TTL_MS) this.walkCache.delete(key);
    }
    let walk = this.walkCache.get(cacheKey);
    if (!walk) {
      walk = { at: now, entries: this.walkTree(safeRoot, allowedRoots, scorer.dirPrefix) };
      this.walkCache.set(cacheKey, walk);
      walk.entries.catch(() => this.walkCache.delete(cacheKey));
    }
    const entries = await walk.entries;

    const ranked: Array<{ entry: WalkedEntry; score: number }> = [];
    for (const entry of entries) {
      const sc = scorer.score(entry.name, entry.relativePath, entry.type);
      if (sc === null) continue;
      ranked.push({
        entry,
        score: entry.type === "dir" && !scorer.isDirPrefixQuery ? sc - 5 : sc
      });
    }
    ranked.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.entry.relativePath.localeCompare(b.entry.relativePath);
    });

    const out: WorkspaceSearchEntry[] = [];
    for (const { entry } of ranked.slice(0, cappedLimit)) {
      if (entry.type === "dir") {
        out.push({ ...entry });
        continue;
      }
      try {
        out.push({ ...entry, size: (await fs.promises.stat(entry.path)).size });
      } catch {
        // Deleted since the walk: leave it out.
      }
    }
    return out;
  }

  private async walkTree(
    safeRoot: string,
    allowedRoots: string[],
    dirPrefix: string
  ): Promise<WalkedEntry[]> {
    const found: WalkedEntry[] = [];
    const visitedRealDirs = new Set<string>([safeRoot]);
    const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [
      { dir: safeRoot, relPrefix: "", depth: 0 }
    ];
    while (queue.length > 0 && found.length < SEARCH_MAX_ENTRIES) {
      const current = queue.shift()!;
      let dirents: fs.Dirent[];
      try {
        dirents = await fs.promises.readdir(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of dirents) {
        if (found.length >= SEARCH_MAX_ENTRIES) break;
        if (d.name === ".DS_Store" || d.name === ".cache") continue;
        const fullPath = path.join(current.dir, d.name);
        if (isSensitivePath(fullPath)) continue;
        const relPath = current.relPrefix ? `${current.relPrefix}/${d.name}` : d.name;
        try {
          let isDir = d.isDirectory();
          let isFile = d.isFile();
          let resolvedReal: string | null = null;
          if (d.isSymbolicLink()) {
            // Links are followed only when they stay inside the allowed folders.
            resolvedReal = assertSafePath(fullPath, allowedRoots);
            const st = await fs.promises.stat(resolvedReal);
            isDir = st.isDirectory();
            isFile = st.isFile();
          }
          if (isDir) {
            if (IGNORED_DIRS.has(d.name)) continue;
            const relLowSlash = `${relPath.toLowerCase()}/`;
            if (dirPrefix && !relLowSlash.startsWith(dirPrefix) && !dirPrefix.startsWith(relLowSlash)) {
              continue;
            }
            found.push({ name: d.name, relativePath: relPath, path: fullPath, type: "dir" });
            if (current.depth + 1 < SEARCH_MAX_DEPTH) {
              const realDir = resolvedReal ?? (await fs.promises.realpath(fullPath));
              if (!visitedRealDirs.has(realDir)) {
                visitedRealDirs.add(realDir);
                queue.push({ dir: fullPath, relPrefix: relPath, depth: current.depth + 1 });
              }
            }
          } else if (isFile) {
            found.push({ name: d.name, relativePath: relPath, path: fullPath, type: "file" });
          }
        } catch {
          // skip unreadable or outside-workspace symlink entry
        }
      }
    }
    return found;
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
      tail?: boolean;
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

    if (ext === ".pdf") {
      const maxPdfBytes = 8 * 1024 * 1024;
      if (st.size > maxPdfBytes) {
        throw new Error("PDF 体积超过 8MB 手机传输上限，请在电脑端打开查看");
      }
      return {
        path: safeFile,
        name,
        kind: "pdf",
        mimeType: "application/pdf",
        content: fs.readFileSync(safeFile).toString("base64"),
        isBase64: true,
        size: st.size,
        truncated: false,
        lineRange
      };
    }

    const videoMime = VIDEO_MIME_MAP[ext];
    if (videoMime) {
      const maxVideoBytes = 9 * 1024 * 1024;
      if (st.size > maxVideoBytes) {
        throw new Error("视频体积超过 9MB 手机传输上限，请在电脑端打开查看");
      }
      return {
        path: safeFile,
        name,
        kind: "video",
        mimeType: videoMime,
        content: fs.readFileSync(safeFile).toString("base64"),
        isBase64: true,
        size: st.size,
        truncated: false,
        lineRange
      };
    }

    const maxTextBytes = options?.maxTextBytes ?? 512 * 1024;
    const readLen = Math.min(st.size, maxTextBytes);
    const readOffset =
      options?.tail && st.size > maxTextBytes ? st.size - readLen : 0;
    const fd = fs.openSync(safeFile, "r");
    let content = "";
    try {
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, readOffset);
      const checkSlice = buf.subarray(0, Math.min(4096, buf.length));
      if (checkSlice.includes(0)) {
        throw new Error(`暂不支持预览二进制文件 (${ext || "binary"})`);
      }
      content = buf.toString("utf8");
      if (readOffset > 0) {
        const firstNl = content.indexOf("\n");
        if (firstNl >= 0 && firstNl < 512) {
          content = content.slice(firstNl + 1);
        }
      }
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
      let untrackedDiff = "";
      let untrackedTruncated = false;
      try {
        const { stdout: untrackedOut } = await execFileAsync(
          "git",
          ["ls-files", "-z", "--others", "--exclude-standard"],
          { cwd: safeDir, timeout: 8000, maxBuffer: 512 * 1024 }
        );
        const allUntracked = untrackedOut.split("\0").filter((s) => s.length > 0);
        if (allUntracked.length > 40) {
          untrackedTruncated = true;
        }
        const untrackedPaths = allUntracked.slice(0, 40);
        const allowedRoots = this.getAllowedRoots();
        const chunks: string[] = [];
        let budget = 80_000;
        for (const rel of untrackedPaths) {
          if (budget <= 0) {
            untrackedTruncated = true;
            break;
          }
          if (/[\r\n]/.test(rel)) continue;
          const relPosix = rel.replace(/\\/g, "/");
          const full = path.resolve(safeDir, rel);
          if (!full.startsWith(safeDir + path.sep) || isSensitivePath(full)) continue;
          try {
            const lst = fs.lstatSync(full);
            if (lst.isSymbolicLink() || !lst.isFile()) continue;
            const verifiedFile = assertSafePath(full, allowedRoots);
            if (lst.size === 0) {
              const block = [
                `diff --git a/${relPosix} b/${relPosix}`,
                "new file mode 100644",
                "--- /dev/null",
                `+++ b/${relPosix}`
              ].join("\n");
              chunks.push(block);
              budget -= block.length;
              continue;
            }
            if (lst.size > 64 * 1024) {
              const block = [
                `diff --git a/${relPosix} b/${relPosix}`,
                "new file mode 100644",
                `Binary files /dev/null and b/${relPosix} differ`
              ].join("\n");
              chunks.push(block);
              budget -= block.length;
              continue;
            }
            const buf = fs.readFileSync(verifiedFile);
            if (buf.subarray(0, Math.min(4096, buf.length)).includes(0)) {
              const block = [
                `diff --git a/${relPosix} b/${relPosix}`,
                "new file mode 100644",
                `Binary files /dev/null and b/${relPosix} differ`
              ].join("\n");
              chunks.push(block);
              budget -= block.length;
              continue;
            }
            const rawText = buf.toString("utf8").replace(/\r\n/g, "\n");
            const fileLines = rawText.endsWith("\n")
              ? rawText.slice(0, -1).split("\n")
              : rawText.split("\n");
            const block = [
              `diff --git a/${relPosix} b/${relPosix}`,
              "new file mode 100644",
              "--- /dev/null",
              `+++ b/${relPosix}`,
              `@@ -0,0 +1,${fileLines.length} @@`,
              ...fileLines.map((ln) => `+${ln}`)
            ].join("\n");
            chunks.push(block);
            budget -= block.length;
          } catch {
            // skip unreadable untracked file
          }
        }
        untrackedDiff = chunks.join("\n");
      } catch {
        // ignore untracked scan failure
      }

      const combined = [
        staged ? `# Staged Changes\n${staged}` : "",
        unstaged ? `# Unstaged Changes\n${unstaged}` : "",
        untrackedDiff ? `# Untracked Files\n${untrackedDiff}` : ""
      ]
        .filter(Boolean)
        .join("\n\n");

      const maxDiff = 200_000;
      const truncated = combined.length > maxDiff || untrackedTruncated;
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

  listRules(cwdPath?: string): WorkspaceRuleItem[] {
    const out: WorkspaceRuleItem[] = [];
    const seen = new Set<string>();
    const pushRule = (fullPath: string, relativePath: string, scope: "project" | "global") => {
      try {
        if (!fs.existsSync(fullPath)) return;
        const st = fs.statSync(fullPath);
        if (!st.isFile() || isSensitivePath(fullPath)) return;
        const real = fs.realpathSync(fullPath);
        if (seen.has(real)) return;
        seen.add(real);
        out.push({
          name: path.basename(fullPath),
          path: real,
          relativePath,
          scope
        });
      } catch {
        // ignore unreadable rule file
      }
    };

    if (cwdPath) {
      try {
        const safeDir = assertSafePath(cwdPath, this.getAllowedRoots());
        for (const rel of [
          "AGENTS.md",
          "CLAUDE.md",
          "GEMINI.md",
          ".cursorrules",
          ".gemini/GEMINI.md"
        ]) {
          pushRule(path.join(safeDir, rel), rel, "project");
        }
        for (const dirRel of [".agent/rules", ".gemini/rules", ".cursor/rules"]) {
          const ruleDir = path.join(safeDir, dirRel);
          if (!fs.existsSync(ruleDir)) continue;
          try {
            for (const ent of fs.readdirSync(ruleDir, { withFileTypes: true })) {
              if (!ent.isFile() || !/\.(md|mdc|txt)$/i.test(ent.name)) continue;
              pushRule(path.join(ruleDir, ent.name), `${dirRel}/${ent.name}`, "project");
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore outside allowed roots
      }
    }

    const home = os.homedir();
    pushRule(path.join(home, ".gemini", "GEMINI.md"), "~/.gemini/GEMINI.md", "global");
    const globalRulesDir = path.join(home, ".gemini", "config", "rules");
    if (fs.existsSync(globalRulesDir)) {
      try {
        for (const ent of fs.readdirSync(globalRulesDir, { withFileTypes: true })) {
          if (!ent.isFile() || !/\.(md|txt)$/i.test(ent.name)) continue;
          pushRule(
            path.join(globalRulesDir, ent.name),
            `~/.gemini/config/rules/${ent.name}`,
            "global"
          );
        }
      } catch {
        // ignore
      }
    }
    return out.slice(0, 60);
  }

  async browseDirectories(
    dirPath: string,
    options?: { showHidden?: boolean }
  ): Promise<WorkspaceDirBrowseResult> {
    const allowedRoots = this.getAllowedRoots();
    const safeDir = assertSafePath(dirPath, allowedRoots);
    if (!fs.statSync(safeDir).isDirectory()) {
      throw new Error("目标不是文件夹");
    }

    const showHidden = Boolean(options?.showHidden);
    const dirents = fs.readdirSync(safeDir, { withFileTypes: true });
    const entries: WorkspaceDirEntry[] = [];
    for (const d of dirents) {
      if (!d.isDirectory()) continue;
      if (IGNORED_DIRS.has(d.name)) continue;
      const isHidden = d.name.startsWith(".");
      if (isHidden && !showHidden) continue;
      const fullPath = path.join(safeDir, d.name);
      if (isSensitivePath(fullPath)) continue;
      const isGitRepo = fs.existsSync(path.join(fullPath, ".git"));
      entries.push({ name: d.name, path: fullPath, isGitRepo, isHidden });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const parentCandidate = path.dirname(safeDir);
    let canGoUp = false;
    if (parentCandidate && parentCandidate !== safeDir) {
      try {
        assertSafePath(parentCandidate, allowedRoots);
        canGoUp = true;
      } catch {
        canGoUp = false;
      }
    }

    let isGitRepo = false;
    let currentBranch = "";
    const branches: string[] = [];
    const worktrees: WorkspaceWorktreeItem[] = [];
    try {
      const { stdout: cur } = await execFileAsync(
        "git",
        ["rev-parse", "--abbrev-ref", "HEAD"],
        { cwd: safeDir, timeout: 5000 }
      );
      isGitRepo = true;
      currentBranch = cur.trim();
      const { stdout: brOut } = await execFileAsync(
        "git",
        ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
        { cwd: safeDir, timeout: 5000 }
      );
      for (const b of brOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        branches.push(b);
      }
      const { stdout: wtOut } = await execFileAsync(
        "git",
        ["worktree", "list", "--porcelain"],
        { cwd: safeDir, timeout: 5000 }
      );
      let wtPath = "";
      let wtBranch = "";
      const flushWt = () => {
        if (!wtPath) return;
        const resolved = fs.existsSync(wtPath) ? fs.realpathSync(wtPath) : wtPath;
        worktrees.push({
          path: resolved,
          branch: wtBranch || "detached",
          isCurrent: resolved === safeDir
        });
        wtPath = "";
        wtBranch = "";
      };
      for (const ln of wtOut.split(/\r?\n/)) {
        if (!ln.trim()) {
          flushWt();
        } else if (ln.startsWith("worktree ")) {
          wtPath = ln.slice("worktree ".length).trim();
        } else if (ln.startsWith("branch ")) {
          wtBranch = ln.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
        }
      }
      flushWt();
    } catch {
      // not a git repo
    }

    return {
      path: safeDir,
      parentPath: canGoUp ? parentCandidate : null,
      canGoUp,
      entries: entries.slice(0, 200),
      isGitRepo,
      currentBranch,
      branches: branches.slice(0, 60),
      worktrees: worktrees.slice(0, 30)
    };
  }

  async gitCheckoutBranch(cwdPath: string, branchName: string): Promise<{ branch: string }> {
    const safeDir = assertSafePath(cwdPath, this.getAllowedRoots());
    const branch = branchName.trim();
    if (!branch || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith("-") || branch.includes("..")) {
      throw new Error("分支名称格式不合法");
    }
    try {
      await execFileAsync("git", ["checkout", branch], { cwd: safeDir, timeout: 10_000 });
      return { branch };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      if (/local changes|overwritten by checkout|Please commit your changes/i.test(msg)) {
        throw new Error("存在未提交的本地改动导致切换失败，请先在电脑端提交或暂存后再试");
      }
      throw new Error(`切换分支失败：${msg.slice(0, 160)}`);
    }
  }

  async gitCreateWorktree(
    cwdPath: string,
    baseBranch: string,
    newBranchName: string
  ): Promise<{ path: string; branch: string }> {
    const allowedRoots = this.getAllowedRoots();
    const safeDir = assertSafePath(cwdPath, allowedRoots);
    const branch = newBranchName.trim();
    const base = baseBranch.trim() || "HEAD";
    if (!branch || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith("-") || branch.includes("..")) {
      throw new Error("新分支名称不合法（仅允许字母、数字、点、短横线、下划线与斜杠）");
    }
    if (!/^[A-Za-z0-9._/-]+$/.test(base) || base.startsWith("-") || base.includes("..")) {
      throw new Error("基础分支名称不合法");
    }
    const slug = branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 44) || "task";
    const parent = path.dirname(safeDir);
    const repoName = path.basename(safeDir);
    let wtRoot = parent;
    let prefix = `${repoName}-wt-`;
    try {
      assertSafePath(path.join(parent, `${prefix}${slug}`), allowedRoots);
    } catch {
      wtRoot = path.join(safeDir, ".worktrees");
      fs.mkdirSync(wtRoot, { recursive: true });
      prefix = "";
    }
    let targetPath = path.join(wtRoot, `${prefix}${slug}`);
    if (fs.existsSync(targetPath)) {
      const suffix = Math.random().toString(36).slice(2, 6);
      targetPath = path.join(wtRoot, `${prefix}${slug}-${suffix}`);
    }
    assertSafePath(targetPath, allowedRoots);
    if (fs.existsSync(targetPath)) {
      throw new Error(`目标工作区目录已存在：${path.basename(targetPath)}`);
    }
    try {
      await execFileAsync("git", ["worktree", "add", "-b", branch, targetPath, base], {
        cwd: safeDir,
        timeout: 15_000
      });
      return { path: fs.realpathSync(targetPath), branch };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      throw new Error(`创建隔离工作区失败：${msg.slice(0, 160)}`);
    }
  }

  async gitCloneRepo(
    parentDir: string,
    repoUrl: string,
    options?: { branch?: string; folderName?: string }
  ): Promise<WorkspaceGitCloneResult> {
    const allowedRoots = this.getAllowedRoots();
    const safeParent = assertSafePath(parentDir, allowedRoots);
    const url = repoUrl.trim();
    if (!url || url.startsWith("-") || /\s/.test(url)) {
      throw new Error("仓库地址格式不合法");
    }
    const isHttps = /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9._/@~-]+(?:\.git)?\/?$/.test(url);
    const isSsh = /^git@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+(?:\.git)?$/.test(url);
    if (!isHttps && !isSsh) {
      throw new Error("出于安全限制，仅支持 HTTPS 或 SSH（git@...）格式的代码仓库地址");
    }

    let derivedName = (options?.folderName ?? "").trim();
    if (!derivedName) {
      const cleaned = url.replace(/\/+$/, "").replace(/\.git$/i, "");
      const sepIdx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf(":"));
      derivedName = sepIdx >= 0 ? cleaned.slice(sepIdx + 1) : "";
    }
    if (
      !derivedName ||
      derivedName === "." ||
      derivedName === ".." ||
      !/^[A-Za-z0-9._-]+$/.test(derivedName)
    ) {
      throw new Error("目标文件夹名称不合法（仅允许字母、数字、点、短横线与下划线）");
    }

    const branch = (options?.branch ?? "").trim();
    if (
      branch &&
      (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith("-") || branch.includes(".."))
    ) {
      throw new Error("分支名称格式不合法");
    }

    const targetPath = path.join(safeParent, derivedName);
    assertSafePath(targetPath, allowedRoots);
    if (fs.existsSync(targetPath)) {
      throw new Error(`目标文件夹已存在：${derivedName}`);
    }

    const args = ["clone", "--depth", "1"];
    if (branch) {
      args.push("--branch", branch);
    }
    args.push("--", url, targetPath);

    const existedBefore = fs.existsSync(targetPath);
    try {
      await execFileAsync("git", args, {
        cwd: safeParent,
        timeout: 90_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
      });
    } catch (err) {
      if (!existedBefore && fs.existsSync(targetPath)) {
        try {
          fs.rmSync(targetPath, { recursive: true, force: true });
        } catch {
          // ignore cleanup errors
        }
      }
      const msg = err instanceof Error ? err.message : String(err ?? "");
      if (/Authentication failed|Permission denied|could not read Username/i.test(msg)) {
        throw new Error("仓库鉴权失败：请先在电脑端配置好访问权限或改用公开仓库地址");
      }
      throw new Error(`克隆仓库失败：${msg.slice(0, 180)}`);
    }

    let checkedOutBranch = branch || "main";
    try {
      const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: targetPath,
        timeout: 5_000
      });
      const b = stdout.trim();
      if (b) checkedOutBranch = b;
    } catch {
      // keep fallback
    }

    return {
      path: fs.realpathSync(targetPath),
      repoName: derivedName,
      branch: checkedOutBranch
    };
  }
}
