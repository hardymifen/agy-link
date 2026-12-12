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

export function parseUnifiedGitDiff(
  diffText: string,
  repoRoot?: string
): TurnFileChange[] {
  if (!diffText.trim()) return [];
  const lines = diffText.split(/\r?\n/);
  const files: TurnFileChange[] = [];

  let currentFile: TurnFileChange | null = null;
  let currentHunk: TurnDiffHunk | null = null;
  let oldLn = 1;
  let newLn = 1;
  let oldRemaining: number | null = null;
  let newRemaining: number | null = null;

  const normalizeRepoFile = (rel: string): string => {
    const cleanRel = rel.replace(/^([ab])\//, "").trim();
    if (!repoRoot || cleanRel.startsWith("/") || /^[A-Za-z]:[\\/]/.test(cleanRel)) {
      return cleanRel;
    }
    const base = repoRoot.replace(/[\\/]+$/, "");
    return `${base}/${cleanRel}`;
  };

  for (const line of lines) {
    if (line.startsWith("# ")) {
      currentHunk = null;
      continue;
    }
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      const rel = m?.[2] ?? line.slice("diff --git ".length).trim();
      const fullPath = normalizeRepoFile(rel);
      currentFile = {
        path: fullPath,
        name: getBaseName(fullPath),
        relativeDir: compactDirPath(fullPath, 36),
        added: 0,
        removed: 0,
        hunks: []
      };
      files.push(currentFile);
      currentHunk = null;
      continue;
    }

    if (line.startsWith("new file mode ") && currentFile) {
      currentFile.isNew = true;
      continue;
    }

    if (line.startsWith("+++ ") && currentFile) {
      const p = line.slice(4).trim();
      if (p !== "/dev/null") {
        const fullPath = normalizeRepoFile(p);
        currentFile.path = fullPath;
        currentFile.name = getBaseName(fullPath);
        currentFile.relativeDir = compactDirPath(fullPath, 36);
      }
      continue;
    }

    if (line.startsWith("@@") && currentFile) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      oldLn = m ? Number.parseInt(m[1], 10) : 1;
      oldRemaining = m ? (m[2] !== undefined ? Number.parseInt(m[2], 10) : 1) : null;
      newLn = m ? Number.parseInt(m[3], 10) : 1;
      newRemaining = m ? (m[4] !== undefined ? Number.parseInt(m[4], 10) : 1) : null;
      currentHunk = {
        oldStart: oldLn,
        newStart: newLn,
        lines: []
      };
      currentFile.hunks.push(currentHunk);
      continue;
    }

    if (!currentFile || !currentHunk) continue;
    if (line.startsWith("--- ") || line.startsWith("index ") || line.startsWith("\\ No newline")) {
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
  toolCalls?: TranscriptItem["toolCalls"]
): TurnFileChange[] {
  if (!toolCalls || toolCalls.length === 0) return [];
  const byPath = new Map<string, TurnFileChange>();

  const ensure = (filePath: string, isNew?: boolean): TurnFileChange => {
    const existing = byPath.get(filePath);
    if (existing) {
      if (isNew) existing.isNew = true;
      return existing;
    }
    const created: TurnFileChange = {
      path: filePath,
      name: getBaseName(filePath),
      relativeDir: compactDirPath(filePath, 32),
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
          if (typeof rec.diff === "string" && rec.diff.trim()) {
            const parsedDiff = parseUnifiedGitDiff(rec.diff);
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
