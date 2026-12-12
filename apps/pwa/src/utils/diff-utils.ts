import type {
  TranscriptItem,
  TurnDiffHunk,
  TurnDiffLine,
  TurnFileChange
} from "@agy-link/protocol";

export function getFileBadge(name: string): { label: string; colorClass: string } {
  const lower = name.toLowerCase();
  const dotIdx = lower.lastIndexOf(".");
  const ext = dotIdx >= 0 ? lower.slice(dotIdx) : "";
  switch (ext) {
    case ".md":
    case ".markdown":
    case ".mdx":
      return { label: "M↓", colorClass: "text-sky-600 dark:text-sky-400" };
    case ".ts":
    case ".tsx":
      return { label: "TS", colorClass: "text-orange-600 dark:text-orange-400" };
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return { label: "JS", colorClass: "text-amber-600 dark:text-amber-400" };
    case ".py":
      return { label: "PY", colorClass: "text-emerald-600 dark:text-emerald-400" };
    case ".css":
    case ".scss":
      return { label: "CSS", colorClass: "text-violet-600 dark:text-violet-400" };
    case ".json":
      return { label: "{}", colorClass: "text-amber-600 dark:text-amber-400" };
    case ".html":
    case ".htm":
      return { label: "<>", colorClass: "text-orange-600 dark:text-orange-400" };
    case ".sh":
    case ".zsh":
    case ".bash":
      return { label: "$_", colorClass: "text-emerald-600 dark:text-emerald-400" };
    default:
      return {
        label: ext ? ext.slice(1, 4).toUpperCase() : "TXT",
        colorClass: "text-[var(--text-secondary)]"
      };
  }
}

export function normalizePathKey(rawPath: string): string {
  let p = rawPath.trim().split("#")[0];
  if (/^file:\/\/localhost\//i.test(p)) {
    p = p.slice("file://localhost".length);
  } else if (/^file:\/\//i.test(p)) {
    p = p.slice("file://".length);
  }
  try {
    p = decodeURIComponent(p);
  } catch {
    // ignore malformed encoding
  }
  if (/^\/[A-Za-z]:[\\/]/.test(p)) {
    p = p.slice(1);
  }
  return p.replace(/\\/g, "/");
}

export function getBaseName(filePath: string): string {
  const clean = filePath.replace(/\\/g, "/");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function compactDirPath(filePath: string, maxLen = 28): string {
  const norm = filePath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return "";
  const dir = norm.slice(0, idx);
  if (dir.length <= maxLen) return dir;
  return "..." + dir.slice(-(maxLen - 3));
}

export function formatAgo(iso?: string): string {
  if (!iso) return "";
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString("zh-CN", {
    month: "2-digit",
    day: "2-digit"
  });
}

export function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      for (const b of encoder.encode(ch)) bytes.push(b);
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) {
      bytes.push(92);
      break;
    }
    if (next >= "0" && next <= "7") {
      let oct = next;
      let step = 1;
      while (
        step < 3 &&
        inner[i + 1 + step] !== undefined &&
        inner[i + 1 + step]! >= "0" &&
        inner[i + 1 + step]! <= "7"
      ) {
        oct += inner[i + 1 + step]!;
        step++;
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      i += step;
      continue;
    }
    i++;
    switch (next) {
      case "a":
        bytes.push(7);
        break;
      case "b":
        bytes.push(8);
        break;
      case "t":
        bytes.push(9);
        break;
      case "n":
        bytes.push(10);
        break;
      case "v":
        bytes.push(11);
        break;
      case "f":
        bytes.push(12);
        break;
      case "r":
        bytes.push(13);
        break;
      case '"':
        bytes.push(34);
        break;
      case "\\":
        bytes.push(92);
        break;
      default:
        for (const b of encoder.encode(next)) bytes.push(b);
        break;
    }
  }
  return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
}

function parseDiffGitHeaderPaths(rest: string): { oldRaw: string; newRaw: string } {
  const s = rest.trim();
  if (s.startsWith('"')) {
    let i = 1;
    while (i < s.length) {
      if (s[i] === "\\") {
        i += 2;
        continue;
      }
      if (s[i] === '"') break;
      i++;
    }
    if (i < s.length) {
      const oldRaw = unquoteGitPath(s.slice(0, i + 1));
      const newRaw = unquoteGitPath(s.slice(i + 1).trim());
      return { oldRaw, newRaw: newRaw || oldRaw };
    }
  }
  const m = s.match(/^a\/(.+?) b\/(.+)$/);
  if (m) {
    return {
      oldRaw: `a/${unquoteGitPath(m[1]!)}`,
      newRaw: `b/${unquoteGitPath(m[2]!)}`
    };
  }
  const unq = unquoteGitPath(s);
  return { oldRaw: unq, newRaw: unq };
}

export function parseUnifiedGitDiff(
  diffText: string,
  repoRoot?: string
): TurnFileChange[] {
  if (!diffText.trim()) return [];
  const lines = diffText.split(/\r?\n/);
  const files: TurnFileChange[] = [];

  let currentSection: TurnFileChange["section"] | undefined;
  let currentFile: TurnFileChange | null = null;
  let currentHunk: TurnDiffHunk | null = null;
  let prevMinusPath: string | null = null;
  let oldLn = 1;
  let newLn = 1;
  let oldRemaining: number | null = null;
  let newRemaining: number | null = null;

  const normalizeRepoFile = (rel: string, stripDiffSidePrefix = true): string => {
    const unquoted = unquoteGitPath(rel);
    const cleanRel = (stripDiffSidePrefix ? unquoted.replace(/^([ab])\//, "") : unquoted).trim();
    if (!repoRoot || cleanRel.startsWith("/") || /^[A-Za-z]:[\\/]/.test(cleanRel)) {
      return cleanRel;
    }
    const base = repoRoot.replace(/[\\/]+$/, "");
    return `${base}/${cleanRel}`;
  };

  for (const line of lines) {
    if (line.startsWith("# ")) {
      const hdr = line.slice(2).trim().toLowerCase();
      if (hdr.startsWith("staged")) currentSection = "staged";
      else if (hdr.startsWith("unstaged")) currentSection = "unstaged";
      else if (hdr.startsWith("untracked")) currentSection = "untracked";
      currentHunk = null;
      continue;
    }
    if (line.startsWith("diff --git ")) {
      const { oldRaw, newRaw } = parseDiffGitHeaderPaths(line.slice("diff --git ".length));
      const oldFull = normalizeRepoFile(oldRaw);
      const fullPath = normalizeRepoFile(newRaw || oldRaw);
      currentFile = {
        path: fullPath,
        ...(oldFull && oldFull !== fullPath ? { oldPath: oldFull } : {}),
        name: getBaseName(fullPath),
        relativeDir: compactDirPath(fullPath, 36),
        added: 0,
        removed: 0,
        ...(currentSection === "untracked" ? { isNew: true } : {}),
        ...(currentSection ? { section: currentSection } : {}),
        hunks: []
      };
      files.push(currentFile);
      currentHunk = null;
      prevMinusPath = null;
      oldRemaining = null;
      newRemaining = null;
      continue;
    }

    if (line.startsWith("@@") && currentFile) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (m) {
        oldLn = Number.parseInt(m[1]!, 10);
        oldRemaining = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
        newLn = Number.parseInt(m[3]!, 10);
        newRemaining = m[4] !== undefined ? Number.parseInt(m[4], 10) : 1;
        currentHunk = {
          oldStart: oldLn,
          newStart: newLn,
          lines: []
        };
        currentFile.hunks.push(currentHunk);
        continue;
      }
    }

    // Only parse file-level headers BEFORE entering a hunk so hunk lines starting with
    // `--- ` (deleted `-- ...`) or `+++ ` (added `++ ...`) never corrupt file paths or drop lines.
    if (currentFile && !currentHunk) {
      if (line.startsWith("new file mode ")) {
        currentFile.isNew = true;
        continue;
      }
      if (line.startsWith("deleted file mode ")) {
        currentFile.isDeleted = true;
        continue;
      }
      if (line.startsWith("rename from ")) {
        currentFile.oldPath = normalizeRepoFile(line.slice("rename from ".length), false);
        continue;
      }
      if (line.startsWith("rename to ")) {
        const fullPath = normalizeRepoFile(line.slice("rename to ".length), false);
        currentFile.path = fullPath;
        currentFile.name = getBaseName(fullPath);
        currentFile.relativeDir = compactDirPath(fullPath, 36);
        continue;
      }
      if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        currentFile.binaryOrOversized = true;
        continue;
      }
      if (line.startsWith("--- ")) {
        const p = unquoteGitPath(line.slice(4).trim().split("\t")[0] ?? "");
        if (p === "/dev/null") {
          currentFile.isNew = true;
        } else if (p) {
          prevMinusPath = normalizeRepoFile(p);
        }
        continue;
      }
      if (line.startsWith("+++ ")) {
        const p = unquoteGitPath(line.slice(4).trim().split("\t")[0] ?? "");
        if (p === "/dev/null") {
          currentFile.isDeleted = true;
          if (prevMinusPath) {
            currentFile.path = prevMinusPath;
            currentFile.name = getBaseName(prevMinusPath);
            currentFile.relativeDir = compactDirPath(prevMinusPath, 36);
          }
        } else if (p) {
          const fullPath = normalizeRepoFile(p);
          if (prevMinusPath && prevMinusPath !== fullPath && !currentFile.oldPath) {
            currentFile.oldPath = prevMinusPath;
          }
          currentFile.path = fullPath;
          currentFile.name = getBaseName(fullPath);
          currentFile.relativeDir = compactDirPath(fullPath, 36);
        }
        continue;
      }
      continue;
    }

    if (!currentFile || !currentHunk) continue;
    if (line.startsWith("\\ No newline")) {
      continue;
    }

    if (line.startsWith("+")) {
      currentHunk.lines.push({
        type: "add",
        newLine: newLn++,
        text: line.slice(1)
      });
      currentFile.added++;
      if (newRemaining !== null) newRemaining--;
    } else if (line.startsWith("-")) {
      currentHunk.lines.push({
        type: "del",
        oldLine: oldLn++,
        text: line.slice(1)
      });
      currentFile.removed++;
      if (oldRemaining !== null) oldRemaining--;
    } else if (line.startsWith(" ") || line === "") {
      if (
        line === "" &&
        oldRemaining !== null &&
        newRemaining !== null &&
        oldRemaining <= 0 &&
        newRemaining <= 0
      ) {
        continue;
      }
      currentHunk.lines.push({
        type: "context",
        oldLine: oldLn++,
        newLine: newLn++,
        text: line.startsWith(" ") ? line.slice(1) : ""
      });
      if (oldRemaining !== null) oldRemaining--;
      if (newRemaining !== null) newRemaining--;
    }
  }

  return files;
}

function unwrapArg(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

function buildLiveHunk(
  targetText: string,
  replacementText: string,
  startLineHint = 1
): { hunk: TurnDiffHunk; added: number; removed: number } {
  const oldLines = targetText.split(/\r?\n/);
  const newLines = replacementText.split(/\r?\n/);
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ctxBefore = Math.max(0, prefix - 3);
  const lines: TurnDiffLine[] = [];
  for (let i = ctxBefore; i < prefix; i++) {
    lines.push({
      type: "context",
      oldLine: startLineHint + i,
      newLine: startLineHint + i,
      text: oldLines[i]
    });
  }
  let removed = 0;
  for (let i = prefix; i < oldLines.length - suffix; i++) {
    lines.push({ type: "del", oldLine: startLineHint + i, text: oldLines[i] });
    removed++;
  }
  let added = 0;
  for (let i = prefix; i < newLines.length - suffix; i++) {
    lines.push({ type: "add", newLine: startLineHint + i, text: newLines[i] });
    added++;
  }
  const oldMidEnd = oldLines.length - suffix;
  const newMidEnd = newLines.length - suffix;
  const afterCount = Math.min(3, suffix);
  for (let k = 0; k < afterCount; k++) {
    lines.push({
      type: "context",
      oldLine: startLineHint + oldMidEnd + k,
      newLine: startLineHint + newMidEnd + k,
      text: oldLines[oldMidEnd + k]
    });
  }
  const baseLine = startLineHint + ctxBefore;
  return {
    hunk: { oldStart: baseLine, newStart: baseLine, lines: lines.slice(0, 300) },
    added,
    removed
  };
}

const EDIT_TOOL_SET = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file"
]);

export function extractLiveTurnFileChanges(
  toolCalls?: TranscriptItem["toolCalls"],
  repoRoot?: string
): TurnFileChange[] {
  if (!toolCalls || toolCalls.length === 0) return [];
  const byPath = new Map<string, TurnFileChange>();
  const resolvePath = (p: string): string => {
    const clean = p.trim();
    if (
      !repoRoot ||
      !clean ||
      clean.startsWith("/") ||
      clean.startsWith("~") ||
      clean.startsWith("file://") ||
      /^[A-Za-z]:[\\/]/.test(clean)
    ) {
      return clean;
    }
    return `${repoRoot.replace(/[\\/]+$/, "")}/${clean.replace(/^\.?\//, "")}`;
  };

  const ensure = (filePath: string, isNew?: boolean): TurnFileChange => {
    const resolved = resolvePath(filePath);
    const existing = byPath.get(resolved);
    if (existing) {
      if (isNew) existing.isNew = true;
      return existing;
    }
    const created: TurnFileChange = {
      path: resolved,
      name: getBaseName(resolved),
      relativeDir: compactDirPath(resolved, 32),
      added: 0,
      removed: 0,
      isNew,
      hunks: []
    };
    byPath.set(filePath, created);
    return created;
  };

  for (const tc of toolCalls) {
    const toolName = tc.name.toLowerCase();
    if (toolName === "file changes" || toolName === "file_change") {
      if (tc.status === "failed") continue;
      const parsedChanges = unwrapArg(tc.input ?? tc.output);
      if (Array.isArray(parsedChanges)) {
        for (const ch of parsedChanges) {
          if (!ch || typeof ch !== "object") continue;
          const rec = ch as Record<string, unknown>;
          const p = typeof rec.path === "string" ? rec.path.trim() : "";
          if (!p) continue;
          const kind = typeof rec.kind === "string" ? rec.kind.toLowerCase() : "";
          const entry = ensure(p, kind === "add" || kind === "create");
          if (kind === "delete" || kind === "remove") {
            entry.isDeleted = true;
          }
          if (typeof rec.diff === "string" && rec.diff.trim()) {
            const parsedDiff = parseUnifiedGitDiff(rec.diff, repoRoot);
            if (parsedDiff[0]) {
              entry.added += parsedDiff[0].added;
              entry.removed += parsedDiff[0].removed;
              entry.hunks.push(...parsedDiff[0].hunks);
            }
          }
        }
      }
      continue;
    }
    if (!EDIT_TOOL_SET.has(toolName)) continue;
    const outputStr = typeof tc.output === "string" ? tc.output : "";
    if (tc.status === "failed" || /^Encountered error/i.test(outputStr.trim())) {
      continue;
    }
    const rawInput = unwrapArg(tc.input);
    if (!rawInput || typeof rawInput !== "object") continue;
    const args = rawInput as Record<string, unknown>;
    const rawPath = unwrapArg(args.Path ?? args.TargetFile ?? args.path ?? args.target_file);
    const filePath = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!filePath) continue;

    const startMatch = outputStr.match(/starting at line (\d+)/i);
    const startHint = startMatch ? Number.parseInt(startMatch[1], 10) : 1;

    if (toolName === "write_file" || toolName === "write_to_file") {
      const rawContent = unwrapArg(args.Content ?? args.CodeContent ?? args.content);
      const contentStr = typeof rawContent === "string" ? rawContent : "";
      const linesRaw = contentStr.split(/\r?\n/);
      const entry = ensure(filePath, unwrapArg(args.Overwrite) !== true);
      entry.added += linesRaw.length;
      entry.hunks.push({
        oldStart: 1,
        newStart: 1,
        lines: linesRaw.slice(0, 300).map((t, idx) => ({
          type: "add",
          newLine: idx + 1,
          text: t
        }))
      });
      continue;
    }

    const rawEdits = unwrapArg(args.Edits ?? args.ReplacementChunks);
    const editsList: Array<Record<string, unknown>> = Array.isArray(rawEdits)
      ? rawEdits.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
      : [args];

    const entry = ensure(filePath);
    for (let idx = 0; idx < editsList.length; idx++) {
      const ed = editsList[idx];
      const tVal = unwrapArg(ed.Target ?? ed.TargetContent ?? ed.target ?? "");
      const rVal = unwrapArg(ed.Replacement ?? ed.ReplacementContent ?? ed.replacement ?? "");
      const chunkStart =
        typeof ed.StartLine === "number" ? ed.StartLine : idx === 0 ? startHint : 1;
      const { hunk, added, removed } = buildLiveHunk(
        typeof tVal === "string" ? tVal : "",
        typeof rVal === "string" ? rVal : "",
        chunkStart
      );
      entry.added += added;
      entry.removed += removed;
      if (hunk.lines.length > 0) entry.hunks.push(hunk);
    }
  }

  return Array.from(byPath.values());
}

export function mergeTurnFileChanges(
  existing?: TurnFileChange[],
  incoming?: TurnFileChange[]
): TurnFileChange[] | undefined {
  const a = existing ?? [];
  const b = incoming ?? [];
  if (a.length === 0 && b.length === 0) return undefined;
  const map = new Map<string, TurnFileChange>();
  for (const item of [...a, ...b]) {
    const key = normalizePathKey(item.path);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { ...item, hunks: [...item.hunks] });
    } else {
      prev.added += item.added;
      prev.removed += item.removed;
      if (item.isNew) prev.isNew = true;
      prev.hunks.push(...item.hunks);
      prev.hunks.sort((x, y) => x.newStart - y.newStart);
    }
  }
  return Array.from(map.values());
}

export function formatToolSummary(
  toolName: string,
  input?: unknown
): { label: string; detail?: string; filePath?: string } {
  const raw = unwrapArg(input);
  const args = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawPath = unwrapArg(args.Path ?? args.TargetFile ?? args.path ?? args.target_file);
  const filePath = typeof rawPath === "string" ? rawPath.trim() : undefined;
  const base = filePath ? getBaseName(filePath) : undefined;
  const lower = toolName.toLowerCase();

  if (lower === "read_file" && base) {
    const start = args.StartLine;
    const end = args.EndLine;
    const range = start && end ? `#L${start}-L${end}` : start ? `#L${start}` : "";
    return { label: `Analyzed ${base}${range}`, filePath };
  }
  if ((lower === "edit_file" || lower === "replace_file_content" || lower === "multi_replace_file_content") && base) {
    return { label: `Edited ${base}`, filePath };
  }
  if ((lower === "write_file" || lower === "write_to_file") && base) {
    return { label: `Created ${base}`, filePath };
  }
  if (lower === "run_command") {
    const summary = unwrapArg(args.toolSummary ?? args.Description);
    const cmd = unwrapArg(args.CommandLine ?? args.cmd);
    return {
      label: typeof summary === "string" && summary ? summary : "Ran command",
      detail: typeof cmd === "string" ? cmd : undefined
    };
  }
  return { label: toolName, filePath };
}
