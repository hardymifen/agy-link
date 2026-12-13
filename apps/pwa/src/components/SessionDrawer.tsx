import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ModelUsageReport, SessionMeta, SessionSummary } from "@agy-link/protocol";
import {
  Archive,
  ArchiveRestore,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Folder,
  FolderPlus,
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
import type { AgyLinkClient } from "../store/link-client";
import {
  GlassMenu,
  IOSButton,
  IOSSheet,
  ListRow,
  ListSection,
  SheetTextButton,
  SwipeableRow,
  cx,
  useLongPress,
  type GlassMenuItem,
  type SwipeAction
} from "./ios";
import { acquireTopOverlay } from "../utils/top-surface";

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
  /** Conversations with an approval request that is waiting for an answer. */
  pendingApprovalSessionIds?: ReadonlySet<string>;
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
  highlighted: boolean;
  hoverOnlyMore: boolean;
  onOpen: () => void;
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
  highlighted,
  hoverOnlyMore,
  onOpen,
  onOpenMenu,
  onToggleUnread,
  onTogglePin,
  onToggleArchive,
  onRequestDelete
}: SessionRowProps) {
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
  const hasBackgroundActivity = subCount > 0 || taskCount > 0;
  const secondary: ReactNode[] = [];
  if (needsApproval) {
    secondary.push(
      <span key="perm" className="text-[var(--ios-orange)] font-semibold">
        等你批准
      </span>
    );
  }
  if (s.running) {
    secondary.push(
      <span key="run" className="text-[var(--ios-green)] font-medium">
        运行中
      </span>
    );
  }
  if (subCount > 0) {
    secondary.push(
      <span
        key="sub"
        className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-full bg-[rgba(88,86,214,0.14)] dark:bg-[rgba(94,92,230,0.25)] text-[var(--ios-indigo)] font-semibold text-[11px] leading-[15px]"
      >
        <span className="w-1.5 h-1.5 rounded-full bg-[var(--ios-indigo)] animate-pulse" />
        {subCount} 个子代理运行中
      </span>
    );
  }
  if (taskCount > 0) {
    secondary.push(
      <span key="task" className="text-[var(--ios-blue)] font-medium">
        {taskCount} 后台任务
      </span>
    );
  }
  secondary.push(
    <span key="time" className="tabular-nums">
      {formatListTime(s.updatedAt)}
    </span>
  );
  if (s.isCliTemp) secondary.push(<span key="cli">CLI 临时会话</span>);
  const tail = pathTail(s.cwd || s.projectPath);
  if (tail) secondary.push(<span key="path">{tail}</span>);
  const tok = formatTokens(s.meta.totalTokens);
  if (tok) secondary.push(<span key="tok" className="tabular-nums">{tok}</span>);

  return (
    <SwipeableRow leadingActions={leading} trailingActions={trailing} className="rounded-xl">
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
          "group relative flex items-center min-h-[56px] rounded-xl select-none cursor-default outline-none transition-colors",
          "focus-visible:bg-[var(--fill-4)]",
          highlighted ? "bg-[var(--accent-soft)]" : "ios-row-press"
        )}
        style={{ WebkitTouchCallout: "none" }}
      >
        {/* Leading status slot: one small mark per row, in a fixed column */}
        <span className="w-[26px] shrink-0 flex items-center justify-center" aria-hidden>
          {needsApproval ? (
            <ShieldAlert className="w-[15px] h-[15px] text-[var(--ios-orange)]" strokeWidth={2.4} />
          ) : s.running ? (
            <span className="w-2 h-2 rounded-full bg-[var(--ios-green)] animate-pulse" />
          ) : unread ? (
            <span className="w-2 h-2 rounded-full bg-[var(--ios-blue)]" />
          ) : hasBackgroundActivity ? (
            <span className="w-2 h-2 rounded-full bg-[var(--ios-indigo)] animate-pulse" />
          ) : null}
        </span>

        <span className="flex-1 min-w-0 flex items-center gap-0.5 py-2 pr-1">
          <span className="flex-1 min-w-0">
            <span className="flex items-center gap-1.5 min-w-0">
              <span
                className={cx(
                  "min-w-0 truncate text-[15.5px] leading-[21px] text-[var(--label)]",
                  unread ? "font-semibold" : "font-normal"
                )}
              >
                {s.title}
              </span>
              {s.meta.pinned && (
                <Pin
                  className="w-[12px] h-[12px] text-[var(--label-3)] -rotate-45 shrink-0"
                  strokeWidth={2.4}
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
            {searchSnippet && (
              <span className="mt-[1px] block text-[12.5px] leading-[17px] text-[var(--ios-blue)] line-clamp-1">
                {searchSnippet}
              </span>
            )}
            <span className="mt-[1px] flex items-center min-w-0 text-[12.5px] leading-[17px] text-[var(--label-2)]">
              <span className="truncate">
                {secondary.map((node, i) => (
                  <span key={i}>
                    {i > 0 && <span className="text-[var(--label-3)]"> · </span>}
                    {node}
                  </span>
                ))}
              </span>
            </span>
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
              "ios-press shrink-0 w-10 h-10 rounded-full flex items-center justify-center text-[var(--label-2)] active:bg-[var(--fill-3)]",
              hoverOnlyMore &&
                "[@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
            )}
          >
            <Ellipsis className="w-[18px] h-[18px]" strokeWidth={2.2} />
          </button>
        </span>
      </div>
    </SwipeableRow>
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
  pendingApprovalSessionIds
}: SessionDrawerProps) {
  const effectiveReadingId =
    readingSessionId !== undefined ? readingSessionId : activeSessionId;

  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [tab, setTab] = useState<FilterTab>("all");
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
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [createProjectMode, setCreateProjectMode] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [selectedParentDir, setSelectedParentDir] = useState("");
  const [creatingNewProject, setCreatingNewProject] = useState(false);
  const [createProjectError, setCreateProjectError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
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
    setRenamingId(null);
    setConfirmDeleteId(null);
    setProjectPickerOpen(false);
    setCreateProjectMode(false);
    setNewProjectName("");
    setCreateProjectError(null);
    setQuery("");
  }, [activeDeviceId]);

  useEffect(() => {
    if (!projectPickerOpen) {
      setCreateProjectMode(false);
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

  const groups = useMemo<ProjectGroup[]>(() => {
    const map = new Map<string, ProjectGroup>();
    for (const s of filtered) {
      const name = s.projectName || "未分类项目";
      const cwd = s.projectPath || s.cwd || defaultCwd;
      const pid =
        s.projectId && s.projectId !== "default-cli-project" ? s.projectId : undefined;
      const key = pid ? `pid:${pid}` : `name:${name}:${cwd}`;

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
    list.sort((a, b) => {
      if (a.hasRunning !== b.hasRunning) return a.hasRunning ? -1 : 1;
      if (a.hasPinned !== b.hasPinned) return a.hasPinned ? -1 : 1;
      return b.latestAt.localeCompare(a.latestAt);
    });
    return list;
  }, [filtered, defaultCwd, effectiveReadingId]);

  // Auto-expand active project + top 3 projects by default
  const isGroupExpanded = (g: ProjectGroup, idx: number): boolean => {
    if (query.trim()) return true;
    if (g.key in expandedGroups) return expandedGroups[g.key];
    const containsActive = g.sessions.some((s) => s.sessionId === activeSessionId);
    if (containsActive) return true;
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
  const online = Boolean(deviceOnline) && relayConnected !== false;
  const deviceInitial = deviceName?.trim().charAt(0).toUpperCase() || "";

  const px = isSidebar ? "px-3" : "px-4";
  const iconButton =
    "ios-press w-10 h-10 rounded-full flex items-center justify-center text-[var(--label-2)] active:bg-[var(--fill-3)] shrink-0";

  // The bar says which computer this is and whether it is reachable; the list below is its
  // conversations, so it needs no title of its own.
  const deviceLabel = deviceName?.trim() || "对话";
  const deviceIdentity = (
    <>
      <span
        aria-hidden
        className="w-2.5 h-2.5 rounded-full shrink-0"
        style={{ background: online ? "var(--ios-green)" : "var(--ios-gray)" }}
      />
      <span className="min-w-0 truncate text-[17px] leading-[22px] font-semibold text-[var(--label)]">
        {deviceLabel}
      </span>
      {onOpenDevices && !online && (
        <span className="shrink-0 text-[12.5px] text-[var(--label-2)]">离线</span>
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
      <div className="h-12 pl-4 pr-1.5 flex items-center gap-1">
        {onOpenDevices ? (
          <button
            type="button"
            onClick={onOpenDevices}
            aria-label={deviceName ? `设备：${deviceName}（${online ? "在线" : "离线"}）` : "设备与设置"}
            title={deviceName ? `${deviceName} · ${online ? "在线" : "离线"}` : "设备与设置"}
            className="ios-press flex-1 min-w-0 h-full flex items-center gap-2 text-left"
          >
            {deviceIdentity}
          </button>
        ) : (
          <h2 className="flex-1 min-w-0 flex items-center gap-2">{deviceIdentity}</h2>
        )}
        {onOpenDevices && (
          <button
            type="button"
            onClick={onOpenDevices}
            aria-label="电脑与设置"
            title="电脑与设置"
            className={iconButton}
          >
            <Settings className="w-[20px] h-[20px]" strokeWidth={1.9} />
          </button>
        )}
        {isOverlay && (
          <button type="button" onClick={onClose} aria-label="关闭" title="关闭" className={iconButton}>
            <X className="w-[21px] h-[21px]" strokeWidth={2} />
          </button>
        )}
      </div>
    </header>
  );

  // The one thing most visits are for gets the one full-width button. A tap starts a
  // conversation in the current project; a long press, or the folder button beside it,
  // chooses the project first.
  const newConversation = (
    <div className={cx("flex items-center gap-2 pt-1 pb-3", px)}>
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
        className="ios-press flex-1 min-w-0 h-11 rounded-xl bg-[var(--label)] text-[var(--bg-system)] text-[15.5px] font-semibold flex items-center justify-center gap-2 disabled:opacity-45"
        style={{ WebkitTouchCallout: "none" }}
      >
        {creatingProject !== null ? (
          <Loader2 className="w-[18px] h-[18px] animate-spin" />
        ) : (
          <SquarePen className="w-[18px] h-[18px]" strokeWidth={2.1} />
        )}
        新建对话
      </button>
      <button
        type="button"
        onClick={() => setProjectPickerOpen(true)}
        disabled={creatingProject !== null}
        aria-label="新建到项目…"
        title="新建到项目…"
        className="ios-press w-11 h-11 rounded-xl bg-[var(--fill-3)] text-[var(--label)] flex items-center justify-center shrink-0 disabled:opacity-40"
      >
        <FolderPlus className="w-[19px] h-[19px]" strokeWidth={2} />
      </button>
    </div>
  );

  /* ---------------- list content ---------------- */
  const sectionMx = isSidebar ? "mx-1.5" : "mx-2";
  const hasQuery = Boolean(query.trim());
  const showSearchCancel = !isSidebar && (searchFocused || hasQuery);

  const searchField = (
    <div className={cx("flex items-center gap-2 pb-2.5", px)}>
      <label className="flex-1 min-w-0 h-10 rounded-xl bg-[var(--fill-3)] flex items-center gap-1.5 pl-2.5 pr-1 cursor-text focus-within:ring-2 focus-within:ring-[var(--ios-blue)]">
        <Search className="w-[17px] h-[17px] text-[var(--label-2)] shrink-0" strokeWidth={2.2} />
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
            <span className="w-[17px] h-[17px] rounded-full bg-[var(--label-3)] flex items-center justify-center">
              <X className="w-[11px] h-[11px] text-[var(--bg-grouped-2)]" strokeWidth={3.2} />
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
          className="ios-press h-9 pl-1 ios-body text-[var(--ios-blue)] shrink-0 ios-anim-fade"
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
    <div className={cx("flex gap-1.5 pb-2.5", px)} role="tablist" aria-label="筛选">
      {filterOptions.map((f) => {
        const on = tab === f.value;
        return (
          <button
            key={f.value}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => setTab(f.value)}
            className={cx(
              "ios-press h-9 px-3.5 rounded-full inline-flex items-center gap-1 text-[14px] whitespace-nowrap transition-colors",
              on
                ? "bg-[var(--ios-blue)] text-white font-semibold"
                : "bg-[var(--fill-3)] text-[var(--label-2)]"
            )}
          >
            {f.label}
            {f.badge ? (
              <span
                className={cx(
                  "min-w-[18px] h-[18px] px-1 rounded-full text-[12px] leading-[18px] font-semibold text-center tabular-nums",
                  on ? "bg-white/25 text-white" : "bg-[var(--ios-blue)] text-white"
                )}
              >
                {f.badge > 99 ? "99+" : f.badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );

  const skeleton = (
    <section className={cx(sectionMx, "mt-4")} aria-busy="true" aria-label="正在加载对话">
      <div className="px-2.5 pb-1.5 pt-1">
        <span className="block h-3 w-24 rounded agy-skeleton" />
      </div>
      <div>
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="flex items-stretch min-h-[56px]">
            <span className="w-[26px] shrink-0" />
            <span className="flex-1 min-w-0 py-2.5 pr-4 flex flex-col justify-center gap-2">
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
      <section key={g.key} className={cx(sectionMx, gIdx === 0 ? "mt-1" : expanded ? "mt-3" : "mt-0")}>
        <div className="flex items-center h-10">
          <button
            type="button"
            onClick={() => toggleGroup(g.key, expanded)}
            aria-expanded={expanded}
            title={g.cwd}
            className="flex-1 min-w-0 h-full pl-2.5 flex items-center gap-1.5 text-left"
          >
            <span className="truncate text-[13px] leading-[18px] font-semibold text-[var(--label)]">
              {g.name}
            </span>
            {g.hasRunning ? (
              <span
                aria-label="有对话运行中"
                className="w-[7px] h-[7px] rounded-full bg-[var(--ios-green)] animate-pulse shrink-0"
              />
            ) : g.hasUnread ? (
              <span aria-label="有未读" className="w-[7px] h-[7px] rounded-full bg-[var(--ios-blue)] shrink-0" />
            ) : null}
            <span className="ios-footnote text-[var(--label-3)] tabular-nums shrink-0">
              {g.sessions.length}
            </span>
            <ChevronDown
              className={cx(
                "ml-auto w-[16px] h-[16px] text-[var(--label-3)] shrink-0 transition-transform duration-200",
                !expanded && "-rotate-90"
              )}
              strokeWidth={2.4}
            />
          </button>
          <button
            type="button"
            disabled={creatingProject !== null}
            aria-label={`在「${g.name}」下新建对话`}
            title={`在「${g.name}」下新建对话`}
            onClick={() => void createIn(g.cwd, g.projectId, g.name)}
            className="ios-press w-10 h-10 rounded-full flex items-center justify-center text-[var(--label-2)] active:bg-[var(--fill-3)] disabled:opacity-35 shrink-0"
          >
            {creatingProject === g.cwd ? (
              <Loader2 className="w-[18px] h-[18px] animate-spin" />
            ) : (
              <Plus className="w-[19px] h-[19px]" strokeWidth={2.1} />
            )}
          </button>
        </div>

        {expanded && (
          <div className="flex flex-col gap-0.5">
            {visibleSessions.map((s) => {
              const unread = isSessionUnread(s, effectiveReadingId);
              return (
                <SessionRow
                  key={s.sessionId}
                  session={s}
                  unread={unread}
                  needsApproval={Boolean(pendingApprovalSessionIds?.has(s.sessionId))}
                  searchSnippet={activeSnippets[s.sessionId]}
                  highlighted={isSidebar && s.sessionId === activeSessionId}
                  hoverOnlyMore={isSidebar}
                  onOpen={() => openSession(s)}
                  onOpenMenu={(anchor, align) => setMenu({ sessionId: s.sessionId, anchor, align })}
                  onToggleUnread={() => toggleUnread(s)}
                  onTogglePin={() => togglePin(s)}
                  onToggleArchive={() => toggleArchive(s)}
                  onRequestDelete={() => setConfirmDeleteId(s.sessionId)}
                />
              );
            })}
            {showFoldRow && (
              <button
                type="button"
                onClick={() =>
                  setShowAllByGroup((prev) => ({ ...prev, [g.key]: !isShowingAll }))
                }
                className="ios-press self-start ml-[18px] min-h-[36px] px-2 rounded-lg inline-flex items-center gap-1 text-left text-[13.5px] text-[var(--ios-blue)] active:bg-[var(--fill-3)]"
              >
                {!isShowingAll ? (
                  <>
                    <span>
                      展开其余 {hiddenSessions.length} 个对话
                      {hiddenUnreadCount > 0 ? `（${hiddenUnreadCount} 条未读）` : ""}
                    </span>
                    <ChevronDown className="w-[15px] h-[15px] shrink-0" strokeWidth={2.4} />
                  </>
                ) : (
                  <>
                    <span>收起，仅显示最近 {DEFAULT_VISIBLE_SESSIONS} 条</span>
                    <ChevronDown className="w-[15px] h-[15px] shrink-0 rotate-180" strokeWidth={2.4} />
                  </>
                )}
              </button>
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

  const showSkeleton = loading && groups.length === 0;
  const showEmpty = !loading && groups.length === 0;

  // Folding, filters and the search box can all hide a row, so the conversations that are
  // blocked on an approval also get one line that is always there.
  const waitingSessions = pendingApprovalSessionIds?.size
    ? sessions.filter((s) => pendingApprovalSessionIds.has(s.sessionId))
    : [];
  const waitingCount = pendingApprovalSessionIds?.size ?? 0;
  const approvalBanner =
    waitingCount > 0 ? (
      <div className={cx("pb-2.5", px)}>
        <button
          type="button"
          disabled={waitingSessions.length === 0}
          onClick={() => {
            const first = waitingSessions[0];
            if (first) openSession(first);
          }}
          data-testid="approval-banner"
          className="ios-press w-full min-h-[44px] px-3 py-2 rounded-[12px] bg-[rgba(255,149,0,0.14)] flex items-center gap-2 text-left"
        >
          <ShieldAlert className="w-[18px] h-[18px] text-[var(--ios-orange)] shrink-0" strokeWidth={2.2} />
          <span className="flex-1 min-w-0 ios-subhead text-[var(--label)]">
            <span className="font-semibold">
              {waitingCount === 1 ? "1 个会话在等你批准" : `${waitingCount} 个会话在等你批准`}
            </span>
            {waitingSessions[0] && (
              <span className="block truncate ios-footnote text-[var(--label-2)]">
                {waitingSessions[0].title}
              </span>
            )}
          </span>
          {waitingSessions.length > 0 && (
            <ChevronRight className="w-4 h-4 text-[var(--label-3)] shrink-0" strokeWidth={2.4} />
          )}
        </button>
      </div>
    ) : null;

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
        {newConversation}
        {searchField}
        {filterControl}
        {approvalBanner}

        {showSkeleton && skeleton}
        {showEmpty && emptyState}
        {groupSections}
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
        title={createProjectMode ? "新建项目" : "新建对话到…"}
        grouped
        maxHeight="80dvh"
        left={
          createProjectMode ? (
            <SheetTextButton
              disabled={creatingNewProject}
              onClick={() => {
                setCreateProjectMode(false);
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
          {createProjectMode ? (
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
              {onCreateProject && parentDirOptions.length > 0 && (
                <ListSection>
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
                </ListSection>
              )}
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
