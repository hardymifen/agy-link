import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { ReviewAnnotation, TurnDiffHunk, TurnFileChange } from "@agy-link/protocol";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  GitBranch,
  List,
  MoreHorizontal,
  RefreshCw,
  X
} from "lucide-react";
import { compactDirPath, getFileBadge } from "../utils/diff-utils";
import { highlightCodeLine, inferLanguageFromPath } from "../utils/highlight";
import { cx } from "./ios";

export interface TurnSummaryOption {
  messageId: string;
  label: string;
  fileCount: number;
  added: number;
  removed: number;
}

interface ReviewTabViewProps {
  reviewKey: string;
  turnFilter: { messageId: string; label: string; files: TurnFileChange[] } | null;
  turnOptions?: TurnSummaryOption[];
  onSelectTurnFilter?: (messageId: string) => void;
  onClearTurnFilter: () => void;
  gitDiffFiles: TurnFileChange[];
  gitBranch?: string;
  loadingGitDiff: boolean;
  onRefreshGitDiff: () => void;
  onOpenFileTab: (filePath: string, lineRange?: string) => void;
  onFetchFileLines: (
    filePath: string
  ) => Promise<{ lines: string[]; truncated: boolean } | null>;
  onSubmitAnnotations?: (annotations: ReviewAnnotation[], summary: string) => Promise<void>;
  onAcceptAndCommit?: (commitMessage: string, push: boolean) => Promise<void>;
}

interface GapWindow {
  topShown: number;
  bottomShown: number;
  expandedAll: boolean;
}

interface CachedLines {
  lines: string[];
  truncated: boolean;
}

/* iOS-tinted diff palette (soft system green / red washes, auto light/dark via tokens) */
const ADD_ROW_STYLE: CSSProperties = {
  background: "color-mix(in srgb, var(--ios-green) 13%, transparent)",
  boxShadow: "inset 3px 0 0 color-mix(in srgb, var(--ios-green) 70%, transparent)"
};
const DEL_ROW_STYLE: CSSProperties = {
  background: "color-mix(in srgb, var(--ios-red) 12%, transparent)",
  boxShadow: "inset 3px 0 0 color-mix(in srgb, var(--ios-red) 70%, transparent)"
};

const CODE_ROW = "flex items-start font-mono text-[13px] leading-[20px] pl-1 pr-3";
const LINE_NO = "w-11 pr-3 text-right select-none shrink-0 tabular-nums text-[var(--label-3)]";

/** Expands a small visual control's tap target to ≥44×44 without changing its look. */
const HIT_44 = "relative after:absolute after:content-[''] after:-inset-2";

function DiffStat({ added, removed, className = "" }: { added: number; removed: number; className?: string }) {
  return (
    <span className={cx("tabular-nums font-medium shrink-0", className)}>
      <span className="text-[var(--ios-green)]">+{added}</span>{" "}
      <span className="text-[var(--ios-red)]">−{removed}</span>
    </span>
  );
}

function getHunkNewEnd(hunk: TurnDiffHunk): number {
  let last = hunk.newStart;
  for (const ln of hunk.lines) {
    if (ln.newLine && ln.newLine > last) last = ln.newLine;
  }
  return last;
}

export function ReviewTabView({
  reviewKey,
  turnFilter,
  turnOptions = [],
  onSelectTurnFilter,
  onClearTurnFilter,
  gitDiffFiles,
  gitBranch,
  loadingGitDiff,
  onRefreshGitDiff,
  onOpenFileTab,
  onFetchFileLines,
  onSubmitAnnotations,
  onAcceptAndCommit
}: ReviewTabViewProps) {
  const files = turnFilter ? turnFilter.files : gitDiffFiles;
  const uniqueAnnotationFiles = useMemo(() => {
    const seen = new Set<string>();
    return files.filter((file) => {
      if (seen.has(file.path)) return false;
      seen.add(file.path);
      return true;
    });
  }, [files]);

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [menuOpen, setMenuOpen] = useState(false);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [turnMenuOpen, setTurnMenuOpen] = useState(false);
  const [fileLines, setFileLines] = useState<Record<string, CachedLines>>({});
  const [lineErrors, setLineErrors] = useState<Record<string, boolean>>({});
  const [loadingLines, setLoadingLines] = useState<Record<string, boolean>>({});
  const [gapWindows, setGapWindows] = useState<Record<string, GapWindow>>({});
  const [annotationText, setAnnotationText] = useState("");
  const [annotationSummary, setAnnotationSummary] = useState("");
  const [annotationFile, setAnnotationFile] = useState("");
  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);
  const [submittingAnnotations, setSubmittingAnnotations] = useState(false);
  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const [commitPush, setCommitPush] = useState(false);
  const [submittingCommit, setSubmittingCommit] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);

  const toolbarRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  // Invalidate line cache / gap windows cleanly when review context switches
  useEffect(() => {
    setFileLines({});
    setLineErrors({});
    setGapWindows({});
    setCollapsed({});
    setMenuOpen(false);
    setJumpOpen(false);
    setTurnMenuOpen(false);
    setAnnotationText("");
    setAnnotationSummary("");
    setAnnotationFile("");
    setAnnotations([]);
    setCommitOpen(false);
    setCommitMessage("");
    setCommitPush(false);
    setCommitError(null);
  }, [reviewKey]);

  // Outside click & Escape dismissal for all popovers
  useEffect(() => {
    if (!menuOpen && !jumpOpen && !turnMenuOpen) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      if (toolbarRef.current && !toolbarRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
        setJumpOpen(false);
        setTurnMenuOpen(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        setJumpOpen(false);
        setTurnMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen, jumpOpen, turnMenuOpen]);

  const fileCardKey = (f: TurnFileChange) =>
    f.section ? `${f.section}::${f.path}` : f.path;

  // Auto-prefetch head lines (lines 1..3) for expanded files whose first hunk starts after line 6
  useEffect(() => {
    for (const f of files) {
      if (collapsed[fileCardKey(f)] || f.isNew || f.isDeleted || f.binaryOrOversized) continue;
      const firstHunk = f.hunks[0];
      if (!firstHunk || firstHunk.newStart <= 6) continue;
      const cacheKey = `${reviewKey}::${f.path}`;
      if (fileLines[cacheKey] || loadingLines[cacheKey] || lineErrors[cacheKey]) {
        continue;
      }
      void ensureLines(f.path);
    }
  }, [files, collapsed, reviewKey]);

  const totals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const f of files) {
      added += f.added;
      removed += f.removed;
    }
    return { added, removed };
  }, [files]);

  async function ensureLines(filePath: string): Promise<CachedLines | null> {
    const cacheKey = `${reviewKey}::${filePath}`;
    if (fileLines[cacheKey]) return fileLines[cacheKey];
    setLoadingLines((prev) => ({ ...prev, [cacheKey]: true }));
    setLineErrors((prev) => ({ ...prev, [cacheKey]: false }));
    try {
      const loaded = await onFetchFileLines(filePath);
      if (!loaded) {
        setLineErrors((prev) => ({ ...prev, [cacheKey]: true }));
        return null;
      }
      setFileLines((prev) => ({ ...prev, [cacheKey]: loaded }));
      return loaded;
    } catch {
      setLineErrors((prev) => ({ ...prev, [cacheKey]: true }));
      return null;
    } finally {
      setLoadingLines((prev) => ({ ...prev, [cacheKey]: false }));
    }
  }

  async function expandGap(
    filePath: string,
    gapKey: string,
    mode: "all" | "down10" | "up10",
    gapCount: number,
    requiredEndLine: number
  ) {
    const loaded = await ensureLines(filePath);
    if (!loaded) return; // Fail closed: never advance counts or swallow gap button if fetch failed
    if (loaded.truncated && loaded.lines.length < requiredEndLine) {
      setLineErrors((prev) => ({ ...prev, [`${reviewKey}::${filePath}`]: true }));
      return;
    }
    setGapWindows((prev) => {
      const cur = prev[gapKey] ?? { topShown: 0, bottomShown: 0, expandedAll: false };
      if (mode === "all" || cur.topShown + cur.bottomShown + 10 >= gapCount) {
        return { ...prev, [gapKey]: { topShown: gapCount, bottomShown: 0, expandedAll: true } };
      }
      if (mode === "down10") {
        return { ...prev, [gapKey]: { ...cur, topShown: cur.topShown + 10 } };
      }
      return { ...prev, [gapKey]: { ...cur, bottomShown: cur.bottomShown + 10 } };
    });
  }

  function renderCodeLineHtml(
    text: string,
    lang: string | undefined
  ): string {
    return highlightCodeLine(text, lang);
  }

  function renderContextLines(
    filePath: string,
    fromLine: number,
    toLine: number,
    keyPrefix: string,
    lang: string | undefined
  ) {
    const cacheKey = `${reviewKey}::${filePath}`;
    const entry = fileLines[cacheKey];
    if (!entry || toLine < fromLine) return null;
    const rows = [];
    for (let ln = fromLine; ln <= toLine; ln++) {
      const txt = entry.lines[ln - 1];
      if (txt === undefined) break;
      rows.push(
        <div key={`${keyPrefix}-${ln}`} className={cx(CODE_ROW, "text-[var(--label)]")}>
          <span className={LINE_NO}>{ln}</span>
          <span
            className="whitespace-pre flex-1"
            dangerouslySetInnerHTML={{ __html: renderCodeLineHtml(txt, lang) }}
          />
        </div>
      );
    }
    return rows;
  }

  function renderGapControl(
    filePath: string,
    gapKey: string,
    startLine: number,
    endLine: number,
    lang: string | undefined
  ) {
    if (endLine < startLine) return null;
    const cacheKey = `${reviewKey}::${filePath}`;
    const totalGap = endLine - startLine + 1;
    const win = gapWindows[gapKey] ?? { topShown: 0, bottomShown: 0, expandedAll: false };
    const topEnd = Math.min(endLine, startLine + win.topShown - 1);
    const bottomStart = Math.max(topEnd + 1, endLine - win.bottomShown + 1);
    const remaining = win.expandedAll ? 0 : Math.max(0, bottomStart - topEnd - 1);
    const isBusy = Boolean(loadingLines[cacheKey]);
    const hasErr = Boolean(lineErrors[cacheKey]);

    return (
      <div key={gapKey}>
        {win.topShown > 0 &&
          renderContextLines(filePath, startLine, topEnd, `${gapKey}-top`, lang)}

        {remaining > 0 && (
          <div className="py-1.5 px-3 flex items-center justify-center gap-2 select-none">
            <button
              type="button"
              disabled={isBusy}
              title="从上方多展开 10 行"
              aria-label="从上方多展开 10 行"
              onClick={() => void expandGap(filePath, gapKey, "down10", totalGap, endLine)}
              className={cx(
                "ios-press h-8 w-11 rounded-full bg-[var(--fill-3)] text-[var(--label-2)] flex items-center justify-center gap-0.5 text-[12px] font-semibold tabular-nums disabled:opacity-40",
                HIT_44
              )}
            >
              <ChevronDown className="w-3.5 h-3.5" strokeWidth={2.4} />
              10
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void expandGap(filePath, gapKey, "all", totalGap, endLine)}
              className={cx(
                "ios-press h-8 px-3.5 rounded-full text-[13px] font-semibold tabular-nums disabled:opacity-60 flex items-center gap-1.5",
                hasErr
                  ? "bg-[rgba(255,59,48,0.12)] text-[var(--ios-red)]"
                  : "bg-[var(--accent-soft)] text-[var(--ios-blue)]",
                HIT_44
              )}
            >
              {isBusy ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  加载中…
                </>
              ) : hasErr ? (
                "无法展开剩余行 · 点击重试"
              ) : (
                <>
                  <ChevronsUpDown className="w-3.5 h-3.5" strokeWidth={2.2} />
                  展开 {remaining} 行
                </>
              )}
            </button>
            <button
              type="button"
              disabled={isBusy}
              title="从下方多展开 10 行"
              aria-label="从下方多展开 10 行"
              onClick={() => void expandGap(filePath, gapKey, "up10", totalGap, endLine)}
              className={cx(
                "ios-press h-8 w-11 rounded-full bg-[var(--fill-3)] text-[var(--label-2)] flex items-center justify-center gap-0.5 text-[12px] font-semibold tabular-nums disabled:opacity-40",
                HIT_44
              )}
            >
              <ChevronUp className="w-3.5 h-3.5" strokeWidth={2.4} />
              10
            </button>
          </div>
        )}

        {win.bottomShown > 0 &&
          bottomStart <= endLine &&
          renderContextLines(filePath, bottomStart, endLine, `${gapKey}-bot`, lang)}
      </div>
    );
  }

  const toolbarIconBtn = (active: boolean) =>
    cx(
      "ios-press w-11 h-11 rounded-full flex items-center justify-center text-[var(--ios-blue)] disabled:opacity-35 transition-colors",
      active && "bg-[var(--fill-3)]"
    );

  const menuRow =
    "w-full min-h-[44px] px-4 flex items-center justify-between gap-3 text-left active:bg-[var(--fill-2)] transition-colors";

  function stageAnnotation() {
    const text = annotationText.trim();
    if (!text) return;
    const next: ReviewAnnotation = {
      id: `annotation-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      ...(annotationFile ? { filePath: annotationFile } : {}),
      text,
      createdAt: new Date().toISOString()
    };
    setAnnotations((prev) => [...prev, next].slice(-50));
    setAnnotationText("");
  }

  async function submitAnnotations() {
    if (!onSubmitAnnotations || annotations.length === 0 || submittingAnnotations) return;
    setSubmittingAnnotations(true);
    try {
      await onSubmitAnnotations(annotations, annotationSummary);
      setAnnotations([]);
      setAnnotationSummary("");
    } catch {
      // Toast is already displayed by the caller; keep staged annotations for retry.
    } finally {
      setSubmittingAnnotations(false);
    }
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[var(--bg-grouped-2)]">
      {/* Review toolbar: scope chip (turn / branch) + actions */}
      <div
        ref={toolbarRef}
        className="h-11 pl-3 pr-1 ios-hairline-b flex items-center justify-between gap-2 relative shrink-0 z-20 bg-[var(--bg-grouped-2)]"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {turnFilter ? (
            <div className="inline-flex items-center min-w-0 max-w-full h-8 rounded-full bg-[var(--fill-3)] pr-0.5">
              <button
                type="button"
                onClick={() => {
                  if (turnOptions.length > 0) {
                    setTurnMenuOpen((v) => !v);
                    setMenuOpen(false);
                    setJumpOpen(false);
                  }
                }}
                aria-haspopup="menu"
                aria-expanded={turnMenuOpen}
                className="ios-press h-8 pl-3 pr-1.5 min-w-0 flex items-center gap-1.5"
              >
                <span className="text-[12px] font-semibold text-[var(--ios-blue)] shrink-0">本轮</span>
                <span className="text-[14px] font-medium text-[var(--label)] truncate">
                  {turnFilter.label}
                </span>
                {turnOptions.length > 0 && (
                  <ChevronDown
                    className={cx(
                      "w-3.5 h-3.5 text-[var(--label-2)] shrink-0 transition-transform",
                      turnMenuOpen && "rotate-180"
                    )}
                    strokeWidth={2.4}
                  />
                )}
              </button>
              <button
                type="button"
                onClick={onClearTurnFilter}
                aria-label="切换到完整 Git Diff"
                title="清除本轮筛选，查看全部工作区变更"
                className={cx(
                  "ios-press w-7 h-7 rounded-full flex items-center justify-center text-[var(--label-2)] shrink-0",
                  HIT_44
                )}
              >
                <span className="w-[18px] h-[18px] rounded-full bg-[var(--fill)] flex items-center justify-center">
                  <X className="w-3 h-3" strokeWidth={2.6} />
                </span>
              </button>
            </div>
          ) : (
            <div className="inline-flex items-center gap-2 min-w-0">
              <span className="inline-flex items-center gap-1.5 h-8 px-3 rounded-full bg-[var(--fill-3)] text-[13px] font-semibold text-[var(--label)] min-w-0 max-w-[55%] shrink-0">
                <GitBranch className="w-3.5 h-3.5 text-[var(--ios-blue)] shrink-0" strokeWidth={2.2} />
                <span className="truncate">{gitBranch || "Git Diff"}</span>
              </span>
              <span className="ios-footnote text-[var(--label-2)] truncate tabular-nums">
                {files.length} 个文件 · <DiffStat added={totals.added} removed={totals.removed} />
              </span>
            </div>
          )}
        </div>

        <div className="flex items-center shrink-0">
          {onAcceptAndCommit && files.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setCommitOpen((v) => !v);
                setMenuOpen(false);
                setJumpOpen(false);
              }}
              className="ios-press h-8 px-2.5 mr-1 rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] text-[12px] font-semibold inline-flex items-center gap-1"
            >
              <Check className="w-3.5 h-3.5" strokeWidth={2.5} />
              验收提交
            </button>
          )}
          {!turnFilter && (
            <button
              type="button"
              onClick={onRefreshGitDiff}
              disabled={loadingGitDiff}
              aria-label="刷新 Git Diff"
              className={toolbarIconBtn(false)}
            >
              <RefreshCw
                className={cx("w-[19px] h-[19px]", loadingGitDiff && "animate-spin")}
                strokeWidth={2}
              />
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              setJumpOpen((v) => !v);
              setMenuOpen(false);
              setTurnMenuOpen(false);
            }}
            aria-label="变更文件列表跳转"
            aria-expanded={jumpOpen}
            className={toolbarIconBtn(jumpOpen)}
          >
            <List className="w-5 h-5" strokeWidth={2} />
          </button>

          <button
            type="button"
            onClick={() => {
              setMenuOpen((v) => !v);
              setJumpOpen(false);
              setTurnMenuOpen(false);
            }}
            aria-label="变更操作菜单"
            aria-expanded={menuOpen}
            className={toolbarIconBtn(menuOpen)}
          >
            <MoreHorizontal className="w-5 h-5" strokeWidth={2} />
          </button>
        </div>

        {/* Turn Switcher — glass popover menu */}
        {turnMenuOpen && turnOptions.length > 0 && (
          <div
            role="menu"
            style={{ transformOrigin: "top left" }}
            className="ios-menu-glass ios-anim-pop absolute left-2 top-[46px] z-30 w-[290px] max-w-[calc(100vw-16px)] max-h-[min(60vh,420px)] overflow-y-auto overscroll-contain rounded-[13px]"
          >
            <div className="px-4 py-2.5 ios-footnote text-[var(--label-2)] border-b-[0.5px] border-[var(--separator)]">
              切换对话轮次变更
            </div>
            {turnOptions.map((opt, i) => {
              const selected = turnFilter?.messageId === opt.messageId;
              return (
                <div key={opt.messageId}>
                  {i > 0 && <div className="ios-sep" />}
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    onClick={() => {
                      onSelectTurnFilter?.(opt.messageId);
                      setTurnMenuOpen(false);
                    }}
                    className={menuRow}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="w-4 shrink-0 text-[var(--label)]">
                        {selected && <Check className="w-4 h-4" strokeWidth={2.6} />}
                      </span>
                      <span className="ios-body text-[var(--label)] truncate">{opt.label}</span>
                    </span>
                    <DiffStat added={opt.added} removed={opt.removed} className="ios-footnote" />
                  </button>
                </div>
              );
            })}
            <div className="h-[7px] bg-[var(--fill-4)]" />
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClearTurnFilter();
                setTurnMenuOpen(false);
              }}
              className={menuRow}
            >
              <span className="ios-body text-[var(--label)] truncate">查看整个工作区 Git Diff</span>
              <GitBranch className="w-[18px] h-[18px] text-[var(--label)] shrink-0" />
            </button>
          </div>
        )}

        {/* Overflow Actions — glass popover menu */}
        {menuOpen && (
          <div
            role="menu"
            style={{ transformOrigin: "top right" }}
            className="ios-menu-glass ios-anim-pop absolute right-2 top-[46px] z-30 w-[250px] rounded-[13px] overflow-hidden"
          >
            {turnFilter ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onClearTurnFilter();
                  setMenuOpen(false);
                }}
                className={menuRow}
              >
                <span className="ios-body text-[var(--label)]">切换至工作区 Git Diff</span>
                <GitBranch className="w-[18px] h-[18px] text-[var(--label)]" />
              </button>
            ) : (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onRefreshGitDiff();
                  setMenuOpen(false);
                }}
                className={menuRow}
              >
                <span className="ios-body text-[var(--label)]">刷新工作区 Git Diff</span>
                <RefreshCw className="w-[18px] h-[18px] text-[var(--label)]" />
              </button>
            )}
            <div className="h-[7px] bg-[var(--fill-4)]" />
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setCollapsed({});
                setMenuOpen(false);
              }}
              className={menuRow}
            >
              <span className="ios-body text-[var(--label)]">全部展开</span>
              <ChevronsUpDown className="w-[18px] h-[18px] text-[var(--label)]" />
            </button>
            <div className="ios-sep" />
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const next: Record<string, boolean> = {};
                files.forEach((f) => {
                  next[fileCardKey(f)] = true;
                });
                setCollapsed(next);
                setMenuOpen(false);
              }}
              className={menuRow}
            >
              <span className="ios-body text-[var(--label)]">全部折叠</span>
              <ChevronsDownUp className="w-[18px] h-[18px] text-[var(--label)]" />
            </button>
          </div>
        )}

        {commitOpen && onAcceptAndCommit && (
          <div
            style={{ transformOrigin: "top right" }}
            className="ios-menu-glass ios-anim-pop absolute right-2 top-[46px] z-30 w-[300px] max-w-[calc(100vw-16px)] rounded-[14px] p-3 space-y-2.5 shadow-xl"
          >
            <div className="text-[13.5px] font-semibold text-[var(--label)]">
              验收当前改动并让代理提交
            </div>
            {turnFilter && (
              <div className="rounded-[8px] bg-[rgba(255,149,0,0.12)] px-2.5 py-1.5 text-[11.5px] text-[var(--ios-orange)]">
                提示：提交指令会作用于当前工作区全部改动，而非仅本轮筛选文件。
              </div>
            )}
            <input
              type="text"
              value={commitMessage}
              onChange={(e) => {
                setCommitMessage(e.target.value);
                if (commitError) setCommitError(null);
              }}
              placeholder="提交说明（可选，留空由代理概括）"
              className="w-full h-9 px-3 rounded-[9px] bg-[var(--fill-3)] text-[13px] text-[var(--label)] outline-none"
            />
            <label className="flex items-center justify-between text-[12.5px] text-[var(--label-2)] cursor-pointer">
              <span>同时推送到远程仓库</span>
              <input
                type="checkbox"
                checked={commitPush}
                onChange={(e) => setCommitPush(e.target.checked)}
                className="w-4 h-4 accent-[var(--ios-blue)]"
              />
            </label>
            {commitError && (
              <div role="status" className="text-[12px] text-[var(--ios-red)] break-words">
                {commitError}
              </div>
            )}
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={submittingCommit}
                onClick={() => {
                  setCommitOpen(false);
                  setCommitError(null);
                }}
                className="ios-press h-8 px-3 rounded-full bg-[var(--fill-3)] text-[var(--label)] text-[12.5px]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={submittingCommit}
                onClick={() => {
                  setSubmittingCommit(true);
                  setCommitError(null);
                  void onAcceptAndCommit(commitMessage.trim(), commitPush)
                    .then(() => {
                      setCommitOpen(false);
                      setCommitMessage("");
                      setCommitError(null);
                    })
                    .catch((err) => {
                      setCommitError(
                        err instanceof Error ? err.message : "发送提交指令失败，请重试"
                      );
                    })
                    .finally(() => setSubmittingCommit(false));
                }}
                className="ios-press h-8 px-3.5 rounded-full bg-[var(--ios-blue)] text-white text-[12.5px] font-semibold inline-flex items-center gap-1 disabled:opacity-45"
              >
                {submittingCommit && <RefreshCw className="w-3 h-3 animate-spin" />}
                确认发送
              </button>
            </div>
          </div>
        )}

        {/* Quick File Jump — glass popover list */}
        {jumpOpen && (
          <div
            role="menu"
            style={{ transformOrigin: "top right" }}
            className="ios-menu-glass ios-anim-pop absolute right-2 top-[46px] z-30 w-[300px] max-w-[calc(100vw-16px)] max-h-[min(60vh,420px)] overflow-y-auto overscroll-contain rounded-[13px]"
          >
            <div className="px-4 py-2.5 ios-footnote text-[var(--label-2)] border-b-[0.5px] border-[var(--separator)] tabular-nums">
              跳转至变更文件 ({files.length})
            </div>
            {files.map((f, i) => {
              const badge = getFileBadge(f.name);
              const cardKey = fileCardKey(f);
              const sectionLabel =
                f.section === "staged"
                  ? "暂存"
                  : f.section === "unstaged"
                    ? "未暂存"
                    : f.section === "untracked"
                      ? "新文件"
                      : "";
              return (
                <div key={cardKey}>
                  {i > 0 && <div className="ios-sep ml-[52px]" />}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setCollapsed((prev) => ({ ...prev, [cardKey]: false }));
                      setJumpOpen(false);
                      requestAnimationFrame(() => {
                        cardRefs.current[cardKey]?.scrollIntoView({
                          behavior: "smooth",
                          block: "start"
                        });
                      });
                    }}
                    className={menuRow}
                  >
                    <span className="flex items-center gap-3 min-w-0">
                      <span
                        className={cx(
                          "w-6 h-6 rounded-[6px] bg-[var(--fill-3)] flex items-center justify-center font-mono font-bold text-[9px] shrink-0",
                          badge.colorClass
                        )}
                      >
                        {badge.label}
                      </span>
                      <span className="ios-subhead text-[var(--label)] truncate">{f.name}</span>
                      {sectionLabel && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--fill-3)] text-[var(--label-2)] shrink-0">
                          {sectionLabel}
                        </span>
                      )}
                    </span>
                    <DiffStat added={f.added} removed={f.removed} className="ios-footnote" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {onSubmitAnnotations && (
        <section
          aria-label="审阅批注"
          className="shrink-0 px-3 py-2 bg-[var(--bg-grouped-2)] ios-hairline-b space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="ios-footnote font-semibold text-[var(--label)]">批注篮</span>
            <span className="ios-caption text-[var(--label-2)]">{annotations.length}/50 条</span>
          </div>
          {annotations.length > 0 && (
            <div className="max-h-24 overflow-y-auto rounded-[10px] bg-[var(--fill-4)] px-2">
              {annotations.map((item) => (
                <div key={item.id} className="flex items-start gap-2 py-1.5 ios-footnote text-[var(--label)]">
                  <span className="min-w-0 flex-1 break-words">
                    {item.filePath ? <b className="text-[var(--ios-blue)]">{item.filePath}: </b> : null}
                    {item.text}
                  </span>
                  <button
                    type="button"
                    aria-label="移除批注"
                    className="ios-press shrink-0 text-[var(--label-2)] min-h-[28px] px-1"
                    onClick={() => setAnnotations((prev) => prev.filter((x) => x.id !== item.id))}
                  >
                    移除
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="flex gap-2 items-end">
            <select
              aria-label="批注文件"
              value={annotationFile}
              onChange={(e) => setAnnotationFile(e.target.value)}
              className="h-10 max-w-[42%] rounded-[10px] bg-[var(--fill-3)] px-2 text-[12px] text-[var(--label)] outline-none"
            >
              <option value="">总体</option>
              {uniqueAnnotationFiles.map((file) => <option key={file.path} value={file.path}>{file.name}</option>)}
            </select>
            <textarea
              value={annotationText}
              onChange={(e) => setAnnotationText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  stageAnnotation();
                }
              }}
              placeholder="写下修改意见，⌘/Ctrl+Enter 暂存"
              rows={1}
              className="flex-1 min-w-0 min-h-10 max-h-20 resize-y rounded-[10px] bg-[var(--fill-3)] px-2.5 py-2 text-[13px] text-[var(--label)] placeholder:text-[var(--label-3)] outline-none"
            />
            <button
              type="button"
              disabled={!annotationText.trim()}
              onClick={stageAnnotation}
              className="ios-press min-h-10 px-2.5 rounded-[10px] bg-[var(--fill-3)] text-[var(--ios-blue)] text-[12px] font-semibold disabled:opacity-40"
            >
              暂存
            </button>
          </div>
          {annotations.length > 0 && (
            <div className="flex gap-2 items-center">
              <input
                value={annotationSummary}
                onChange={(e) => setAnnotationSummary(e.target.value)}
                placeholder="可选：总体要求"
                className="flex-1 min-w-0 h-9 rounded-[10px] bg-[var(--fill-3)] px-2.5 text-[12px] text-[var(--label)] placeholder:text-[var(--label-3)] outline-none"
              />
              <button
                type="button"
                disabled={submittingAnnotations}
                onClick={() => void submitAnnotations()}
                className="ios-press min-h-10 px-3 rounded-[10px] bg-[var(--ios-blue)] text-white text-[12px] font-semibold disabled:opacity-50"
              >
                {submittingAnnotations ? "发送中…" : "打包发送"}
              </button>
            </div>
          )}
        </section>
      )}

      {/* Diff list scroll area */}
      <div className="flex-1 min-h-0 overflow-y-auto drawer-scroll-body">
        {!turnFilter && loadingGitDiff && files.length === 0 && (
          <div className="px-4 pt-5 space-y-5" aria-busy="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="space-y-2.5">
                <div className="flex items-center gap-3">
                  <div className="w-[29px] h-[29px] rounded-[7px] agy-skeleton shrink-0" />
                  <div className="flex-1 space-y-1.5">
                    <div className="h-3.5 rounded-full agy-skeleton w-1/2" />
                    <div className="h-2.5 rounded-full agy-skeleton w-1/3" />
                  </div>
                </div>
                <div className="h-2.5 rounded-full agy-skeleton w-[92%]" />
                <div className="h-2.5 rounded-full agy-skeleton w-[78%]" />
              </div>
            ))}
            <p className="ios-footnote text-[var(--label-2)] text-center">正在拉取工作区 Git Diff…</p>
          </div>
        )}

        {files.length === 0 && !loadingGitDiff && (
          <div className="py-14 px-6 flex flex-col items-center text-center gap-3">
            <span className="w-12 h-12 rounded-full bg-[var(--fill-3)] flex items-center justify-center text-[var(--label-2)]">
              <GitBranch className="w-6 h-6" strokeWidth={1.9} />
            </span>
            <p className="ios-subhead text-[var(--label-2)]">
              {turnFilter ? "本轮暂无文件修改记录" : "工作区干净，暂无未提交的代码变更"}
            </p>
            {turnFilter && (
              <button
                type="button"
                onClick={onClearTurnFilter}
                className="ios-press h-11 px-4 rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] text-[15px] font-semibold"
              >
                查看整个工作区 Git Diff
              </button>
            )}
          </div>
        )}

        <div>
          {files.map((f) => {
            const badge = getFileBadge(f.name);
            const cardKey = fileCardKey(f);
            const isCollapsed = Boolean(collapsed[cardKey]);
            const dirLabel = compactDirPath(f.path, 26);
            const lang = inferLanguageFromPath(f.path);
            const cacheKey = `${reviewKey}::${f.path}`;
            const cachedHead = fileLines[cacheKey];
            const sectionLabel =
              f.section === "staged"
                ? "暂存"
                : f.section === "unstaged"
                  ? "未暂存"
                  : f.section === "untracked"
                    ? "未跟踪"
                    : "";

            return (
              <div
                key={cardKey}
                ref={(el) => {
                  cardRefs.current[cardKey] = el;
                }}
                className="bg-[var(--bg-grouped-2)]"
              >
                {/* Sticky file header (iOS list row look) */}
                <div className="sticky top-0 z-10 ios-glass-strong ios-hairline-b min-h-[52px] pl-4 pr-1 flex items-center gap-3">
                  <span
                    className={cx(
                      "w-[29px] h-[29px] rounded-[7px] bg-[var(--fill-3)] flex items-center justify-center font-mono font-bold text-[10px] shrink-0",
                      badge.colorClass
                    )}
                  >
                    {badge.label}
                  </span>
                  <button
                    type="button"
                    disabled={Boolean(f.isDeleted)}
                    onClick={() => {
                      if (f.isDeleted) return;
                      onOpenFileTab(
                        f.path,
                        f.hunks[0] ? `L${f.hunks[0].newStart}` : undefined
                      );
                    }}
                    className="flex-1 min-w-0 text-left py-1.5 active:opacity-60 disabled:opacity-100"
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={cx(
                          "text-[15px] leading-5 font-semibold text-[var(--label)] truncate",
                          f.isDeleted && "line-through text-[var(--label-2)]"
                        )}
                      >
                        {f.name}
                      </span>
                      {sectionLabel && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--fill-3)] text-[var(--label-2)] shrink-0">
                          {sectionLabel}
                        </span>
                      )}
                      {f.isDeleted && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[rgba(255,59,48,0.12)] text-[var(--ios-red)] shrink-0">
                          已删除
                        </span>
                      )}
                      {!f.isDeleted && f.isNew && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[rgba(52,199,89,0.14)] text-[var(--ios-green)] shrink-0">
                          新增
                        </span>
                      )}
                    </span>
                    {(dirLabel || f.oldPath) && (
                      <span className="block ios-caption font-mono text-[var(--label-2)] truncate">
                        {f.oldPath ? `${compactDirPath(f.oldPath, 16) ? `${compactDirPath(f.oldPath, 16)}/` : ""}${f.oldPath.split("/").pop()} → ` : ""}
                        {dirLabel}
                      </span>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      setCollapsed((prev) => ({ ...prev, [cardKey]: !isCollapsed }))
                    }
                    aria-expanded={!isCollapsed}
                    aria-label={isCollapsed ? `展开 ${f.name}` : `折叠 ${f.name}`}
                    className="h-11 min-w-[44px] pl-2 pr-2 flex items-center gap-1.5 shrink-0 text-[13px]"
                  >
                    <DiffStat added={f.added} removed={f.removed} />
                    <ChevronRight
                      className={cx(
                        "w-[18px] h-[18px] text-[var(--label-3)] transition-transform duration-200",
                        !isCollapsed && "rotate-90"
                      )}
                      strokeWidth={2.4}
                    />
                  </button>
                </div>

                {/* Hunks body */}
                {!isCollapsed && (
                  <div className="overflow-x-auto py-1.5 bg-[var(--code-bg)] ios-hairline-b">
                    {f.hunks.length === 0 && (
                      <div className="px-4 py-2.5 ios-footnote text-[var(--label-2)]">
                        {f.binaryOrOversized
                          ? "二进制或超大文件（未展开行级对比，可点击上方文件名预览）"
                          : f.oldPath
                            ? "文件已重命名或移动（内容无改动）"
                            : f.isDeleted
                              ? "文件已删除"
                              : "空文件或权限模式变更"}
                      </div>
                    )}
                    {f.hunks.map((hunk, hIdx) => {
                      const prevEnd =
                        hIdx === 0 ? 0 : getHunkNewEnd(f.hunks[hIdx - 1]);
                      const gapKey = `${cardKey}::gap::${hIdx}`;

                      // First hunk with top gap > 6 and cached lines available -> show Lines 1..3 + folded 4..gapEnd
                      const showHeadPreview =
                        hIdx === 0 &&
                        hunk.newStart > 6 &&
                        Boolean(cachedHead && cachedHead.lines.length >= 3);

                      const gapStart = showHeadPreview ? 4 : prevEnd + 1;
                      const gapEnd = hunk.newStart - 1;

                      return (
                        <div key={hIdx} className="min-w-max">
                          {showHeadPreview &&
                            renderContextLines(
                              f.path,
                              1,
                              Math.min(3, gapEnd),
                              `${gapKey}-head`,
                              lang
                            )}

                          {(hIdx === 0 ? hunk.newStart > 4 : gapEnd >= gapStart) &&
                            gapEnd >= gapStart &&
                            renderGapControl(f.path, gapKey, gapStart, gapEnd, lang)}

                          {hunk.lines.map((ln, lIdx) => {
                            const lineNo = ln.newLine ?? ln.oldLine ?? "";
                            const rowStyle =
                              ln.type === "add"
                                ? ADD_ROW_STYLE
                                : ln.type === "del"
                                  ? DEL_ROW_STYLE
                                  : undefined;

                            return (
                              <div
                                key={`${hIdx}-${lIdx}`}
                                style={rowStyle}
                                className={CODE_ROW}
                              >
                                <span className={LINE_NO}>{lineNo}</span>
                                <span
                                  className="whitespace-pre flex-1 text-[var(--label)]"
                                  dangerouslySetInnerHTML={{
                                    __html: renderCodeLineHtml(ln.text, lang)
                                  }}
                                />
                              </div>
                            );
                          })}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
