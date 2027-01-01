import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode
} from "react";
import { formatReviewAnnotationBundle } from "@agy-link/protocol";
import type {
  ArtifactItem,
  ConversationOverview,
  FilePreviewResult,
  ReviewAnnotation,
  TranscriptItem,
  TurnFileChange,
  WorkspaceEntry
} from "@agy-link/protocol";
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileCode2,
  FileDiff,
  Folder,
  GitBranch,
  Globe,
  LayoutList,
  Loader2,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Minimize2,
  Monitor,
  Pause,
  Plus,
  Share2,
  RefreshCw,
  Sparkles,
  Target,
  Terminal,
  X
} from "lucide-react";
import type { AgyLinkClient } from "../store/link-client";
import { acquireTopOverlay } from "../utils/top-surface";
import { CircleCheck } from "lucide-react";
import { normalizeArtifactFilePath } from "../utils/artifact-utils";
import { getFileBadge } from "../utils/diff-utils";
import { highlightCodeLine, inferLanguageFromPath } from "../utils/highlight";
import { MarkdownView } from "./MarkdownView";
import { ReviewTabView, type TurnSummaryOption } from "./ReviewTabView";
import { ArtifactChips, TurnProcess } from "./TurnProcess";
import { LocalPreviewTabBody, ScreenTabBody } from "./InspectorExtraTabs";
import { IOSButton, ListRow, ListSection, SegmentedControl, ThinkingDots, cx } from "./ios";

export type DrawerSnap = "closed" | "half" | "full";

export type InspectorTab =
  | {
      id: "overview";
      kind: "overview";
      title: "Overview";
    }
  | {
      id: "review";
      kind: "review";
      title: "Review";
      turnFilter: { messageId: string; label: string; files: TurnFileChange[] } | null;
    }
  | {
      id: string;
      kind: "file";
      title: string;
      path: string;
      lineRange?: string;
      loading: boolean;
      error: string | null;
      file: FilePreviewResult | null;
    }
  | {
      id: string;
      kind: "subsession";
      title: string;
      subtitle?: string;
      sessionId: string;
      sessionKind: "subagent" | "side_question";
    }
  | {
      id: "screen";
      kind: "screen";
      title: "桌面屏幕";
    }
  | {
      id: string;
      kind: "preview";
      title: string;
      url: string;
    }
  | {
      id: "picker";
      kind: "picker";
      title: "打开文件";
    };

interface BottomInspectorDrawerProps {
  snap: DrawerSnap;
  onChangeSnap: (next: DrawerSnap) => void;
  tabs: InspectorTab[];
  activeTabId: string | null;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onOpenOverviewTab?: () => void;
  onOpenPickerTab: () => void;
  onOpenFileTab: (filePath: string, lineRange?: string) => void;
  onRefreshFileTab?: (
    tabId: string,
    filePath: string,
    lineRange?: string,
    options?: { tail?: boolean }
  ) => Promise<void> | void;
  onSubmitArtifactFeedback?: (
    artifactPath: string,
    action: { approved: boolean; comment?: string }
  ) => Promise<void>;
  onSubmitAnnotations?: (annotations: ReviewAnnotation[], summary: string) => Promise<void>;
  onAcceptAndCommit?: (commitMessage: string, push: boolean) => Promise<void>;
  isSideQuestionSession?: boolean;
  resolvedArtifactStates?: ReadonlyMap<string, "approved" | "commented">;
  onOpenWorkspaceReview: () => void;
  onOpenScreenTab: () => void;
  onOpenLocalPreview?: (url: string) => void;
  onOpenSubsessionTab?: (
    sessionId: string,
    title: string,
    sessionKind: "subagent" | "side_question",
    subtitle?: string
  ) => void;
  onOpenSideQuestionInMain?: (sessionId: string, title: string) => void;
  reviewKey: string;
  turnOptions: TurnSummaryOption[];
  onSelectTurnFilter: (messageId: string) => void;
  onClearTurnFilter: () => void;
  gitDiffFiles: TurnFileChange[];
  gitBranch?: string;
  loadingGitDiff: boolean;
  onRefreshGitDiff: () => void;
  onFetchFileLines: (
    filePath: string
  ) => Promise<{ lines: string[]; truncated: boolean } | null>;
  screenShot: { dataBase64: string; capturedAt: string; mimeType: string } | null;
  loadingScreenShot: boolean;
  onCaptureScreen: () => void;
  client: AgyLinkClient | null;
  activeDeviceId: string | null;
  deviceOnline: boolean;
  activeSessionId: string | null;
  projectDir: string;
  liveOverview?: ConversationOverview | null;
  overviewLivePulse?: number;
  parentRunning?: boolean;
  onOverviewLoaded?: (overview: ConversationOverview) => void;
  onToast: (msg: string) => void;
}

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 768 : false
  );
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = () => setIsDesktop(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return isDesktop;
}

/* ---------- iOS presentation helpers (visual only) ---------- */

/** Expands a compact control's tap target to ≥44×44 without changing its look. */
const HIT_44 = "relative after:absolute after:content-[''] after:-inset-2";
/** Teal system tint for the desktop-screen icon square. */
const SCREEN_ICON_BG = "#30b0c7";
/** Small leading glyph for child rows inside a disclosure group (aligns text column). */
const ITEM_ICON = "w-[18px] h-[18px] text-[var(--label-3)]";

function tabDisplayTitle(tab: InspectorTab): string {
  if (tab.kind === "overview") return "概览";
  if (tab.kind === "review") return tab.turnFilter ? "本轮变更" : "变更";
  return tab.title;
}

function SkeletonRow() {
  return (
    <div className="ios-list-row flex items-center gap-3 pl-4 min-h-[44px]" aria-hidden>
      <span className="w-[29px] h-[29px] rounded-[7px] agy-skeleton shrink-0" />
      <span className="ios-list-row-body flex-1 min-w-0 pr-4 py-[13px] space-y-1.5">
        <span className="block h-3 rounded-full agy-skeleton w-1/2" />
        <span className="block h-2.5 rounded-full agy-skeleton w-1/3" />
      </span>
    </div>
  );
}

function EmptyRow({ children }: { children: ReactNode }) {
  return (
    <div className="ios-list-row flex items-center gap-3 pl-4 min-h-[44px]">
      <span className="w-[29px] shrink-0" />
      <span className="ios-list-row-body flex-1 min-w-0 pr-4 py-3 ios-footnote text-[var(--label-2)]">
        {children}
      </span>
    </div>
  );
}

function DisclosureRow({
  icon,
  iconBg,
  title,
  count,
  open,
  onToggle
}: {
  icon: ReactNode;
  iconBg: string;
  title: string;
  count: number;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <ListRow
      icon={icon}
      iconBg={iconBg}
      title={title}
      titleClassName="font-semibold"
      detail={String(count)}
      onClick={onToggle}
      accessory={
        <ChevronRight
          aria-hidden
          className={cx(
            "w-[18px] h-[18px] text-[var(--label-3)] shrink-0 -mr-1 transition-transform duration-200",
            open && "rotate-90"
          )}
          strokeWidth={2.4}
        />
      }
    />
  );
}

function parseRange(range?: string): { start: number; end: number } | null {
  if (!range) return null;
  const m = range.match(/^L?(\d+)(?:-L?(\d+))?$/i);
  if (!m) return null;
  const start = Number.parseInt(m[1], 10);
  const end = m[2] ? Number.parseInt(m[2], 10) : start;
  if (!Number.isFinite(start) || start <= 0) return null;
  return { start, end: Math.max(start, end) };
}

function FileTabBody({
  tab,
  visible,
  activeSessionId,
  deviceOnline,
  parentRunning,
  isSideQuestionSession,
  resolvedArtifactStates,
  isLiveTaskRunning,
  onRefreshFileTab,
  onSubmitArtifactFeedback,
  onOpenFileTab,
  onOpenLocalPreview,
  onToast
}: {
  tab: Extract<InspectorTab, { kind: "file" }>;
  visible: boolean;
  activeSessionId: string | null;
  deviceOnline: boolean;
  parentRunning?: boolean;
  isSideQuestionSession?: boolean;
  resolvedArtifactStates?: ReadonlyMap<string, "approved" | "commented">;
  isLiveTaskRunning?: boolean;
  onRefreshFileTab?: (
    tabId: string,
    filePath: string,
    lineRange?: string,
    options?: { tail?: boolean }
  ) => Promise<void> | void;
  onSubmitArtifactFeedback?: (
    artifactPath: string,
    action: { approved: boolean; comment?: string }
  ) => Promise<void>;
  onOpenFileTab: (filePath: string, lineRange?: string) => void;
  onOpenLocalPreview?: (url: string) => void;
  onToast: (msg: string) => void;
}) {
  const effectiveLineRange = tab.file?.lineRange || tab.lineRange;
  const parsedRange = useMemo(() => parseRange(effectiveLineRange), [effectiveLineRange]);
  const [viewMode, setViewMode] = useState<"rendered" | "source">("rendered");
  const [previewFailed, setPreviewFailed] = useState(false);
  const isTaskLog = useMemo(() => {
    const p = (tab.file?.path || tab.path || "").replace(/\\/g, "/");
    return /\/\.system_generated\/tasks\/[^/]+$/i.test(p);
  }, [tab.file?.path, tab.path]);
  const isBrainArtifact = useMemo(() => {
    if (!activeSessionId || isSideQuestionSession) return false;
    const p = (tab.file?.path || tab.path || "").replace(/\\/g, "/");
    return (
      p.includes(`/brain/${activeSessionId}/`) &&
      !p.includes("/.system_generated/") &&
      /\.(md|markdown|html)$/i.test(p)
    );
  }, [activeSessionId, isSideQuestionSession, tab.file?.path, tab.path]);
  const [artifactCommentOpen, setArtifactCommentOpen] = useState(false);
  const [artifactCommentText, setArtifactCommentText] = useState("");
  const [docAnnotations, setDocAnnotations] = useState<ReviewAnnotation[]>([]);
  const [docSummary, setDocSummary] = useState("");
  const [selectedExcerpt, setSelectedExcerpt] = useState("");
  const [excerptComposerOpen, setExcerptComposerOpen] = useState(false);
  const [excerptComment, setExcerptComment] = useState("");
  const [submittingArtifact, setSubmittingArtifact] = useState(false);
  const [autoTail, setAutoTail] = useState(true);
  const [followBottom, setFollowBottom] = useState(true);
  const targetLineRef = useRef<HTMLDivElement>(null);
  const bodyScrollRef = useRef<HTMLDivElement>(null);
  const markdownWrapRef = useRef<HTMLDivElement>(null);
  const prevLenRef = useRef(0);
  const tailInFlightRef = useRef(false);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    const f = tab.file;
    if (!f || !f.isBase64 || (f.kind !== "pdf" && f.kind !== "video")) {
      setBlobUrl(null);
      return;
    }
    try {
      const bin = atob(f.content);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: f.mimeType });
      const url = URL.createObjectURL(blob);
      setBlobUrl(url);
      return () => URL.revokeObjectURL(url);
    } catch {
      setBlobUrl(null);
    }
  }, [tab.file?.isBase64, tab.file?.kind, tab.file?.content, tab.file?.mimeType]);

  useEffect(() => {
    setArtifactCommentOpen(false);
    setArtifactCommentText("");
    setDocAnnotations([]);
    setDocSummary("");
    setSelectedExcerpt("");
    setExcerptComposerOpen(false);
    setExcerptComment("");
  }, [tab.id, tab.file?.path]);

  useEffect(() => {
    if (typeof document === "undefined" || !visible) return;
    let timer: number | null = null;
    const checkSelection = () => {
      const container = markdownWrapRef.current;
      if (!container) {
        setSelectedExcerpt("");
        return;
      }
      const sel = document.getSelection?.();
      if (!sel || sel.isCollapsed) {
        setSelectedExcerpt("");
        return;
      }
      if (
        !container.contains(sel.anchorNode) ||
        !container.contains(sel.focusNode)
      ) {
        setSelectedExcerpt("");
        return;
      }
      const text = sel.toString().replace(/\s+/g, " ").trim().slice(0, 400);
      setSelectedExcerpt(text.length >= 2 ? text : "");
    };
    const onSelectionChange = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(checkSelection, 100);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [visible, tab.file?.path, viewMode]);

  useEffect(() => {
    setPreviewFailed(false);
    if (tab.file?.kind === "markdown" || tab.file?.kind === "html") {
      setViewMode(effectiveLineRange ? "source" : "rendered");
    } else {
      setViewMode("source");
    }
  }, [tab.file?.path, tab.file?.kind, effectiveLineRange]);

  useEffect(() => {
    if (!isTaskLog || !visible || !autoTail || !onRefreshFileTab || !tab.file) return;
    if (isLiveTaskRunning === false) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (cancelled || tailInFlightRef.current || !tab.file) return;
      tailInFlightRef.current = true;
      Promise.resolve(
        onRefreshFileTab(tab.id, tab.file.path, tab.lineRange, { tail: true })
      ).finally(() => {
        tailInFlightRef.current = false;
      });
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    isTaskLog,
    visible,
    autoTail,
    isLiveTaskRunning,
    onRefreshFileTab,
    tab.id,
    tab.file?.path,
    tab.lineRange
  ]);

  useEffect(() => {
    if (tab.loading || !tab.file || tab.file.isBase64) return;
    if (viewMode === "source" && parsedRange && targetLineRef.current) {
      const id = requestAnimationFrame(() => {
        targetLineRef.current?.scrollIntoView({ block: "center" });
      });
      return () => cancelAnimationFrame(id);
    }
    if (isTaskLog && followBottom && bodyScrollRef.current) {
      const nextLen = tab.file.content.length;
      if (nextLen !== prevLenRef.current) {
        prevLenRef.current = nextLen;
        requestAnimationFrame(() => {
          const el = bodyScrollRef.current;
          if (el) el.scrollTop = el.scrollHeight;
        });
      }
    }
  }, [tab.loading, tab.file, viewMode, parsedRange, isTaskLog, followBottom]);

  if (tab.loading) {
    return (
      <div className="flex-1 px-5 pt-5 space-y-3" aria-busy="true">
        <div className="h-4 rounded-full agy-skeleton w-1/2" />
        <div className="h-3 rounded-full agy-skeleton w-2/3" />
        <div className="pt-3 space-y-2.5">
          {[92, 78, 86, 64, 74, 58, 81].map((w, i) => (
            <div key={i} className="h-2.5 rounded-full agy-skeleton" style={{ width: `${w}%` }} />
          ))}
        </div>
        <p className="ios-footnote text-[var(--label-2)] text-center pt-3">正在通过 E2EE 读取文件…</p>
      </div>
    );
  }

  if (tab.error) {
    return (
      <div className="flex-1 px-6 py-12 flex flex-col items-center text-center gap-2">
        <span className="w-12 h-12 mb-1 rounded-full bg-[rgba(255,59,48,0.12)] text-[var(--ios-red)] flex items-center justify-center">
          <AlertCircle className="w-6 h-6" strokeWidth={1.9} />
        </span>
        <div className="ios-headline text-[var(--label)]">无法打开文件</div>
        <p className="ios-subhead text-[var(--label-2)] max-w-[340px] break-words">{tab.error}</p>
        <div className="ios-caption font-mono text-[var(--label-3)] break-all max-w-[340px]">
          {tab.path}
        </div>
      </div>
    );
  }

  const file = tab.file;
  if (!file) return null;

  const canToggleRendered = file.kind === "markdown" || file.kind === "html";
  const lines = !file.isBase64 ? file.content.split(/\r?\n/) : [];
  const lang = file.language || inferLanguageFromPath(file.path);
  const isCodeView =
    file.kind !== "image" &&
    file.kind !== "pdf" &&
    file.kind !== "video" &&
    !(file.kind === "markdown" && viewMode === "rendered") &&
    !(file.kind === "html" && viewMode === "rendered");

  function buildDownloadBlob(): Blob {
    if (file!.isBase64) {
      const bin = atob(file!.content);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type: file!.mimeType || "application/octet-stream" });
    }
    return new Blob([file!.content], { type: file!.mimeType || "text/plain;charset=utf-8" });
  }

  function handleSaveFile() {
    if (!file) return;
    try {
      const blob = buildDownloadBlob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = file.name || "file";
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      onToast(`已开始保存「${file.name}」`);
    } catch {
      onToast("保存文件失败");
    }
  }

  async function handleShareFile() {
    if (!file) return;
    try {
      const blob = buildDownloadBlob();
      const shareFile =
        typeof File === "function"
          ? new File([blob], file.name || "file", { type: blob.type })
          : null;
      if (
        shareFile &&
        typeof navigator.canShare === "function" &&
        navigator.canShare({ files: [shareFile] }) &&
        typeof navigator.share === "function"
      ) {
        await navigator.share({ files: [shareFile], title: file.name });
        return;
      }
      if (typeof navigator.share === "function") {
        await navigator.share({
          title: file.name,
          text: file.isBase64 ? file.path : file.content.slice(0, 4000)
        });
        return;
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(file.path);
        onToast("当前浏览器不支持系统分享，已复制文件路径");
      }
    } catch {
      // user cancelled share
    }
  }

  async function handleCopy() {
    if (!file || file.isBase64) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(file.content);
      onToast("已复制文件内容");
    } catch {
      onToast("复制失败，请检查剪贴板权限");
    }
  }

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* File header: filename headline + path footnote + view toggle / copy */}
      <div className="pl-4 pr-1 py-1.5 min-h-[52px] ios-hairline-b flex items-center gap-2 shrink-0 bg-[var(--bg-grouped-2)]">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            <span className="ios-headline text-[var(--label)] truncate">
              {file.name || tab.title}
            </span>
            {effectiveLineRange && (
              <span className="h-5 px-2 inline-flex items-center rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] text-[11px] font-mono font-semibold shrink-0">
                {effectiveLineRange}
              </span>
            )}
            {isTaskLog && isLiveTaskRunning !== false && (
              <button
                type="button"
                onClick={() => setAutoTail((v) => !v)}
                className={cx(
                  "h-5 px-2 inline-flex items-center gap-1 rounded-full text-[11px] font-semibold shrink-0",
                  autoTail
                    ? "bg-[rgba(52,199,89,0.16)] text-[var(--ios-green)]"
                    : "bg-[var(--fill-3)] text-[var(--label-2)]"
                )}
              >
                {autoTail ? (
                  <>
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--ios-green)] animate-pulse" />
                    实时追踪
                    <Pause className="w-2.5 h-2.5" strokeWidth={2.5} />
                  </>
                ) : (
                  <>已暂停追踪</>
                )}
              </button>
            )}
          </div>
          <div className="ios-footnote font-mono text-[var(--label-2)] truncate">{file.path}</div>
        </div>

        {isTaskLog && onRefreshFileTab && (
          <button
            type="button"
            onClick={() => {
              setFollowBottom(true);
              void onRefreshFileTab(tab.id, file.path, tab.lineRange, { tail: true });
            }}
            aria-label="刷新日志"
            className="ios-press w-11 h-11 rounded-full flex items-center justify-center text-[var(--ios-blue)] shrink-0"
          >
            <RefreshCw className="w-[18px] h-[18px]" strokeWidth={2} />
          </button>
        )}

        {canToggleRendered && (
          <SegmentedControl
            size="sm"
            className="w-[124px] shrink-0"
            options={[
              { value: "rendered", label: "渲染" },
              { value: "source", label: "源码" }
            ]}
            value={viewMode}
            onChange={setViewMode}
          />
        )}
        <button
          type="button"
          onClick={handleSaveFile}
          aria-label="保存到手机"
          title="保存到手机"
          className="ios-press w-10 h-10 rounded-full flex items-center justify-center text-[var(--ios-blue)] shrink-0"
        >
          <Download className="w-[18px] h-[18px]" strokeWidth={2} />
        </button>
        <button
          type="button"
          onClick={() => void handleShareFile()}
          aria-label="分享文件"
          title="分享"
          className="ios-press w-10 h-10 rounded-full flex items-center justify-center text-[var(--ios-blue)] shrink-0"
        >
          <Share2 className="w-[18px] h-[18px]" strokeWidth={2} />
        </button>
        {!file.isBase64 && (
          <button
            type="button"
            onClick={() => void handleCopy()}
            aria-label="复制文件内容"
            className="ios-press w-10 h-10 rounded-full flex items-center justify-center text-[var(--ios-blue)] shrink-0"
          >
            <Copy className="w-[18px] h-[18px]" strokeWidth={2} />
          </button>
        )}
      </div>

      {/* Brain Artifact Review & Proceed Bar */}
      {isBrainArtifact && onSubmitArtifactFeedback && (() => {
        const normPath = normalizeArtifactFilePath(file.path);
        const resolvedState = resolvedArtifactStates?.get(normPath) ?? null;
        const feedbackBlocked = submittingArtifact || Boolean(parentRunning) || !deviceOnline;
        const buildDocBundle = () => {
          if (docAnnotations.length === 0) return "";
          const formatted = formatReviewAnnotationBundle({
            sessionId: activeSessionId ?? "",
            annotations: docAnnotations,
            summary: docSummary
          });
          return formatted;
        };
        const stageWholeDocNote = () => {
          const text = artifactCommentText.trim();
          if (!text) return;
          setDocAnnotations((prev) =>
            [
              ...prev,
              {
                id: `doc-note-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                filePath: file.name,
                text,
                createdAt: new Date().toISOString()
              }
            ].slice(-50)
          );
          setArtifactCommentText("");
          setArtifactCommentOpen(false);
        };
        const stageExcerptNote = () => {
          const text = excerptComment.trim();
          if (!text || !selectedExcerpt) return;
          setDocAnnotations((prev) =>
            [
              ...prev,
              {
                id: `doc-sel-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                filePath: file.name,
                text: `「${selectedExcerpt}」— ${text}`,
                createdAt: new Date().toISOString()
              }
            ].slice(-50)
          );
          setExcerptComment("");
          setExcerptComposerOpen(false);
          setSelectedExcerpt("");
          document.getSelection?.()?.removeAllRanges();
        };
        return (
          <div className="px-4 py-2 ios-hairline-b bg-[var(--fill-4)]/60 shrink-0 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 min-w-0 ios-footnote text-[var(--label-2)] truncate">
                {docAnnotations.length > 0 ? (
                  <span className="truncate font-semibold text-[var(--ios-blue)]">
                    已暂存 {docAnnotations.length} 条批注
                  </span>
                ) : resolvedState ? (
                  <>
                    <CircleCheck className="w-3.5 h-3.5 shrink-0 text-[var(--ios-green)]" strokeWidth={2.2} />
                    <span className="truncate">
                      {resolvedState === "approved" ? "已批准执行该文档" : "已提交批注反馈"}
                    </span>
                  </>
                ) : (
                  <span className="truncate">
                    {parentRunning
                      ? "等待当前轮次完成后可提交审阅"
                      : file.kind === "markdown" && viewMode === "rendered"
                        ? "划选正文可逐段批注，或直接整篇反馈"
                        : "方案 / 产物文档审阅"}
                  </span>
                )}
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <IOSButton
                  variant="gray"
                  size="sm"
                  disabled={feedbackBlocked}
                  onClick={() => setArtifactCommentOpen((v) => !v)}
                >
                  <MessageSquarePlus className="w-3.5 h-3.5" strokeWidth={2} />
                  批注反馈
                </IOSButton>
                {resolvedState !== "approved" && (
                  <IOSButton
                    variant="filled"
                    size="sm"
                    disabled={feedbackBlocked}
                    onClick={async () => {
                      const bundled = buildDocBundle();
                      setSubmittingArtifact(true);
                      try {
                        await onSubmitArtifactFeedback(file.path, {
                          approved: true,
                          ...(bundled ? { comment: bundled } : {})
                        });
                        setArtifactCommentOpen(false);
                        setArtifactCommentText("");
                        setDocAnnotations([]);
                        setDocSummary("");
                        setExcerptComposerOpen(false);
                        setExcerptComment("");
                      } catch {
                        // Error toast surfaced by caller; preserve staged annotations
                      } finally {
                        setSubmittingArtifact(false);
                      }
                    }}
                  >
                    {submittingArtifact ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Check className="w-3.5 h-3.5" strokeWidth={2.4} />
                    )}
                    {docAnnotations.length > 0 ? `批准并附 ${docAnnotations.length} 条批注` : "批准执行"}
                  </IOSButton>
                )}
              </div>
            </div>

            {selectedExcerpt && !excerptComposerOpen && file.kind === "markdown" && viewMode === "rendered" && (
              <div className="flex items-center gap-2 rounded-[10px] bg-[var(--accent-soft)] px-2.5 py-1.5">
                <span className="flex-1 min-w-0 truncate ios-caption text-[var(--label-2)]">
                  已选中：「{selectedExcerpt}」
                </span>
                <button
                  type="button"
                  disabled={feedbackBlocked}
                  onClick={() => setExcerptComposerOpen(true)}
                  className="ios-press shrink-0 px-2.5 min-h-[28px] rounded-full bg-[var(--ios-blue)] text-white ios-caption font-semibold disabled:opacity-40"
                >
                  + 批注所选段落
                </button>
              </div>
            )}

            {excerptComposerOpen && (
              <div className="rounded-[10px] bg-[var(--bg-grouped-2)] p-2.5 ring-[0.5px] ring-inset ring-[var(--separator)] space-y-2">
                <div className="ios-caption text-[var(--label-2)] line-clamp-2">
                  引用段落：「{selectedExcerpt}」
                </div>
                <div className="flex items-end gap-2">
                  <textarea
                    rows={2}
                    value={excerptComment}
                    onChange={(e) => setExcerptComment(e.target.value)}
                    placeholder="写下这段的修改意见…"
                    className="flex-1 min-w-0 rounded-[10px] bg-[var(--fill-4)] px-3 py-1.5 text-[14px] leading-[19px] text-[var(--label)] placeholder:text-[var(--label-3)] resize-none focus:outline-none"
                  />
                  <div className="flex flex-col gap-1 shrink-0">
                    <IOSButton
                      variant="filled"
                      size="sm"
                      disabled={!excerptComment.trim() || !selectedExcerpt}
                      onClick={stageExcerptNote}
                    >
                      暂存批注
                    </IOSButton>
                    <button
                      type="button"
                      onClick={() => {
                        setExcerptComposerOpen(false);
                        setExcerptComment("");
                      }}
                      className="ios-caption text-[var(--label-2)] py-0.5"
                    >
                      取消
                    </button>
                  </div>
                </div>
              </div>
            )}

            {docAnnotations.length > 0 && (
              <div className="rounded-[10px] bg-[var(--bg-grouped-2)] px-2.5 py-2 ring-[0.5px] ring-inset ring-[var(--separator)] space-y-1.5">
                <div className="max-h-24 overflow-y-auto space-y-1">
                  {docAnnotations.map((item, idx) => (
                    <div key={item.id} className="flex items-start gap-2 ios-caption text-[var(--label)]">
                      <span className="shrink-0 font-semibold text-[var(--ios-blue)] tabular-nums">
                        {idx + 1}.
                      </span>
                      <span className="flex-1 min-w-0 break-words">{item.text}</span>
                      <button
                        type="button"
                        onClick={() =>
                          setDocAnnotations((prev) => prev.filter((x) => x.id !== item.id))
                        }
                        className="shrink-0 text-[var(--label-2)] px-1"
                      >
                        移除
                      </button>
                    </div>
                  ))}
                </div>
                <div className="flex items-center gap-2 pt-1 border-t-[0.5px] border-[var(--separator)]">
                  <input
                    value={docSummary}
                    onChange={(e) => setDocSummary(e.target.value)}
                    placeholder="可选：补充一句总体要求"
                    className="flex-1 min-w-0 h-8 rounded-[8px] bg-[var(--fill-4)] px-2.5 text-[12px] text-[var(--label)] placeholder:text-[var(--label-3)] outline-none"
                  />
                  <IOSButton
                    variant="filled"
                    size="sm"
                    disabled={feedbackBlocked}
                    onClick={async () => {
                      const bundled = buildDocBundle();
                      if (!bundled) return;
                      setSubmittingArtifact(true);
                      try {
                        await onSubmitArtifactFeedback(file.path, {
                          approved: false,
                          comment: bundled
                        });
                        setDocAnnotations([]);
                        setDocSummary("");
                        setArtifactCommentOpen(false);
                      } catch {
                        // Keep staged annotations on error
                      } finally {
                        setSubmittingArtifact(false);
                      }
                    }}
                  >
                    发送全部批注
                  </IOSButton>
                </div>
              </div>
            )}

            {artifactCommentOpen && (
              <div className="flex items-end gap-2">
                <textarea
                  rows={2}
                  value={artifactCommentText}
                  onChange={(e) => setArtifactCommentText(e.target.value)}
                  placeholder="输入对此文档的修改意见…"
                  className="flex-1 min-w-0 rounded-[10px] bg-[var(--bg-grouped-2)] px-3 py-1.5 text-[14px] leading-[19px] text-[var(--label)] placeholder:text-[var(--label-3)] resize-none focus:outline-none ring-[0.5px] ring-inset ring-[var(--separator)]"
                />
                <div className="flex flex-col gap-1 shrink-0">
                  <IOSButton
                    variant="gray"
                    size="sm"
                    disabled={!artifactCommentText.trim()}
                    onClick={stageWholeDocNote}
                  >
                    暂存
                  </IOSButton>
                  <IOSButton
                    variant="filled"
                    size="sm"
                    disabled={feedbackBlocked || !artifactCommentText.trim()}
                    onClick={async () => {
                      if (!artifactCommentText.trim()) return;
                      setSubmittingArtifact(true);
                      try {
                        await onSubmitArtifactFeedback(file.path, {
                          approved: false,
                          comment: artifactCommentText.trim()
                        });
                        setArtifactCommentText("");
                        setArtifactCommentOpen(false);
                      } catch {
                        // Error toast surfaced by caller; keep draft intact
                      } finally {
                        setSubmittingArtifact(false);
                      }
                    }}
                  >
                    发送
                  </IOSButton>
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* File Content */}
      <div
        ref={bodyScrollRef}
        onScroll={(e) => {
          if (!isTaskLog) return;
          const el = e.currentTarget;
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
          if (nearBottom !== followBottom) {
            setFollowBottom(nearBottom);
          }
        }}
        className={cx(
          "flex-1 min-h-0 overflow-y-auto drawer-scroll-body",
          isCodeView ? "bg-[var(--code-bg)]" : "bg-[var(--bg-grouped-2)]"
        )}
      >
        {file.kind === "image" ? (
          <div className="flex items-center justify-center p-4">
            <img
              src={`data:${file.mimeType};base64,${file.content}`}
              alt={file.name}
              className="max-w-full rounded-[12px] shadow-[0_1px_4px_rgba(0,0,0,0.12)]"
            />
          </div>
        ) : file.kind === "pdf" ? (
          <div className="p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2 rounded-[10px] bg-[var(--fill-4)] px-3 py-2">
              <span className="ios-caption text-[var(--label-2)] truncate">
                PDF 文档预览 · {(file.size / 1024).toFixed(0)} KB
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                {blobUrl && (
                  <a
                    href={blobUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="ios-press px-2.5 min-h-[28px] inline-flex items-center rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] ios-caption font-semibold"
                  >
                    全屏打开
                  </a>
                )}
                <button
                  type="button"
                  onClick={handleSaveFile}
                  className="ios-press px-2.5 min-h-[28px] inline-flex items-center rounded-full bg-[var(--bg-grouped-2)] text-[var(--label)] ios-caption font-medium ring-[0.5px] ring-inset ring-[var(--separator)]"
                >
                  保存
                </button>
              </div>
            </div>
            {blobUrl ? (
              <iframe
                src={blobUrl}
                title={file.name}
                className="w-full h-[68vh] rounded-[12px] bg-white shadow-[0_0_0_0.5px_var(--separator)]"
              />
            ) : (
              <div className="py-12 text-center ios-footnote text-[var(--label-2)]">
                正在准备 PDF 预览，也可点击上方「保存」用系统阅读器打开。
              </div>
            )}
          </div>
        ) : file.kind === "video" ? (
          <div className="p-3 space-y-2.5">
            {blobUrl ? (
              <video
                controls
                playsInline
                preload="metadata"
                src={blobUrl}
                className="w-full max-h-[68vh] rounded-[12px] bg-black shadow-[0_1px_6px_rgba(0,0,0,0.2)]"
              />
            ) : (
              <div className="py-12 text-center ios-footnote text-[var(--label-2)]">
                正在准备视频播放器…
              </div>
            )}
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="ios-caption text-[var(--label-2)]">
                {file.name} · {(file.size / (1024 * 1024)).toFixed(2)} MB
              </span>
              <button
                type="button"
                onClick={handleSaveFile}
                className="ios-press text-[var(--ios-blue)] ios-caption font-semibold"
              >
                保存到手机
              </button>
            </div>
          </div>
        ) : file.kind === "markdown" && viewMode === "rendered" ? (
          <div ref={markdownWrapRef} className="px-4 py-3">
            <MarkdownView
              content={file.content}
              baseFilePath={file.path}
              onOpenFile={onOpenFileTab}
              onOpenLocalPreview={onOpenLocalPreview}
            />
          </div>
        ) : file.kind === "html" && viewMode === "rendered" ? (
          <div className="p-3 space-y-2">
            <iframe
              sandbox="allow-scripts"
              srcDoc={file.content}
              title={file.name}
              onLoad={() => setPreviewFailed(false)}
              onError={() => setPreviewFailed(true)}
              className="w-full h-[65vh] rounded-[12px] bg-white shadow-[0_0_0_0.5px_var(--separator)]"
            />
            {previewFailed && (
              <div role="status" className="rounded-[10px] bg-[rgba(255,149,0,0.12)] px-3 py-2 ios-footnote text-[var(--ios-orange)]">
                预览没有完成加载。请切换到“源码”查看，或确认电脑端本地服务仍在运行。
              </div>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto py-2">
            <div className="min-w-max">
              {lines.map((lineText, idx) => {
                const lineNo = idx + 1;
                const highlighted =
                  parsedRange !== null &&
                  lineNo >= parsedRange.start &&
                  lineNo <= parsedRange.end;
                const isFirst = parsedRange !== null && lineNo === parsedRange.start;
                return (
                  <div
                    key={lineNo}
                    ref={isFirst ? targetLineRef : undefined}
                    style={
                      highlighted
                        ? {
                            background: "var(--accent-soft)",
                            boxShadow: "inset 3px 0 0 var(--ios-blue)"
                          }
                        : undefined
                    }
                    className="flex items-start pl-1 pr-3 font-mono text-[13px] leading-[20px]"
                  >
                    <span className="w-11 pr-3 text-right select-none tabular-nums text-[var(--label-3)] shrink-0">
                      {lineNo}
                    </span>
                    <span
                      className="whitespace-pre text-[var(--label)] flex-1"
                      dangerouslySetInnerHTML={{
                        __html: highlightCodeLine(lineText, lang)
                      }}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {file.truncated && (
          <div className="py-4 px-4 text-center ios-footnote text-[var(--label-2)]">
            {isTaskLog
              ? "日志较大，当前展示最新 512 KB 尾部输出"
              : "文件较大，当前仅预览前 512 KB"}
          </div>
        )}
      </div>
    </div>
  );
}

function PickerTabBody({
  client,
  activeDeviceId,
  deviceOnline,
  activeSessionId,
  projectDir,
  onOpenFileTab,
  onOpenWorkspaceReview,
  onOpenScreenTab,
  onOpenLocalPreview
}: {
  client: AgyLinkClient | null;
  activeDeviceId: string | null;
  deviceOnline: boolean;
  activeSessionId: string | null;
  projectDir: string;
  onOpenFileTab: (filePath: string, lineRange?: string) => void;
  onOpenWorkspaceReview: () => void;
  onOpenScreenTab: () => void;
  onOpenLocalPreview?: (url: string) => void;
}) {
  const [dir, setDir] = useState(projectDir);
  const [previewUrlDraft, setPreviewUrlDraft] = useState("http://localhost:3000");
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([]);
  const [loading, setLoading] = useState(false);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    setDir(projectDir);
    setEntries([]);
  }, [projectDir, activeDeviceId]);

  useEffect(() => {
    const seq = ++reqSeqRef.current;
    if (!client || !activeDeviceId || !deviceOnline) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const jobs: Array<Promise<unknown>> = [];
    if (dir) {
      jobs.push(
        client
          .call<{ entries: WorkspaceEntry[] }>(activeDeviceId, "workspace.tree", { path: dir })
          .then((r) => {
            if (reqSeqRef.current === seq) setEntries(r.entries);
          })
          .catch(() => {
            if (reqSeqRef.current === seq) setEntries([]);
          })
      );
    }
    if (activeSessionId) {
      jobs.push(
        client
          .call<{ artifacts: ArtifactItem[] }>(activeDeviceId, "brain.artifacts.list", {
            sessionId: activeSessionId
          })
          .then((r) => {
            if (reqSeqRef.current === seq) setArtifacts(r.artifacts);
          })
          .catch(() => {
            if (reqSeqRef.current === seq) setArtifacts([]);
          })
      );
    } else {
      setArtifacts([]);
    }
    void Promise.all(jobs).finally(() => {
      if (reqSeqRef.current === seq) setLoading(false);
    });
  }, [client, activeDeviceId, deviceOnline, dir, activeSessionId]);

  const isRootPath = (p: string) => p === "/" || /^[A-Za-z]:\\?$/.test(p);

  function goUp() {
    if (!dir || isRootPath(dir)) return;
    const sep = dir.includes("\\") ? "\\" : "/";
    const trimmed = dir.length > 3 ? dir.replace(/[\\/]+$/, "") : dir;
    const idx = trimmed.lastIndexOf(sep);
    if (idx < 0) return;
    if (sep === "\\" && idx === 2 && /^[A-Za-z]:$/.test(trimmed.slice(0, 2))) {
      setDir(`${trimmed.slice(0, 2)}\\`);
      return;
    }
    if (idx === 0 && sep === "/") {
      setDir("/");
      return;
    }
    if (idx > 0) {
      setDir(trimmed.slice(0, idx));
    }
  }

  const canGoUp = !(dir === projectDir || !dir || isRootPath(dir));

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-[var(--bg-grouped)] pt-4 space-y-6 drawer-scroll-body">
      <ListSection>
        <ListRow
          icon={<GitBranch className="w-[18px] h-[18px]" strokeWidth={2.1} />}
          iconBg="bg-[var(--ios-blue)]"
          title="Git 变更审阅"
          chevron
          onClick={onOpenWorkspaceReview}
        />
        <ListRow
          icon={<Monitor className="w-[18px] h-[18px]" strokeWidth={2.1} />}
          iconBg={SCREEN_ICON_BG}
          title="电脑桌面屏幕"
          chevron
          onClick={onOpenScreenTab}
        />
        {onOpenLocalPreview && (
          <form
            className="ios-list-row flex items-center gap-2 pl-4 pr-3 py-2 border-t-[0.5px] border-[var(--separator)]"
            onSubmit={(e) => {
              e.preventDefault();
              const clean = previewUrlDraft.trim();
              if (clean) onOpenLocalPreview(clean);
            }}
          >
            <span className="w-[29px] h-[29px] rounded-[7px] bg-[var(--ios-green)] text-white flex items-center justify-center shrink-0">
              <Globe className="w-[17px] h-[17px]" strokeWidth={2.1} />
            </span>
            <input
              value={previewUrlDraft}
              onChange={(e) => setPreviewUrlDraft(e.target.value)}
              placeholder="http://localhost:3000"
              inputMode="url"
              className="flex-1 min-w-0 h-9 rounded-[9px] bg-[var(--fill-4)] px-2.5 text-[13px] font-mono text-[var(--label)] outline-none"
            />
            <IOSButton size="sm" variant="tinted" type="submit" disabled={!previewUrlDraft.trim()}>
              预览
            </IOSButton>
          </form>
        )}
      </ListSection>

      {artifacts.length > 0 && (
        <ListSection header="当前会话产物">
          {artifacts.map((a) => (
            <ListRow
              key={a.relativePath}
              icon={<Sparkles className="w-[18px] h-[18px]" strokeWidth={2.1} />}
              iconBg="bg-[var(--ios-indigo)]"
              title={a.relativePath}
              accessory={
                <span className="ios-footnote text-[var(--label-2)] shrink-0">{a.kind}</span>
              }
              chevron
              onClick={() =>
                onOpenFileTab(
                  a.path || `~/.gemini/antigravity/brain/${activeSessionId}/${a.relativePath}`
                )
              }
            />
          ))}
        </ListSection>
      )}

      <ListSection
        header={<span className="normal-case font-mono tracking-normal">{dir || "工作区"}</span>}
        headerRight={
          <button
            type="button"
            onClick={goUp}
            disabled={!canGoUp}
            className={cx(
              "ios-press h-7 -mb-1 flex items-center gap-0.5 text-[15px] text-[var(--ios-blue)] shrink-0 disabled:opacity-35",
              HIT_44
            )}
          >
            <ChevronLeft className="w-[18px] h-[18px]" strokeWidth={2.4} />
            上一级
          </button>
        }
      >
        {loading && entries.length === 0 ? (
          [0, 1, 2, 3].map((i) => <SkeletonRow key={i} />)
        ) : entries.length === 0 ? (
          <EmptyRow>目录为空，或电脑当前不可访问</EmptyRow>
        ) : (
          entries.map((ent) => (
            <ListRow
              key={ent.path}
              icon={
                ent.type === "dir" ? (
                  <Folder className="w-[18px] h-[18px]" strokeWidth={2.1} />
                ) : (
                  <FileCode2 className="w-[18px] h-[18px]" strokeWidth={2.1} />
                )
              }
              iconBg={ent.type === "dir" ? "bg-[var(--ios-blue)]" : "bg-[var(--ios-gray)]"}
              title={ent.name}
              accessory={
                ent.size !== undefined ? (
                  <span className="ios-footnote text-[var(--label-2)] tabular-nums shrink-0">
                    {ent.size < 1024 ? `${ent.size} B` : `${(ent.size / 1024).toFixed(1)} KB`}
                  </span>
                ) : undefined
              }
              chevron={ent.type === "dir"}
              onClick={() =>
                ent.type === "dir" ? setDir(ent.path) : onOpenFileTab(ent.path)
              }
            />
          ))
        )}
      </ListSection>
    </div>
  );
}

function getCurrentTranslateY(el: HTMLElement, fallbackY: number): number {
  const tr = getComputedStyle(el).transform;
  if (!tr || tr === "none") return fallbackY;
  try {
    return new DOMMatrix(tr).m42;
  } catch {
    return fallbackY;
  }
}

function formatShortTime(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffMin = Math.floor((Date.now() - ts) / 60_000);
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return new Date(ts).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatSubagentStateLabel(sa: { state: string; running?: boolean }): string {
  if (sa.running || sa.state.toUpperCase().includes("RUNNING")) return "运行中";
  const upper = sa.state.toUpperCase();
  if (upper === "DONE" || upper === "IDLE" || upper === "SUBAGENT_STATE_ALIVE" || upper.includes("IDLE")) {
    return "已完成";
  }
  return sa.state.replace(/^SUBAGENT_STATE_/, "");
}

function OverviewTabBody({
  client,
  activeDeviceId,
  deviceOnline,
  activeSessionId,
  visible,
  liveOverview,
  overviewLivePulse,
  parentRunning,
  onOverviewLoaded,
  onOpenWorkspaceReview,
  onOpenPickerTab,
  onOpenScreenTab,
  onOpenFileTab,
  onOpenSubsessionTab,
  onToast
}: {
  client: AgyLinkClient | null;
  activeDeviceId: string | null;
  deviceOnline: boolean;
  activeSessionId: string | null;
  visible: boolean;
  liveOverview?: ConversationOverview | null;
  overviewLivePulse?: number;
  parentRunning?: boolean;
  onOverviewLoaded?: (overview: ConversationOverview) => void;
  onOpenWorkspaceReview: () => void;
  onOpenPickerTab: () => void;
  onOpenScreenTab: () => void;
  onOpenFileTab: (filePath: string, lineRange?: string) => void;
  onOpenSubsessionTab?: (
    sessionId: string,
    title: string,
    sessionKind: "subagent" | "side_question",
    subtitle?: string
  ) => void;
  onToast?: (msg: string) => void;
}) {
  const [overview, setOverview] = useState<ConversationOverview | null>(() =>
    liveOverview && liveOverview.sessionId === activeSessionId ? liveOverview : null
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAllTasks, setShowAllTasks] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(true);
  const [subagentsOpen, setSubagentsOpen] = useState(true);
  const [subagentFilter, setSubagentFilter] = useState<"all" | "active" | "done">("all");
  const [stoppingSubId, setStoppingSubId] = useState<string | null>(null);
  const [sideQuestionsOpen, setSideQuestionsOpen] = useState(true);
  const [goalsOpen, setGoalsOpen] = useState(true);
  const tasksAnchorRef = useRef<HTMLDivElement>(null);
  const reqSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const prevVisibleRef = useRef(visible);

  useEffect(() => {
    if (liveOverview && liveOverview.sessionId === activeSessionId) {
      setOverview(liveOverview);
    }
  }, [liveOverview, activeSessionId]);

  async function loadOverview(silent = false) {
    if (!client || !activeDeviceId || !deviceOnline || !activeSessionId) {
      if (!silent) setLoading(false);
      return;
    }
    if (silent && inFlightRef.current) return;
    const seq = ++reqSeqRef.current;
    inFlightRef.current = true;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const res = await client.call<{ overview: ConversationOverview }>(
        activeDeviceId,
        "brain.overview",
        { sessionId: activeSessionId }
      );
      if (reqSeqRef.current === seq) {
        setOverview(res.overview);
        setError(null);
        onOverviewLoaded?.(res.overview);
      }
    } catch (err) {
      if (reqSeqRef.current === seq && !silent) {
        setError(err instanceof Error ? err.message : "加载对话概览失败");
      }
    } finally {
      inFlightRef.current = false;
      if (reqSeqRef.current === seq && !silent) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    inFlightRef.current = false;
    setOverview(liveOverview && liveOverview.sessionId === activeSessionId ? liveOverview : null);
    setShowAllTasks(false);
    setError(null);
    void loadOverview(Boolean(liveOverview && liveOverview.sessionId === activeSessionId));
  }, [client, activeDeviceId, deviceOnline, activeSessionId]);

  useEffect(() => {
    const justOpened = visible && !prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (visible && (justOpened || (overviewLivePulse ?? 0) > 0)) {
      void loadOverview(true);
    }
  }, [visible, overviewLivePulse]);

  const hasActiveItems = Boolean(
    overview &&
      (overview.subagents.some((sa) => sa.running) ||
        overview.backgroundTasks.some((t) => t.running) ||
        overview.sideQuestions.some((sq) => sq.running))
  );

  useEffect(() => {
    if (!visible || !client || !activeDeviceId || !deviceOnline || !activeSessionId) return;
    const intervalMs = parentRunning || hasActiveItems ? 1200 : 4000;
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void loadOverview(true);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [visible, client, activeDeviceId, deviceOnline, activeSessionId, parentRunning, hasActiveItems]);

  const tasks = overview?.backgroundTasks ?? [];
  const visibleTasks = showAllTasks ? tasks : tasks.slice(0, 6);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-[var(--bg-grouped)] pt-2 space-y-6 drawer-scroll-body">
      {/* Header */}
      <div className="mx-4 pl-4 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <div className="ios-title3 font-bold text-[var(--label)]">概览</div>
            {(hasActiveItems || parentRunning) && (
              <span className="h-[20px] px-2 inline-flex items-center gap-1 rounded-full bg-[rgba(52,199,89,0.16)] text-[var(--ios-green)] text-[11px] font-semibold">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--ios-green)] animate-pulse" />
                实时监控中
              </span>
            )}
          </div>
          <div className="ios-footnote text-[var(--label-2)] truncate">会话上下文索引</div>
        </div>
        <button
          type="button"
          disabled={!deviceOnline || loading || !activeSessionId}
          onClick={() => void loadOverview(false)}
          aria-label="刷新概览"
          className="ios-press w-11 h-11 rounded-full flex items-center justify-center text-[var(--ios-blue)] disabled:opacity-35 shrink-0"
        >
          <RefreshCw className={cx("w-[19px] h-[19px]", loading && "animate-spin")} strokeWidth={2} />
        </button>
      </div>

      {/* Primary shortcuts */}
      <ListSection header="快捷入口">
        <ListRow
          icon={<FileDiff className="w-[18px] h-[18px]" strokeWidth={2.1} />}
          iconBg="bg-[var(--ios-blue)]"
          title="变更审阅"
          subtitle="Git 变更与逐行 Diff"
          chevron
          onClick={onOpenWorkspaceReview}
        />
        <ListRow
          icon={<FileCode2 className="w-[18px] h-[18px]" strokeWidth={2.1} />}
          iconBg="bg-[var(--ios-gray)]"
          title="文件"
          subtitle="工作区文件与产物"
          chevron
          onClick={onOpenPickerTab}
        />
        <ListRow
          icon={<Terminal className="w-[18px] h-[18px]" strokeWidth={2.1} />}
          iconBg="#3a3a3c"
          title="终端"
          subtitle="后台任务日志"
          detail={String(tasks.length)}
          chevron
          onClick={() => {
            setTasksOpen(true);
            tasksAnchorRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
          }}
        />
        <ListRow
          icon={<Monitor className="w-[18px] h-[18px]" strokeWidth={2.1} />}
          iconBg={SCREEN_ICON_BG}
          title="桌面屏幕"
          chevron
          onClick={onOpenScreenTab}
        />
      </ListSection>

      {error && (
        <div className="mx-4 px-4 py-3 rounded-[10px] bg-[rgba(255,59,48,0.1)] flex items-start gap-2 ios-footnote text-[var(--ios-red)]">
          <AlertCircle className="w-4 h-4 shrink-0 mt-[1px]" />
          <span className="break-words">{error}</span>
        </div>
      )}

      {loading && !overview && (
        <ListSection footer="正在读取子代理、分支问题与后台任务…">
          {[0, 1, 2].map((i) => (
            <SkeletonRow key={i} />
          ))}
        </ListSection>
      )}

      {/* Subagents / Swarm collaboration board */}
      <ListSection header="协作看板">
        <DisclosureRow
          icon={<Bot className="w-[18px] h-[18px]" strokeWidth={2.1} />}
          iconBg="bg-[var(--ios-indigo)]"
          title="子代理与协作"
          count={overview?.subagents.length ?? 0}
          open={subagentsOpen}
          onToggle={() => setSubagentsOpen((v) => !v)}
        />
        {subagentsOpen && (() => {
          const allSubs = overview?.subagents ?? [];
          const activeSubs = allSubs.filter((s) =>
            Boolean(s.running || s.state.toUpperCase().includes("RUNNING"))
          );
          const doneSubs = allSubs.filter(
            (s) => !Boolean(s.running || s.state.toUpperCase().includes("RUNNING"))
          );
          const shownSubs =
            subagentFilter === "active"
              ? activeSubs
              : subagentFilter === "done"
                ? doneSubs
                : allSubs;
          if (allSubs.length === 0) {
            return <EmptyRow>当前会话暂无子代理记录</EmptyRow>;
          }
          return (
            <>
              <div className="ios-list-row px-4 py-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 overflow-x-auto">
                  {(
                    [
                      { id: "all", label: `全部 ${allSubs.length}` },
                      { id: "active", label: `活跃 ${activeSubs.length}` },
                      { id: "done", label: `已结束 ${doneSubs.length}` }
                    ] as const
                  ).map((chip) => (
                    <button
                      key={chip.id}
                      type="button"
                      onClick={() => setSubagentFilter(chip.id)}
                      className={cx(
                        "ios-press h-6 px-2.5 rounded-full text-[11.5px] font-medium shrink-0",
                        subagentFilter === chip.id
                          ? "bg-[var(--ios-indigo)] text-white"
                          : "bg-[var(--fill-3)] text-[var(--label-2)]"
                      )}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              </div>
              {shownSubs.length === 0 ? (
                <EmptyRow>当前筛选下暂无子代理</EmptyRow>
              ) : (
                shownSubs.map((sa) => {
                  const running = Boolean(sa.running || sa.state.toUpperCase().includes("RUNNING"));
                  const statusLabel = formatSubagentStateLabel(sa);
                  return (
                    <ListRow
                      key={sa.conversationId}
                      icon={
                        running ? (
                          <Loader2
                            className="w-[18px] h-[18px] text-[var(--ios-green)] animate-spin"
                            strokeWidth={2.2}
                          />
                        ) : (
                          <Bot className={ITEM_ICON} strokeWidth={2} />
                        )
                      }
                      iconBg="bg-transparent"
                      title={
                        <span className="flex items-center gap-1.5 min-w-0">
                          <span className="truncate">{sa.role}</span>
                          {running && (
                            <span className="w-1.5 h-1.5 rounded-full bg-[var(--ios-green)] animate-pulse shrink-0" />
                          )}
                        </span>
                      }
                      subtitle={
                        <span className="flex flex-col gap-0.5 min-w-0">
                          <span className="font-mono truncate">
                            {sa.typeName} · {sa.conversationId.slice(0, 8)}
                          </span>
                          {sa.latestActivity && (
                            <span
                              className={cx(
                                "truncate",
                                running ? "text-[var(--ios-indigo)] font-medium" : "text-[var(--label-2)]"
                              )}
                            >
                              {sa.latestActivity}
                            </span>
                          )}
                        </span>
                      }
                      accessory={
                        <span className="flex items-center gap-1.5 shrink-0">
                          {running && client && activeDeviceId && deviceOnline && (
                            <button
                              type="button"
                              disabled={stoppingSubId === sa.conversationId}
                              onClick={(e) => {
                                e.stopPropagation();
                                setStoppingSubId(sa.conversationId);
                                void client
                                  .call(
                                    activeDeviceId,
                                    "session.cancel",
                                    { sessionId: sa.conversationId },
                                    8_000
                                  )
                                  .then(() => {
                                    onToast?.(`已发送停止指令：${sa.role}`);
                                    void loadOverview(true);
                                  })
                                  .catch((err) => {
                                    onToast?.(err instanceof Error ? err.message : "停止失败");
                                  })
                                  .finally(() => setStoppingSubId(null));
                              }}
                              className="ios-press h-[22px] px-2 rounded-full bg-[rgba(255,59,48,0.14)] text-[var(--ios-red)] text-[11px] font-semibold"
                            >
                              {stoppingSubId === sa.conversationId ? "停止中" : "停止"}
                            </button>
                          )}
                          <span
                            className={cx(
                              "h-[22px] px-2 inline-flex items-center rounded-full text-[11px] font-semibold",
                              running
                                ? "bg-[rgba(52,199,89,0.16)] text-[var(--ios-green)]"
                                : "bg-[var(--fill-3)] text-[var(--label-2)]"
                            )}
                          >
                            {statusLabel}
                          </span>
                        </span>
                      }
                      chevron
                      onClick={() =>
                        onOpenSubsessionTab?.(
                          sa.conversationId,
                          sa.role,
                          "subagent",
                          sa.typeName
                        )
                      }
                    />
                  );
                })
              )}
            </>
          );
        })()}
      </ListSection>

      {/* Side Questions */}
      <ListSection>
        <DisclosureRow
          icon={<MessageSquare className="w-[18px] h-[18px]" strokeWidth={2.1} />}
          iconBg="bg-[var(--ios-orange)]"
          title="分支问题"
          count={overview?.sideQuestions.length ?? 0}
          open={sideQuestionsOpen}
          onToggle={() => setSideQuestionsOpen((v) => !v)}
        />
        {sideQuestionsOpen &&
          ((overview?.sideQuestions ?? []).length === 0 ? (
            <EmptyRow>暂无分支问题对话</EmptyRow>
          ) : (
            overview!.sideQuestions.map((sq) => (
              <ListRow
                key={sq.conversationId}
                icon={
                  sq.running ? (
                    <Loader2
                      className="w-[18px] h-[18px] text-[var(--ios-green)] animate-spin"
                      strokeWidth={2.2}
                    />
                  ) : (
                    <GitBranch className={ITEM_ICON} strokeWidth={2} />
                  )
                }
                iconBg="bg-transparent"
                title={sq.title}
                accessory={
                  <span className="ios-footnote text-[var(--label-2)] tabular-nums shrink-0">
                    {formatShortTime(sq.updatedAt)}
                  </span>
                }
                chevron
                onClick={() =>
                  onOpenSubsessionTab?.(
                    sq.conversationId,
                    sq.title,
                    "side_question"
                  )
                }
              />
            ))
          ))}
      </ListSection>

      {/* Background Tasks */}
      <div ref={tasksAnchorRef} className="scroll-mt-2">
        <ListSection>
          <DisclosureRow
            icon={<Terminal className="w-[18px] h-[18px]" strokeWidth={2.1} />}
            iconBg="bg-[var(--ios-gray)]"
            title="后台任务"
            count={tasks.length}
            open={tasksOpen}
            onToggle={() => setTasksOpen((v) => !v)}
          />
          {tasksOpen &&
            (tasks.length === 0 ? (
              <EmptyRow>暂无后台命令日志</EmptyRow>
            ) : (
              [
                ...visibleTasks.map((t) => (
                  <ListRow
                    key={t.fileName}
                    icon={
                      t.running ? (
                        <Loader2
                          className="w-[18px] h-[18px] text-[var(--ios-green)] animate-spin"
                          strokeWidth={2.2}
                        />
                      ) : (
                        <Terminal className={ITEM_ICON} strokeWidth={2} />
                      )
                    }
                    iconBg="bg-transparent"
                    title={t.title || t.taskId}
                    titleClassName={t.title ? "text-[15px]!" : "font-mono text-[15px]!"}
                    subtitle={
                      t.preview ? (
                        <span className="font-mono">
                          {t.title ? `${t.taskId} · ` : ""}
                          {t.preview}
                        </span>
                      ) : t.title ? (
                        <span className="font-mono">{t.taskId}</span>
                      ) : undefined
                    }
                    accessory={
                      <span className="flex items-center gap-1.5 shrink-0">
                        {t.running && (
                          <span className="h-[20px] px-2 inline-flex items-center rounded-full bg-[rgba(52,199,89,0.16)] text-[var(--ios-green)] text-[11px] font-semibold">
                            运行中
                          </span>
                        )}
                        <span className="ios-footnote text-[var(--label-2)] tabular-nums">
                          {formatByteSize(t.size)} · {formatShortTime(t.updatedAt)}
                        </span>
                      </span>
                    }
                    chevron
                    onClick={() => onOpenFileTab(t.filePath)}
                  />
                )),
                tasks.length > 6 ? (
                  <ListRow
                    key="__toggle_all_tasks"
                    icon={<span />}
                    iconBg="bg-transparent"
                    title={showAllTasks ? "收起任务日志" : `展开全部 ${tasks.length} 个后台任务`}
                    titleClassName="text-[var(--ios-blue)]!"
                    onClick={() => setShowAllTasks((v) => !v)}
                  />
                ) : null
              ]
            ))}
        </ListSection>
      </div>

      {/* Goals */}
      <ListSection>
        <DisclosureRow
          icon={<Target className="w-[18px] h-[18px]" strokeWidth={2.1} />}
          iconBg="bg-[var(--ios-green)]"
          title="目标"
          count={overview?.goals.length ?? 0}
          open={goalsOpen}
          onToggle={() => setGoalsOpen((v) => !v)}
        />
        {goalsOpen &&
          ((overview?.goals ?? []).length === 0 ? (
            <EmptyRow>暂无 /goal 目标记录</EmptyRow>
          ) : (
            overview!.goals.map((g, i) => (
              <div key={`${g.stepIndex}-${i}`} className="ios-list-row flex items-start gap-3 pl-4">
                <span className="w-[29px] shrink-0 flex justify-center pt-[19px]">
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--label-3)]" />
                </span>
                <div className="ios-list-row-body flex-1 min-w-0 pr-4 py-[11px]">
                  <div className="ios-subhead text-[var(--label)] whitespace-pre-wrap break-words">
                    {g.text}
                  </div>
                  {g.createdAt && (
                    <div className="ios-footnote text-[var(--label-2)] mt-0.5 tabular-nums">
                      {formatShortTime(g.createdAt)} · 第 {g.stepIndex} 步
                    </div>
                  )}
                </div>
              </div>
            ))
          ))}
      </ListSection>
    </div>
  );
}

function SubsessionTabBody({
  tab,
  client,
  activeDeviceId,
  deviceOnline,
  overviewLivePulse,
  onOpenFileTab,
  onOpenSideQuestionInMain,
  onToast
}: {
  tab: Extract<InspectorTab, { kind: "subsession" }>;
  client: AgyLinkClient | null;
  activeDeviceId: string | null;
  deviceOnline: boolean;
  overviewLivePulse?: number;
  onOpenFileTab: (filePath: string, lineRange?: string) => void;
  onOpenSideQuestionInMain?: (sessionId: string, title: string) => void;
  onToast?: (msg: string) => void;
}) {
  const [items, setItems] = useState<TranscriptItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [subRunning, setSubRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tabEpochRef = useRef(0);
  const inFlightRef = useRef(false);
  const startedAtRef = useRef(Date.now());

  async function loadTranscript(silent = false): Promise<{
    items: TranscriptItem[];
    running: boolean;
  } | null> {
    if (!client || !activeDeviceId || !deviceOnline) {
      if (!silent) setLoading(false);
      return null;
    }
    if (silent && inFlightRef.current) return null;
    const epoch = tabEpochRef.current;
    inFlightRef.current = true;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const res = await client.call<{ items: TranscriptItem[]; running?: boolean }>(
        activeDeviceId,
        "brain.read",
        { sessionId: tab.sessionId, limit: 200 }
      );
      if (tabEpochRef.current === epoch) {
        setItems(res.items);
        setSubRunning(Boolean(res.running));
        return { items: res.items, running: Boolean(res.running) };
      }
      return null;
    } catch (err) {
      if (tabEpochRef.current === epoch && !silent) {
        setError(err instanceof Error ? err.message : "读取子会话失败");
      }
      return null;
    } finally {
      inFlightRef.current = false;
      if (tabEpochRef.current === epoch && !silent) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    const epoch = ++tabEpochRef.current;
    inFlightRef.current = false;
    startedAtRef.current = Date.now();
    setItems([]);
    setSubRunning(false);
    let cancelled = false;
    let pollTimer: number | null = null;

    const scheduleNext = (latestItems: TranscriptItem[], latestRunning: boolean) => {
      if (cancelled || tabEpochRef.current !== epoch) return;
      const stillWaiting = isSideOrSubWaiting(
        latestItems,
        latestRunning,
        Date.now() - startedAtRef.current
      );
      if (!latestRunning && !stillWaiting) return;
      pollTimer = window.setTimeout(async () => {
        if (cancelled || tabEpochRef.current !== epoch) return;
        const res = await loadTranscript(true);
        if (res) {
          scheduleNext(res.items, res.running);
        } else if (!cancelled && tabEpochRef.current === epoch) {
          scheduleNext(latestItems, latestRunning);
        }
      }, 750);
    };

    void loadTranscript(false).then((res) => {
      if (res) {
        scheduleNext(res.items, res.running);
      }
    });

    return () => {
      cancelled = true;
      tabEpochRef.current++;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
    };
  }, [client, activeDeviceId, deviceOnline, tab.sessionId]);

  useEffect(() => {
    if ((overviewLivePulse ?? 0) > 0) {
      void loadTranscript(true);
    }
  }, [overviewLivePulse]);

  const lastAssistantText = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].role === "assistant" && items[i].content.trim()) {
        return items[i].content.trim();
      }
    }
    return "";
  }, [items]);

  const waitingForInitialAnswer =
    isSideOrSubWaiting(items, subRunning, Date.now() - startedAtRef.current);

  const isSide = tab.sessionKind === "side_question";

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="pl-4 pr-1 py-1.5 min-h-[52px] ios-hairline-b bg-[var(--bg-grouped-2)] flex items-center gap-3 shrink-0">
        <span
          className={cx(
            "w-[29px] h-[29px] rounded-[7px] flex items-center justify-center text-white shrink-0",
            isSide ? "bg-[var(--ios-orange)]" : "bg-[var(--ios-indigo)]"
          )}
        >
          {isSide ? (
            <GitBranch className="w-[17px] h-[17px]" strokeWidth={2.1} />
          ) : (
            <Bot className="w-[17px] h-[17px]" strokeWidth={2.1} />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="ios-headline text-[var(--label)] truncate">{tab.title}</div>
          <div className="ios-footnote text-[var(--label-2)] truncate">
            {isSide ? "分支问题" : "子代理"}
            {subRunning ? " · 回答中" : tab.subtitle ? ` · ${tab.subtitle}` : ""}
            {" · "}
            <span className="font-mono">{tab.sessionId.slice(0, 8)}</span>
          </div>
        </div>
        <div className="flex items-center shrink-0">
          {lastAssistantText && (
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(lastAssistantText);
                  onToast?.("已复制分支回答");
                } catch {
                  onToast?.("复制失败，请长按正文手动复制");
                }
              }}
              aria-label="复制回答"
              title="复制回答"
              className="ios-press w-11 h-11 rounded-full flex items-center justify-center text-[var(--ios-blue)]"
            >
              <Copy className="w-[18px] h-[18px]" strokeWidth={2} />
            </button>
          )}
          <button
            type="button"
            disabled={!deviceOnline || loading}
            onClick={() => void loadTranscript(false)}
            aria-label="刷新记录"
            className="ios-press w-11 h-11 rounded-full flex items-center justify-center text-[var(--ios-blue)] disabled:opacity-35"
          >
            <RefreshCw className={cx("w-[19px] h-[19px]", loading && "animate-spin")} strokeWidth={2} />
          </button>
          {isSide && onOpenSideQuestionInMain && (
            <IOSButton
              size="sm"
              variant="filled"
              className={cx("mr-2", HIT_44)}
              onClick={() => onOpenSideQuestionInMain(tab.sessionId, tab.title)}
            >
              <span>切入主对话</span>
              <ArrowUpRight className="w-4 h-4" strokeWidth={2.4} />
            </IOSButton>
          )}
        </div>
      </div>

      {!isSide && subRunning && (
        <div className="px-4 py-1.5 ios-hairline-b bg-[rgba(88,86,214,0.10)] dark:bg-[rgba(94,92,230,0.20)] flex items-center gap-2 shrink-0">
          <Loader2
            className="w-3.5 h-3.5 text-[var(--ios-indigo)] animate-spin shrink-0"
            strokeWidth={2.4}
          />
          <span className="text-[12.5px] font-medium text-[var(--ios-indigo)] truncate">
            子代理正在后台实时执行 · 内容将自动刷新
          </span>
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto px-4 pt-4 space-y-4 bg-[var(--bg-grouped-2)] drawer-scroll-body">
        {loading && items.length === 0 && (
          <div className="space-y-5" aria-busy="true">
            <div className="flex justify-end">
              <div className="w-[62%] h-10 rounded-[18px] agy-skeleton" />
            </div>
            <div className="space-y-2">
              <div className="h-3 rounded-full agy-skeleton w-[94%]" />
              <div className="h-3 rounded-full agy-skeleton w-[86%]" />
              <div className="h-3 rounded-full agy-skeleton w-[58%]" />
            </div>
            <p className="ios-footnote text-[var(--label-2)] text-center">正在读取记录…</p>
          </div>
        )}
        {error && (
          <div className="px-4 py-3 rounded-[10px] bg-[rgba(255,59,48,0.1)] flex items-start gap-2 ios-footnote text-[var(--ios-red)]">
            <AlertCircle className="w-4 h-4 shrink-0 mt-[1px]" />
            <span className="break-words">{error}</span>
          </div>
        )}
        {!loading && !error && items.length === 0 && (
          <div className="py-10 flex items-center justify-center gap-2 ios-subhead text-[var(--label-2)]">
            <ThinkingDots className="text-[var(--ios-indigo)]" size={5} />
            <span>正在发起旁路分析，主对话不受影响…</span>
          </div>
        )}
        {items.map((m, idx) => {
          if (m.role === "user") {
            return (
              <div key={m.id} className="flex justify-end">
                <div className="max-w-[85%] rounded-[18px] px-3.5 py-2 bg-[var(--user-bubble)] text-[var(--user-bubble-text)] text-[15px] leading-[20px] whitespace-pre-wrap break-words space-y-2">
                  {m.images && m.images.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {m.images.map((img, imgIdx) => (
                        <img
                          key={imgIdx}
                          src={`data:${img.mimeType};base64,${img.dataBase64}`}
                          alt={img.name || "attachment"}
                          className="max-h-36 rounded-[10px] object-cover"
                        />
                      ))}
                    </div>
                  )}
                  {m.content && <div>{m.content}</div>}
                </div>
              </div>
            );
          }

          const inlineThoughts: string[] = [];
          const cleaned = (m.content || "")
            .replace(/<thought>([\s\S]*?)<\/thought>/gi, (_match, inner: string) => {
              const t = inner.trim();
              if (t) inlineThoughts.push(t);
              return "";
            })
            .trim();
          const mergedThinking = [m.thinking?.trim(), ...inlineThoughts]
            .filter(Boolean)
            .join("\n\n");
          const isLatestAssistant = subRunning && idx === items.length - 1;
          const turnTools = m.toolCalls ?? [];

          return (
            <div key={m.id} className="space-y-2 text-[15px]">
              {(mergedThinking || turnTools.length > 0 || (m.steps && m.steps.length > 0)) && (
                <TurnProcess
                  thinking={mergedThinking}
                  toolCalls={turnTools}
                  steps={m.steps}
                  isStreaming={isLatestAssistant}
                  onOpenFile={onOpenFileTab}
                />
              )}
              {turnTools.length > 0 && (
                <ArtifactChips toolCalls={turnTools} onOpenFile={onOpenFileTab} />
              )}
              {cleaned && <MarkdownView content={cleaned} onOpenFile={onOpenFileTab} />}
            </div>
          );
        })}
        {(subRunning || waitingForInitialAnswer) && items.length > 0 && (
          <div className="flex items-center gap-2 ios-footnote text-[var(--label-2)] pb-2">
            <ThinkingDots className="text-[var(--ios-indigo)]" size={5} />
            <span>正在并行生成分支解答…</span>
          </div>
        )}
      </div>
    </div>
  );
}

function isSideOrSubWaiting(
  items: TranscriptItem[],
  subRunning: boolean,
  ageMs: number
): boolean {
  if (subRunning) return true;
  const last = items[items.length - 1];
  const hasAnswer = Boolean(
    last && last.role === "assistant" && (last.content.trim().length > 0 || (last.toolCalls?.length ?? 0) > 0)
  );
  return !hasAnswer && ageMs < 12_000;
}

export function BottomInspectorDrawer({
  snap,
  onChangeSnap,
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onOpenOverviewTab: _onOpenOverviewTab,
  onOpenPickerTab,
  onOpenFileTab,
  onRefreshFileTab,
  onSubmitArtifactFeedback,
  onSubmitAnnotations,
  onAcceptAndCommit,
  isSideQuestionSession,
  resolvedArtifactStates,
  onOpenWorkspaceReview,
  onOpenScreenTab,
  onOpenLocalPreview,
  onOpenSubsessionTab,
  onOpenSideQuestionInMain,
  reviewKey,
  turnOptions,
  onSelectTurnFilter,
  onClearTurnFilter,
  gitDiffFiles,
  gitBranch,
  loadingGitDiff,
  onRefreshGitDiff,
  onFetchFileLines,
  screenShot,
  loadingScreenShot,
  onCaptureScreen,
  client,
  activeDeviceId,
  deviceOnline,
  activeSessionId,
  projectDir,
  liveOverview,
  overviewLivePulse,
  parentRunning,
  onOverviewLoaded,
  onToast
}: BottomInspectorDrawerProps) {
  const isDesktop = useIsDesktop();
  const [desktopWidth, setDesktopWidth] = useState(() => {
    try {
      const saved = Number(window.localStorage.getItem("agy_link_inspector_width_v1") || "0");
      return Number.isFinite(saved) && saved >= 360 && saved <= 920 ? saved : 460;
    } catch {
      return 460;
    }
  });
  const [sheetH, setSheetH] = useState(640);
  const [renderedClosed, setRenderedClosed] = useState(snap === "closed");
  const [zoomScreen, setZoomScreen] = useState(false);

  const sheetRef = useRef<HTMLDivElement>(null);
  const dragSurfaceRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const contentScrollRef = useRef<HTMLDivElement>(null);
  const tabButtonRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const hasTabs = tabs.length > 0;
  const effectiveSnap: DrawerSnap = hasTabs ? snap : "closed";

  useEffect(() => {
    if (isDesktop || effectiveSnap !== "full") return;
    return acquireTopOverlay("drawer-full");
  }, [isDesktop, effectiveSnap]);

  useEffect(() => {
    if (!zoomScreen || !screenShot) return;
    return acquireTopOverlay("lightbox");
  }, [zoomScreen, Boolean(screenShot)]);

  // Keep halfY strictly below fullY (0) even in compact landscape viewports
  const halfY = useMemo(
    () => Math.min(Math.max(120, Math.round(sheetH * 0.45)), Math.max(120, sheetH - 220)),
    [sheetH]
  );
  const closedY = sheetH + 48;

  const restY =
    effectiveSnap === "full" ? 0 : effectiveSnap === "half" ? halfY : closedY;

  // Slide-out visibility lifecycle so close animates smoothly without abrupt unmount
  useEffect(() => {
    if (effectiveSnap !== "closed") {
      setRenderedClosed(false);
      return;
    }
    const t = window.setTimeout(() => setRenderedClosed(true), 460);
    return () => window.clearTimeout(t);
  }, [effectiveSnap]);

  // Measure sheet height continuously on mobile
  useEffect(() => {
    if (isDesktop) return;
    const el = sheetRef.current;
    if (!el) return;
    const update = () => {
      if (el.offsetHeight > 0) setSheetH(el.offsetHeight);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isDesktop, hasTabs]);

  // Sync sheet transform & linked backdrop opacity cleanly when snap changes
  useEffect(() => {
    if (isDesktop) return;
    const sheet = sheetRef.current;
    if (!sheet) return;
    sheet.classList.add("vaul-sheet-transition");
    sheet.style.transform = `translate3d(0, ${restY}px, 0)`;
    if (backdropRef.current) {
      const opacity =
        effectiveSnap === "full" ? "1" : "0";
      backdropRef.current.style.opacity = opacity;
    }
  }, [isDesktop, restY, effectiveSnap]);

  // Escape closes / collapses drawer
  useEffect(() => {
    if (effectiveSnap === "closed") return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        onChangeSnap(effectiveSnap === "full" ? "half" : "closed");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [effectiveSnap, onChangeSnap]);

  // Auto-scroll newly activated tab into horizontal view
  useEffect(() => {
    if (!activeTabId) return;
    const el = tabButtonRefs.current[activeTabId];
    el?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "smooth" });
  }, [activeTabId, tabs.length]);

  // Mobile gesture state (shared by pointer handle drag & content-top touch handoff)
  const gestureRef = useRef<{
    active: boolean;
    pointerId: number | null;
    startPointerY: number;
    startOffsetY: number;
    startSnap: DrawerSnap;
    samples: Array<{ y: number; t: number }>;
  } | null>(null);

  const halfYRef = useRef(halfY);
  halfYRef.current = halfY;
  const closedYRef = useRef(closedY);
  closedYRef.current = closedY;
  const snapRef = useRef(effectiveSnap);
  snapRef.current = effectiveSnap;
  const onChangeSnapRef = useRef(onChangeSnap);
  onChangeSnapRef.current = onChangeSnap;

  function applyDragY(nextY: number) {
    const sheet = sheetRef.current;
    if (!sheet) return;
    // Gentle rubber-band damping if pulled past top boundary; keep >= -36px so bottom stays sealed under extra 48px skirt
    const bounded =
      nextY < 0 ? Math.max(-36, nextY * 0.18) : Math.min(closedYRef.current, nextY);
    sheet.style.transform = `translate3d(0, ${bounded}px, 0)`;

    if (backdropRef.current && halfYRef.current > 0) {
      const progress = Math.max(
        0,
        Math.min(1, (halfYRef.current - Math.max(0, bounded)) / halfYRef.current)
      );
      backdropRef.current.style.opacity = String(progress);
    }
  }

  function finishDrag(endClientY: number, cancelled: boolean) {
    const st = gestureRef.current;
    const sheet = sheetRef.current;
    gestureRef.current = null;
    if (!st || !sheet) return;

    sheet.classList.add("vaul-sheet-transition");

    if (cancelled) {
      const cancelTarget =
        st.startSnap === "full"
          ? 0
          : st.startSnap === "half"
            ? halfYRef.current
            : closedYRef.current;
      sheet.style.transform = `translate3d(0, ${cancelTarget}px, 0)`;
      if (backdropRef.current) {
        backdropRef.current.style.opacity = st.startSnap === "full" ? "1" : "0";
      }
      return;
    }

    const totalDy = endClientY - st.startPointerY;
    const currentY = Math.max(0, st.startOffsetY + totalDy);

    // Compute instantaneous velocity over last ~90ms
    const now = performance.now();
    const recent = st.samples.filter((s) => now - s.t <= 100);
    let vy = 0;
    if (recent.length >= 2) {
      const first = recent[0];
      const last = recent[recent.length - 1];
      vy = (last.y - first.y) / Math.max(1, last.t - first.t);
    }

    // Quick tap on drag handle -> toggle half <-> full
    const totalMs = Math.max(1, now - (st.samples[0]?.t ?? now));
    if (Math.abs(totalDy) < 6 && totalMs < 260) {
      onChangeSnapRef.current(st.startSnap === "full" ? "half" : "full");
      return;
    }

    let targetSnap: DrawerSnap;
    if (vy > 0.45) {
      targetSnap = st.startSnap === "full" && currentY < halfYRef.current + 60 ? "half" : "closed";
    } else if (vy < -0.45) {
      targetSnap = "full";
    } else {
      const hY = halfYRef.current;
      const cY = closedYRef.current;
      if (currentY <= hY * 0.45) {
        targetSnap = "full";
      } else if (currentY <= hY + (cY - hY) * 0.32) {
        targetSnap = "half";
      } else {
        targetSnap = "closed";
      }
    }

    const targetY =
      targetSnap === "full" ? 0 : targetSnap === "half" ? halfYRef.current : closedYRef.current;
    sheet.style.transform = `translate3d(0, ${targetY}px, 0)`;
    if (backdropRef.current) {
      backdropRef.current.style.opacity = targetSnap === "full" ? "1" : "0";
    }
    onChangeSnapRef.current(targetSnap);
  }

  // Handle + empty tab-strip pointer handlers (capture & listeners on the exact same dragSurfaceRef element)
  function onSurfacePointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if ((e.target as HTMLElement).closest("[data-no-drag]")) return;
    const sheet = sheetRef.current;
    const surface = dragSurfaceRef.current;
    if (!sheet || !surface) return;

    const restOffset =
      snapRef.current === "full"
        ? 0
        : snapRef.current === "half"
          ? halfYRef.current
          : closedYRef.current;
    const liveY = getCurrentTranslateY(sheet, restOffset);
    sheet.classList.remove("vaul-sheet-transition");
    sheet.style.transform = `translate3d(0, ${liveY}px, 0)`;

    surface.setPointerCapture(e.pointerId);
    gestureRef.current = {
      active: true,
      pointerId: e.pointerId,
      startPointerY: e.clientY,
      startOffsetY: liveY,
      startSnap: snapRef.current,
      samples: [{ y: e.clientY, t: performance.now() }]
    };
  }

  function onSurfacePointerMove(e: PointerEvent<HTMLDivElement>) {
    const st = gestureRef.current;
    if (!st || !st.active || st.pointerId !== e.pointerId) return;
    const now = performance.now();
    st.samples.push({ y: e.clientY, t: now });
    if (st.samples.length > 8) st.samples.shift();
    applyDragY(st.startOffsetY + (e.clientY - st.startPointerY));
  }

  function onSurfacePointerUp(e: PointerEvent<HTMLDivElement>) {
    const st = gestureRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    finishDrag(e.clientY, false);
  }

  function onSurfacePointerCancel(e: PointerEvent<HTMLDivElement>) {
    const st = gestureRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    finishDrag(e.clientY, true);
  }

  // Scroll-to-drag handoff when user pulls downward from the very top of drawer content
  useEffect(() => {
    if (isDesktop) return;
    const el = contentScrollRef.current;
    const sheet = sheetRef.current;
    if (!el || !sheet) return;

    let startY = 0;
    let startX = 0;
    let atTop = false;
    let handedOff = false;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      startY = t.clientY;
      startX = t.clientX;
      // Find the innermost vertical scroll container at the touch target
      let node = e.target as HTMLElement | null;
      let innerScrollTop = el.scrollTop;
      while (node && node !== el) {
        const oy = getComputedStyle(node).overflowY;
        if ((oy === "auto" || oy === "scroll") && node.scrollHeight > node.clientHeight + 2) {
          innerScrollTop = node.scrollTop;
          break;
        }
        node = node.parentElement;
      }
      atTop = innerScrollTop <= 1;
      handedOff = false;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!atTop || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dy = t.clientY - startY;
      const dx = t.clientX - startX;

      if (!handedOff) {
        // Horizontal swipe or upward scroll -> let native scrolling work
        if (Math.abs(dx) > Math.abs(dy) || dy < -6) {
          atTop = false;
          return;
        }
        if (dy > 10 && Math.abs(dy) > Math.abs(dx)) {
          handedOff = true;
          const restOffset = snapRef.current === "full" ? 0 : halfYRef.current;
          const liveY = getCurrentTranslateY(sheet, restOffset);
          sheet.classList.remove("vaul-sheet-transition");
          gestureRef.current = {
            active: true,
            pointerId: null,
            startPointerY: t.clientY,
            startOffsetY: liveY,
            startSnap: snapRef.current,
            samples: [{ y: t.clientY, t: performance.now() }]
          };
        }
      }

      if (handedOff && gestureRef.current) {
        if (e.cancelable) e.preventDefault();
        gestureRef.current.samples.push({ y: t.clientY, t: performance.now() });
        if (gestureRef.current.samples.length > 8) gestureRef.current.samples.shift();
        applyDragY(
          gestureRef.current.startOffsetY + (t.clientY - gestureRef.current.startPointerY)
        );
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (!handedOff || !gestureRef.current) return;
      const lastY = e.changedTouches[0]?.clientY ?? startY;
      finishDrag(lastY, false);
      handedOff = false;
    };

    const onTouchCancel = (e: TouchEvent) => {
      if (!handedOff || !gestureRef.current) return;
      const lastY = e.changedTouches[0]?.clientY ?? startY;
      finishDrag(lastY, true);
      handedOff = false;
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [isDesktop, hasTabs]);

  if (!hasTabs) return null;

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const reviewTab = tabs.find(
    (t): t is Extract<InspectorTab, { kind: "review" }> => t.kind === "review"
  );

  const overviewRunningSubCount =
    liveOverview && liveOverview.sessionId === activeSessionId
      ? liveOverview.subagents.filter((sa) =>
          Boolean(sa.running || sa.state.toUpperCase().includes("RUNNING"))
        ).length
      : 0;

  const tabStrip = (
    <div className="h-11 pl-2 flex items-center gap-0.5 shrink-0 ios-hairline-b">
      <div className="flex-1 min-w-0 h-full flex items-center gap-1 overflow-x-auto no-scrollbar">
        {tabs.map((tab) => {
          const active = tab.id === activeTab.id;
          const badge = tab.kind === "file" ? getFileBadge(tab.title) : null;
          const label = tabDisplayTitle(tab);
          return (
            <div
              key={tab.id}
              ref={(el) => {
                tabButtonRefs.current[tab.id] = el;
              }}
              data-no-drag="1"
              className={cx(
                "inline-flex items-center h-8 pl-3 pr-0.5 rounded-full shrink-0 max-w-[190px] transition-colors duration-200",
                active
                  ? "bg-[var(--fill-2)] text-[var(--label)]"
                  : "text-[var(--label-2)] active:bg-[var(--fill-3)]"
              )}
            >
              <button
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onSelectTab(tab.id)}
                className="inline-flex items-center gap-1.5 min-w-0 flex-1 h-8 text-left text-[14px] font-medium"
              >
                {tab.kind === "overview" ? (
                  <LayoutList className="w-4 h-4 text-[var(--ios-blue)] shrink-0" strokeWidth={2.1} />
                ) : tab.kind === "subsession" ? (
                  tab.sessionKind === "side_question" ? (
                    <GitBranch className="w-4 h-4 text-[var(--ios-orange)] shrink-0" strokeWidth={2.1} />
                  ) : (
                    <Bot className="w-4 h-4 text-[var(--ios-indigo)] shrink-0" strokeWidth={2.1} />
                  )
                ) : tab.kind === "review" ? (
                  <FileDiff className="w-4 h-4 text-[var(--ios-blue)] shrink-0" strokeWidth={2.1} />
                ) : tab.kind === "screen" ? (
                  <Monitor className="w-4 h-4 text-[var(--ios-blue)] shrink-0" strokeWidth={2.1} />
                ) : tab.kind === "preview" ? (
                  <Globe className="w-4 h-4 text-[var(--ios-green)] shrink-0" strokeWidth={2.1} />
                ) : tab.kind === "picker" ? (
                  <Folder className="w-4 h-4 text-[var(--ios-blue)] shrink-0" strokeWidth={2.1} />
                ) : (
                  badge && (
                    <span
                      className={cx("font-mono font-bold text-[10px] shrink-0", badge.colorClass)}
                    >
                      {badge.label}
                    </span>
                  )
                )}
                <span className="truncate">{label}</span>
                {tab.kind === "overview" && overviewRunningSubCount > 0 && (
                  <span className="ml-0.5 inline-flex items-center gap-1 px-1.5 py-[1px] rounded-full bg-[rgba(88,86,214,0.16)] text-[var(--ios-indigo)] text-[10.5px] font-semibold shrink-0 tabular-nums">
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--ios-indigo)] animate-pulse" />
                    {overviewRunningSubCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.id);
                }}
                aria-label={`关闭 ${label}`}
                className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--label-3)] active:bg-[var(--fill-3)] active:text-[var(--label)] shrink-0"
              >
                <X className="w-3.5 h-3.5" strokeWidth={2.6} />
              </button>
            </div>
          );
        })}
      </div>

      <button
        type="button"
        data-no-drag="1"
        onClick={onOpenPickerTab}
        title="打开其他文件、Git Diff 或桌面屏幕"
        aria-label="新增标签页"
        className="ios-press w-11 h-11 flex items-center justify-center shrink-0"
      >
        <span className="ios-glass-strong w-8 h-8 rounded-full flex items-center justify-center text-[var(--ios-blue)] shadow-[inset_0_0_0_0.5px_var(--separator),0_1px_3px_rgba(0,0,0,0.08)]">
          <Plus className="w-[18px] h-[18px]" strokeWidth={2.4} />
        </span>
      </button>

      <button
        type="button"
        data-no-drag="1"
        onClick={() => onChangeSnap(effectiveSnap === "full" ? "half" : "full")}
        title={effectiveSnap === "full" ? "还原半屏" : "展开全屏"}
        aria-label={effectiveSnap === "full" ? "还原半屏" : "展开全屏"}
        className="ios-press w-11 h-11 rounded-full flex items-center justify-center text-[var(--ios-blue)] shrink-0"
      >
        {effectiveSnap === "full" ? (
          <Minimize2 className="w-[18px] h-[18px]" strokeWidth={2.1} />
        ) : (
          <Maximize2 className="w-[18px] h-[18px]" strokeWidth={2.1} />
        )}
      </button>
    </div>
  );

  const tabBody = (
    <div
      ref={contentScrollRef}
      style={
        !isDesktop
          ? ({
              "--drawer-scroll-pb": `${effectiveSnap === "half" ? halfY + 24 : 24}px`
            } as CSSProperties)
          : undefined
      }
      className="flex-1 flex flex-col min-h-0 overflow-hidden"
    >
      {activeTab.kind === "overview" && (
        <OverviewTabBody
          client={client}
          activeDeviceId={activeDeviceId}
          deviceOnline={deviceOnline}
          activeSessionId={activeSessionId}
          visible={effectiveSnap !== "closed"}
          liveOverview={liveOverview}
          overviewLivePulse={overviewLivePulse}
          parentRunning={parentRunning}
          onOverviewLoaded={onOverviewLoaded}
          onOpenWorkspaceReview={onOpenWorkspaceReview}
          onOpenPickerTab={onOpenPickerTab}
          onOpenScreenTab={onOpenScreenTab}
          onOpenFileTab={onOpenFileTab}
          onOpenSubsessionTab={onOpenSubsessionTab}
          onToast={onToast}
        />
      )}

      {activeTab.kind === "subsession" && (
        <SubsessionTabBody
          tab={activeTab}
          client={client}
          activeDeviceId={activeDeviceId}
          deviceOnline={deviceOnline}
          overviewLivePulse={overviewLivePulse}
          onOpenFileTab={onOpenFileTab}
          onOpenSideQuestionInMain={onOpenSideQuestionInMain}
          onToast={onToast}
        />
      )}

      {/* Keep ReviewTabView mounted when Review tab exists so scroll & expanded gaps persist across tab switches */}
      {reviewTab && (
        <div
          className={
            activeTab.kind === "review" ? "flex-1 flex flex-col min-h-0" : "hidden"
          }
        >
          <ReviewTabView
            reviewKey={reviewKey}
            turnFilter={reviewTab.turnFilter}
            turnOptions={turnOptions}
            onSelectTurnFilter={onSelectTurnFilter}
            onClearTurnFilter={onClearTurnFilter}
            gitDiffFiles={gitDiffFiles}
            gitBranch={gitBranch}
            loadingGitDiff={loadingGitDiff}
            onRefreshGitDiff={onRefreshGitDiff}
            onOpenFileTab={onOpenFileTab}
            onFetchFileLines={onFetchFileLines}
            onSubmitAnnotations={onSubmitAnnotations}
            onAcceptAndCommit={onAcceptAndCommit}
          />
        </div>
      )}

      {activeTab.kind === "file" && (
        <FileTabBody
          tab={activeTab}
          visible={effectiveSnap !== "closed"}
          activeSessionId={activeSessionId}
          deviceOnline={deviceOnline}
          parentRunning={parentRunning}
          isSideQuestionSession={isSideQuestionSession}
          resolvedArtifactStates={resolvedArtifactStates}
          isLiveTaskRunning={(() => {
            const p = (activeTab.file?.path || activeTab.path || "").replace(/\\/g, "/");
            if (!liveOverview) return undefined;
            const found = liveOverview.backgroundTasks.find(
              (bt) => bt.filePath.replace(/\\/g, "/") === p || p.endsWith(`/${bt.fileName}`)
            );
            return found ? Boolean(found.running) : undefined;
          })()}
          onRefreshFileTab={onRefreshFileTab}
          onSubmitArtifactFeedback={onSubmitArtifactFeedback}
          onOpenFileTab={onOpenFileTab}
          onOpenLocalPreview={onOpenLocalPreview}
          onToast={onToast}
        />
      )}

      {activeTab.kind === "preview" && (
        <LocalPreviewTabBody
          initialUrl={activeTab.url}
          client={client}
          activeDeviceId={activeDeviceId}
          deviceOnline={deviceOnline}
        />
      )}

      {activeTab.kind === "screen" && (
        <>
          <ScreenTabBody
            client={client}
            activeDeviceId={activeDeviceId}
            deviceOnline={deviceOnline}
            visible={effectiveSnap !== "closed"}
            screenShot={screenShot}
            loadingScreenShot={loadingScreenShot}
            onCaptureScreen={onCaptureScreen}
            onZoomScreen={() => setZoomScreen(true)}
            onToast={onToast}
          />
          {zoomScreen && screenShot && (
            <div
              onClick={() => setZoomScreen(false)}
              className="fixed inset-0 z-[70] bg-black flex items-center justify-center p-4 ios-anim-fade"
            >
              <img
                src={`data:${screenShot.mimeType};base64,${screenShot.dataBase64}`}
                alt="Desktop Screenshot Zoomed"
                className="max-w-full max-h-full object-contain"
              />
            </div>
          )}
        </>
      )}

      {activeTab.kind === "picker" && (
        <PickerTabBody
          client={client}
          activeDeviceId={activeDeviceId}
          deviceOnline={deviceOnline}
          activeSessionId={activeSessionId}
          projectDir={projectDir}
          onOpenFileTab={onOpenFileTab}
          onOpenWorkspaceReview={onOpenWorkspaceReview}
          onOpenScreenTab={onOpenScreenTab}
          onOpenLocalPreview={onOpenLocalPreview}
        />
      )}
    </div>
  );

  // Tablet / Desktop (>= 768px): right-side split panel inside the main column (does not overlap persistent left sidebar)
  if (isDesktop) {
    if (effectiveSnap === "closed") return null;
    const panelWidth =
      effectiveSnap === "full" ? "76%" : `min(${desktopWidth}px, 54vw)`;
    return (
      <aside
        role="dialog"
        aria-label="代码审阅与文件预览"
        style={{ width: panelWidth }}
        className="h-full border-l-[0.5px] border-[var(--separator)] bg-[var(--bg-grouped-2)] flex flex-col relative shrink-0 z-20"
      >
        {/* Left resize handle */}
        <div
          onPointerDown={(e) => {
            if (effectiveSnap === "full") return;
            const startX = e.clientX;
            const startW = desktopWidth;
            const onMove = (ev: globalThis.PointerEvent) => {
              const delta = startX - ev.clientX;
              const nextW = Math.max(360, Math.min(920, startW + delta));
              setDesktopWidth(nextW);
              try {
                window.localStorage.setItem("agy_link_inspector_width_v1", String(Math.round(nextW)));
              } catch {
                // ignore
              }
            };
            const onUp = () => {
              window.removeEventListener("pointermove", onMove);
              window.removeEventListener("pointerup", onUp);
            };
            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", onUp);
          }}
          title="左右拖动调整面板宽度"
          className="absolute left-0 top-0 bottom-0 w-1.5 z-30 cursor-col-resize hover:bg-[var(--accent-soft)] transition-colors"
        />

        <div className="h-11 pl-4 pr-1 flex items-center justify-between shrink-0">
          <span className="ios-headline text-[var(--label)] truncate">工作区与变更审阅</span>
          <button
            type="button"
            onClick={() => onChangeSnap("closed")}
            aria-label="关闭右侧面板"
            className="ios-press w-11 h-11 flex items-center justify-center shrink-0"
          >
            <span className="w-[30px] h-[30px] rounded-full bg-[var(--fill-3)] text-[var(--label-2)] flex items-center justify-center">
              <X className="w-4 h-4" strokeWidth={2.6} />
            </span>
          </button>
        </div>

        {tabStrip}
        {tabBody}
      </aside>
    );
  }

  // Mobile (< 1024px): Full-pullout Vaul bottom sheet using single-coordinate translate3d + 48px sealed bottom skirt
  const hiddenForA11y = effectiveSnap === "closed" && renderedClosed;

  return (
    <div
      aria-hidden={effectiveSnap === "closed"}
      className={`absolute inset-0 z-40 overflow-hidden ${
        effectiveSnap !== "full" ? "pointer-events-none" : ""
      } ${hiddenForA11y ? "invisible" : ""}`}
    >
      {/* Linked backdrop: clear at half snap, fades to dim at full pullout */}
      <div
        ref={backdropRef}
        onClick={() => onChangeSnap("half")}
        style={{
          opacity: effectiveSnap === "full" ? 1 : 0,
          transition: "opacity 0.35s cubic-bezier(0.32, 0.72, 0, 1)"
        }}
        className={`absolute inset-0 bg-black/30 ${
          effectiveSnap === "full" ? "pointer-events-auto" : "pointer-events-none"
        }`}
      />

      <div
        ref={sheetRef}
        data-no-edge-back="true"
        role="dialog"
        aria-modal={effectiveSnap === "full"}
        aria-label="代码审阅与文件预览"
        style={{
          height: "calc(100% - max(env(safe-area-inset-top, 0px), 6px) - 4px + 48px)",
          bottom: "-48px",
          paddingBottom: "48px",
          transform: `translate3d(0, ${restY}px, 0)`,
          boxShadow: "var(--sheet-shadow)"
        }}
        className="vaul-sheet-transition pointer-events-auto absolute inset-x-0 rounded-t-[14px] bg-[var(--bg-grouped-2)] flex flex-col overflow-hidden"
      >
        {/* Grabber drag surface (pointer capture) */}
        <div
          ref={dragSurfaceRef}
          onPointerDown={onSurfacePointerDown}
          onPointerMove={onSurfacePointerMove}
          onPointerUp={onSurfacePointerUp}
          onPointerCancel={onSurfacePointerCancel}
          onLostPointerCapture={onSurfacePointerCancel}
          style={{ touchAction: "none" }}
          className="h-7 pt-[6px] flex items-start justify-center cursor-grab active:cursor-grabbing shrink-0 select-none"
          title="上下拖动可完整拉出全屏或收起，轻点切换"
        >
          <span className="w-9 h-[5px] rounded-full bg-[var(--label-3)]" />
        </div>

        <div style={{ touchAction: "pan-x" }} className="shrink-0 -mt-1">
          {tabStrip}
        </div>

        {tabBody}
      </div>
    </div>
  );
}
