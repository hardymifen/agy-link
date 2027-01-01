import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ModelUsageReport, SessionMeta, SessionSummary } from "@agy-link/protocol";
import {
  Archive,
  ArchiveRestore,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Ellipsis,
  Folder,
  FolderPlus,
  GitBranch,
  Laptop,
  Loader2,
  Mail,
  MailOpen,
  MessagesSquare,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  ShieldAlert,
  SquarePen,
  Star,
  StarOff,
  Trash2,
  X
} from "lucide-react";
import { getShortGroupLabel } from "../utils/usage-utils";
import type { PairedDevice } from "../store/crypto-store";
import type { AgyLinkClient, DevicePresence } from "../store/link-client";
import {
  GlassMenu,
  IOSButton,
  IOSSheet,
  ListRow,
  ListSection,
  SegmentedControl,
  SheetTextButton,
  SwipeableRow,
  cx,
  useLongPress,
  type GlassMenuItem,
  type SwipeAction
} from "./ios";
import { acquireTopOverlay } from "../utils/top-surface";
import { ActivityInbox } from "./ActivityInbox";
import { DirectoryBrowserPanel } from "./DirectoryBrowserPanel";
import { groupActivity, type ActivityIndex, type ActivityRow } from "../store/session-activity";

const emptyIds = new Set<string>();
const emptyActivity: ActivityIndex = new Map();
const DEFAULT_VISIBLE_SESSIONS = 3;
const ARCHIVE_COLOR = "color-mix(in srgb, var(--ios-blue) 32%, var(--ios-gray))";

function isSessionUnread(s: SessionSummary, activeSessionId: string | null): boolean {
  if (s.running) return false;
  if (s.meta.markedAsUnread === true) return true;
  return Boolean(s.unread) && s.sessionId !== activeSessionId;
}

interface SessionDrawerProps {
  open: boolean;
  mode?: "drawer" | "sidebar" | "page";
  client?: AgyLinkClient | null;
  activeDeviceId?: string | null;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  /** Session ID currently visible for reading (null when mobile list is shown). */
  readingSessionId?: string | null;
  workspaceRoots: string[];
  projectParentRoots?: string[];
  defaultCwd: string;
  loading: boolean;
  modelUsage?: ModelUsageReport | null;
  loadingUsage?: boolean;
  onOpenUsage?: () => void;
  onClose: () => void;
  onSelectSession: (session: SessionSummary) => void;
  onCreateSession: (
    cwd: string,
    projectId?: string,
    projectName?: string
  ) => Promise<void> | void;
  onCreateProject?: (parentDir: string, name: string) => Promise<void>;
  onUpdateMeta: (sessionId: string, patch: Partial<SessionMeta>) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  /** Opens the device / settings screen (avatar button in the nav bar). */
  onOpenDevices?: () => void;
  /** Compose button handler; falls back to creating in the selected project. */
  onQuickNewSession?: () => void;
  deviceName?: string | null;
  deviceOnline?: boolean;
  relayConnected?: boolean;
  onRetryLink?: () => void;
  /** All paired computers so the user can switch devices directly from the top-left header. */
  devices?: PairedDevice[];
  presence?: Record<string, DevicePresence>;
  revokedDeviceIds?: readonly string[];
  onSwitchDevice?: (deviceId: string) => void;
  onOpenPair?: () => void;
  allDevicesMode?: boolean;
  onSetAllDevicesMode?: (enabled: boolean) => void;
  aggregatedSessions?: Array<{
    deviceId: string;
    deviceName: string;
    online: boolean;
    needsApproval: boolean;
    session: SessionSummary;
  }>;
  onSelectAggregatedSession?: (deviceId: string, session: SessionSummary) => void;
  onOpenAutomations?: () => void;
  automationsUnreadCount?: number;
  /** Conversations with an approval request that is waiting for an answer. */
  pendingApprovalSessionIds?: ReadonlySet<string>;
  pausedSessionIds?: ReadonlySet<string>;
  activityIndex?: ActivityIndex;
  /** Opens a child /btw side-question conversation directly. */
  onSelectSideQuestion?: (
    sideQuestionId: string,
    title: string,
    parentSession: SessionSummary
  ) => void;
}

type FilterTab = "all" | "unread" | "starred" | "archived";

type MenuAnchor = { x: number; y: number; bottom?: number };

interface ProjectGroup {
  key: string;
  projectId?: string;
  name: string;
  cwd: string;
  sessions: SessionSummary[];
  latestAt: string;
  hasPinned: boolean;
  hasRunning: boolean;
  hasUnread: boolean;
}

const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

/** iOS Messages-style timestamp: today → 14:05, yesterday → 昨天, this week → 星期二, else 12/3. */
function formatListTime(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  const ts = d.getTime();
  if (Number.isNaN(ts)) return "";
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayMs = 86_400_000;
  if (ts >= startOfToday) {
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  if (ts >= startOfToday - dayMs) return "昨天";
  if (ts >= startOfToday - 6 * dayMs) return WEEKDAYS[d.getDay()];
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function pathTail(p: string | undefined | null, segments = 2): string {
  if (!p) return "";
  const parts = p.split(/[\\/]/).filter(Boolean);
  if (parts.length === 0) return p;
  return parts.slice(-segments).join("/");
}

function joinPreviewPath(parentDir: string, folderName: string): string {
  const sep = parentDir.includes("\\") ? "\\" : "/";
  const base =
    parentDir.length > 1 && (parentDir.endsWith("\\") || parentDir.endsWith("/"))
      ? parentDir.slice(0, -1)
      : parentDir === "/"
        ? ""
        : parentDir;
  return `${base}${sep}${folderName}`;
}

function formatTokens(n?: number): string | null {
  if (!n) return null;
  return n > 1000 ? `${(n / 1000).toFixed(1)}k tok` : `${n} tok`;
}

function menuAlignFor(x: number): "left" | "right" {
  return x > window.innerWidth / 2 ? "right" : "left";
}

/* ------------------------------------------------------------------ */
/* Session row (iOS Messages style)                                    */
/* ------------------------------------------------------------------ */

interface SessionRowProps {
  session: SessionSummary;
  unread: boolean;
  /** The agent in this conversation is blocked until the user approves or rejects something. */
  needsApproval: boolean;
  searchSnippet?: string;
  activity?: ActivityRow;
  online: boolean;
  highlighted: boolean;
  showTopHairline?: boolean;
  onOpen: () => void;
  onOpenSideQuestion?: (sideQuestionId: string, title: string) => void;
  onOpenMenu: (anchor: MenuAnchor, align: "left" | "right") => void;
  onToggleUnread: () => void;
  onTogglePin: () => void;
  onToggleArchive: () => void;
  onRequestDelete: () => void;
}

function SessionRow({
  session: s,
  unread,
  needsApproval,
  searchSnippet,
  activity,
  online,
  highlighted,
  showTopHairline = false,
  onOpen,
  onOpenSideQuestion,
  onOpenMenu,
  onToggleUnread,
  onTogglePin,
  onToggleArchive,
  onRequestDelete
}: SessionRowProps) {
  const [sideExpanded, setSideExpanded] = useState(false);
  const longPress = useLongPress((pos) => onOpenMenu({ x: pos.x, y: pos.y, bottom: pos.y + 4 }, menuAlignFor(pos.x)));
  const { consumeClick, ...pressHandlers } = longPress;

  const leading: SwipeAction[] = [];
  if (!s.running) {
    leading.push({
      key: "unread",
      label: unread ? "已读" : "未读",
      icon: unread ? <MailOpen className="w-[20px] h-[20px]" /> : <Mail className="w-[20px] h-[20px]" />,
      color: "var(--ios-blue)",
      onAction: onToggleUnread
    });
  }
  leading.push({
    key: "pin",
    label: s.meta.pinned ? "取消置顶" : "置顶",
    icon: s.meta.pinned ? <PinOff className="w-[20px] h-[20px]" /> : <Pin className="w-[20px] h-[20px]" />,
    color: "var(--ios-orange)",
    onAction: onTogglePin
  });

  const trailing: SwipeAction[] = [
    {
      key: "archive",
      label: s.meta.archived ? "恢复" : "归档",
      icon: s.meta.archived ? (
        <ArchiveRestore className="w-[20px] h-[20px]" />
      ) : (
        <Archive className="w-[20px] h-[20px]" />
      ),
      color: ARCHIVE_COLOR,
      onAction: onToggleArchive
    },
    {
      key: "delete",
      label: "删除",
      icon: <Trash2 className="w-[20px] h-[20px]" />,
      color: "var(--ios-red)",
      onAction: onRequestDelete
    }
  ];

  const subCount = s.activeSubagentCount ?? 0;
  const taskCount = s.activeTaskCount ?? 0;
  const sideList = s.sideQuestions ?? [];
  const runningSideCount = sideList.filter((sq) => sq.running).length;
  const hasBackgroundActivity = subCount > 0 || taskCount > 0 || runningSideCount > 0;

  let subtitleNode: ReactNode = null;
  if (needsApproval) {
    subtitleNode = (
      <span className="text-[var(--ios-orange)] font-semibold">
        等待你核准操作
      </span>
    );
  } else if (searchSnippet) {
    subtitleNode = (
      <span className="text-[var(--ios-blue)]">
        {searchSnippet}
      </span>
    );
  } else if (!online && (s.running || hasBackgroundActivity)) {
    subtitleNode = <span>离线 · 进度待确认</span>;
  } else if (online && activity && activity.action !== "看进度") {
    subtitleNode = (
      <span className={activity.action === "看结果" ? "text-[var(--ios-green)]" : "text-[var(--ios-orange)]"}>
        {activity.summary}
      </span>
    );
  } else if (subCount > 0) {
    subtitleNode = (
      <span className="text-[var(--ios-indigo)] font-medium">
        {s.running ? "运行中 · " : ""}
        {subCount} 个子助手协同中
      </span>
    );
  } else if (s.running) {
    subtitleNode = (
      <span className="text-[var(--ios-green)] font-medium">
        正在生成回复{taskCount > 0 ? ` · ${taskCount} 项后台任务` : ""}
      </span>
    );
  } else if (runningSideCount > 0) {
    subtitleNode = (
      <span className="text-[var(--ios-indigo)] font-medium">
        {runningSideCount} 条旁路对话正在作答…
      </span>
    );
  } else if (taskCount > 0) {
    subtitleNode = (
      <span className="text-[var(--ios-blue)] font-medium">
        {taskCount} 项后台任务运行中
      </span>
    );
  } else if (s.meta.isSideQuestion) {
    subtitleNode = <span>旁路分支对话</span>;
  } else if (s.isCliTemp) {
    subtitleNode = <span>CLI 临时会话</span>;
  } else if (sideList.length > 0) {
    subtitleNode = <span>含 {sideList.length} 条旁路分支对话</span>;
  } else if (s.meta.turnCount && s.meta.turnCount > 0) {
    subtitleNode = <span className="tabular-nums">共 {s.meta.turnCount} 轮对话</span>;
  }

  return (
    <div className="relative">
      {showTopHairline && !highlighted && (
        <div className="ios-sep ml-[30px] mr-3" aria-hidden />
      )}
      <SwipeableRow leadingActions={leading} trailingActions={trailing}>
        <div
          role="button"
          tabIndex={0}
          aria-current={highlighted ? "true" : undefined}
          {...pressHandlers}
          onClick={() => {
            if (consumeClick()) return;
            onOpen();
          }}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onOpen();
            }
          }}
          className={cx(
            "group relative flex items-center min-h-[54px] select-none cursor-default outline-none transition-colors pr-2.5",
            "focus-visible:bg-[var(--fill-4)]",
            highlighted ? "bg-[var(--accent-soft)]" : "bg-[var(--bg-grouped-2)] ios-row-press"
          )}
          style={{ WebkitTouchCallout: "none" }}
        >
          {/* Persistent active selection bar (independent of running/approval state) */}
          {highlighted && (
            <span
              aria-hidden
              className="absolute left-0 top-2.5 bottom-2.5 w-[3.5px] rounded-r-full bg-[var(--ios-blue)]"
            />
          )}

          {/* Leading status / current-location mark */}
          <span className="w-[28px] shrink-0 flex items-center justify-center" aria-hidden>
            {needsApproval ? (
              <ShieldAlert className="w-[15px] h-[15px] text-[var(--ios-orange)]" strokeWidth={2.4} />
            ) : online && s.running ? (
              <span className="w-2 h-2 rounded-full bg-[var(--ios-green)] animate-pulse" />
            ) : unread ? (
              <span className="w-2 h-2 rounded-full bg-[var(--ios-blue)]" />
            ) : online && hasBackgroundActivity ? (
              <span className="w-2 h-2 rounded-full bg-[var(--ios-indigo)] animate-pulse" />
            ) : highlighted ? (
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--ios-blue)]" />
            ) : null}
          </span>

          <span className="flex-1 min-w-0 flex items-center gap-1 py-2">
            <span className="flex-1 min-w-0">
              <span className="flex items-baseline justify-between gap-2 min-w-0">
                <span className="flex items-center gap-1.5 min-w-0">
                  <span
                    className={cx(
                      "min-w-0 truncate text-[15.5px] leading-[21px] text-[var(--label)]",
                      unread || needsApproval || highlighted ? "font-semibold" : "font-medium"
                    )}
                  >
                    {s.title}
                  </span>
                  {s.meta.pinned && (
                    <Pin
                      className="w-[12px] h-[12px] text-[var(--label-2)] -rotate-45 shrink-0"
                      strokeWidth={2.3}
                      aria-label="已置顶"
                    />
                  )}
                  {s.meta.starred && (
                    <Star
                      className="w-[12px] h-[12px] text-[var(--ios-orange)] shrink-0"
                      fill="currentColor"
                      strokeWidth={2}
                      aria-label="已收藏"
                    />
                  )}
                </span>
                <span
                  className={cx(
                    "shrink-0 text-[12px] leading-[16px] tabular-nums",
                    highlighted ? "text-[var(--ios-blue)] font-semibold" : "text-[var(--label-3)]"
                  )}
                >
                  {formatListTime(s.updatedAt)}
                </span>
              </span>

              {(subtitleNode || sideList.length > 0) && (
                <span className="mt-[2px] flex items-center justify-between gap-2 min-w-0 text-[13px] leading-[18px] text-[var(--label-2)]">
                  <span className="truncate min-w-0">{subtitleNode}</span>
                  {sideList.length > 0 && (
                    <button
                      type="button"
                      aria-expanded={sideExpanded}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSideExpanded((v) => !v);
                      }}
                      className="ios-press shrink-0 inline-flex items-center gap-1 h-[20px] px-1.5 rounded-full bg-[rgba(79,70,229,0.10)] dark:bg-[rgba(129,140,248,0.16)] text-[var(--ios-indigo)] text-[11.5px] font-semibold"
                    >
                      <GitBranch className="w-3 h-3 shrink-0" strokeWidth={2.2} />
                      <span className="tabular-nums">旁路 {sideList.length}</span>
                    </button>
                  )}
                </span>
              )}
            </span>

            <button
              type="button"
              aria-label="会话操作"
              title="会话操作"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                onOpenMenu({ x: r.right, y: r.top, bottom: r.bottom + 4 }, "right");
              }}
              className={cx(
                "ios-press shrink-0 w-8 h-8 rounded-full hidden [@media(hover:hover)]:flex items-center justify-center text-[var(--label-2)] active:bg-[var(--fill-3)]",
                "opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
              )}
            >
              <Ellipsis className="w-[17px] h-[17px]" strokeWidth={2.2} />
            </button>
          </span>
        </div>
      </SwipeableRow>

      {sideExpanded && sideList.length > 0 && (
        <div className="pl-[28px] pr-2.5 pb-2 pt-0.5 bg-[var(--bg-grouped-2)] space-y-1 ios-anim-fade">
          {sideList.map((sq) => (
            <button
              key={sq.conversationId}
              type="button"
              onClick={() => onOpenSideQuestion?.(sq.conversationId, sq.title)}
              className="ios-press w-full min-h-[44px] px-2.5 py-1 rounded-[9px] bg-[var(--fill-4)] flex items-center justify-between gap-2 text-left"
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <GitBranch className="w-3.5 h-3.5 shrink-0 text-[var(--ios-indigo)]" strokeWidth={2.1} />
                <span className="truncate text-[13px] font-medium text-[var(--label)]">
                  {sq.title || "旁路对话"}
                </span>
              </span>
              <span className="shrink-0 flex items-center gap-1 text-[11.5px] text-[var(--label-3)] tabular-nums">
                {online && sq.running ? (
                  <span className="inline-flex items-center gap-1 text-[var(--ios-green)] font-semibold">
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--ios-green)] animate-pulse" />
                    作答中
                  </span>
                ) : sq.updatedAt ? (
                  formatListTime(sq.updatedAt)
                ) : null}
                <ChevronRight className="w-3.5 h-3.5" strokeWidth={2.2} />
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Main component                                                      */
/* ------------------------------------------------------------------ */

export function SessionDrawer({
  open,
  mode = "drawer",
  client = null,
  activeDeviceId = null,
  sessions,
  activeSessionId,
  readingSessionId,
  workspaceRoots,
  projectParentRoots = [],
  defaultCwd,
  loading,
  modelUsage = null,
  loadingUsage = false,
  onOpenUsage,
  onClose,
  onSelectSession,
  onCreateSession,
  onCreateProject,
  onUpdateMeta,
  onDeleteSession,
  onOpenDevices,
  onQuickNewSession,
  deviceName = null,
  deviceOnline,
  relayConnected,
  onRetryLink,
  devices = [],
  presence,
  revokedDeviceIds,
  onSwitchDevice,
  onOpenPair,
  allDevicesMode = false,
  onSetAllDevicesMode,
  aggregatedSessions = [],
  onSelectAggregatedSession,
  onOpenAutomations,
  automationsUnreadCount = 0,
  pendingApprovalSessionIds = emptyIds,
  pausedSessionIds = emptyIds,
  activityIndex = emptyActivity,
  onSelectSideQuestion
}: SessionDrawerProps) {
  const effectiveReadingId =
    readingSessionId !== undefined ? readingSessionId : activeSessionId;

  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [tab, setTab] = useState<FilterTab>("all");
  const [viewMode, setViewMode] = useState<"project" | "status">(() => {
    try {
      return window.localStorage.getItem("agy_link_drawer_view_mode_v1") === "status"
        ? "status"
        : "project";
    } catch {
      return "project";
    }
  });
  const [onlyAttention, setOnlyAttention] = useState(false);
  const [showCliTemp, setShowCliTemp] = useState(false);
  const [creatingProject, setCreatingProject] = useState<string | null>(null);
  const [selectedCwd, setSelectedCwd] = useState(defaultCwd);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [showAllByGroup, setShowAllByGroup] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<{
    sessionId: string;
    anchor: MenuAnchor;
    align: "left" | "right";
  } | null>(null);
  const [deviceMenuAnchor, setDeviceMenuAnchor] = useState<MenuAnchor | null>(null);
  const deviceBtnRef = useRef<HTMLButtonElement>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [createProjectMode, setCreateProjectMode] = useState(false);
  const [browseProjectMode, setBrowseProjectMode] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [selectedParentDir, setSelectedParentDir] = useState("");
  const [creatingNewProject, setCreatingNewProject] = useState(false);
  const [createProjectError, setCreateProjectError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [allDevicesLimit, setAllDevicesLimit] = useState(60);
  const searchRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const isSidebar = mode === "sidebar";
  const isOverlay = mode === "drawer";

  useEffect(() => {
    if (!isOverlay || !open) return;
    return acquireTopOverlay("sheet");
  }, [isOverlay, open]);

  useEffect(() => {
    setExpandedGroups({});
    setShowAllByGroup({});
    setMenu(null);
    setDeviceMenuAnchor(null);
    setRenamingId(null);
    setConfirmDeleteId(null);
    setProjectPickerOpen(false);
    setCreateProjectMode(false);
    setBrowseProjectMode(false);
    setNewProjectName("");
    setCreateProjectError(null);
    setQuery("");
  }, [activeDeviceId]);

  useEffect(() => {
    if (!projectPickerOpen) {
      setCreateProjectMode(false);
      setBrowseProjectMode(false);
      setNewProjectName("");
      setCreateProjectError(null);
    }
  }, [projectPickerOpen]);

  const [remoteSearchState, setRemoteSearchState] = useState<{
    query: string;
    sessions: SessionSummary[];
    snippets: Record<string, string>;
  }>({ query: "", sessions: [], snippets: {} });

  useEffect(() => {
    const trimmed = query.trim();
    const canRemoteSearch = trimmed.length >= 2 || /[^\x00-\x7f]/.test(trimmed);
    if (!trimmed || !canRemoteSearch || !client || !activeDeviceId || !deviceOnline) {
      setRemoteSearchState((prev) =>
        prev.query ? { query: "", sessions: [], snippets: {} } : prev
      );
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void client
        .call<{ sessions?: SessionSummary[]; snippets?: Record<string, string> }>(
          activeDeviceId,
          "session.search",
          { query: trimmed },
          8000
        )
        .then((res) => {
          if (cancelled) return;
          setRemoteSearchState({
            query: trimmed.toLowerCase(),
            sessions: Array.isArray(res.sessions) ? res.sessions : [],
            snippets: res.snippets ?? {}
          });
        })
        .catch(() => {
          if (!cancelled) {
            setRemoteSearchState((prev) =>
              prev.query === trimmed.toLowerCase()
                ? prev
                : { query: "", sessions: [], snippets: {} }
            );
          }
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, client, activeDeviceId, deviceOnline]);

  const parentDirOptions = useMemo(() => {
    const raw =
      projectParentRoots.length > 0
        ? projectParentRoots
        : workspaceRoots.length > 0
          ? workspaceRoots.slice(0, 8)
          : [defaultCwd];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const r of raw) {
      const trimmed = (r ?? "").trim();
      if (!trimmed || trimmed === "." || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  }, [projectParentRoots, workspaceRoots, defaultCwd]);

  useEffect(() => {
    if (parentDirOptions.length > 0 && !parentDirOptions.includes(selectedParentDir)) {
      setSelectedParentDir(parentDirOptions[0]);
    }
  }, [parentDirOptions, selectedParentDir]);

  const createOptions = useMemo(() => {
    const map = new Map<
      string,
      { cwd: string; label: string; projectId?: string; projectName: string }
    >();
    for (const s of sessions) {
      if (s.isCliTemp) continue;
      const cwd = s.projectPath || s.cwd;
      if (!cwd || cwd === "/") continue;
      const pid =
        s.projectId && s.projectId !== "default-cli-project" ? s.projectId : undefined;
      if (!map.has(cwd)) {
        const name = s.projectName || cwd.split(/[\\/]/).filter(Boolean).pop() || cwd;
        map.set(cwd, { cwd, label: `${name} (${cwd})`, projectId: pid, projectName: name });
      } else if (pid && !map.get(cwd)?.projectId) {
        map.get(cwd)!.projectId = pid;
      }
    }
    for (const r of workspaceRoots.length > 0 ? workspaceRoots : [defaultCwd]) {
      if (!r || map.has(r)) continue;
      const name = r.split(/[\\/]/).filter(Boolean).pop() || r;
      map.set(r, { cwd: r, label: `${name} (${r})`, projectName: name });
    }
    return Array.from(map.values());
  }, [sessions, workspaceRoots, defaultCwd]);

  useEffect(() => {
    if (createOptions.length > 0 && !createOptions.some((o) => o.cwd === selectedCwd)) {
      setSelectedCwd(createOptions[0].cwd);
    } else if (!selectedCwd && defaultCwd) {
      setSelectedCwd(defaultCwd);
    }
  }, [createOptions, defaultCwd]);

  const activeSnippets = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q && remoteSearchState.query === q ? remoteSearchState.snippets : {};
  }, [query, remoteSearchState]);

  const combinedSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out: SessionSummary[] = [...sessions];
    if (q && remoteSearchState.query === q && remoteSearchState.sessions.length > 0) {
      const existingIds = new Set(sessions.map((s) => s.sessionId));
      for (const rs of remoteSearchState.sessions) {
        if (!existingIds.has(rs.sessionId)) {
          existingIds.add(rs.sessionId);
          out.push(rs);
        }
      }
    }
    return out;
  }, [sessions, query, remoteSearchState]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const remoteMatchedIds =
      q && remoteSearchState.query === q
        ? new Set(remoteSearchState.sessions.map((s) => s.sessionId))
        : null;

    return combinedSessions.filter((s) => {
      if (tab === "archived") {
        if (!s.meta.archived) return false;
      } else {
        if (s.meta.archived) return false;
      }
      if (tab === "unread" && !isSessionUnread(s, effectiveReadingId)) return false;
      if (tab === "starred" && !s.meta.starred) return false;
      if (!showCliTemp && s.isCliTemp && s.sessionId !== activeSessionId) {
        return false;
      }
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        (s.projectName ?? "").toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q) ||
        s.sessionId.toLowerCase().includes(q) ||
        (s.sideQuestions ?? []).some(
          (sq) =>
            sq.title.toLowerCase().includes(q) ||
            sq.conversationId.toLowerCase().includes(q)
        ) ||
        Boolean(remoteMatchedIds?.has(s.sessionId))
      );
    });
  }, [
    combinedSessions,
    query,
    tab,
    showCliTemp,
    activeSessionId,
    effectiveReadingId,
    remoteSearchState
  ]);

  const activity = useMemo(() => {
    const groups = groupActivity(filtered, activeDeviceId ?? "", activityIndex, pendingApprovalSessionIds, pausedSessionIds);
    const byId = new Map<string, ActivityRow>();
    for (const row of [...groups.attention, ...groups.running, ...groups.completed]) {
      byId.set(row.session.sessionId, row);
    }
    const missingApprovals = Array.from(pendingApprovalSessionIds).filter(id => !byId.has(id)).length;
    return { groups, byId, missingApprovals };
  }, [filtered, activeDeviceId, activityIndex, pendingApprovalSessionIds, pausedSessionIds]);

  const attentionCount = activity.groups.attention.length + activity.missingApprovals;

  useEffect(() => {
    if (attentionCount === 0 && onlyAttention) {
      setOnlyAttention(false);
    }
  }, [attentionCount, onlyAttention]);

  useEffect(() => {
    if (tab !== "all" && onlyAttention) {
      setOnlyAttention(false);
    }
  }, [tab, onlyAttention]);

  const switchViewMode = (next: "project" | "status") => {
    setViewMode(next);
    try {
      window.localStorage.setItem("agy_link_drawer_view_mode_v1", next);
    } catch {
      // ignore storage errors
    }
  };

  const attentionSessionIds = useMemo(
    () => new Set(activity.groups.attention.map((r) => r.session.sessionId)),
    [activity.groups.attention]
  );

  const visibleSessionsForGrouping = useMemo(() => {
    if (onlyAttention && tab === "all" && !query.trim()) {
      return filtered.filter((s) => attentionSessionIds.has(s.sessionId));
    }
    return filtered;
  }, [filtered, onlyAttention, tab, query, attentionSessionIds]);

  const statusGroups = useMemo(() => {
    const isCurrentRevoked = Boolean(
      activeDeviceId && revokedDeviceIds && revokedDeviceIds.includes(activeDeviceId)
    );
    const onlineNow = Boolean(deviceOnline) && relayConnected !== false && !isCurrentRevoked;
    const pinned: SessionSummary[] = [];
    const attention: SessionSummary[] = [];
    const running: SessionSummary[] = [];
    const unread: SessionSummary[] = [];
    const idle: SessionSummary[] = [];
    for (const s of visibleSessionsForGrouping) {
      if (s.meta.pinned) {
        pinned.push(s);
        continue;
      }
      if (attentionSessionIds.has(s.sessionId)) {
        attention.push(s);
        continue;
      }
      const hasBg =
        Boolean(s.running) ||
        (s.activeSubagentCount ?? 0) > 0 ||
        (s.activeTaskCount ?? 0) > 0 ||
        (s.sideQuestions?.some((sq) => sq.running) ?? false);
      if (onlineNow && hasBg) {
        running.push(s);
        continue;
      }
      if (isSessionUnread(s, effectiveReadingId)) {
        unread.push(s);
        continue;
      }
      idle.push(s);
    }
    const byRecent = (a: SessionSummary, b: SessionSummary) => b.updatedAt.localeCompare(a.updatedAt);
    return [
      { key: "status:pinned", label: "置顶", dot: "bg-[var(--ios-orange)]", sessions: pinned.sort(byRecent) },
      { key: "status:attention", label: "需你处理", dot: "bg-[var(--ios-orange)]", sessions: attention.sort(byRecent) },
      { key: "status:running", label: "运行中", dot: "bg-[var(--ios-green)]", sessions: running.sort(byRecent) },
      { key: "status:unread", label: "未读", dot: "bg-[var(--ios-blue)]", sessions: unread.sort(byRecent) },
      { key: "status:idle", label: "空闲", dot: "bg-[var(--ios-gray)]", sessions: idle.sort(byRecent) }
    ].filter((g) => g.sessions.length > 0);
  }, [
    visibleSessionsForGrouping,
    attentionSessionIds,
    activeDeviceId,
    revokedDeviceIds,
    deviceOnline,
    relayConnected,
    effectiveReadingId
  ]);

  const unreadCount = useMemo(
    () =>
      sessions.filter(
        (s) =>
          !s.meta.archived &&
          (!s.isCliTemp || s.sessionId === activeSessionId) &&
          isSessionUnread(s, effectiveReadingId)
      ).length,
    [sessions, activeSessionId, effectiveReadingId]
  );

  const projectRankRef = useRef<Map<string, number>>(new Map());
  const defaultExpandedKeysRef = useRef<Set<string> | null>(null);

  const groups = useMemo<ProjectGroup[]>(() => {
    const normPath = (p: string) => p.replace(/[\\/]+$/, "");
    const pidByNormCwd = new Map<string, string>();
    for (const s of visibleSessionsForGrouping) {
      const pid =
        s.projectId && s.projectId !== "default-cli-project" ? s.projectId : undefined;
      const cwd = normPath(s.projectPath || s.cwd || "");
      if (pid && cwd && !pidByNormCwd.has(cwd)) {
        pidByNormCwd.set(cwd, pid);
      }
    }

    const map = new Map<string, ProjectGroup>();
    for (const s of visibleSessionsForGrouping) {
      const name = s.projectName || "未分类项目";
      const cwd = s.projectPath || s.cwd || defaultCwd;
      const explicitPid =
        s.projectId && s.projectId !== "default-cli-project" ? s.projectId : undefined;
      const pid = explicitPid ?? pidByNormCwd.get(normPath(cwd));
      const key = pid ? `pid:${pid}` : `name:${name}:${normPath(cwd)}`;

      const existing = map.get(key);
      const isUnread = isSessionUnread(s, effectiveReadingId);
      if (!existing) {
        map.set(key, {
          key,
          projectId: pid,
          name,
          cwd,
          sessions: [s],
          latestAt: s.updatedAt,
          hasPinned: Boolean(s.meta.pinned),
          hasRunning: Boolean(s.running),
          hasUnread: isUnread
        });
      } else {
        existing.sessions.push(s);
        if (!existing.projectId && pid) existing.projectId = pid;
        if (s.updatedAt > existing.latestAt) existing.latestAt = s.updatedAt;
        if (s.meta.pinned) existing.hasPinned = true;
        if (s.running) existing.hasRunning = true;
        if (isUnread) existing.hasUnread = true;
      }
    }

    const list = Array.from(map.values());
    for (const g of list) {
      g.sessions.sort((a, b) => {
        const pinDiff = Number(Boolean(b.meta.pinned)) - Number(Boolean(a.meta.pinned));
        if (pinDiff !== 0) return pinDiff;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
    }

    // Seed stable spatial project ranks once from initial recency so background turns
    // in other projects never cause project cards to jump or auto-collapse/expand.
    // Brand-new project groups created after initial mount with the freshest activity go to the top.
    const hadExistingRanks = projectRankRef.current.size > 0;
    let newestExistingAt = "";
    if (hadExistingRanks) {
      for (const g of list) {
        if (projectRankRef.current.has(g.key) && g.latestAt > newestExistingAt) {
          newestExistingAt = g.latestAt;
        }
      }
    }
    const unranked = list.filter((g) => !projectRankRef.current.has(g.key));
    if (unranked.length > 0) {
      unranked.sort((a, b) => {
        if (a.hasPinned !== b.hasPinned) return a.hasPinned ? -1 : 1;
        return b.latestAt.localeCompare(a.latestAt);
      });
      let topInsertRank = -1;
      for (const r of projectRankRef.current.values()) {
        if (r < topInsertRank) topInsertRank = r - 1;
      }
      let nextRank = projectRankRef.current.size;
      for (const g of unranked) {
        if (hadExistingRanks && (g.hasRunning || g.latestAt >= newestExistingAt)) {
          projectRankRef.current.set(g.key, topInsertRank--);
        } else {
          projectRankRef.current.set(g.key, nextRank++);
        }
      }
    }

    list.sort((a, b) => {
      if (a.hasPinned !== b.hasPinned) return a.hasPinned ? -1 : 1;
      const rankA = projectRankRef.current.get(a.key) ?? Number.MAX_SAFE_INTEGER;
      const rankB = projectRankRef.current.get(b.key) ?? Number.MAX_SAFE_INTEGER;
      return rankA - rankB;
    });

    if (!defaultExpandedKeysRef.current && list.length > 0 && !query.trim()) {
      defaultExpandedKeysRef.current = new Set(list.slice(0, 3).map((g) => g.key));
    }
    return list;
  }, [visibleSessionsForGrouping, defaultCwd, effectiveReadingId, query]);

  // Auto-expand active project, projects with running sessions, + initial top-3 projects stably
  const isGroupExpanded = (g: ProjectGroup, idx: number): boolean => {
    if (query.trim() || onlyAttention) return true;
    if (g.key in expandedGroups) return expandedGroups[g.key];
    const containsActive = g.sessions.some((s) => s.sessionId === activeSessionId);
    if (containsActive || g.hasRunning) return true;
    if (defaultExpandedKeysRef.current) {
      return defaultExpandedKeysRef.current.has(g.key);
    }
    return idx < 3;
  };

  const toggleGroup = (key: string, current: boolean) => {
    setExpandedGroups((prev) => ({ ...prev, [key]: !current }));
  };

  const cliTempCount = useMemo(
    () => sessions.filter((s) => s.isCliTemp && !s.meta.archived).length,
    [sessions]
  );

  const quotaPills = useMemo(() => {
    if (!modelUsage?.quotaGroups?.length) return [];
    const pills: Array<{
      id: string;
      label: string;
      pct: number;
      dotColor: string;
    }> = [];
    for (const g of modelUsage.quotaGroups) {
      if (!g.buckets || g.buckets.length === 0) continue;
      let minFrac = 1;
      for (const b of g.buckets) {
        if (typeof b.remainingFraction === "number") {
          minFrac = Math.min(minFrac, Math.max(0, Math.min(1, b.remainingFraction)));
        }
      }
      const short = getShortGroupLabel(g);
      const pct = Math.round(minFrac * 100);
      const dotColor =
        minFrac < 0.15
          ? "var(--ios-red)"
          : minFrac < 0.4
            ? "var(--ios-orange)"
            : "var(--ios-green)";
      pills.push({ id: g.id, label: short, pct, dotColor });
    }
    return pills;
  }, [modelUsage]);

  const composeLongPress = useLongPressSafe(() => setProjectPickerOpen(true));

  const otherOnlineCount = useMemo(
    () =>
      devices.filter(
        (d) =>
          d.deviceId !== activeDeviceId &&
          Boolean(presence?.[d.deviceId]?.online) &&
          relayConnected !== false &&
          !(revokedDeviceIds && revokedDeviceIds.includes(d.deviceId))
      ).length,
    [devices, activeDeviceId, presence, relayConnected, revokedDeviceIds]
  );

  const deviceSwitcherItems = useMemo<GlassMenuItem[]>(() => {
    const items: GlassMenuItem[] = devices.map((d) => {
      const isRevoked = Boolean(revokedDeviceIds && revokedDeviceIds.includes(d.deviceId));
      const isOn = Boolean(presence?.[d.deviceId]?.online) && relayConnected !== false && !isRevoked;
      const isCurrent = d.deviceId === activeDeviceId;
      return {
        key: `dev-${d.deviceId}`,
        label: d.deviceName,
        checked: isCurrent,
        detail: (
          <span className="inline-flex items-center gap-1.5">
            <span
              className={cx(
                "w-1.5 h-1.5 rounded-full",
                isRevoked
                  ? "bg-[var(--ios-red)]"
                  : relayConnected === false
                    ? "bg-[var(--ios-orange)]"
                    : isOn
                      ? "bg-[var(--ios-green)]"
                      : "bg-[var(--ios-gray)]"
              )}
            />
            <span>
              {isRevoked
                ? "需重配"
                : relayConnected === false
                  ? "连接中"
                  : isOn
                    ? "在线"
                    : "离线"}
            </span>
          </span>
        ),
        onSelect: () => {
          onSetAllDevicesMode?.(false);
          if (!isCurrent && onSwitchDevice) {
            onSwitchDevice(d.deviceId);
          } else if (isRevoked && onOpenPair) {
            onOpenPair();
          }
        }
      };
    });

    if (devices.length > 1 && onSetAllDevicesMode) {
      const totalOnline = devices.filter(
        (d) => Boolean(presence?.[d.deviceId]?.online) && !(revokedDeviceIds ?? []).includes(d.deviceId)
      ).length;
      const totalApprovals = aggregatedSessions.filter((it) => it.needsApproval).length;
      items.unshift({
        key: "__all_devices__",
        label: `全部设备${totalApprovals > 0 ? ` · ${totalApprovals} 待批` : ""}`,
        icon: <Laptop className="w-[18px] h-[18px] text-[var(--ios-indigo)]" />,
        detail: (
          <span className="ios-caption text-[var(--label-2)] tabular-nums">
            {totalOnline}/{devices.length} 在线
          </span>
        ),
        onSelect: () => onSetAllDevicesMode(true)
      });
    }

    if (onOpenPair) {
      items.push({
        key: "pair-new-device",
        label: "配对新电脑…",
        icon: <Plus className="w-[18px] h-[18px]" />,
        dividerBefore: items.length > 0,
        onSelect: onOpenPair
      });
    }
    if (onOpenDevices) {
      items.push({
        key: "open-device-settings",
        label: "设备管理与安全设置…",
        icon: <Laptop className="w-[18px] h-[18px]" />,
        dividerBefore: !onOpenPair && items.length > 0,
        onSelect: onOpenDevices
      });
    }
    return items;
  }, [
    devices,
    revokedDeviceIds,
    presence,
    relayConnected,
    activeDeviceId,
    onSwitchDevice,
    onOpenPair,
    onOpenDevices,
    onSetAllDevicesMode,
    aggregatedSessions
  ]);

  if (mode === "drawer" && !open) return null;

  /* ---------------- actions ---------------- */
  const createIn = async (cwd: string, projectId?: string, projectName?: string) => {
    setCreatingProject(cwd);
    try {
      await onCreateSession(cwd, projectId, projectName);
      if (isOverlay) onClose();
    } finally {
      setCreatingProject(null);
    }
  };

  const handleSubmitCreateProject = async () => {
    if (!onCreateProject || creatingNewProject) return;
    const trimmedName = newProjectName.trim();
    if (!trimmedName || !selectedParentDir) return;
    setCreatingNewProject(true);
    setCreateProjectError(null);
    try {
      await onCreateProject(selectedParentDir, trimmedName);
      setProjectPickerOpen(false);
      if (isOverlay) onClose();
    } catch (err) {
      setCreateProjectError(err instanceof Error ? err.message : "创建项目失败");
    } finally {
      setCreatingNewProject(false);
    }
  };

  const handleCompose = () => {
    if (creatingProject !== null) return;
    if (onQuickNewSession) {
      onQuickNewSession();
      if (isOverlay) onClose();
      return;
    }
    const target = selectedCwd || createOptions[0]?.cwd || defaultCwd;
    const opt = createOptions.find((o) => o.cwd === target);
    void createIn(target, opt?.projectId, opt?.projectName);
  };

  const openSession = (s: SessionSummary) => {
    onSelectSession(s);
    if (isOverlay) onClose();
  };

  const toggleUnread = (s: SessionSummary) => {
    const unread = isSessionUnread(s, effectiveReadingId);
    void onUpdateMeta(s.sessionId, { markedAsUnread: !unread });
  };
  const togglePin = (s: SessionSummary) => {
    void onUpdateMeta(s.sessionId, { pinned: !s.meta.pinned });
  };
  const toggleStar = (s: SessionSummary) => {
    void onUpdateMeta(s.sessionId, { starred: !s.meta.starred });
  };
  const toggleArchive = (s: SessionSummary) => {
    void onUpdateMeta(s.sessionId, { archived: !s.meta.archived });
  };
  const startRename = (s: SessionSummary) => {
    setRenameDraft(s.meta.customTitle || s.title);
    setRenamingId(s.sessionId);
  };
  const submitRename = () => {
    if (!renamingId) return;
    void onUpdateMeta(renamingId, { customTitle: renameDraft.trim() });
    setRenamingId(null);
  };
  const confirmDelete = async () => {
    if (!confirmDeleteId) return;
    const id = confirmDeleteId;
    setDeletingId(id);
    try {
      await onDeleteSession(id);
      setConfirmDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  };

  const menuSession = menu
    ? combinedSessions.find((x) => x.sessionId === menu.sessionId) ?? null
    : null;
  const renameSession = renamingId
    ? combinedSessions.find((x) => x.sessionId === renamingId) ?? null
    : null;
  const deleteSession = confirmDeleteId
    ? combinedSessions.find((x) => x.sessionId === confirmDeleteId) ?? null
    : null;

  const menuItems: GlassMenuItem[] = (() => {
    if (!menuSession) return [];
    const s = menuSession;
    const unread = isSessionUnread(s, effectiveReadingId);
    const iconCls = "w-[19px] h-[19px]";
    return [
      {
        key: "rename",
        label: "重命名",
        icon: <Pencil className={iconCls} />,
        onSelect: () => startRename(s)
      },
      {
        key: "star",
        label: s.meta.starred ? "取消收藏" : "收藏",
        icon: s.meta.starred ? <StarOff className={iconCls} /> : <Star className={iconCls} />,
        onSelect: () => toggleStar(s)
      },
      {
        key: "pin",
        label: s.meta.pinned ? "取消置顶" : "置顶",
        icon: s.meta.pinned ? <PinOff className={iconCls} /> : <Pin className={iconCls} />,
        onSelect: () => togglePin(s)
      },
      {
        key: "unread",
        label: unread ? "标为已读" : "标为未读",
        icon: unread ? <MailOpen className={iconCls} /> : <Mail className={iconCls} />,
        disabled: Boolean(s.running),
        onSelect: () => toggleUnread(s)
      },
      {
        key: "archive",
        label: s.meta.archived ? "恢复" : "归档",
        icon: s.meta.archived ? (
          <ArchiveRestore className={iconCls} />
        ) : (
          <Archive className={iconCls} />
        ),
        onSelect: () => toggleArchive(s)
      },
      {
        key: "delete",
        label: "删除",
        icon: <Trash2 className={iconCls} />,
        destructive: true,
        dividerBefore: true,
        onSelect: () => setConfirmDeleteId(s.sessionId)
      }
    ];
  })();

  /* ---------------- nav bar ---------------- */
  const activeRevoked = Boolean(
    activeDeviceId && revokedDeviceIds && revokedDeviceIds.includes(activeDeviceId)
  );
  const online = Boolean(deviceOnline) && relayConnected !== false && !activeRevoked;

  const canOpenDeviceMenu = deviceSwitcherItems.length > 0;
  const px = isSidebar ? "px-3" : "px-4";
  const iconButton =
    "ios-press w-10 h-10 rounded-full flex items-center justify-center text-[var(--label-2)] active:bg-[var(--fill-3)] shrink-0";

  // Top-left device identity & quick switcher capsule
  const deviceLabel = allDevicesMode ? "全部设备" : deviceName?.trim() || "选择电脑";
  const statusText = activeRevoked
    ? "已取消配对"
    : relayConnected === false
      ? "连接中"
      : online
        ? "在线"
        : "离线";

  const deviceIdentity = (
    <>
      <span
        aria-hidden
        className={cx(
          "w-2 h-2 rounded-full shrink-0",
          activeRevoked
            ? "bg-[var(--ios-red)]"
            : relayConnected === false
              ? "bg-[var(--ios-orange)]"
              : online
                ? "bg-[var(--ios-green)]"
                : "bg-[var(--ios-gray)]"
        )}
      />
      <span className="min-w-0 truncate text-[15px] leading-[20px] font-semibold text-[var(--label)]">
        {deviceLabel}
      </span>
      {!online && (
        <span className="hidden min-[345px]:inline shrink-0 text-[11px] font-medium text-[var(--label-2)]">
          {activeRevoked ? "未配对" : relayConnected === false ? "连接中" : "离线"}
        </span>
      )}
      {!online && otherOnlineCount > 0 && !isSidebar && (
        <span className="hidden min-[390px]:inline-flex shrink-0 px-1.5 py-0.5 rounded-full bg-[rgba(22,163,74,0.12)] text-[var(--ios-green)] text-[10.5px] leading-none font-semibold tabular-nums">
          {otherOnlineCount} 在线
        </span>
      )}
      {canOpenDeviceMenu && (
        <ChevronDown
          className={cx(
            "w-3.5 h-3.5 text-[var(--label-2)] shrink-0 transition-transform duration-150",
            Boolean(deviceMenuAnchor) && "rotate-180"
          )}
          strokeWidth={2.3}
          aria-hidden
        />
      )}
    </>
  );

  const navBar = (
    <header
      className={cx(
        "absolute top-0 inset-x-0 z-20 transition-[box-shadow] duration-200 bg-[var(--bg-grouped)]",
        collapsed && "ios-hairline-b"
      )}
      style={{ paddingTop: isSidebar ? undefined : "env(safe-area-inset-top, 0px)" }}
    >
      <div className={cx("h-12 pr-2.5 flex items-center gap-1.5", isSidebar ? "pl-3" : "pl-3.5")}>
        <div className="flex-1 min-w-0 flex items-center">
          {canOpenDeviceMenu ? (
            <button
              ref={deviceBtnRef}
              type="button"
              data-testid="drawer-device-switcher"
              aria-haspopup="menu"
              aria-expanded={Boolean(deviceMenuAnchor)}
              aria-label={`切换电脑，当前：${deviceLabel}（${statusText}）`}
              title={`${deviceLabel} · ${statusText}（点击切换受控电脑）`}
              onClick={() => {
                const el = deviceBtnRef.current;
                if (!el) return;
                const r = el.getBoundingClientRect();
                setDeviceMenuAnchor({ x: r.left, y: r.top, bottom: r.bottom + 6 });
              }}
              className={cx(
                "ios-press min-w-0 max-w-full overflow-hidden h-9 pl-2.5 pr-2 rounded-full flex items-center gap-1.5 text-left transition-colors ring-[0.5px] ring-inset",
                deviceMenuAnchor
                  ? "bg-[var(--fill-3)] ring-[var(--border-strong)]"
                  : "bg-[var(--bg-grouped-2)] ring-[var(--border-subtle)]"
              )}
            >
              {deviceIdentity}
            </button>
          ) : (
            <h2 className="min-w-0 max-w-full overflow-hidden h-9 px-2.5 flex items-center gap-1.5">
              {deviceIdentity}
            </h2>
          )}
        </div>

        <button
          type="button"
          onClick={() => setProjectPickerOpen(true)}
          disabled={creatingProject !== null}
          aria-label="新建到项目…"
          title="新建到项目…"
          className="ios-press w-9 h-9 rounded-full bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] text-[var(--label-2)] flex items-center justify-center shrink-0 disabled:opacity-40"
        >
          <FolderPlus className="w-[17px] h-[17px]" strokeWidth={1.95} />
        </button>

        {onOpenAutomations && (
          <button
            type="button"
            onClick={onOpenAutomations}
            aria-label="自动化巡检"
            title="自动化巡检收件箱"
            className="ios-press relative w-9 h-9 rounded-full bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] text-[var(--label-2)] flex items-center justify-center shrink-0"
          >
            <Clock className="w-[17px] h-[17px]" strokeWidth={1.95} />
            {automationsUnreadCount > 0 && (
              <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-[var(--ios-red)] text-white text-[10px] leading-4 font-bold text-center tabular-nums">
                {automationsUnreadCount > 99 ? "99+" : automationsUnreadCount}
              </span>
            )}
          </button>
        )}

        {onOpenDevices && (
          <button
            type="button"
            onClick={onOpenDevices}
            aria-label="电脑与设置"
            title="电脑与设置"
            className="ios-press w-9 h-9 rounded-full bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] text-[var(--label-2)] flex items-center justify-center shrink-0"
          >
            <Settings className="w-[17px] h-[17px]" strokeWidth={1.95} />
          </button>
        )}

        <button
          type="button"
          aria-label="新建对话"
          title="新建对话（长按选择项目）"
          disabled={creatingProject !== null}
          {...composeLongPress.handlers}
          onClick={() => {
            if (composeLongPress.consumeClick()) return;
            handleCompose();
          }}
          className="ios-press h-9 px-3 rounded-full bg-[var(--ios-blue-fill)] text-white text-[13.5px] font-semibold flex items-center justify-center gap-1.5 shrink-0 shadow-[0_2px_8px_rgba(37,99,235,0.24)] disabled:opacity-45"
          style={{ WebkitTouchCallout: "none" }}
        >
          {creatingProject !== null ? (
            <Loader2 className="w-[15px] h-[15px] animate-spin" />
          ) : (
            <SquarePen className="w-[14.5px] h-[14.5px]" strokeWidth={2.2} />
          )}
          <span>新对话</span>
        </button>

        {isOverlay && (
          <button type="button" onClick={onClose} aria-label="关闭" title="关闭" className={iconButton}>
            <X className="w-[20px] h-[20px]" strokeWidth={2} />
          </button>
        )}
      </div>
      {(loading || relayConnected === false) && !activeRevoked && (
        <div
          role="progressbar"
          aria-label="正在同步最新对话"
          className="absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-[var(--accent-soft)] pointer-events-none"
        >
          <div className="h-full w-2/5 rounded-full bg-[var(--ios-blue)] agy-indeterminate-bar" />
        </div>
      )}
    </header>
  );

  /* ---------------- list content ---------------- */
  const sectionMx = isSidebar ? "mx-2.5" : "mx-3.5";
  const hasQuery = Boolean(query.trim());
  const showSearchCancel = !isSidebar && (searchFocused || hasQuery);

  const searchField = (
    <div className={cx("flex items-center gap-2 pt-1 pb-2", px)}>
      <label className="flex-1 min-w-0 h-9 rounded-[10px] bg-[var(--fill-3)] flex items-center gap-1.5 pl-2.5 pr-1 cursor-text focus-within:ring-2 focus-within:ring-[var(--ios-blue)]">
        <Search className="w-[16px] h-[16px] text-[var(--label-2)] shrink-0" strokeWidth={2.1} />
        <input
          ref={searchRef}
          type="search"
          inputMode="search"
          enterKeyHint="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onFocus={() => setSearchFocused(true)}
          onBlur={() => setSearchFocused(false)}
          placeholder="搜索标题、项目或对话内容"
          aria-label="搜索对话"
          className="flex-1 min-w-0 h-full bg-transparent outline-none border-0 text-[16px] leading-[22px] text-[var(--label)] placeholder:text-[var(--label-2)] [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none"
        />
        {query && (
          <button
            type="button"
            aria-label="清除搜索"
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => setQuery("")}
            className="w-7 h-7 flex items-center justify-center shrink-0"
          >
            <span className="w-[16px] h-[16px] rounded-full bg-[var(--label-3)] flex items-center justify-center">
              <X className="w-[10px] h-[10px] text-[var(--bg-grouped-2)]" strokeWidth={3.2} />
            </span>
          </button>
        )}
      </label>
      {showSearchCancel && (
        <button
          type="button"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => {
            setQuery("");
            searchRef.current?.blur();
            setSearchFocused(false);
          }}
          className="ios-press h-9 pl-1 text-[15px] text-[var(--ios-blue)] shrink-0 ios-anim-fade"
        >
          取消
        </button>
      )}
    </div>
  );

  const filterOptions: Array<{ value: FilterTab; label: string; badge?: number }> = [
    { value: "all", label: "全部" },
    { value: "unread", label: "未读", badge: unreadCount },
    { value: "starred", label: "收藏" },
    { value: "archived", label: "归档" }
  ];
  const filterControl = (
    <div className={cx("pb-2 space-y-2", px)}>
      <SegmentedControl<FilterTab>
        size="sm"
        options={filterOptions}
        value={tab}
        onChange={setTab}
      />
      {!hasQuery && tab === "all" && (
        <div className="flex items-center justify-between gap-2">
          <div
            role="group"
            aria-label="分组方式"
            className="inline-flex rounded-full bg-[var(--fill-3)] p-0.5"
          >
            <button
              type="button"
              aria-pressed={viewMode === "project"}
              onClick={() => switchViewMode("project")}
              className={cx(
                "ios-press min-h-[28px] px-2.5 rounded-full text-[12px] font-medium transition-colors",
                viewMode === "project"
                  ? "bg-[var(--bg-grouped-2)] text-[var(--label)] shadow-xs"
                  : "text-[var(--label-2)]"
              )}
            >
              按项目
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "status"}
              onClick={() => switchViewMode("status")}
              className={cx(
                "ios-press min-h-[28px] px-2.5 rounded-full text-[12px] font-medium transition-colors",
                viewMode === "status"
                  ? "bg-[var(--bg-grouped-2)] text-[var(--label)] shadow-xs"
                  : "text-[var(--label-2)]"
              )}
            >
              按状态
            </button>
          </div>
          {(attentionCount > 0 || onlyAttention) && (
            <button
              type="button"
              aria-pressed={onlyAttention}
              onClick={() => setOnlyAttention((v) => !v)}
              className={cx(
                "ios-press min-h-[28px] px-2.5 rounded-full inline-flex items-center gap-1.5 text-[12px] font-semibold transition-colors",
                onlyAttention
                  ? "bg-[var(--ios-orange)] text-white"
                  : "bg-[rgba(255,149,0,0.14)] text-[var(--ios-orange)]"
              )}
            >
              <span>需你处理</span>
              <span className="tabular-nums">{attentionCount}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );

  const [slowListLoad, setSlowListLoad] = useState(false);
  const syncStageText =
    relayConnected === false
      ? "正在连接加密中继服务…"
      : !online
        ? `正在连接「${deviceLabel}」…`
        : "正在同步项目与最新对话…";

  const skeleton = (
    <section className={cx(sectionMx, "mt-3 space-y-3")} aria-busy="true" aria-label="正在加载对话">
      <div className="flex flex-col items-center gap-2 pt-1">
        <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] ios-footnote text-[var(--label-2)]">
          <Loader2 className="w-3.5 h-3.5 text-[var(--ios-blue)] animate-spin shrink-0" />
          <span>{slowListLoad ? "连接较慢，仍在后台重连…" : syncStageText}</span>
        </span>
        {slowListLoad && onRetryLink && (
          <button
            type="button"
            onClick={onRetryLink}
            className="ios-press min-h-[36px] px-3.5 rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] text-[12.5px] font-semibold"
          >
            立即重试
          </button>
        )}
      </div>
      <div className="rounded-[13px] bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] px-1 py-1">
        <div className="px-2.5 pb-1 pt-2">
          <span className="block h-3 w-24 rounded agy-skeleton" />
        </div>
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="flex items-stretch min-h-[56px]">
            <span className="w-[18px] shrink-0" />
            <span className="flex-1 min-w-0 py-2.5 pr-3.5 flex flex-col justify-center gap-2">
              <span className="flex items-center gap-3">
                <span
                  className="h-[14px] rounded-full agy-skeleton"
                  style={{ width: `${[62, 48, 70, 55, 40, 66][i]}%` }}
                />
                <span className="ml-auto h-[12px] w-9 rounded-full agy-skeleton" />
              </span>
              <span
                className="h-[12px] rounded-full agy-skeleton"
                style={{ width: `${[38, 52, 30, 44, 58, 34][i]}%` }}
              />
            </span>
          </div>
        ))}
      </div>
    </section>
  );

  const emptyFootnote = hasQuery
    ? `没有与“${query.trim()}”匹配的对话`
    : tab === "unread"
      ? "所有对话都已读"
      : tab === "starred"
        ? "长按对话并选择“收藏”即可在这里找到"
        : tab === "archived"
          ? "向左轻扫对话即可归档"
          : "轻点上方的“新建对话”开始一段对话";

  const emptyState = (
    <div className="flex flex-col items-center text-center px-10 pt-16 pb-10 ios-anim-fade">
      <MessagesSquare className="w-[52px] h-[52px] text-[var(--label-3)]" strokeWidth={1.5} />
      <div className="mt-4 ios-title3 text-[var(--label)]">暂无对话</div>
      <div className="mt-1.5 ios-footnote text-[var(--label-2)] max-w-[260px]">{emptyFootnote}</div>
      {!hasQuery && tab === "all" && (
        <IOSButton
          variant="tinted"
          size="sm"
          className="mt-5"
          disabled={creatingProject !== null}
          onClick={handleCompose}
        >
          <SquarePen className="w-[15px] h-[15px]" />
          新建对话
        </IOSButton>
      )}
    </div>
  );

  const groupSections = groups.map((g, gIdx) => {
    const expanded = isGroupExpanded(g, gIdx);
    const canFoldSessions = !hasQuery && g.sessions.length > DEFAULT_VISIBLE_SESSIONS;
    const isShowingAll = !canFoldSessions || Boolean(showAllByGroup[g.key]);

    let visibleSessions = g.sessions;
    let hiddenSessions: SessionSummary[] = [];
    if (!isShowingAll) {
      const vis: SessionSummary[] = [];
      const hid: SessionSummary[] = [];
      g.sessions.forEach((s, idx) => {
        if (
          idx < DEFAULT_VISIBLE_SESSIONS ||
          s.sessionId === activeSessionId ||
          Boolean(s.running)
        ) {
          vis.push(s);
        } else {
          hid.push(s);
        }
      });
      visibleSessions = vis;
      hiddenSessions = hid;
    }
    const hiddenUnreadCount = hiddenSessions.filter((s) =>
      isSessionUnread(s, effectiveReadingId)
    ).length;
    const showFoldRow = canFoldSessions && (!isShowingAll ? hiddenSessions.length > 0 : true);

    return (
      <section key={g.key} className={cx(sectionMx, gIdx === 0 ? "mt-0.5" : "mt-3.5")}>
        <div className="flex items-center h-8 px-1.5 mb-1">
          <button
            type="button"
            onClick={() => toggleGroup(g.key, expanded)}
            aria-expanded={expanded}
            title={g.cwd}
            className="flex-1 min-w-0 h-full flex items-center gap-1.5 text-left"
          >
            <Folder className="w-[13.5px] h-[13.5px] text-[var(--label-2)] shrink-0" strokeWidth={2} />
            <span className="truncate text-[13px] leading-[18px] font-semibold text-[var(--label-2)]">
              {g.name}
            </span>
            {online && g.hasRunning ? (
              <span
                aria-label="有对话运行中"
                className="w-[6px] h-[6px] rounded-full bg-[var(--ios-green)] animate-pulse shrink-0"
              />
            ) : g.hasUnread ? (
              <span aria-label="有未读" className="w-[6px] h-[6px] rounded-full bg-[var(--ios-blue)] shrink-0" />
            ) : null}
            <span className="text-[12px] text-[var(--label-3)] tabular-nums shrink-0">
              {g.sessions.length}
            </span>
            <ChevronDown
              className={cx(
                "ml-auto w-[15px] h-[15px] text-[var(--label-2)] shrink-0 transition-transform duration-200",
                !expanded && "-rotate-90"
              )}
              strokeWidth={2.2}
            />
          </button>
          <button
            type="button"
            disabled={creatingProject !== null}
            aria-label={`在「${g.name}」下新建对话`}
            title={`在「${g.name}」下新建对话`}
            onClick={() => void createIn(g.cwd, g.projectId, g.name)}
            className="ios-press w-8 h-8 rounded-full flex items-center justify-center text-[var(--label-2)] active:bg-[var(--fill-3)] disabled:opacity-35 shrink-0"
          >
            {creatingProject === g.cwd ? (
              <Loader2 className="w-[16px] h-[16px] animate-spin" />
            ) : (
              <Plus className="w-[17px] h-[17px]" strokeWidth={2.1} />
            )}
          </button>
        </div>

        {expanded && (
          <div className="rounded-[14px] bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] shadow-[0_1px_2px_rgba(15,23,42,0.03)] overflow-hidden">
            {visibleSessions.map((s, rowIdx) => {
              const unread = isSessionUnread(s, effectiveReadingId);
              const isSelected = Boolean(activeSessionId) && s.sessionId === activeSessionId;
              return (
                <SessionRow
                  key={s.sessionId}
                  session={s}
                  unread={unread}
                  needsApproval={Boolean(pendingApprovalSessionIds?.has(s.sessionId))}
                  searchSnippet={activeSnippets[s.sessionId]}
                  activity={activity.byId.get(s.sessionId)}
                  online={online}
                  highlighted={isSelected}
                  showTopHairline={rowIdx > 0}
                  onOpen={() => openSession(s)}
                  onOpenSideQuestion={(sqId, sqTitle) => {
                    onSelectSideQuestion?.(sqId, sqTitle, s);
                    if (isOverlay) onClose();
                  }}
                  onOpenMenu={(anchor, align) => setMenu({ sessionId: s.sessionId, anchor, align })}
                  onToggleUnread={() => toggleUnread(s)}
                  onTogglePin={() => togglePin(s)}
                  onToggleArchive={() => toggleArchive(s)}
                  onRequestDelete={() => setConfirmDeleteId(s.sessionId)}
                />
              );
            })}
            {showFoldRow && (
              <>
                <div className="ios-sep ml-[30px] mr-3" aria-hidden />
                <button
                  type="button"
                  onClick={() =>
                    setShowAllByGroup((prev) => ({ ...prev, [g.key]: !isShowingAll }))
                  }
                  className="ios-row-press w-full min-h-[38px] pl-[28px] pr-3 inline-flex items-center justify-between gap-2 text-left text-[13px] font-medium text-[var(--ios-blue)]"
                >
                  {!isShowingAll ? (
                    <>
                      <span>
                        展开其余 {hiddenSessions.length} 个对话
                        {hiddenUnreadCount > 0 ? `（${hiddenUnreadCount} 条未读）` : ""}
                      </span>
                      <ChevronDown className="w-[15px] h-[15px] shrink-0" strokeWidth={2.2} />
                    </>
                  ) : (
                    <>
                      <span>收起，仅显示最近 {DEFAULT_VISIBLE_SESSIONS} 条</span>
                      <ChevronDown className="w-[15px] h-[15px] shrink-0 rotate-180" strokeWidth={2.2} />
                    </>
                  )}
                </button>
              </>
            )}
          </div>
        )}
      </section>
    );
  });

  const cliToggle =
    cliTempCount > 0 ? (
      <div className="flex justify-center pt-5">
        <button
          type="button"
          onClick={() => setShowCliTemp((v) => !v)}
          title="显示或隐藏无标题的 CLI 临时探测会话"
          className="ios-press min-h-[44px] px-4 ios-footnote text-[var(--ios-blue)] tabular-nums"
        >
          {showCliTemp ? `隐藏 CLI 临时会话（${cliTempCount}）` : `显示 CLI 临时会话（${cliTempCount}）`}
        </button>
      </div>
    ) : null;

  /* ---------------- usage footer ---------------- */
  const usageFooter = onOpenUsage ? (
    <div
      className="absolute bottom-0 inset-x-0 z-20 ios-glass-grouped ios-hairline-t"
      style={{
        paddingBottom: isSidebar ? undefined : "env(safe-area-inset-bottom, 0px)"
      }}
    >
      <button
        type="button"
        onClick={() => {
          if (isOverlay) onClose();
          onOpenUsage();
        }}
        className="ios-row-press w-full h-12 px-4 flex items-center gap-2 text-left"
      >
        <BarChart3 className="w-[19px] h-[19px] text-[var(--ios-blue)] shrink-0" strokeWidth={2} />
        <span className="ios-subhead text-[var(--label)] shrink-0">用量</span>
        <span className="flex-1 min-w-0 flex items-center justify-end gap-1.5 overflow-hidden">
          {quotaPills.length > 0 ? (
            quotaPills.slice(0, isSidebar ? 2 : 3).map((p) => (
              <span
                key={p.id}
                className="inline-flex items-center gap-1 h-6 px-2 rounded-full bg-[var(--fill-3)] text-[12px] text-[var(--label-2)] tabular-nums whitespace-nowrap shrink-0"
              >
                <span className="w-[6px] h-[6px] rounded-full" style={{ background: p.dotColor }} />
                <span>{p.label}</span>
                <span className="font-semibold text-[var(--label)]">{p.pct}%</span>
              </span>
            ))
          ) : (
            <span className="ios-footnote text-[var(--label-2)] inline-flex items-center gap-1.5">
              {loadingUsage && <Loader2 className="w-[13px] h-[13px] animate-spin" />}
              {loadingUsage ? "同步中" : "查看明细"}
            </span>
          )}
        </span>
        <ChevronRight className="w-[17px] h-[17px] text-[var(--label-3)] shrink-0" strokeWidth={2.4} />
      </button>
    </div>
  ) : null;

  const topPad = isSidebar ? "48px" : "calc(env(safe-area-inset-top, 0px) + 48px)";
  const bottomPad = onOpenUsage
    ? isSidebar
      ? "64px"
      : "calc(env(safe-area-inset-bottom, 0px) + 68px)"
    : isSidebar
      ? "16px"
      : "calc(env(safe-area-inset-bottom, 0px) + 24px)";

  const showSkeleton = (loading || relayConnected === false) && groups.length === 0 && !activeRevoked;
  useEffect(() => {
    if (!showSkeleton) {
      setSlowListLoad(false);
      return;
    }
    const timer = window.setTimeout(() => setSlowListLoad(true), 8_000);
    return () => window.clearTimeout(timer);
  }, [showSkeleton]);
  const showEmpty = !showSkeleton && groups.length === 0;

  // The inbox is a shortcut; project order, search and filter results stay intact.
  const triageZone = !hasQuery && tab === "all" && online && viewMode === "project" && !onlyAttention && (
    activity.byId.size > 0 || activity.missingApprovals > 0
  ) ? (
    <div className={cx(sectionMx, "mb-3")}>
      <ActivityInbox groups={activity.groups} onOpen={openSession} />
      {activity.missingApprovals > 0 && (
        <p role="status" className="px-2 pt-2 text-[12px] text-[var(--ios-orange)]">
          另有 {activity.missingApprovals} 个会话等待批准，请在对话页查看审批卡片
        </p>
      )}
    </div>
  ) : null;

  const statusSections =
    !hasQuery && tab === "all" && viewMode === "status"
      ? statusGroups.map((sg, sgIdx) => (
          <section key={sg.key} className={cx(sectionMx, sgIdx === 0 ? "mt-0.5" : "mt-3.5")}>
            <div className="flex items-center gap-1.5 h-7 px-1.5 mb-1">
              <span className={cx("w-[7px] h-[7px] rounded-full shrink-0", sg.dot)} aria-hidden />
              <span className="text-[13px] leading-[18px] font-semibold text-[var(--label-2)]">
                {sg.label}
              </span>
              <span className="text-[12px] text-[var(--label-3)] tabular-nums shrink-0">
                {sg.sessions.length}
              </span>
            </div>
            <div className="rounded-[14px] bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] shadow-[0_1px_2px_rgba(15,23,42,0.03)] overflow-hidden">
              {sg.sessions.map((s, rowIdx) => {
                const unread = isSessionUnread(s, effectiveReadingId);
                const isSelected = Boolean(activeSessionId) && s.sessionId === activeSessionId;
                return (
                  <SessionRow
                    key={s.sessionId}
                    session={s}
                    unread={unread}
                    needsApproval={Boolean(pendingApprovalSessionIds?.has(s.sessionId))}
                    searchSnippet={activeSnippets[s.sessionId]}
                    activity={activity.byId.get(s.sessionId)}
                    online={online}
                    highlighted={isSelected}
                    showTopHairline={rowIdx > 0}
                    onOpen={() => openSession(s)}
                    onOpenSideQuestion={(sqId, sqTitle) => {
                      onSelectSideQuestion?.(sqId, sqTitle, s);
                      if (isOverlay) onClose();
                    }}
                    onToggleUnread={() => toggleUnread(s)}
                    onTogglePin={() => togglePin(s)}
                    onToggleArchive={() => toggleArchive(s)}
                    onRequestDelete={() => setConfirmDeleteId(s.sessionId)}
                    onOpenMenu={(anchor, align) =>
                      setMenu({ sessionId: s.sessionId, anchor, align })
                    }
                  />
                );
              })}
            </div>
          </section>
        ))
      : null;

  const panelBody = (
    <div
      className={cx(
        "relative h-full flex flex-col bg-[var(--bg-grouped)] overflow-hidden",
        isSidebar ? "w-[320px] shrink-0" : isOverlay ? "w-[86%] max-w-sm shadow-2xl" : "w-full"
      )}
    >
      {navBar}

      <div
        ref={scrollRef}
        onScroll={(e) => {
          const next = e.currentTarget.scrollTop > 4;
          if (next !== collapsed) setCollapsed(next);
        }}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain"
        style={{ paddingTop: topPad, paddingBottom: bottomPad }}
      >
        {searchField}
        {filterControl}
        {!showSkeleton && groups.length > 0 && (loading || relayConnected === false) && !activeRevoked && (
          <div className={cx(sectionMx, "mb-2.5 flex items-center justify-center")}>
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] text-[12px] text-[var(--label-2)]">
              <Loader2 className="w-3 h-3 text-[var(--ios-blue)] animate-spin shrink-0" />
              <span>{syncStageText}</span>
            </span>
          </div>
        )}
        {triageZone}

        {allDevicesMode ? (
          <section className={cx(sectionMx, "mt-0.5")}>
            <div className="flex items-center justify-between h-7 px-1.5 mb-1">
              <span className="text-[13px] leading-[18px] font-semibold text-[var(--label-2)]">
                全部设备聚合（{aggregatedSessions.length}）
              </span>
              {onSetAllDevicesMode && (
                <button
                  type="button"
                  onClick={() => onSetAllDevicesMode(false)}
                  className="ios-press text-[12px] font-medium text-[var(--ios-blue)]"
                >
                  切回单设备
                </button>
              )}
            </div>
            {(() => {
              const filteredAll = aggregatedSessions
                .filter((item) => {
                  const q = query.trim().toLowerCase();
                  if (!q) return true;
                  return (
                    (item.session.title || "").toLowerCase().includes(q) ||
                    (item.session.projectName || "").toLowerCase().includes(q) ||
                    item.deviceName.toLowerCase().includes(q)
                  );
                })
                .filter((item) => (!onlyAttention ? true : item.needsApproval));
              if (filteredAll.length === 0) {
                return (
                  <div className="rounded-[14px] bg-[var(--bg-grouped-2)] px-4 py-8 text-center ios-footnote text-[var(--label-2)]">
                    {aggregatedSessions.length === 0
                      ? "各电脑暂无可展示的对话记录"
                      : "没有匹配的跨设备对话"}
                  </div>
                );
              }
              const visibleAll = filteredAll.slice(0, allDevicesLimit);
              return (
                <div className="rounded-[14px] bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] overflow-hidden">
                  {visibleAll.map((item, idx) => (
                    <button
                      key={`${item.deviceId}::${item.session.sessionId}`}
                      type="button"
                      onClick={() => {
                        onSetAllDevicesMode?.(false);
                        onSelectAggregatedSession?.(item.deviceId, item.session);
                        if (isOverlay) onClose();
                      }}
                      className={cx(
                        "ios-row-press w-full px-3.5 py-2.5 flex items-center gap-2.5 text-left",
                        idx > 0 && "border-t-[0.5px] border-[var(--separator)]"
                      )}
                    >
                      <span
                        className={cx(
                          "w-2 h-2 rounded-full shrink-0",
                          item.needsApproval
                            ? "bg-[var(--ios-orange)]"
                            : item.session.running
                              ? "bg-[var(--ios-green)] animate-pulse"
                              : item.online
                                ? "bg-[var(--ios-blue)]"
                                : "bg-[var(--ios-gray)]"
                        )}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block text-[14.5px] font-medium text-[var(--label)] truncate">
                          {item.session.title || "未命名对话"}
                        </span>
                        <span className="mt-0.5 flex items-center gap-1.5 min-w-0 text-[11.5px] text-[var(--label-2)]">
                          <span className="px-1.5 py-[1px] rounded-full bg-[var(--fill-3)] text-[10.5px] font-medium shrink-0">
                            {item.deviceName}
                          </span>
                          {item.session.projectName && (
                            <span className="truncate">{item.session.projectName}</span>
                          )}
                        </span>
                      </span>
                      {item.needsApproval ? (
                        <span className="shrink-0 px-2 h-5 rounded-full bg-[rgba(255,149,0,0.16)] text-[var(--ios-orange)] text-[11px] font-semibold inline-flex items-center">
                          待审批
                        </span>
                      ) : item.session.running ? (
                        <span className="shrink-0 px-2 h-5 rounded-full bg-[rgba(52,199,89,0.14)] text-[var(--ios-green)] text-[11px] font-semibold inline-flex items-center">
                          运行中
                        </span>
                      ) : null}
                    </button>
                  ))}
                  {filteredAll.length > visibleAll.length && (
                    <button
                      type="button"
                      onClick={() => setAllDevicesLimit((n) => n + 60)}
                      className="ios-row-press w-full min-h-[44px] text-[13px] font-medium text-[var(--ios-blue)] border-t-[0.5px] border-[var(--separator)]"
                    >
                      展开更多（剩余 {filteredAll.length - visibleAll.length} 条）
                    </button>
                  )}
                </div>
              );
            })()}
          </section>
        ) : (
          <>
            {showSkeleton && skeleton}
            {showEmpty && emptyState}
            {statusSections ?? groupSections}
          </>
        )}
        {cliToggle}
      </div>

      {usageFooter}

      {isSidebar && (
        <span
          aria-hidden
          className="absolute top-0 right-0 bottom-0 w-[0.5px] z-30 bg-[var(--separator)]"
        />
      )}
    </div>
  );

  /* ---------------- sheets & menus (portals) ---------------- */
  const overlays = (
    <>
      <GlassMenu
        open={Boolean(deviceMenuAnchor && canOpenDeviceMenu)}
        onClose={() => setDeviceMenuAnchor(null)}
        anchor={deviceMenuAnchor}
        align="left"
        width={268}
        header={
          devices.length > 1
            ? `切换受控电脑（${devices.length} 台）`
            : "受控电脑"
        }
        items={deviceSwitcherItems}
      />

      <GlassMenu
        open={Boolean(menu && menuSession)}
        onClose={() => setMenu(null)}
        anchor={menu?.anchor ?? null}
        align={menu?.align ?? "right"}
        header={menuSession ? <span className="block truncate">{menuSession.title}</span> : undefined}
        items={menuItems}
      />

      <IOSSheet
        open={Boolean(renamingId)}
        onClose={() => setRenamingId(null)}
        title="重命名对话"
        grouped
        maxHeight="70dvh"
        left={<SheetTextButton onClick={() => setRenamingId(null)}>取消</SheetTextButton>}
        right={
          <SheetTextButton bold onClick={submitRename}>
            完成
          </SheetTextButton>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitRename();
          }}
          className="pt-3"
        >
          <ListSection footer="留空并完成即可恢复默认标题。桌面端将同步更新。">
            <div className="flex items-center min-h-[44px] pl-4 pr-2">
              <input
                type="text"
                autoFocus
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                placeholder={renameSession?.title || "对话标题"}
                enterKeyHint="done"
                className="flex-1 min-w-0 h-11 bg-transparent outline-none border-0 text-[17px] tracking-[-0.02em] text-[var(--label)] placeholder:text-[var(--label-3)]"
              />
              {renameDraft && (
                <button
                  type="button"
                  aria-label="清除"
                  onClick={() => setRenameDraft("")}
                  className="w-8 h-8 flex items-center justify-center shrink-0"
                >
                  <span className="w-[17px] h-[17px] rounded-full bg-[var(--label-3)] flex items-center justify-center">
                    <X className="w-[11px] h-[11px] text-[var(--bg-grouped-2)]" strokeWidth={3.2} />
                  </span>
                </button>
              )}
            </div>
          </ListSection>
          <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
        </form>
      </IOSSheet>

      <IOSSheet
        open={Boolean(confirmDeleteId)}
        onClose={() => {
          if (!deletingId) setConfirmDeleteId(null);
        }}
        grouped
        maxHeight="60dvh"
      >
        <div className="px-4 pt-2">
          <div className="text-center px-4 pb-4">
            <div className="ios-headline text-[var(--label)]">删除这个对话？</div>
            <div className="mt-1 ios-footnote text-[var(--label-2)]">
              {deleteSession ? `“${deleteSession.title}”` : "此对话"}
              将被永久删除，桌面端同步删除，无法撤销。
            </div>
          </div>
          <div className="space-y-2">
            <IOSButton
              variant="destructive"
              disabled={Boolean(deletingId)}
              onClick={() => void confirmDelete()}
            >
              {deletingId ? (
                <Loader2 className="w-[18px] h-[18px] animate-spin" />
              ) : (
                <Trash2 className="w-[18px] h-[18px]" />
              )}
              确认删除
            </IOSButton>
            <IOSButton
              variant="gray"
              disabled={Boolean(deletingId)}
              onClick={() => setConfirmDeleteId(null)}
            >
              取消
            </IOSButton>
          </div>
        </div>
      </IOSSheet>

      <IOSSheet
        open={projectPickerOpen}
        onClose={() => setProjectPickerOpen(false)}
        title={
          createProjectMode
            ? "新建项目"
            : browseProjectMode
              ? "浏览电脑文件夹"
              : "新建对话到…"
        }
        grouped
        maxHeight="80dvh"
        left={
          createProjectMode || browseProjectMode ? (
            <SheetTextButton
              disabled={creatingNewProject}
              onClick={() => {
                setCreateProjectMode(false);
                setBrowseProjectMode(false);
                setCreateProjectError(null);
              }}
            >
              返回
            </SheetTextButton>
          ) : (
            <SheetTextButton onClick={() => setProjectPickerOpen(false)}>取消</SheetTextButton>
          )
        }
        right={
          createProjectMode ? (
            <SheetTextButton
              bold
              disabled={creatingNewProject || !newProjectName.trim() || !selectedParentDir}
              onClick={() => void handleSubmitCreateProject()}
            >
              {creatingNewProject ? "创建中…" : "创建"}
            </SheetTextButton>
          ) : undefined
        }
      >
        <div className="pt-2 pb-2">
          {browseProjectMode ? (
            <DirectoryBrowserPanel
              client={client}
              activeDeviceId={activeDeviceId}
              deviceOnline={Boolean(deviceOnline)}
              initialPath={selectedCwd || defaultCwd || workspaceRoots[0] || ""}
              onSelectDirectory={async (dir, pid, pname) => {
                setSelectedCwd(dir);
                try {
                  await createIn(dir, pid, pname);
                } finally {
                  setProjectPickerOpen(false);
                }
              }}
            />
          ) : createProjectMode ? (
            <>
              <ListSection
                header="项目名称"
                footer={
                  createProjectError ? (
                    <span className="text-[var(--ios-red)]">{createProjectError}</span>
                  ) : (
                    "将在所选存放位置下创建同名文件夹，并自动允许移动端浏览该目录文件。"
                  )
                }
              >
                <div className="ios-list-row flex items-center pl-4 min-h-[44px]">
                  <span className="ios-list-row-body flex-1 min-w-0 flex items-center gap-2 pr-3 self-stretch">
                    <input
                      type="text"
                      autoFocus
                      value={newProjectName}
                      onChange={(e) => {
                        setNewProjectName(e.target.value);
                        if (createProjectError) setCreateProjectError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleSubmitCreateProject();
                        }
                      }}
                      placeholder="输入新项目文件夹名"
                      disabled={creatingNewProject}
                      className="flex-1 min-w-0 h-[44px] bg-transparent text-[17px] text-[var(--label)] placeholder:text-[var(--label-3)] outline-none"
                    />
                  </span>
                </div>
              </ListSection>

              <ListSection
                header="存放位置"
                footer={
                  selectedParentDir
                    ? `将创建目录：${joinPreviewPath(
                        selectedParentDir,
                        newProjectName.trim() || "<项目名>"
                      )}`
                    : undefined
                }
              >
                {parentDirOptions.map((dir) => {
                  const dirTitle = pathTail(dir, 1) || dir;
                  const selected = dir === selectedParentDir;
                  return (
                    <ListRow
                      key={dir}
                      icon={<Folder className="w-[17px] h-[17px]" strokeWidth={2.2} />}
                      iconBg={selected ? "bg-[var(--ios-blue)]" : "bg-[var(--ios-gray)]"}
                      title={dirTitle}
                      subtitle={dir}
                      disabled={creatingNewProject}
                      accessory={
                        selected ? (
                          <Check className="w-[17px] h-[17px] text-[var(--ios-blue)] shrink-0" />
                        ) : undefined
                      }
                      onClick={() => setSelectedParentDir(dir)}
                    />
                  );
                })}
              </ListSection>
            </>
          ) : (
            <>
              {(onCreateProject && parentDirOptions.length > 0) || deviceOnline ? (
                <ListSection>
                  {onCreateProject && parentDirOptions.length > 0 && (
                    <ListRow
                      icon={<FolderPlus className="w-[17px] h-[17px]" strokeWidth={2.2} />}
                      iconBg="bg-[var(--ios-green)]"
                      title="新建项目…"
                      subtitle="在电脑上创建新项目目录并开始对话"
                      disabled={creatingProject !== null}
                      chevron
                      onClick={() => {
                        setCreateProjectError(null);
                        setNewProjectName("");
                        setCreateProjectMode(true);
                      }}
                    />
                  )}
                  <ListRow
                    icon={<Folder className="w-[17px] h-[17px]" strokeWidth={2.2} />}
                    iconBg="bg-[var(--ios-indigo)]"
                    title="浏览电脑文件夹…"
                    subtitle="选择任意目录、切换分支或创建隔离工作树"
                    disabled={creatingProject !== null || !deviceOnline}
                    chevron
                    onClick={() => {
                      setCreateProjectMode(false);
                      setBrowseProjectMode(true);
                    }}
                  />
                </ListSection>
              ) : null}
              {createOptions.length === 0 ? (
                <div className="px-8 py-10 text-center ios-footnote text-[var(--label-2)]">
                  暂无可用项目目录
                </div>
              ) : (
                <ListSection header="选择项目" footer="新对话将在所选项目目录下启动。">
                  {createOptions.map((opt) => (
                    <ListRow
                      key={opt.cwd}
                      icon={<Folder className="w-[17px] h-[17px]" strokeWidth={2.2} />}
                      iconBg="bg-[var(--ios-blue)]"
                      title={opt.projectName}
                      subtitle={opt.cwd}
                      disabled={creatingProject !== null}
                      accessory={
                        creatingProject === opt.cwd ? (
                          <Loader2 className="w-[17px] h-[17px] text-[var(--label-2)] animate-spin shrink-0" />
                        ) : opt.cwd === selectedCwd ? (
                          <span className="ios-footnote text-[var(--label-2)] shrink-0">上次</span>
                        ) : undefined
                      }
                      chevron
                      onClick={async () => {
                        setSelectedCwd(opt.cwd);
                        try {
                          await createIn(opt.cwd, opt.projectId, opt.projectName);
                        } finally {
                          setProjectPickerOpen(false);
                        }
                      }}
                    />
                  ))}
                </ListSection>
              )}
            </>
          )}
        </div>
      </IOSSheet>
    </>
  );

  if (mode === "sidebar" || mode === "page") {
    return (
      <>
        {panelBody}
        {overlays}
      </>
    );
  }

  return (
    <div className="fixed inset-0 z-40 flex">
      {panelBody}
      <div className="flex-1 bg-black/35 ios-anim-fade" onClick={onClose} aria-hidden />
      {overlays}
    </div>
  );
}

/**
 * Wrapper around the shared long-press hook that separates DOM handlers from
 * `consumeClick` so they can be spread onto a button.
 */
function useLongPressSafe(cb: () => void) {
  const lp = useLongPress(() => cb());
  const { consumeClick, ...handlers } = lp;
  return { handlers, consumeClick };
}
