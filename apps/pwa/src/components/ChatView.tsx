import { TurnResults } from "./TurnResults";
import { ReadingMenu, type JumpTarget } from "./ReadingMenu";
import {
  buildTimeline, latestAnswer, previousQuestion, rememberPosition, type ReadingMark, type Receipt
} from "../store/turn-workspace";
import { LinkRoute } from "./LinkRoute";
import { SessionStatusStrip } from "./SessionStatusStrip";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  AudioTranscribeResult,
  ConversationOverview,
  ExecPolicy,
  ExecutionChannel,
  ModelOption,
  ModelUsageReport,
  PermissionRequestEvent,
  PromptFileAttachment,
  PromptImage,
  SessionConfigState,
  SessionMeta,
  SessionSummary,
  SlashCommandItem,
  ThoughtLevel,
  TranscriptItem,
  TurnFileChange,
  WorkspaceEntry,
  WorkspaceRuleItem,
  WorkspaceSearchEntry
} from "@agy-link/protocol";
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  AtSign,
  BarChart3,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  CornerUpLeft,
  Ellipsis,
  FileCode2,
  FileDiff,
  FileText,
  FolderOpen,
  GitBranch,
  ImagePlus,
  Laptop,
  LayoutList,
  ListPlus,
  Loader2,
  Mail,
  MailOpen,
  Mic,
  Monitor,
  PanelBottom,
  Paperclip,
  Pencil,
  Pin,
  Play,
  Plus,
  ShieldAlert,
  Slash,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquarePen,
  Star,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import type { PairedDevice } from "../store/crypto-store";
import type { AgyLinkClient, DevicePresence } from "../store/link-client";
import {
  appendAttachmentsToComposerDraft,
  appendImagesToComposerDraft,
  appendTranscribedTextToComposerDraft,
  clearComposerDraft,
  getComposerDraft,
  mergeAttachmentsIntoList,
  mergeUnsentComposerDraft,
  setComposerDraft
} from "../store/session-cache";
import { acquireTopOverlay } from "../utils/top-surface";
import {
  extractLiveTurnFileChanges,
  formatAgo,
  formatToolSummary
} from "../utils/diff-utils";
import { parseBtwPrompt } from "../utils/btw-utils";
import {
  computePaletteMaxHeight,
  computeTurnArtifactResolutionMap,
  extractActionableArtifacts,
  extractActiveComposerToken,
  replaceActiveComposerToken,
  resolveSupportedThoughtLevelsForModel
} from "../utils/artifact-utils";

const EMPTY_TOOL_CALLS: NonNullable<TranscriptItem["toolCalls"]> = [];
const EMPTY_ARTIFACT_RESOLUTION: ReadonlyMap<string, "approved" | "commented"> = new Map();
import {
  formatModelDisplayName,
  formatSystemNoticeForDisplay,
  getModelTagProfile,
  pickCodexModelSlugFromGroupModels,
  type ModelBadgeTone
} from "../utils/model-display";

const MODEL_BADGE_TONE_CLASSES: Record<ModelBadgeTone, string> = {
  amber: "bg-amber-500/12 text-amber-700 dark:bg-amber-400/18 dark:text-amber-300",
  blue: "bg-[var(--accent-soft)] text-[var(--ios-blue)]",
  indigo: "bg-indigo-500/12 text-indigo-700 dark:bg-indigo-400/18 dark:text-indigo-300",
  green: "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/18 dark:text-emerald-300",
  neutral: "bg-[var(--fill-3)] text-[var(--label-2)]"
};

function renderModelTagPills(
  tagProfile: ReturnType<typeof getModelTagProfile>,
  extraClass = ""
) {
  if (!tagProfile) return null;
  return (
    <span className={`inline-flex items-center flex-wrap gap-1 ${extraClass}`}>
      <span
        className={`px-1.5 py-[1px] rounded-[5px] text-[10.5px] leading-[15px] font-medium shrink-0 ${
          MODEL_BADGE_TONE_CLASSES[tagProfile.tone]
        }`}
      >
        {tagProfile.badge}
      </span>
      {tagProfile.traits.map((trait) => (
        <span
          key={trait}
          className="px-1.5 py-[1px] rounded-[5px] bg-[var(--fill-3)] text-[var(--label-2)] text-[10.5px] leading-[15px] shrink-0"
        >
          {trait}
        </span>
      ))}
    </span>
  );
}
import {
  findQuotaGroupForModel,
  formatCompactTokens,
  formatQuotaPercent,
  getLowestQuotaFraction,
  getPrimaryRemainingFraction,
  getQuotaTone
} from "../utils/usage-utils";
import { MarkdownView } from "./MarkdownView";
import { StreamingMarkdownView } from "./StreamingMarkdownView";
import {
  GlassMenu,
  IOSButton,
  IOSNavBar,
  IOSSheet,
  ListRow,
  ListSection,
  NavBackButton,
  NavIconButton,
  SegmentedControl,
  SheetTextButton,
  ThinkingDots,
  type GlassMenuItem
} from "./ios";
import {
  QuestionCard,
  extractConversationalQuestions,
  hasValidParsedAnswer
} from "./QuestionCard";
import {
  ComposerSkillChips,
  InlineSkillPill,
  SkillDetailSheet,
  SkillInvocationCard,
  cleanSkillDescription,
  getSkillIcon,
  parsePromptSkills,
  removeSkillFromDraft,
  skillSourceLabel
} from "./SkillBadge";
import {
  ApprovalChip,
  SubagentCalloutCards,
  TurnFocusLine,
  TurnTimeline,
  TurnStepsCard,
  formatArtifactApprovalMessage,
  formatArtifactCommentMessage,
  getAskQuestionCalls,
  parseApprovalMessage,
  parseArtifactFeedbackMessage
} from "./TurnProcess";

export interface QueuedPromptItem {
  id: string;
  text: string;
  images: PromptImage[];
  attachments?: PromptFileAttachment[];
  createdAt: string;
}

const BUILTIN_SLASH_COMMANDS: SlashCommandItem[] = [
  {
    name: "grill-me",
    description: "交互式深度访谈，逐一追问澄清需求与设计决策",
    source: "builtin"
  },
  {
    name: "btw",
    description: "旁路快问：不打断当前运行任务，立即并行开启分支快问快答",
    source: "builtin"
  },
  {
    name: "plan",
    description: "复杂任务先制定分步计划，确认后再执行",
    source: "builtin"
  },
  {
    name: "goal",
    description: "长程深度执行模式，持续推进直至目标完全达成",
    source: "builtin"
  },
  {
    name: "boost",
    description: "深度思考、战略规划、多视角分析与严格验证",
    source: "builtin"
  },
  {
    name: "compact",
    description: "压缩并摘要当前对话上下文，释放上下文窗口",
    source: "builtin"
  },
  {
    name: "browser",
    description: "调用内置浏览器执行网页浏览与交互任务",
    source: "builtin"
  },
  {
    name: "schedule",
    description: "设置定时或周期性自动执行任务",
    source: "builtin"
  },
  {
    name: "teamwork",
    description: "组织多代理团队协作完成大型项目",
    source: "builtin"
  },
  {
    name: "learn",
    description: "将本次纠正或经验沉淀持久化到后续任务",
    source: "builtin"
  },
  {
    name: "swarm",
    description: "启动多 Agent 协作蜂群看板",
    source: "builtin"
  }
];

interface ChatViewProps {
  client: AgyLinkClient;
  devices: PairedDevice[];
  activeDevice: PairedDevice | null;
  desktopBridgeConnected?: boolean;
  presence: Record<string, DevicePresence>;
  relayConnected: boolean;
  activeSession: SessionSummary | null;
  sessions?: SessionSummary[];
  readingSessionId?: string | null;
  customTitle?: string;
  parentSessionReturn?: { sessionId: string; title: string } | null;
  onReturnToParentSession?: () => void;
  draftProjectName?: string;
  sessionConfig: SessionConfigState | null;
  deviceModels?: ModelOption[];
  modelUsage?: ModelUsageReport | null;
  onOpenUsage?: () => void;
  projectDir: string;
  messages: TranscriptItem[];
  loadingSession?: boolean;
  syncingSession?: boolean;
  loadingSessions?: boolean;
  bootHydrating?: boolean;
  loadPhaseText?: string;
  serverConfirmedEmpty?: boolean;
  sessionLoadError?: string | null;
  turnIssue?: string | null;
  receipt?: Receipt["phase"];
  turnCompleted?: boolean;
  onRetryLoadSession?: () => void;
  running: boolean;
  liveReveal?: { messageId: string; fromLen: number } | null;
  hasOtherRunning?: boolean;
  hasOtherUnread?: boolean;
  /** The approval request to show: the open conversation's own, else the oldest waiting one. */
  permissionRequest: PermissionRequestEvent | null;
  /** Set when that request belongs to another conversation: that conversation's title. */
  permissionElsewhereTitle?: string | null;
  /** How many more requests are waiting behind the one shown. */
  permissionMoreCount?: number;
  onOpenPermissionSession?: () => void;
  /** The computer removed this phone's pairing. */
  linkRevoked?: boolean;
  onRetryLink?: () => void;
  skills: SlashCommandItem[];
  onSwitchDevice: (deviceId: string) => void;
  onOpenDrawer: () => void;
  onOpenDevicesSheet: () => void;
  onOpenPair: () => void;
  onNewSession: () => Promise<void> | void;
  onQuickScreenshot: () => void;
  onSendPrompt: (
    text: string,
    images: PromptImage[],
    attachments?: PromptFileAttachment[]
  ) => Promise<boolean | void>;
  onAskSideQuestion?: (
    question: string,
    images: PromptImage[],
    attachments?: PromptFileAttachment[]
  ) => Promise<boolean | void>;
  queuedMessages?: QueuedPromptItem[];
  queuePaused?: boolean;
  pushingQueueId?: string | null;
  onEnqueuePrompt?: (
    text: string,
    images: PromptImage[],
    attachments?: PromptFileAttachment[]
  ) => void;
  onSteerPrompt?: (
    text: string,
    images: PromptImage[],
    attachments?: PromptFileAttachment[]
  ) => Promise<boolean | void>;
  onSteerQueuedPrompt?: (id: string) => Promise<void>;
  onUpdateQueuedPrompt?: (id: string, text: string) => void;
  onPushQueuedPrompt?: (id: string) => Promise<void>;
  onRemoveQueuedPrompt?: (id: string) => void;
  onClearQueuedPrompts?: () => void;
  onResumeQueueAutoDrain?: () => void;
  onCancelTurn: () => Promise<void>;
  onUpdateConfig: (patch: {
    model?: string;
    thoughtLevel?: ThoughtLevel;
    execPolicy?: ExecPolicy;
  }) => Promise<boolean | void>;
  onUpdateMeta: (sessionId: string, patch: Partial<SessionMeta>) => Promise<void>;
  onDeleteSession?: (sessionId: string) => Promise<void>;
  onRespondPermission: (requestId: string, optionId: string | null) => Promise<void>;
  onResumeBrainSession: () => Promise<void>;
  onOpenFile?: (filePath: string, lineRange?: string) => void;
  onOpenLocalPreview?: (url: string) => void;
  onOpenHistorySession?: (sessionIdPrefix: string) => void;
  onOpenBestOfN?: () => void;
  bestOfNGroup?: {
    id: string;
    prompt: string;
    variants: Array<{ sessionId: string; label: string; branch: string; hint?: string }>;
  } | null;
  onSelectBestOfNVariant?: (sessionId: string) => void;
  onAdoptBestOfNVariant?: (sessionId: string, label: string, branch: string) => void;
  onOpenTurnReview?: (
    messageId: string,
    label: string,
    files: TurnFileChange[]
  ) => void;
  onOpenOverviewTab?: () => void;
  onOpenSubsessionTab?: (
    sessionId: string,
    title: string,
    sessionKind: "subagent" | "side_question",
    subtitle?: string
  ) => void;
  activeOverview?: ConversationOverview | null;
  hasMoreHistory?: boolean;
  loadingHistory?: boolean;
  onLoadMoreHistory?: () => void;
  onOpenPickerTab?: () => void;
  onOpenWorkspaceReview?: () => void;
  onToggleInspector?: () => void;
  inspectorOpen?: boolean;
  inspectorTabCount?: number;
  drawerHalfOpen?: boolean;
  keyboardOpen?: boolean;
  incomingSharePayload?: {
    id: number;
    text?: string;
    images?: PromptImage[];
    attachments?: PromptFileAttachment[];
  } | null;
  voiceTriggerSeq?: number;
  onComposerFocusChange?: (focused: boolean) => void;
  onToast: (msg: string) => void;
}

async function compressImageFile(file: File): Promise<PromptImage> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("图片解码失败"));
    el.src = dataUrl;
  });

  const maxEdge = 1600;
  let { width, height } = img;
  if (width > maxEdge || height > maxEdge) {
    if (width >= height) {
      height = Math.round((height * maxEdge) / width);
      width = maxEdge;
    } else {
      width = Math.round((width * maxEdge) / height);
      height = maxEdge;
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  ctx.drawImage(img, 0, 0, width, height);

  const outUrl = canvas.toDataURL("image/jpeg", 0.82);
  const base64 = outUrl.split(",")[1] ?? "";
  return {
    mimeType: "image/jpeg",
    dataBase64: base64,
    name: file.name
  };
}

function splitInlineThoughts(
  content: string,
  existingThinking?: string
): { cleanContent: string; combinedThinking: string } {
  const inline: string[] = [];
  const cleanContent = (content || "")
    .replace(/<thought>([\s\S]*?)<\/thought>/gi, (_m, inner: string) => {
      const t = inner.trim();
      if (t) inline.push(t);
      return "";
    })
    .trim();
  const combinedThinking = [existingThinking?.trim() || "", ...inline]
    .filter(Boolean)
    .join("\n\n");
  return { cleanContent, combinedThinking };
}

const MAX_INLINE_TEXT_ATTACHMENT_BYTES = 256 * 1024;
const MAX_BINARY_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const BINARY_DOC_EXT_MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".rtf": "application/rtf",
  ".epub": "application/epub+zip",
  ".zip": "application/zip"
};

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    chunks.push(String.fromCharCode(...sub));
  }
  return btoa(chunks.join(""));
}

async function readAttachmentFile(file: File): Promise<PromptFileAttachment> {
  if (file.size > MAX_BINARY_ATTACHMENT_BYTES) {
    throw new Error(`文件「${file.name}」超过 8MB 上传上限，请先压缩或放到电脑目录后 @引用`);
  }
  const fileName = file.name || "attachment";
  const lowerName = fileName.toLowerCase();
  const dotIdx = lowerName.lastIndexOf(".");
  const ext = dotIdx >= 0 ? lowerName.slice(dotIdx) : "";
  const knownBinaryMime = BINARY_DOC_EXT_MIME[ext];
  const buf = await file.arrayBuffer();

  let forceBinary =
    Boolean(knownBinaryMime) ||
    /^application\/(pdf|msword|zip|epub\+zip|rtf|vnd\.)/i.test(file.type || "") ||
    file.size > MAX_INLINE_TEXT_ATTACHMENT_BYTES;

  if (!forceBinary) {
    const sample = new Uint8Array(buf, 0, Math.min(8192, buf.byteLength));
    for (let i = 0; i < sample.length; i++) {
      if (sample[i] === 0) {
        forceBinary = true;
        break;
      }
    }
  }

  if (!forceBinary) {
    try {
      const content = new TextDecoder("utf-8", { fatal: true }).decode(buf);
      return {
        name: fileName,
        mimeType: file.type || "text/plain",
        content,
        size: file.size
      };
    } catch {
      forceBinary = true;
    }
  }

  return {
    name: fileName,
    mimeType: file.type || knownBinaryMime || "application/octet-stream",
    content: "",
    dataBase64: arrayBufferToBase64(buf),
    size: file.size
  };
}

export { resolveSupportedThoughtLevelsForModel };

type MenuAnchor = { x: number; y: number; bottom?: number };

const DEFAULT_MODELS: ModelOption[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini Neon",
    supportedThoughtLevels: ["low", "medium", "high", "xhigh"]
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini Carbon",
    supportedThoughtLevels: ["low", "medium", "high"]
  },
  {
    id: "gemini-helium",
    name: "Gemini Helium",
    supportedThoughtLevels: ["low", "medium", "high", "xhigh"]
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini Hydrogen",
    supportedThoughtLevels: ["low", "medium", "high", "xhigh"]
  },
  {
    id: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    supportedThoughtLevels: []
  },
  {
    id: "gemini-pro-orchestrator",
    name: "Orchestrator (Carbon)",
    supportedThoughtLevels: []
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    supportedThoughtLevels: ["low", "medium", "high"]
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    supportedThoughtLevels: ["low", "medium", "high"]
  }
];

export function ChatView({
  client,
  devices,
  activeDevice,
  desktopBridgeConnected = false,
  presence,
  relayConnected,
  activeSession,
  sessions = [],
  readingSessionId,
  customTitle,
  parentSessionReturn,
  onReturnToParentSession,
  draftProjectName,
  sessionConfig,
  deviceModels,
  modelUsage = null,
  onOpenUsage,
  projectDir,
  messages,
  loadingSession = false,
  syncingSession = false,
  loadingSessions = false,
  bootHydrating = false,
  loadPhaseText = "",
  serverConfirmedEmpty = false,
  sessionLoadError = null,
  turnIssue = null,
  receipt,
  turnCompleted = false,
  onRetryLoadSession,
  running,
  liveReveal = null,
  hasOtherRunning = false,
  hasOtherUnread = false,
  permissionRequest,
  permissionElsewhereTitle = null,
  permissionMoreCount = 0,
  onOpenPermissionSession,
  linkRevoked = false,
  onRetryLink,
  skills,
  onSwitchDevice,
  onOpenDrawer,
  onOpenDevicesSheet,
  onOpenPair,
  onNewSession,
  onQuickScreenshot,
  onSendPrompt,
  onAskSideQuestion,
  queuedMessages = [],
  queuePaused = false,
  pushingQueueId = null,
  onEnqueuePrompt,
  onSteerPrompt,
  onSteerQueuedPrompt,
  onUpdateQueuedPrompt,
  onPushQueuedPrompt,
  onRemoveQueuedPrompt,
  onClearQueuedPrompts,
  onResumeQueueAutoDrain,
  onCancelTurn,
  onUpdateConfig,
  onUpdateMeta,
  onDeleteSession,
  onRespondPermission,
  onResumeBrainSession,
  onOpenFile,
  onOpenLocalPreview,
  onOpenHistorySession,
  onOpenBestOfN,
  bestOfNGroup = null,
  onSelectBestOfNVariant,
  onAdoptBestOfNVariant,
  onOpenTurnReview,
  onOpenOverviewTab,
  onOpenSubsessionTab,
  activeOverview = null,
  hasMoreHistory = false,
  loadingHistory = false,
  onLoadMoreHistory,
  onOpenPickerTab,
  onOpenWorkspaceReview,
  onToggleInspector,
  inspectorOpen,
  inspectorTabCount = 0,
  drawerHalfOpen = false,
  keyboardOpen = false,
  incomingSharePayload = null,
  voiceTriggerSeq = 0,
  onComposerFocusChange,
  onToast
}: ChatViewProps) {
  // Note: buildDraftSessionConfig sets sessionConfig.sessionId = "" (empty string), so use `||`
  // rather than `??` so distinct project drafts never collapse to the same empty session key.
  const activeContextKey = `${activeDevice?.deviceId ?? "none"}::${
    activeSession?.sessionId ||
    sessionConfig?.sessionId ||
    (customTitle ? `side:${customTitle}` : `draft:${projectDir || draftProjectName || ""}`)
  }`;
  const [text, setText] = useState(() => getComposerDraft(activeContextKey).text);
  const [caretPos, setCaretPos] = useState(() => getComposerDraft(activeContextKey).text.length);
  const [images, setImages] = useState<PromptImage[]>(
    () => getComposerDraft(activeContextKey).images
  );
  const [attachments, setAttachments] = useState<PromptFileAttachment[]>(
    () => getComposerDraft(activeContextKey).attachments
  );
  const [slashOpen, setSlashOpen] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionEntries, setMentionEntries] = useState<WorkspaceSearchEntry[]>([]);
  const [mentionCategory, setMentionCategory] = useState<"all" | "files" | "history" | "rules">("all");
  const [rulesList, setRulesList] = useState<WorkspaceRuleItem[]>([]);
  const rulesFetchedKeyRef = useRef<string>("");
  const [queueCollapsed, setQueueCollapsed] = useState(false);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState("");
  const [steering, setSteering] = useState(false);
  const handledShareIdRef = useRef(0);
  const handledVoiceSeqRef = useRef(0);
  const [configSheetOpen, setConfigSheetOpen] = useState(false);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [modelMoreOpen, setModelMoreOpen] = useState(false);
  const [sidePopoverOpen, setSidePopoverOpen] = useState(false);
  const [moreMenuAnchor, setMoreMenuAnchor] = useState<MenuAnchor | null>(null);
  const [deviceMenuAnchor, setDeviceMenuAnchor] = useState<MenuAnchor | null>(null);
  const [attachOpen, setAttachOpen] = useState(false);
  const [submittingQuestionId, setSubmittingQuestionId] = useState<string | null>(null);
  const [localAnswers, setLocalAnswers] = useState<Record<string, string>>({});
  const [composerH, setComposerH] = useState(0);
  const [headerRenameOpen, setHeaderRenameOpen] = useState(false);
  const [headerRenameDraft, setHeaderRenameDraft] = useState("");
  const [headerConfirmDelete, setHeaderConfirmDelete] = useState(false);
  const [headerDeleting, setHeaderDeleting] = useState(false);
  const [voiceState, setVoiceState] = useState<"idle" | "recording" | "transcribing">("idle");
  const [recordingSec, setRecordingSec] = useState(0);
  const [zoomImg, setZoomImg] = useState<string | null>(null);
  const [inspectingSkill, setInspectingSkill] = useState<SlashCommandItem | null>(null);
  const [paletteMaxH, setPaletteMaxH] = useState<number>(260);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [activeUserActionMsgId, setActiveUserActionMsgId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [respondingPerm, setRespondingPerm] = useState(false);
  const [permissionInstruction, setPermissionInstruction] = useState("");
  const [confirmAlwaysOpt, setConfirmAlwaysOpt] = useState<{
    optionId: string;
    name: string;
  } | null>(null);
  const [selectedQuote, setSelectedQuote] = useState<string>("");
  const [slowEmptyLoad, setSlowEmptyLoad] = useState(false);
  const [, setNowTick] = useState(0);

  useEffect(() => {
    if (!zoomImg) return;
    return acquireTopOverlay("lightbox");
  }, [zoomImg]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const readingMarks = useRef(new Map<string, ReadingMark>());
  const readingTimer = useRef<number | null>(null);
  const jumpId = useRef<string | null>(null);
  const jumpTop = useRef<number | null>(null);
  const readingId = readingSessionId || activeSession?.sessionId || sessionConfig?.sessionId;
  const readingKey = `${activeDevice?.deviceId ?? ""}::${readingId ?? ""}`;
  const isEmptyLoading = Boolean(activeDevice && (loadingSession || bootHydrating) && messages.length === 0);
  useEffect(() => {
    if (!isEmptyLoading) {
      setSlowEmptyLoad(false);
      return;
    }
    const timer = window.setTimeout(() => setSlowEmptyLoad(true), 8_000);
    return () => window.clearTimeout(timer);
  }, [isEmptyLoading, readingKey]);

  useEffect(() => {
    setPermissionInstruction("");
    setConfirmAlwaysOpt(null);
  }, [permissionRequest?.requestId]);

  useEffect(() => {
    setSelectedQuote("");
  }, [readingKey]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    let timer: number | null = null;
    const readSelection = () => {
      const sel = document.getSelection?.();
      if (!sel || sel.isCollapsed) {
        setSelectedQuote("");
        return;
      }
      const anchorEl =
        sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
      const focusEl =
        sel.focusNode instanceof Element ? sel.focusNode : sel.focusNode?.parentElement;
      if (
        !anchorEl?.closest('[data-assistant-prose="1"]') ||
        !focusEl?.closest('[data-assistant-prose="1"]')
      ) {
        setSelectedQuote("");
        return;
      }
      const text = sel.toString().replace(/\s+/g, " ").trim().slice(0, 500);
      setSelectedQuote(text.length >= 2 ? text : "");
    };
    const onSelectionChange = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(readSelection, 100);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, []);

  function cancelReadingTimer() {
    if (readingTimer.current !== null) window.clearTimeout(readingTimer.current);
    readingTimer.current = null;
  }

  useLayoutEffect(() => {
    jumpId.current = null;
    jumpTop.current = null;
    return cancelReadingTimer;
  }, [readingKey]);

  useEffect(() => {
    if (!queuedMessages.length || queuePaused) setQueueCollapsed(false);
  }, [queuedMessages.length, queuePaused]);
  const isNearBottomRef = useRef(true);
  const prevFirstMsgIdRef = useRef<string | undefined>(undefined);
  const prevLastMsgIdRef = useRef<string | undefined>(undefined);
  const scrollAnchorRef = useRef<{
    prevScrollHeight: number;
    prevScrollTop: number;
  } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const docInputRef = useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<{ stop: () => void } | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaChunksRef = useRef<BlobPart[]>([]);
  const mediaCancelRef = useRef(false);
  const recordTimerRef = useRef<number | null>(null);
  const moreBtnRef = useRef<HTMLSpanElement>(null);
  const lastMenuAnchorRef = useRef<MenuAnchor | null>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const glassBarRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const slashScrollRef = useRef<HTMLDivElement>(null);
  const mentionScrollRef = useRef<HTMLDivElement>(null);
  const blurTimerRef = useRef<number | null>(null);
  const sendingRef = useRef(false);
  const activeDeviceIdPropRef = useRef(activeDevice?.deviceId ?? "none");
  activeDeviceIdPropRef.current = activeDevice?.deviceId ?? "none";
  const activeSessionIdPropRef = useRef(activeSession?.sessionId ?? null);
  activeSessionIdPropRef.current = activeSession?.sessionId ?? null;
  const sessionConfigIdPropRef = useRef(sessionConfig?.sessionId ?? "");
  sessionConfigIdPropRef.current = sessionConfig?.sessionId ?? "";
  const customTitlePropRef = useRef(customTitle ?? "");
  customTitlePropRef.current = customTitle ?? "";

  const activeContextKeyRef = useRef(activeContextKey);
  activeContextKeyRef.current = activeContextKey;
  const prevContextKeyRef = useRef(activeContextKey);
  const isContextTransitionRender = prevContextKeyRef.current !== activeContextKey;
  const latestDraftRef = useRef({ text, images, attachments });
  if (!isContextTransitionRender) {
    latestDraftRef.current = { text, images, attachments };
  }

  // Isolate unsent composer drafts per conversation / device context in a persistent module store
  // so switching conversations, changing devices, or re-locking never leaks or wipes text/files.
  useLayoutEffect(() => {
    const prevKey = prevContextKeyRef.current;
    if (prevKey === activeContextKey) return;
    setComposerDraft(prevKey, latestDraftRef.current);
    prevContextKeyRef.current = activeContextKey;
    const nextDraft = getComposerDraft(activeContextKey);
    latestDraftRef.current = nextDraft;
    setText(nextDraft.text);
    setCaretPos(nextDraft.text.length);
    setImages(nextDraft.images);
    setAttachments(nextDraft.attachments);
  }, [activeContextKey]);

  useLayoutEffect(() => {
    if (isContextTransitionRender) return;
    const draft = { text, images, attachments };
    latestDraftRef.current = draft;
    setComposerDraft(activeContextKey, draft);
  }, [text, images, attachments, activeContextKey, isContextTransitionRender]);

  // Apply reactive shared/follow-up payloads directly into the live composer
  useEffect(() => {
    if (!incomingSharePayload || incomingSharePayload.id === handledShareIdRef.current) return;
    handledShareIdRef.current = incomingSharePayload.id;
    if (incomingSharePayload.text) {
      setText((prev) =>
        prev.trim()
          ? `${prev.trimEnd()}\n${incomingSharePayload.text}`
          : incomingSharePayload.text!
      );
    }
    if (incomingSharePayload.images?.length) {
      setImages((prev) => [...prev, ...incomingSharePayload.images!].slice(0, 4));
    }
    if (incomingSharePayload.attachments?.length) {
      setAttachments((prev) => [...prev, ...incomingSharePayload.attachments!].slice(0, 6));
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [incomingSharePayload]);

  // Trigger voice recording from iOS quick shortcut if possible, with friendly fallback
  useEffect(() => {
    if (!voiceTriggerSeq || voiceTriggerSeq === handledVoiceSeqRef.current) return;
    handledVoiceSeqRef.current = voiceTriggerSeq;
    try {
      void toggleVoice();
    } catch {
      onToast("请轻点右下角麦克风按钮开始语音输入");
    }
  }, [voiceTriggerSeq]);

  const deviceOnline = activeDevice
    ? Boolean(presence[activeDevice.deviceId]?.online) && !linkRevoked
    : false;
  const canSendNow = Boolean(
    activeDevice &&
      deviceOnline &&
      relayConnected &&
      !sending &&
      !loadingSession &&
      (text.trim().length > 0 || images.length > 0 || attachments.length > 0)
  );

  // Periodic tick every 30s so relative timestamps ("4m ago") stay current
  useEffect(() => {
    const id = window.setInterval(() => setNowTick((t) => t + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Close the "+" attachment panel, model popover and side-question popover on outside tap / Escape
  useEffect(() => {
    if (!attachOpen && !modelPopoverOpen && !sidePopoverOpen) return;
    const onDown = (e: PointerEvent) => {
      if (composerRef.current && !composerRef.current.contains(e.target as Node)) {
        setAttachOpen(false);
        setModelPopoverOpen(false);
        setModelMoreOpen(false);
        setSidePopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setAttachOpen(false);
        setModelPopoverOpen(false);
        setModelMoreOpen(false);
        setSidePopoverOpen(false);
      }
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [attachOpen, modelPopoverOpen, sidePopoverOpen]);

  // Measure the floating glass composer so the message list can scroll beneath it
  const hasComposer = Boolean(activeDevice);
  useEffect(() => {
    const el = composerRef.current;
    if (!el) {
      setComposerH(0);
      return;
    }
    const update = () => setComposerH(el.offsetHeight);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasComposer]);

  // Keep the latest message visible when the composer grows (queue, images, permission panel)
  useEffect(() => {
    const el = scrollRef.current;
    if (el && isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [composerH]);

  // Smart scroll: keep anchor stable when prepending older history, else stick to bottom if near bottom
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      prevFirstMsgIdRef.current = messages[0]?.id;
      prevLastMsgIdRef.current = messages[messages.length - 1]?.id;
      scrollAnchorRef.current = null;
      return;
    }
    const curFirst = messages[0]?.id;
    const curLast = messages[messages.length - 1]?.id;
    const prependedOlder =
      Boolean(prevFirstMsgIdRef.current) &&
      Boolean(curFirst) &&
      curFirst !== prevFirstMsgIdRef.current &&
      curLast === prevLastMsgIdRef.current;

    if (prependedOlder && scrollAnchorRef.current) {
      const delta = el.scrollHeight - scrollAnchorRef.current.prevScrollHeight;
      if (delta > 0) {
        el.scrollTop = scrollAnchorRef.current.prevScrollTop + delta;
      }
      scrollAnchorRef.current = null;
    } else if (isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      scrollAnchorRef.current = null;
    }

    prevFirstMsgIdRef.current = curFirst;
    prevLastMsgIdRef.current = curLast;
  }, [messages, permissionRequest]);

  // Stay at the bottom when the content changes height after the fact: rows that were first
  // laid out with an estimated height (see `.chat-rows` in index.css), images that finish
  // loading, code that gets highlighted. The effect above only runs when messages change.
  const lastScrollTopRef = useRef(0);
  const rowsObserverRef = useRef<ResizeObserver | null>(null);
  const attachRowsObserver = useCallback((node: HTMLDivElement | null) => {
    rowsObserverRef.current?.disconnect();
    rowsObserverRef.current = null;
    if (!node || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const el = scrollRef.current;
      if (el && isNearBottomRef.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(node);
    rowsObserverRef.current = ro;
  }, []);

  // Reset per-session UI state cleanly on session switch
  useEffect(() => {
    isNearBottomRef.current = true;
    prevFirstMsgIdRef.current = undefined;
    prevLastMsgIdRef.current = undefined;
    scrollAnchorRef.current = null;
    setShowScrollBtn(false);
    lastScrollTopRef.current = 0;
    setMoreMenuAnchor(null);
    setDeviceMenuAnchor(null);
    setHeaderRenameOpen(false);
    setHeaderConfirmDelete(false);
    setAttachOpen(false);
    setSlashOpen(false);
    setMentionOpen(false);
    setModelPopoverOpen(false);
    setModelMoreOpen(false);
    setSidePopoverOpen(false);
    setInspectingSkill(null);
    setSubmittingQuestionId(null);
    setLocalAnswers({});
    setCopiedMsgId(null);
    setActiveUserActionMsgId(null);
    setQueueCollapsed(false);
    setEditingQueueId(null);
    setEditingQueueText("");
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [readingKey]);

  const updatePaletteMaxH = useCallback(() => {
    const barEl = glassBarRef.current;
    if (!barEl) return;
    const barRect = barEl.getBoundingClientRect();
    const rootRect = rootRef.current?.getBoundingClientRect();
    const headerEl = rootRef.current?.querySelector(":scope > header");
    const safeCapEl = document.getElementById("agy-top-safe-cap");
    setPaletteMaxH(
      computePaletteMaxHeight({
        barTop: barRect.top,
        navBottom: headerEl ? headerEl.getBoundingClientRect().bottom : undefined,
        rootTop: rootRect?.top,
        safeTopHeight: safeCapEl ? safeCapEl.getBoundingClientRect().height : 0
      })
    );
  }, []);

  useLayoutEffect(() => {
    if (!slashOpen && !mentionOpen && !attachOpen && !modelPopoverOpen && !sidePopoverOpen) return;
    updatePaletteMaxH();
  }, [slashOpen, mentionOpen, attachOpen, modelPopoverOpen, modelMoreOpen, sidePopoverOpen, composerH, keyboardOpen, text, updatePaletteMaxH]);

  useEffect(() => {
    if (!slashOpen && !mentionOpen && !attachOpen && !modelPopoverOpen && !sidePopoverOpen) return;
    let rafId = 0;
    const scheduleUpdate = () => {
      updatePaletteMaxH();
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => updatePaletteMaxH());
    };
    scheduleUpdate();
    window.addEventListener("resize", scheduleUpdate);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", scheduleUpdate);
    vv?.addEventListener("scroll", scheduleUpdate);
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => scheduleUpdate())
        : null;
    if (ro) {
      if (rootRef.current) ro.observe(rootRef.current);
      if (glassBarRef.current) ro.observe(glassBarRef.current);
    }
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("resize", scheduleUpdate);
      vv?.removeEventListener("resize", scheduleUpdate);
      vv?.removeEventListener("scroll", scheduleUpdate);
      ro?.disconnect();
    };
  }, [slashOpen, mentionOpen, attachOpen, modelPopoverOpen, sidePopoverOpen, updatePaletteMaxH]);

  // Auto-resize textarea cleanly
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    // ~6 lines at 17px / 22px line-height + vertical padding
    ta.style.height = `${Math.min(ta.scrollHeight, 168)}px`;
  }, [text]);

  const mergedSideQuestions = useMemo(() => {
    const byId = new Map<
      string,
      { conversationId: string; title: string; running?: boolean; updatedAt?: string }
    >();
    for (const sq of activeSession?.sideQuestions ?? []) {
      if (!sq.conversationId) continue;
      byId.set(sq.conversationId, { ...sq });
    }
    for (const sq of activeOverview?.sideQuestions ?? []) {
      if (!sq.conversationId) continue;
      byId.set(sq.conversationId, { ...byId.get(sq.conversationId), ...sq });
    }
    return Array.from(byId.values());
  }, [activeSession?.sideQuestions, activeOverview?.sideQuestions]);

  const runningSubagents = useMemo(
    () => (activeOverview ? activeOverview.subagents.filter((sa) => sa.running) : []),
    [activeOverview]
  );
  const runningTasks = useMemo(
    () => (activeOverview ? activeOverview.backgroundTasks.filter((t) => t.running) : []),
    [activeOverview]
  );
  const runningSideQuestions = useMemo(
    () => mergedSideQuestions.filter((sq) => sq.running),
    [mergedSideQuestions]
  );
  const runningSideCount = runningSideQuestions.length;
  const runningSubCount =
    activeOverview !== null ? runningSubagents.length : (activeSession?.activeSubagentCount ?? 0);
  const runningTaskCount =
    activeOverview !== null ? runningTasks.length : (activeSession?.activeTaskCount ?? 0);
  const hasLiveActivityBanner =
    Boolean(activeSession) &&
    (runningSubCount > 0 || runningTaskCount > 0 || runningSideCount > 0);
  const liveActivityParts: string[] = [];
  if (runningSubCount > 0) liveActivityParts.push(`${runningSubCount} 个子代理`);
  if (runningTaskCount > 0) liveActivityParts.push(`${runningTaskCount} 个后台任务`);
  if (runningSideCount > 0) liveActivityParts.push(`${runningSideCount} 个旁路对话`);
  const liveActivityHeadline = `${liveActivityParts.join(" · ")}运行中`;
  const liveActivityDetail =
    runningSubagents[0]?.role ||
    runningSideQuestions[0]?.title ||
    runningTasks[0]?.title ||
    runningTasks[0]?.taskId ||
    "";

  const activeToken = useMemo(
    () => extractActiveComposerToken(text, caretPos),
    [text, caretPos]
  );

  const mentionQuery = useMemo(
    () => (activeToken?.kind === "mention" ? activeToken.query : ""),
    [activeToken]
  );

  // Search workspace files recursively when `@` mention palette opens or query changes
  useEffect(() => {
    if (!mentionOpen || !activeDevice || !deviceOnline || !projectDir) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void client
        .call<{ entries: WorkspaceSearchEntry[] }>(
          activeDevice.deviceId,
          "workspace.searchFiles",
          {
            path: projectDir,
            query: mentionQuery,
            limit: 45
          }
        )
        .then((res) => {
          if (!cancelled) setMentionEntries(res.entries ?? []);
        })
        .catch(() => {
          // Fallback to top-level workspace.tree if talking to an older daemon build
          void client
            .call<{ entries: WorkspaceEntry[] }>(activeDevice.deviceId, "workspace.tree", {
              path: projectDir
            })
            .then((res) => {
              if (cancelled) return;
              const qLow = mentionQuery.toLowerCase();
              setMentionEntries(
                (res.entries ?? [])
                  .filter((e) => !qLow || e.name.toLowerCase().includes(qLow))
                  .map((e) => ({
                    ...e,
                    relativePath: e.name
                  }))
              );
            })
            .catch(() => {
              if (!cancelled) setMentionEntries([]);
            });
        });
    }, mentionQuery ? 110 : 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mentionOpen, mentionQuery, client, activeDevice?.deviceId, deviceOnline, projectDir]);

  // Fetch workspace / global rules when `@` mention palette opens
  useEffect(() => {
    if (!mentionOpen || !activeDevice || !deviceOnline) return;
    const key = `${activeDevice.deviceId}::${projectDir}`;
    if (rulesFetchedKeyRef.current === key) return;
    let cancelled = false;
    void client
      .call<{ rules: WorkspaceRuleItem[] }>(
        activeDevice.deviceId,
        "workspace.listRules",
        { path: projectDir || "" },
        8000
      )
      .then((res) => {
        if (cancelled) return;
        rulesFetchedKeyRef.current = key;
        setRulesList(res.rules ?? []);
      })
      .catch(() => {
        if (!cancelled) setRulesList([]);
      });
    return () => {
      cancelled = true;
    };
  }, [mentionOpen, client, activeDevice?.deviceId, deviceOnline, projectDir]);

  useEffect(() => {
    if (!mentionOpen) setMentionCategory("all");
  }, [mentionOpen]);

  function triggerLoadMoreHistory() {
    if (
      !onLoadMoreHistory ||
      !hasMoreHistory ||
      loadingHistory ||
      !activeDevice ||
      loadingSession
    ) {
      return;
    }
    const el = scrollRef.current;
    if (el) {
      scrollAnchorRef.current = {
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop
      };
    }
    onLoadMoreHistory();
  }

  // Store message identity, never message text or absolute scroll heights. Read
  // geometry only after scrolling settles, not on every touch or stream delta.
  function readingRows(el: HTMLDivElement) {
    return Array.from(el.querySelectorAll<HTMLElement>(".chat-rows > [data-turn-id]"));
  }

  function currentMark(el: HTMLDivElement): ReadingMark | null {
    const top = el.getBoundingClientRect().top;
    const row = readingRows(el).find(node => node.getBoundingClientRect().bottom > top + 2);
    if (!row?.dataset.turnId) return null;
    return { id: row.dataset.turnId, offset: top - row.getBoundingClientRect().top };
  }

  function jumpTo(target: JumpTarget) {
    const el = scrollRef.current;
    if (!el) return;
    cancelReadingTimer();
    if (target === "bottom") {
      scrollToBottom();
      return;
    }
    const current = currentMark(el);
    const beforeId = jumpId.current ?? (!isNearBottomRef.current ? current?.id : undefined);
    const before = beforeId ? messages.findIndex(m => m.id === beforeId) : -1;
    const saved = readingMarks.current.get(readingKey);
    const id = target === "bookmark" ? saved?.id : target === "answer" ? latestAnswer(messages)
      : previousQuestion(messages, before < 0 ? messages.length : before);
    const row = readingRows(el).find(node => node.dataset.turnId === id);
    if (!row || !id) {
      onToast(hasMoreHistory ? "当前记录里没找到，请先加载更早历史" : "没有可定位的记录");
      return;
    }
    if (!jumpId.current && target !== "bookmark" && !isNearBottomRef.current && current) {
      rememberPosition(readingMarks.current, readingKey, current);
    }
    const offset = target === "bookmark" ? saved?.offset ?? 0 : -12;
    isNearBottomRef.current = false;
    jumpId.current = id;
    el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top + offset;
    jumpTop.current = el.scrollTop;
    lastScrollTopRef.current = el.scrollTop;
    isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 4;
    setShowScrollBtn(!isNearBottomRef.current);
  }

  // Expanding a long timeline at the bottom must not scroll its first screen away.
  function pauseFollowForDetails() {
    if (!isNearBottomRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    isNearBottomRef.current = false;
    const key = activeContextKeyRef.current;
    requestAnimationFrame(() => {
      if (scrollRef.current !== el || activeContextKeyRef.current !== key) return;
      isNearBottomRef.current = el.scrollHeight - el.clientHeight - el.scrollTop < 4;
      setShowScrollBtn(!isNearBottomRef.current);
    });
  }

  function handleScroll() {
    const el = scrollRef.current;
    if (!el) return;
    // A deliberate jump to the first loaded question must not trigger paging.
    if (jumpTop.current !== null && Math.abs(el.scrollTop - jumpTop.current) < 2) return;
    jumpId.current = null;
    jumpTop.current = null;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    // Only an upward move takes the view off the bottom. A scroll event can arrive after the
    // content has grown again (a table or code block appearing in one step): the distance is
    // large then, but nobody scrolled away, and the view must keep following.
    const movedUp = el.scrollTop < lastScrollTopRef.current - 2;
    lastScrollTopRef.current = el.scrollTop;
    const near = distance < 120 ? true : movedUp ? false : isNearBottomRef.current;
    isNearBottomRef.current = near;
    setShowScrollBtn(!near && messages.length > 0);
    cancelReadingTimer();
    if (!near && readingId) {
      readingTimer.current = window.setTimeout(() => {
        const mark = currentMark(el);
        if (mark) rememberPosition(readingMarks.current, readingKey, mark);
      }, 180);
    }
    if (
      el.scrollTop < 120 &&
      el.scrollHeight > el.clientHeight + 24 &&
      hasMoreHistory &&
      !loadingHistory &&
      !loadingSession
    ) {
      triggerLoadMoreHistory();
    }
  }

  function scrollToBottom() {
    const el = scrollRef.current;
    if (!el) return;
    cancelReadingTimer();
    jumpId.current = null;
    jumpTop.current = null;
    el.scrollTop = el.scrollHeight;
    isNearBottomRef.current = true;
    setShowScrollBtn(false);
  }

  // Key derived timelines by message ID + immutable field refs so streaming text_delta
  // clones (which only replace `content`) reuse the cached timeline instead of reparsing tools.
  const timelineFor = useMemo(() => {
    const cache = new Map<
      string,
      {
        thinking: string;
        toolCalls: TranscriptItem["toolCalls"];
        steps: TranscriptItem["steps"];
        entries: ReturnType<typeof buildTimeline>;
      }
    >();
    return (item: TranscriptItem, thinking: string) => {
      const cached = cache.get(item.id);
      if (
        cached &&
        cached.thinking === thinking &&
        cached.toolCalls === item.toolCalls &&
        cached.steps === item.steps
      ) {
        cache.delete(item.id);
        cache.set(item.id, cached);
        return cached.entries;
      }
      const entries = buildTimeline(thinking, item.toolCalls ?? [], item.steps);
      cache.delete(item.id);
      cache.set(item.id, {
        thinking,
        toolCalls: item.toolCalls,
        steps: item.steps,
        entries
      });
      if (cache.size > 200) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      return entries;
    };
  }, []);

  const turnChangesFor = useMemo(() => {
    const cache = new Map<
      string,
      {
        fileChanges: TranscriptItem["fileChanges"];
        toolCalls: TranscriptItem["toolCalls"];
        changes: TurnFileChange[];
      }
    >();
    return (item: TranscriptItem) => {
      const cached = cache.get(item.id);
      if (
        cached &&
        cached.fileChanges === item.fileChanges &&
        cached.toolCalls === item.toolCalls
      ) {
        cache.delete(item.id);
        cache.set(item.id, cached);
        return cached.changes;
      }
      const changes =
        item.fileChanges && item.fileChanges.length > 0
          ? item.fileChanges
          : extractLiveTurnFileChanges(
              item.toolCalls?.filter((tc) => tc.status === "completed"),
              projectDir
            );
      cache.delete(item.id);
      cache.set(item.id, {
        fileChanges: item.fileChanges,
        toolCalls: item.toolCalls,
        changes
      });
      if (cache.size > 200) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      return changes;
    };
  }, [projectDir]);

  const allCommands = useMemo(() => {
    const raw =
      sessionConfig?.availableCommands && sessionConfig.availableCommands.length > 0
        ? sessionConfig.availableCommands
        : skills;
    const map = new Map<string, SlashCommandItem>();
    for (const cmd of BUILTIN_SLASH_COMMANDS) {
      map.set(cmd.name, cmd);
    }
    for (const cmd of raw) {
      if (!map.has(cmd.name)) {
        map.set(cmd.name, cmd);
      }
    }
    return Array.from(map.values());
  }, [sessionConfig?.availableCommands, skills]);

  const filteredCommands = useMemo(() => {
    const q = activeToken?.kind === "slash" ? activeToken.query.toLowerCase() : "";
    if (!q) return allCommands;
    const qCompact = q.replace(/[-_\s]/g, "");
    return allCommands.filter((c) => {
      const nameLower = c.name.toLowerCase();
      const nameCompact = nameLower.replace(/[-_\s]/g, "");
      return (
        nameLower.includes(q) ||
        nameCompact.includes(qCompact) ||
        c.description.toLowerCase().includes(q)
      );
    });
  }, [allCommands, activeToken]);

  const commandMap = useMemo(
    () => new Map(allCommands.map((c) => [c.name.toLowerCase(), c])),
    [allCommands]
  );

  const draftParsedSkills = useMemo(
    () => parsePromptSkills(text, commandMap),
    [text, commandMap]
  );

  useEffect(() => {
    if (slashOpen && slashScrollRef.current) {
      slashScrollRef.current.scrollTop = 0;
    }
  }, [slashOpen, filteredCommands.length]);

  const filteredMentions = mentionEntries;
  const filteredHistorySessions = useMemo(() => {
    const q = mentionQuery.trim().toLowerCase();
    return sessions
      .filter((s) => s.sessionId !== activeSession?.sessionId && !s.meta.archived)
      .filter((s) => {
        if (!q) return true;
        const t = (s.title || "").toLowerCase();
        const p = (s.projectName || "").toLowerCase();
        return t.includes(q) || p.includes(q) || s.sessionId.toLowerCase().includes(q);
      })
      .slice(0, 12);
  }, [sessions, activeSession?.sessionId, mentionQuery]);
  const filteredRules = useMemo(() => {
    const q = mentionQuery.trim().toLowerCase();
    return rulesList
      .filter((r) => {
        if (!q) return true;
        return (
          r.name.toLowerCase().includes(q) ||
          r.relativePath.toLowerCase().includes(q)
        );
      })
      .slice(0, 20);
  }, [rulesList, mentionQuery]);

  useEffect(() => {
    if (mentionOpen && mentionScrollRef.current) {
      mentionScrollRef.current.scrollTop = 0;
    }
  }, [mentionOpen, mentionCategory, filteredMentions.length, filteredHistorySessions.length, filteredRules.length]);

  function releaseMediaResources() {
    if (recordTimerRef.current) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // ignore
        }
      });
      mediaStreamRef.current = null;
    }
    mediaRecorderRef.current = null;
  }

  useEffect(() => {
    return () => {
      mediaCancelRef.current = true;
      try {
        mediaRecorderRef.current?.stop();
      } catch {
        // ignore
      }
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      releaseMediaResources();
    };
  }, []);

  function blobToBase64(blob: Blob): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result ?? "");
        const commaIdx = res.indexOf(",");
        resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
      };
      reader.onerror = () => reject(new Error("读取录音数据失败"));
      reader.readAsDataURL(blob);
    });
  }

  function startWebSpeechFallback(): boolean {
    const w = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        continuous: boolean;
        onresult: (ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onerror: (ev?: { error?: string }) => void;
        onend: () => void;
        start: () => void;
        stop: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        continuous: boolean;
        onresult: (ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onerror: (ev?: { error?: string }) => void;
        onend: () => void;
        start: () => void;
        stop: () => void;
      };
    };
    const SpeechCtor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SpeechCtor) return false;
    try {
      const originDraftKey = activeContextKeyRef.current;
      const rec = new SpeechCtor();
      rec.lang = "zh-CN";
      rec.interimResults = false;
      rec.continuous = false;
      rec.onresult = (ev) => {
        const spoken = (ev.results?.[0]?.[0]?.transcript ?? "").trim();
        if (spoken) {
          if (activeContextKeyRef.current === originDraftKey) {
            setText((prev) => (prev ? `${prev.trimEnd()} ${spoken}` : spoken));
            textareaRef.current?.focus();
          } else {
            appendTranscribedTextToComposerDraft(originDraftKey, spoken);
            onToast("语音识别已完成，已存入原对话草稿");
          }
        }
      };
      rec.onerror = (ev) => {
        setVoiceState("idle");
        recognitionRef.current = null;
        const code = ev?.error || "";
        if (code === "not-allowed" || code === "service-not-allowed") {
          onToast("请允许麦克风与语音权限，或连接 Mac mini 使用离线语音转文字");
        } else {
          onToast("浏览器语音服务不可用，请确保已连接电脑以使用端到端本地转写");
        }
      };
      rec.onend = () => {
        setVoiceState("idle");
        recognitionRef.current = null;
      };
      recognitionRef.current = rec;
      setVoiceState("recording");
      rec.start();
      return true;
    } catch {
      setVoiceState("idle");
      recognitionRef.current = null;
      return false;
    }
  }

  function cancelVoiceRecording() {
    mediaCancelRef.current = true;
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    releaseMediaResources();
    setVoiceState("idle");
    setRecordingSec(0);
  }

  function finishVoiceRecording() {
    mediaCancelRef.current = false;
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
      setVoiceState("idle");
      return;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        releaseMediaResources();
        setVoiceState("idle");
      }
    }
  }

  async function toggleVoice() {
    if (voiceState === "transcribing") return;
    if (voiceState === "recording") {
      finishVoiceRecording();
      return;
    }

    const onlineSttDeviceIds: string[] = [];
    if (activeDevice && deviceOnline) {
      onlineSttDeviceIds.push(activeDevice.deviceId);
    }
    for (const d of devices) {
      if (
        d.deviceId !== activeDevice?.deviceId &&
        Boolean(presence[d.deviceId]?.online)
      ) {
        onlineSttDeviceIds.push(d.deviceId);
      }
    }

    const canRecordViaDevice = Boolean(
      onlineSttDeviceIds.length > 0 &&
        typeof navigator !== "undefined" &&
        typeof navigator.mediaDevices?.getUserMedia === "function" &&
        typeof MediaRecorder !== "undefined"
    );

    if (!canRecordViaDevice) {
      if (!startWebSpeechFallback()) {
        onToast(
          onlineSttDeviceIds.length === 0
            ? "请先连接在线电脑以启用端到端本地语音识别"
            : "当前环境不支持麦克风录音，可改用手机键盘语音听写"
        );
      }
      return;
    }

    const originDraftKey = activeContextKeyRef.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
      mediaStreamRef.current = stream;
      mediaChunksRef.current = [];
      mediaCancelRef.current = false;

      const mimeCandidates = [
        "audio/mp4",
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/ogg;codecs=opus"
      ];
      const chosenMime =
        typeof MediaRecorder.isTypeSupported === "function"
          ? mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || ""
          : "";

      const recorder = chosenMime
        ? new MediaRecorder(stream, { mimeType: chosenMime })
        : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) {
          mediaChunksRef.current.push(ev.data);
        }
      };

      recorder.onerror = () => {
        releaseMediaResources();
        setVoiceState("idle");
        setRecordingSec(0);
        onToast("录音异常中断，请重试");
      };

      recorder.onstop = () => {
        const cancelled = mediaCancelRef.current;
        const mimeType = recorder.mimeType || chosenMime || "audio/mp4";
        const chunks = mediaChunksRef.current;
        mediaChunksRef.current = [];
        releaseMediaResources();
        setRecordingSec(0);

        if (cancelled) {
          setVoiceState("idle");
          return;
        }

        const blob = new Blob(chunks, { type: mimeType });
        if (blob.size < 400) {
          setVoiceState("idle");
          onToast("录音时间太短，请按住或说完后再点完成");
          return;
        }

        setVoiceState("transcribing");
        void (async () => {
          try {
            const dataBase64 = await blobToBase64(blob);
            let res: AudioTranscribeResult | null = null;
            let lastErr: unknown = null;
            for (const sttDeviceId of onlineSttDeviceIds) {
              try {
                res = await client.call<AudioTranscribeResult>(
                  sttDeviceId,
                  "audio.transcribe",
                  { dataBase64, mimeType, language: "zh" },
                  60_000
                );
                break;
              } catch (err) {
                lastErr = err;
                const msg = err instanceof Error ? err.message : String(err);
                const retryableOnFallback =
                  msg.includes("STT_UNAVAILABLE") ||
                  msg.includes("Unknown RPC method") ||
                  msg.includes("offline") ||
                  msg.includes("超时");
                if (!retryableOnFallback) break;
              }
            }
            if (!res) throw lastErr ?? new Error("语音转写失败");

            const spoken = (res.text || "").trim();
            if (spoken) {
              if (activeContextKeyRef.current === originDraftKey) {
                setText((prev) => (prev ? `${prev.trimEnd()} ${spoken}` : spoken));
                textareaRef.current?.focus();
              } else {
                appendTranscribedTextToComposerDraft(originDraftKey, spoken);
                onToast("语音转写已完成，已存入原对话草稿");
              }
            } else {
              onToast("未识别到清晰语音，请靠近麦克风重试");
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes("STT_UNAVAILABLE") || msg.includes("Unknown RPC method")) {
              onToast("在线电脑均未安装 faster-whisper，可先用手机输入法听写");
            } else {
              onToast(`语音转文字失败：${msg}`);
            }
          } finally {
            setVoiceState("idle");
          }
        })();
      };

      recorder.start();
      setVoiceState("recording");
      setRecordingSec(0);
      const startedAt = Date.now();
      recordTimerRef.current = window.setInterval(() => {
        const sec = Math.floor((Date.now() - startedAt) / 1000);
        setRecordingSec(sec);
        if (sec >= 60) {
          finishVoiceRecording();
        }
      }, 250);
    } catch (err) {
      releaseMediaResources();
      setVoiceState("idle");
      const name = err instanceof Error ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        onToast("麦克风权限被拒绝，请在系统设置/Safari 中允许本站点访问麦克风");
      } else if (name === "NotFoundError") {
        onToast("未检测到可用麦克风设备");
      } else {
        onToast(err instanceof Error ? `无法启动录音：${err.message}` : "无法启动麦克风录音");
      }
    }
  }

  async function handleFiles(files: FileList | File[] | null, explicitOriginKey?: string) {
    if (!files || files.length === 0) return;
    const originDraftKey = explicitOriginKey ?? activeContextKeyRef.current;
    try {
      const compressed: PromptImage[] = [];
      for (const f of Array.from(files).slice(0, 4)) {
        compressed.push(await compressImageFile(f));
      }
      if (activeContextKeyRef.current === originDraftKey) {
        setImages((prev) => [...prev, ...compressed].slice(0, 4));
      } else {
        appendImagesToComposerDraft(originDraftKey, compressed, 4);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "图片处理失败");
    }
  }

  async function handleDocFiles(files: FileList | File[] | null) {
    if (!files || files.length === 0) return;
    const originDraftKey = activeContextKeyRef.current;
    const imgBatch: File[] = [];
    const docBatch: File[] = [];
    for (const f of Array.from(files)) {
      if (f.type.startsWith("image/")) imgBatch.push(f);
      else docBatch.push(f);
    }
    if (imgBatch.length > 0) {
      await handleFiles(imgBatch, originDraftKey);
    }
    if (docBatch.length === 0) return;
    try {
      const parsed: PromptFileAttachment[] = [];
      let totalBytes = attachments.reduce(
        (sum, a) => sum + (a.size ?? a.content.length),
        0
      );
      for (const f of docBatch.slice(0, 6)) {
        if (totalBytes + f.size > MAX_TOTAL_ATTACHMENT_BYTES) {
          throw new Error("单次附加文件总大小不能超过 10MB，请分批发送");
        }
        const att = await readAttachmentFile(f);
        totalBytes += f.size;
        parsed.push(att);
      }
      if (activeContextKeyRef.current === originDraftKey) {
        setAttachments((prev) => mergeAttachmentsIntoList(prev, parsed, 6));
      } else {
        appendAttachmentsToComposerDraft(originDraftKey, parsed, 6);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "读取附加文件失败");
    }
  }

  function handleComposerPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const dt = e.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    if (dt.items && dt.items.length > 0) {
      for (let i = 0; i < dt.items.length; i++) {
        const it = dt.items[i];
        if (it && it.kind === "file") {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
    } else if (dt.files && dt.files.length > 0) {
      files.push(...Array.from(dt.files));
    }
    if (files.length === 0) return;
    e.preventDefault();
    void handleDocFiles(files);
  }

  async function handleSend() {
    if (!canSendNow || sendingRef.current) return;
    const btw = parseBtwPrompt(text);
    if (btw.isBtw && !btw.question && images.length === 0 && attachments.length === 0) {
      onToast("请输入旁路问题内容，例如：/btw 这段逻辑有风险吗？");
      return;
    }
    // /btw bypasses waiting queue unconditionally so parallel side questions never wait behind main turn
    if (running && !hasPendingAskQuestion && !btw.isBtw && onEnqueuePrompt) {
      onEnqueuePrompt(text, images, attachments.length > 0 ? attachments : undefined);
      clearComposerDraft(activeContextKeyRef.current);
      latestDraftRef.current = { text: "", images: [], attachments: [] };
      setText("");
      setCaretPos(0);
      setImages([]);
      setAttachments([]);
      setSlashOpen(false);
      setMentionOpen(false);
      setAttachOpen(false);
      setModelPopoverOpen(false);
      setModelMoreOpen(false);
      return;
    }
    sendingRef.current = true;
    setSending(true);
    const originDraftKey = activeContextKeyRef.current;
    const originDeviceId = activeDeviceIdPropRef.current;
    const originWasDraft =
      !activeSessionIdPropRef.current &&
      !sessionConfigIdPropRef.current &&
      !customTitlePropRef.current;
    const sentText = text;
    const sentImages = images;
    const sentAttachments = attachments;
    clearComposerDraft(originDraftKey);
    latestDraftRef.current = { text: "", images: [], attachments: [] };
    setText("");
    setCaretPos(0);
    setImages([]);
    setAttachments([]);
    setSlashOpen(false);
    setMentionOpen(false);
    setAttachOpen(false);
    setModelPopoverOpen(false);
    setModelMoreOpen(false);
    isNearBottomRef.current = true;

    let dispatched = false;
    let sendErr: unknown = null;
    try {
      if (btw.isBtw && onAskSideQuestion) {
        const res = await onAskSideQuestion(
          btw.question,
          sentImages,
          sentAttachments.length > 0 ? sentAttachments : undefined
        );
        dispatched = res !== false;
      } else {
        const res = await onSendPrompt(
          sentText,
          sentImages,
          sentAttachments.length > 0 ? sentAttachments : undefined
        );
        dispatched = res !== false;
      }
    } catch (err) {
      dispatched = false;
      sendErr = err;
    }

    if (!dispatched) {
      const unsentDraft = {
        text: sentText,
        images: sentImages,
        attachments: sentAttachments
      };
      const stillOnSameConversation =
        activeContextKeyRef.current === originDraftKey ||
        (originWasDraft &&
          activeDeviceIdPropRef.current === originDeviceId &&
          !activeSessionIdPropRef.current &&
          !customTitlePropRef.current &&
          Boolean(sessionConfigIdPropRef.current));

      if (stillOnSameConversation) {
        const merged = mergeUnsentComposerDraft(latestDraftRef.current, unsentDraft);
        latestDraftRef.current = merged;
        setComposerDraft(activeContextKeyRef.current, merged);
        setText(merged.text);
        setCaretPos(merged.text.length);
        setImages(merged.images);
        setAttachments(merged.attachments);
      } else {
        const merged = mergeUnsentComposerDraft(getComposerDraft(originDraftKey), unsentDraft);
        setComposerDraft(originDraftKey, merged);
      }
      if (sendErr) {
        onToast(sendErr instanceof Error ? sendErr.message : "发送失败");
      } else {
        onToast("发送前已切换会话，未发送内容已自动保留在原对话草稿中");
      }
    }

    sendingRef.current = false;
    setSending(false);
  }

  const models = useMemo(() => {
    const base = sessionConfig?.availableModels?.length
      ? [...sessionConfig.availableModels]
      : deviceModels && deviceModels.length > 0
        ? [...deviceModels]
        : [...DEFAULT_MODELS];
    for (const dm of deviceModels ?? []) {
      if (!base.some((m) => m.id === dm.id)) {
        base.push(dm);
      }
    }
    return base;
  }, [sessionConfig?.availableModels, deviceModels]);
  const codexFallbackSlug = useMemo(
    () =>
      pickCodexModelSlugFromGroupModels(
        modelUsage?.quotaGroups.find((g) => g.source === "codex")?.models
      ),
    [modelUsage]
  );
  const activeModelId = sessionConfig?.model ?? models[0]?.id ?? "gemini-4-neon";
  const isCodexActive = activeModelId === "codex" || activeModelId.startsWith("codex:");
  const activeModelOpt = models.find((m) => m.id === activeModelId);
  const activeModelName = formatModelDisplayName(
    activeModelOpt ?? { id: activeModelId, name: sessionConfig?.model ?? "Gemini Neon" },
    codexFallbackSlug
  );
  const shortModel = activeModelName
    .replace(/^Gemini\s+/i, "")
    .replace(/^Claude\s+/i, "");
  const effectiveChannel: ExecutionChannel = isCodexActive
    ? "codex"
    : (sessionConfig?.executionChannel ??
      (desktopBridgeConnected && (!activeSession || activeSession.source !== "acp")
        ? "desktop"
        : "acp"));
  const supportsMobileApproval = effectiveChannel === "acp";
  const effectivePolicy: ExecPolicy =
    !supportsMobileApproval && sessionConfig?.execPolicy === "ask"
      ? "auto"
      : (sessionConfig?.execPolicy ?? "auto");
  const execPolicyOptions: Array<{
    value: ExecPolicy;
    label: string;
    disabled?: boolean;
    title?: string;
  }> = [
    { value: "auto", label: "全自动" },
    {
      value: "ask",
      label: "交互审批",
      disabled: !supportsMobileApproval,
      title: !supportsMobileApproval
        ? effectiveChannel === "codex"
          ? "Codex 非交互 CLI 不支持手机端逐条审批弹窗，仅支持全自动或只读规划 (-s read-only)"
          : "桌面直连通道暂不支持转发工具权限弹窗至手机，可在全自动与只读规划间切换"
        : undefined
    },
    { value: "plan", label: "只读规划" }
  ];

  const supportedThoughtLevels = useMemo(
    () => resolveSupportedThoughtLevelsForModel(activeModelId, activeModelOpt, sessionConfig),
    [activeModelId, activeModelOpt, sessionConfig]
  );
  const supportedThoughtOptions = useMemo(() => {
    const labelMap: Record<ThoughtLevel, string> = {
      low: "Low",
      medium: "Med",
      high: "High",
      xhigh: "XHigh"
    };
    return supportedThoughtLevels.map((lvl) => ({
      value: lvl,
      label: labelMap[lvl] ?? lvl
    }));
  }, [supportedThoughtLevels]);
  const effectiveThoughtValue: ThoughtLevel =
    supportedThoughtLevels.length === 0
      ? "high"
      : supportedThoughtLevels.includes(sessionConfig?.thoughtLevel ?? "high")
        ? (sessionConfig?.thoughtLevel ?? "high")
        : supportedThoughtLevels.includes("high")
          ? "high"
          : supportedThoughtLevels[supportedThoughtLevels.length - 1]!;

  const policyLabel =
    effectivePolicy === "ask"
      ? "审批"
      : effectivePolicy === "plan"
        ? "只读"
        : "全自动";
  const thoughtShortLabel =
    supportedThoughtLevels.length === 0
      ? null
      : effectiveThoughtValue === "low"
        ? "Low"
        : effectiveThoughtValue === "medium"
          ? "Med"
          : effectiveThoughtValue === "xhigh"
            ? "XHigh"
            : "High";


  const sessionTitle =
    activeSession?.title ||
    customTitle ||
    (draftProjectName ? `新对话 · ${draftProjectName}` : "新对话");
  const deviceOffline = !activeDevice || !deviceOnline || !relayConnected;
  const canOpenConfig = !deviceOffline && !loadingSession;
  const hasDraftContent =
    text.trim().length > 0 || images.length > 0 || attachments.length > 0;
  const lowestQuota = getLowestQuotaFraction(modelUsage);
  const backDot: "running" | "unread" | null = hasOtherRunning
    ? "running"
    : hasOtherUnread
      ? "unread"
      : null;
  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
  const lastMsgAskCalls = useMemo(() => {
    if (!lastMsg || lastMsg.role !== "assistant" || !lastMsg.toolCalls?.length) return [];
    return getAskQuestionCalls(lastMsg.toolCalls);
  }, [lastMsg]);
  const sessionScope = activeSession?.sessionId ?? "draft";
  const hasPendingAskQuestion = useMemo(
    () =>
      lastMsgAskCalls.some((call) => {
        const cid = `${sessionScope}:${call.toolCallId}:${(call.questions[0]?.question ?? "").slice(0, 32)}`;
        return !(call.answerText ?? localAnswers[cid]);
      }),
    [lastMsgAskCalls, localAnswers, sessionScope]
  );
  const showPendingAssistant = !receipt && running && (!lastMsg || lastMsg.role === "user");
  const subtitleModel = activeModelName;

  /** What the composer's one primary button does with the current draft (null: nothing to send). */
  const primaryAction: { kind: "send" | "queue" | "answer" | "side"; label: string } | null =
    !hasDraftContent || voiceState !== "idle"
      ? null
      : parseBtwPrompt(text).isBtw
        ? { kind: "side", label: "立即旁路快问" }
        : running && hasPendingAskQuestion
          ? { kind: "answer", label: "发送回答" }
          : running
            ? onEnqueuePrompt
              ? { kind: "queue", label: "放入等待队列" }
              : null
            : { kind: "send", label: "发送消息" };

  function openMoreMenu() {
    const el = moreBtnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const anchor = { x: r.right - 4, y: r.top, bottom: r.bottom + 4 };
    lastMenuAnchorRef.current = anchor;
    setMoreMenuAnchor(anchor);
  }

  async function submitQuestionAnswer(toolCallId: string, message: string) {
    if (submittingQuestionId || !message.trim()) return;
    setSubmittingQuestionId(toolCallId);
    isNearBottomRef.current = true;
    try {
      // The agent is blocked waiting for this answer, so always send directly
      // (never through the waiting queue), even while a turn is running.
      const sent = await onSendPrompt(message, []);
      if (sent !== false) {
        setLocalAnswers((prev) => ({ ...prev, [toolCallId]: message }));
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "提交回答失败");
      throw err;
    } finally {
      setSubmittingQuestionId(null);
    }
  }

  const submitArtifactApprove = useCallback(async (artifactPath: string) => {
    if (running) {
      onToast("当前会话正在执行中，请等待本轮结束或先打断后再批准");
      return;
    }
    isNearBottomRef.current = true;
    const msg = formatArtifactApprovalMessage(artifactPath, undefined, projectDir);
    try {
      const sent = await onSendPrompt(msg, []);
      if (sent !== false) {
        onToast("已批准执行该方案");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "发送批准指令失败");
      throw err;
    }
  }, [running, projectDir, onSendPrompt, onToast]);

  const submitArtifactComment = useCallback(async (artifactPath: string, comment: string) => {
    if (running) {
      onToast("当前会话正在执行中，请等待本轮结束后再发送修改意见");
      return;
    }
    isNearBottomRef.current = true;
    const msg = formatArtifactCommentMessage(artifactPath, comment, projectDir);
    try {
      const sent = await onSendPrompt(msg, []);
      if (sent !== false) {
        onToast("已发送文档修改意见");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "发送修改意见失败");
      throw err;
    }
  }, [running, projectDir, onSendPrompt, onToast]);

  const menuIcon = "w-[18px] h-[18px]";
  const moreMenuItems: GlassMenuItem[] = [];
  if (!parentSessionReturn && mergedSideQuestions.length > 0 && (onOpenSubsessionTab || onOpenOverviewTab)) {
    const latestSq = mergedSideQuestions[0]!;
    moreMenuItems.push({
      key: "side-questions",
      label:
        mergedSideQuestions.length === 1
          ? `旁路对话：${latestSq.title || "查看记录"}`
          : `旁路对话（${mergedSideQuestions.length} 条）`,
      icon: <GitBranch className={menuIcon} />,
      disabled: deviceOffline,
      onSelect: () => {
        if (mergedSideQuestions.length === 1 && onOpenSubsessionTab) {
          onOpenSubsessionTab(latestSq.conversationId, latestSq.title, "side_question");
        } else if (mergedSideQuestions.length > 1) {
          setSidePopoverOpen(true);
        } else {
          onOpenOverviewTab?.();
        }
      }
    });
  }
  if (onOpenOverviewTab) {
    moreMenuItems.push({
      key: "overview",
      label: "对话概览",
      icon: <LayoutList className={menuIcon} />,
      disabled: deviceOffline || (!activeSession && !customTitle),
      onSelect: onOpenOverviewTab
    });
  }
  if (onOpenWorkspaceReview) {
    moreMenuItems.push({
      key: "review",
      label: "代码变更",
      icon: <FileDiff className={menuIcon} />,
      disabled: deviceOffline,
      onSelect: onOpenWorkspaceReview
    });
  }
  if (onOpenPickerTab) {
    moreMenuItems.push({
      key: "files",
      label: "浏览文件",
      icon: <FolderOpen className={menuIcon} />,
      disabled: deviceOffline,
      onSelect: onOpenPickerTab
    });
  }
  moreMenuItems.push({
    key: "screen",
    label: "查看电脑屏幕",
    icon: <Monitor className={menuIcon} />,
    disabled: deviceOffline,
    onSelect: onQuickScreenshot
  });
  if (onToggleInspector) {
    moreMenuItems.push({
      key: "inspector",
      label: inspectorOpen ? "收起底部抽屉" : "打开底部抽屉",
      icon: <PanelBottom className={menuIcon} />,
      detail: inspectorTabCount > 0 ? String(inspectorTabCount) : undefined,
      disabled: deviceOffline,
      onSelect: onToggleInspector
    });
  }
  moreMenuItems.push({
    key: "config",
    label: "模型与权限",
    icon: <SlidersHorizontal className={menuIcon} />,
    detail: shortModel,
    disabled: !canOpenConfig,
    onSelect: () => setConfigSheetOpen(true)
  });
  if (onOpenUsage) {
    moreMenuItems.push({
      key: "usage",
      label: "模型用量与额度",
      icon: <BarChart3 className={menuIcon} />,
      detail: lowestQuota !== null ? `余 ${formatQuotaPercent(lowestQuota)}%` : undefined,
      disabled: !activeDevice,
      onSelect: onOpenUsage
    });
  }
  moreMenuItems.push({
    key: "devices",
    label: "设备与设置",
    icon: <Laptop className={menuIcon} />,
    onSelect: onOpenDevicesSheet
  });
  if (activeSession) {
    const s = activeSession;
    moreMenuItems.push(
      {
        key: "star",
        label: s.meta.starred ? "取消收藏" : "收藏",
        icon: <Star className={menuIcon} fill={s.meta.starred ? "currentColor" : "none"} />,
        dividerBefore: true,
        onSelect: () => void onUpdateMeta(s.sessionId, { starred: !s.meta.starred })
      },
      {
        key: "pin",
        label: s.meta.pinned ? "取消置顶" : "置顶",
        icon: <Pin className={menuIcon} />,
        onSelect: () => void onUpdateMeta(s.sessionId, { pinned: !s.meta.pinned })
      },
      {
        key: "unread",
        label: s.meta.markedAsUnread ? "标为已读" : "标为未读",
        icon: s.meta.markedAsUnread ? (
          <MailOpen className={menuIcon} />
        ) : (
          <Mail className={menuIcon} />
        ),
        disabled: Boolean(s.running),
        onSelect: () =>
          void onUpdateMeta(s.sessionId, {
            markedAsUnread: !Boolean(s.meta.markedAsUnread)
          })
      },
      {
        key: "rename",
        label: "重命名",
        icon: <Pencil className={menuIcon} />,
        onSelect: () => {
          setHeaderRenameDraft(s.meta.customTitle || s.title);
          setHeaderRenameOpen(true);
        }
      },
      {
        key: "archive",
        label: s.meta.archived ? "恢复（取消归档）" : "归档",
        icon: s.meta.archived ? (
          <ArchiveRestore className={menuIcon} />
        ) : (
          <Archive className={menuIcon} />
        ),
        onSelect: () => void onUpdateMeta(s.sessionId, { archived: !s.meta.archived })
      }
    );
    if (onDeleteSession) {
      moreMenuItems.push({
        key: "delete",
        label: "删除",
        icon: <Trash2 className={menuIcon} />,
        destructive: true,
        onSelect: () => setHeaderConfirmDelete(true)
      });
    }
  }
  if (devices.length > 1) {
    moreMenuItems.push({
      key: "switch-device",
      label: "切换电脑",
      icon: <ArrowLeftRight className={menuIcon} />,
      detail: activeDevice?.deviceName,
      dividerBefore: true,
      onSelect: () => setDeviceMenuAnchor(lastMenuAnchorRef.current)
    });
  }
  const deviceMenuItems: GlassMenuItem[] = devices.map((d) => {
    const on = Boolean(presence[d.deviceId]?.online);
    return {
      key: d.deviceId,
      label: d.deviceName,
      checked: d.deviceId === activeDevice?.deviceId,
      detail: (
        <span className="inline-flex items-center gap-1">
          <span
            className={`w-1.5 h-1.5 rounded-full ${
              on ? "bg-[var(--ios-green)]" : "bg-[var(--ios-gray)]"
            }`}
          />
          {on ? "在线" : "离线"}
        </span>
      ),
      onSelect: () => onSwitchDevice(d.deviceId)
    };
  });

  const footerBtn =
    "ios-press w-9 h-9 rounded-full flex items-center justify-center transition-colors";

  return (
    <div ref={rootRef} className="flex-1 flex flex-col min-h-0 relative bg-[var(--bg-system)]">
      <IOSNavBar
        left={
          <div className="lg:hidden min-w-0">
            <NavBackButton label="对话" onClick={onOpenDrawer} dot={backDot} />
          </div>
        }
        title={sessionTitle}
        subtitle={
          activeDevice ? (
            <>
              <span className="truncate">{subtitleModel}</span>
              <span aria-hidden>·</span>
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  linkRevoked
                    ? "bg-[var(--ios-red)]"
                    : !relayConnected
                    ? "bg-[var(--ios-orange)]"
                    : deviceOnline
                      ? "bg-[var(--ios-green)]"
                      : "bg-[var(--ios-gray)]"
                }`}
              />
              <span className="truncate max-w-[24vw]">
                {activeDevice.deviceName}{" "}
                {linkRevoked
                  ? "已取消配对"
                  : !relayConnected
                    ? "连接中"
                    : deviceOnline
                      ? ""
                      : "离线"}
              </span>
              {!linkRevoked && relayConnected && deviceOnline && <LinkRoute client={client} />}
            </>
          ) : (
            <span>未绑定电脑</span>
          )
        }
        onTitleClick={
          canOpenConfig
            ? () => setConfigSheetOpen(true)
            : activeDevice
              ? onOpenDevicesSheet
              : onOpenPair
        }
        right={
          <>
            <span ref={moreBtnRef} className="inline-flex">
              <NavIconButton label="更多会话与工作区选项" onClick={openMoreMenu}>
                <Ellipsis className="w-[22px] h-[22px]" strokeWidth={2} />
                {inspectorTabCount > 0 && !inspectorOpen && (
                  <span className="absolute top-2 right-1.5 min-w-[15px] h-[15px] px-1 rounded-full bg-[var(--ios-blue)] text-white text-[10px] font-semibold flex items-center justify-center tabular-nums ring-2 ring-[var(--glass-bg-strong)]">
                    {inspectorTabCount}
                  </span>
                )}
              </NavIconButton>
            </span>
            <NavIconButton
              label="新建对话"
              disabled={deviceOffline}
              onClick={() => void onNewSession()}
            >
              <SquarePen className="w-[21px] h-[21px]" strokeWidth={1.9} />
            </NavIconButton>
          </>
        }
        bottom={
          (loadingSession ||
            syncingSession ||
            bootHydrating ||
            (!linkRevoked && Boolean(activeDevice) && !relayConnected)) && (
            <div
              role="progressbar"
              aria-label={loadingSession || bootHydrating ? "正在加载会话历史" : "正在后台同步最新消息"}
              className="absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-[var(--accent-soft)] pointer-events-none"
            >
              <div className="h-full w-2/5 rounded-full bg-[var(--ios-blue)] agy-indeterminate-bar" />
            </div>
          )
        }
      />

      <GlassMenu
        open={Boolean(moreMenuAnchor)}
        onClose={() => setMoreMenuAnchor(null)}
        anchor={moreMenuAnchor}
        items={moreMenuItems}
        width={264}
        align="right"
      />
      <GlassMenu
        open={Boolean(deviceMenuAnchor)}
        onClose={() => setDeviceMenuAnchor(null)}
        anchor={deviceMenuAnchor}
        items={deviceMenuItems}
        header="切换受控电脑"
        width={250}
        align="right"
      />

      {/* Keep cached chats quiet during routine background sync (the 2px nav bar handles progress);
          surface the status strip for errors, receipts, waiting approvals, completions, or empty chats. */}
      {(() => {
        const hasActionableStripState = Boolean(
          sessionLoadError ||
          turnIssue ||
          receipt ||
          (permissionRequest && permissionElsewhereTitle === null) ||
          turnCompleted
        );
        const showStatusStrip = Boolean(
          activeDevice &&
          relayConnected &&
          deviceOnline &&
          (messages.length > 0
            ? hasActionableStripState
            : Boolean(receipt || turnIssue || (serverConfirmedEmpty && !sessionLoadError)))
        );
        if (!showStatusStrip || !activeDevice) return null;
        return (
          <SessionStatusStrip
            hasDevice
            relayConnected={relayConnected}
            deviceOnline={deviceOnline}
            linkRevoked={linkRevoked}
            loadingSession={loadingSession}
            syncingSession={syncingSession}
            bootHydrating={bootHydrating}
            running={running}
            waitingForApproval={Boolean(permissionRequest && permissionElsewhereTitle === null)}
            sessionLoadError={sessionLoadError}
            receipt={receipt}
            turnCompleted={turnCompleted}
            turnIssue={turnIssue}
            loadPhaseText={loadPhaseText}
            serverConfirmedEmpty={serverConfirmedEmpty}
            deviceName={activeDevice.deviceName}
            queuedCount={queuedMessages.length}
            onRetry={messages.length ? onRetryLoadSession : undefined}
          />
        );
      })()}

      {/* Desktop concurrent run awareness banner (non-blocking) */}
      {activeSession?.source === "brain" &&
        desktopBridgeConnected &&
        Boolean(activeSession.running) &&
        !receipt &&
        !(permissionRequest && permissionElsewhereTitle === null) && (
          <div className="ios-hairline-b px-4 py-1.5 bg-[rgba(37,99,235,0.06)] dark:bg-[rgba(59,130,246,0.14)] flex items-center gap-2 shrink-0">
            <Laptop className="w-3.5 h-3.5 shrink-0 text-[var(--ios-blue)]" />
            <span className="ios-caption text-[var(--label-2)] truncate">
              电脑端任务运行中 · 发送前留意避免与电脑端重复发指令
            </span>
          </div>
        )}

      {/* Best-of-N parallel variant switcher */}
      {bestOfNGroup && bestOfNGroup.variants.length > 1 && (
        <div className="ios-hairline-b px-3 py-1.5 bg-[var(--bg-grouped-2)] flex items-center gap-1.5 overflow-x-auto no-scrollbar shrink-0">
          <span className="ios-caption font-semibold text-[var(--ios-indigo)] shrink-0 mr-0.5">
            多方案
          </span>
          {bestOfNGroup.variants.map((v) => {
            const isCur = v.sessionId === activeSession?.sessionId;
            return (
              <button
                key={v.sessionId}
                type="button"
                onClick={() => onSelectBestOfNVariant?.(v.sessionId)}
                className={`ios-press shrink-0 h-7 px-2.5 rounded-full text-[12px] font-medium transition-colors ${
                  isCur
                    ? "bg-[var(--ios-indigo)] text-white"
                    : "bg-[var(--fill-3)] text-[var(--label)]"
                }`}
              >
                {v.label}
              </button>
            );
          })}
          {activeSession && onAdoptBestOfNVariant && (() => {
            const cur = bestOfNGroup.variants.find((v) => v.sessionId === activeSession.sessionId);
            if (!cur) return null;
            return (
              <button
                type="button"
                onClick={() => onAdoptBestOfNVariant(cur.sessionId, cur.label, cur.branch)}
                className="ios-press ml-auto shrink-0 h-7 px-2.5 rounded-full bg-[rgba(52,199,89,0.16)] text-[var(--ios-green)] text-[12px] font-semibold"
              >
                采纳此方案
              </button>
            );
          })()}
        </div>
      )}

      {/* Side-question return banner */}
      {parentSessionReturn && onReturnToParentSession && (
        <div className="ios-hairline-b px-4 py-2 bg-[var(--bg-system)] flex items-center justify-between gap-3 shrink-0">
          <span className="flex items-center gap-1.5 ios-subhead text-[var(--label-2)] min-w-0">
            <GitBranch className="w-4 h-4 shrink-0 text-[var(--ios-orange)]" />
            <span className="truncate">分支来自：{parentSessionReturn.title || "主对话"}</span>
          </span>
          <IOSButton
            variant="tinted"
            size="sm"
            className="shrink-0 whitespace-nowrap"
            onClick={onReturnToParentSession}
          >
            返回原对话
          </IOSButton>
        </div>
      )}

      {/* Brain mirror banner (only shown when Desktop Sidecar is offline and ACP manual takeover is needed) */}
      {activeSession && activeSession.source === "brain" && !desktopBridgeConnected && (
        <div className="ios-hairline-b px-4 py-2 bg-[var(--bg-system)] flex items-center justify-between gap-3 shrink-0">
          <span className="flex items-center gap-1.5 ios-subhead text-[var(--label-2)] min-w-0">
            <Laptop className="w-4 h-4 shrink-0 text-[var(--ios-blue)]" />
            <span className="truncate">桌面离线会话 · 发消息即通过 ACP 接力</span>
          </span>
          <IOSButton
            variant="filled"
            size="sm"
            className="shrink-0 whitespace-nowrap"
            onClick={() => void onResumeBrainSession()}
          >
            立即接力
          </IOSButton>
        </div>
      )}

      {/* Live Subagent / Side Question / Background Task Activity Banner */}
      {hasLiveActivityBanner && (runningSubCount > 0 || runningSideCount > 0 ? (
        <div
          data-testid="live-activity-banner"
          className="ios-hairline-b w-full px-3.5 py-2 bg-[rgba(37,99,235,0.06)] dark:bg-[rgba(59,130,246,0.16)] shrink-0 flex flex-col gap-1.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 min-w-0">
              <span className="relative flex h-2.5 w-2.5 shrink-0">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--ios-green)] opacity-75" />
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-[var(--ios-green)]" />
              </span>
              {runningSideCount > 0 && runningSubCount === 0 ? (
                <GitBranch className="w-4 h-4 shrink-0 text-[var(--ios-orange)]" strokeWidth={2.2} />
              ) : (
                <Bot className="w-4 h-4 shrink-0 text-[var(--ios-blue)]" strokeWidth={2.2} />
              )}
              <span className="text-[13.5px] font-semibold text-[var(--label)] truncate">
                {liveActivityHeadline}
              </span>
            </span>
            {onOpenOverviewTab && (
              <button
                type="button"
                onClick={onOpenOverviewTab}
                className="ios-press inline-flex items-center gap-0.5 text-[12.5px] font-semibold text-[var(--ios-blue)] shrink-0"
              >
                总览详情
                <ChevronRight className="w-3.5 h-3.5" strokeWidth={2.4} />
              </button>
            )}
          </div>

          {runningSubagents.length > 0 || runningSideQuestions.length > 0 ? (
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
              {runningSideQuestions.map((sq) => (
                <button
                  key={`sq-${sq.conversationId}`}
                  type="button"
                  onClick={() =>
                    onOpenSubsessionTab
                      ? onOpenSubsessionTab(sq.conversationId, sq.title, "side_question")
                      : onOpenOverviewTab?.()
                  }
                  className="ios-press inline-flex items-center gap-1.5 max-w-[250px] px-2.5 py-1 rounded-full bg-[var(--bg-grouped-2)] ring-1 ring-inset ring-[rgba(234,88,12,0.3)] text-left shrink-0"
                >
                  <Loader2
                    className="w-3 h-3 shrink-0 text-[var(--ios-orange)] animate-spin"
                    strokeWidth={2.5}
                  />
                  <span className="text-[12px] font-semibold text-[var(--label)] truncate">
                    旁路 · {sq.title || "快问快答"}
                  </span>
                </button>
              ))}
              {runningSubagents.map((sa) => (
                <button
                  key={sa.conversationId}
                  type="button"
                  data-testid="live-subagent-pill"
                  onClick={() =>
                    onOpenSubsessionTab
                      ? onOpenSubsessionTab(
                          sa.conversationId,
                          sa.role,
                          "subagent",
                          sa.typeName
                        )
                      : onOpenOverviewTab?.()
                  }
                  className="ios-press inline-flex items-center gap-1.5 max-w-[250px] px-2.5 py-1 rounded-full bg-[var(--bg-grouped-2)] ring-1 ring-inset ring-[rgba(37,99,235,0.26)] text-left shrink-0"
                >
                  <Loader2
                    className="w-3 h-3 shrink-0 text-[var(--ios-blue)] animate-spin"
                    strokeWidth={2.5}
                  />
                  <span className="text-[12px] font-semibold text-[var(--label)] truncate">
                    {sa.role}
                  </span>
                  {sa.latestActivity && (
                    <span className="text-[11px] text-[var(--label-2)] truncate max-w-[120px]">
                      · {sa.latestActivity}
                    </span>
                  )}
                </button>
              ))}
            </div>
          ) : liveActivityDetail ? (
            <button
              type="button"
              onClick={onOpenOverviewTab}
              className="text-left ios-footnote text-[var(--label-2)] truncate"
            >
              正在协同：{liveActivityDetail}
            </button>
          ) : null}
        </div>
      ) : onOpenOverviewTab ? (
        <button
          type="button"
          onClick={onOpenOverviewTab}
          data-testid="live-activity-banner"
          className="ios-hairline-b w-full px-4 py-2 bg-[rgba(52,199,89,0.08)] active:bg-[rgba(52,199,89,0.14)] flex items-center justify-between gap-2.5 shrink-0 text-left transition-colors"
        >
          <span className="flex items-center gap-2 min-w-0">
            <Loader2
              className="w-4 h-4 shrink-0 text-[var(--ios-green)] animate-spin"
              strokeWidth={2.4}
            />
            <Terminal className="w-3.5 h-3.5 shrink-0 text-[var(--ios-blue)]" strokeWidth={2.2} />
            <span className="ios-subhead font-medium text-[var(--label)] shrink-0">
              {liveActivityHeadline}
            </span>
            {liveActivityDetail && (
              <span className="ios-footnote text-[var(--label-2)] truncate">
                · {liveActivityDetail}
              </span>
            )}
          </span>
          <span className="flex items-center gap-0.5 ios-footnote font-semibold text-[var(--ios-green)] shrink-0">
            实时进度
            <ChevronRight className="w-3.5 h-3.5" strokeWidth={2.4} />
          </span>
        </button>
      ) : null)}

      {/* Connection state that needs the user: always visible, with the one thing to do about it */}
      {activeDevice && (linkRevoked || !relayConnected || !deviceOnline) && (
        <div
          role="status"
          data-testid="link-rail"
          className={`ios-hairline-b w-full px-4 py-2 flex items-center gap-3 shrink-0 ${
            linkRevoked
              ? "bg-[rgba(255,59,48,0.10)]"
              : !relayConnected
                ? "bg-[rgba(255,149,0,0.12)]"
                : "bg-[var(--fill-4)]"
          }`}
        >
          <span className="flex-1 min-w-0 ios-footnote text-[var(--label)] truncate">
            {linkRevoked
              ? `「${activeDevice.deviceName}」已取消这台手机的配对`
              : !relayConnected
                ? "正在连接中继服务器…"
                : `「${activeDevice.deviceName}」不在线，上线后自动恢复`}
          </span>
          {linkRevoked ? (
            <button
              type="button"
              onClick={onOpenPair}
              className="ios-press shrink-0 ios-footnote font-semibold text-[var(--ios-red)] min-h-[32px] px-1"
            >
              重新配对
            </button>
          ) : onRetryLink ? (
            <button
              type="button"
              onClick={onRetryLink}
              className="ios-press shrink-0 ios-footnote font-semibold text-[var(--ios-blue)] min-h-[32px] px-1"
            >
              立即重试
            </button>
          ) : null}
        </div>
      )}

      {/* Message stream */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto overscroll-contain px-4 pt-4 relative"
        style={{
          paddingBottom: drawerHalfOpen ? "56vh" : `${Math.max(composerH, 0) + 20}px`
        }}
      >
        {!activeDevice && (
          <div className="max-w-sm mx-auto pt-16 px-4 flex flex-col items-center text-center">
            <img
              src="./icons/icon-192.png?v=2"
              alt="AgyLink"
              className="w-14 h-14 rounded-[14px] shadow-[0_2px_10px_rgba(0,0,0,0.12)]"
            />
            <h3 className="ios-title3 font-semibold mt-4 text-[var(--label)]">欢迎使用 AgyLink</h3>
            <p className="ios-footnote text-[var(--label-2)] mt-1.5 leading-relaxed">
              无需翻墙，手机端通过端到端加密（ECDH + AES-256-GCM）直连 Windows / Mac 电脑上的 Antigravity。
            </p>
            <IOSButton variant="filled" size="lg" className="mt-6" onClick={onOpenPair}>
              扫码或输入配对码绑定电脑
            </IOSButton>
          </div>
        )}

        {activeDevice && (loadingSession || bootHydrating) && messages.length === 0 && (
          <div aria-busy="true" aria-live="polite" className="max-w-3xl mx-auto pt-2 pb-6 space-y-6">
            <div className="flex flex-col items-center gap-2.5">
              <span className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[var(--fill-4)] ios-footnote text-[var(--label-2)]">
                <Loader2 className="w-3.5 h-3.5 text-[var(--ios-blue)] animate-spin shrink-0" />
                <span className="truncate max-w-[72vw]">
                  {!relayConnected
                    ? "正在建立端到端加密连接…"
                    : !deviceOnline
                      ? `正在连接「${activeDevice.deviceName}」…`
                      : activeSession?.title
                        ? `正在加载「${activeSession.title}」最新消息…`
                        : "正在恢复最近对话与消息记录…"}
                </span>
              </span>
              {slowEmptyLoad && (onRetryLoadSession || onRetryLink) && (
                <button
                  type="button"
                  onClick={() => (onRetryLoadSession ? onRetryLoadSession() : onRetryLink?.())}
                  className="ios-press min-h-[36px] px-3.5 rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] text-[12.5px] font-semibold"
                >
                  网络较慢，立即重试
                </button>
              )}
            </div>
            <div className="space-y-5">
              <div className="flex justify-end">
                <div className="w-[62%] max-w-[260px] rounded-[20px] rounded-br-[6px] p-3.5 bg-[var(--fill-3)] space-y-2">
                  <div className="h-3 rounded-full agy-skeleton w-full" />
                  <div className="h-3 rounded-full agy-skeleton w-2/3" />
                </div>
              </div>
              <div className="space-y-3 pr-4">
                <div className="h-4 rounded-full agy-skeleton w-[40%] max-w-[180px]" />
                <div className="space-y-2.5 pt-0.5">
                  <div className="h-3.5 rounded-full agy-skeleton w-[94%]" />
                  <div className="h-3.5 rounded-full agy-skeleton w-[86%]" />
                  <div className="h-3.5 rounded-full agy-skeleton w-[64%]" />
                </div>
              </div>
              <div className="flex justify-end">
                <div className="w-[48%] max-w-[210px] rounded-[20px] rounded-br-[6px] p-3.5 bg-[var(--fill-4)]">
                  <div className="h-3 rounded-full agy-skeleton w-4/5" />
                </div>
              </div>
              <div className="space-y-2.5 pr-6 opacity-75">
                <div className="h-3.5 rounded-full agy-skeleton w-[88%]" />
                <div className="h-3.5 rounded-full agy-skeleton w-[76%]" />
                <div className="h-3.5 rounded-full agy-skeleton w-[52%]" />
              </div>
            </div>
          </div>
        )}

        {activeDevice && !loadingSession && !bootHydrating && messages.length === 0 && (
          <div className="max-w-sm mx-auto pt-16 px-4 flex flex-col items-center text-center">
            <img
              src="./icons/icon-192.png?v=2"
              alt="AgyLink"
              className="w-14 h-14 rounded-[14px] shadow-[0_2px_10px_rgba(0,0,0,0.12)]"
            />
            {!linkRevoked && (sessionLoadError || (!serverConfirmedEmpty && activeSession && !draftProjectName && deviceOnline && !loadingSessions)) ? (
              <>
                <div className="mt-4 ios-headline text-[var(--label)]">
                  {activeSession?.title ? `「${activeSession.title}」` : "该会话记录暂未加载完成"}
                </div>
                <p className="ios-footnote text-[var(--label-2)] mt-1.5 leading-relaxed">
                  {sessionLoadError || loadPhaseText || "网络通道较慢或连接刚刚恢复，点击下方按钮即可重新拉取最新对话记录"}
                </p>
                {onRetryLoadSession && (
                  <IOSButton
                    variant="filled"
                    size="md"
                    className="mt-5"
                    onClick={onRetryLoadSession}
                  >
                    重新加载对话记录
                  </IOSButton>
                )}
              </>
            ) : (
              <>
                <div className="mt-4 flex items-center justify-center gap-2 ios-headline text-[var(--label)]">
                  {!linkRevoked && (!relayConnected || !deviceOnline || loadingSessions) && (
                    <Loader2 className="w-4 h-4 text-[var(--ios-blue)] animate-spin shrink-0" />
                  )}
                  <span>
                    {linkRevoked
                      ? `「${activeDevice.deviceName}」已取消这台手机的配对`
                      : !relayConnected
                        ? "正在连接加密中继服务器..."
                        : !deviceOnline
                          ? `等待「${activeDevice.deviceName}」上线...`
                          : loadingSessions
                            ? `正在同步「${activeDevice.deviceName}」的项目与会话...`
                            : `已端到端加密连接「${activeDevice.deviceName}」`}
                  </span>
                </div>
                <p className="ios-footnote text-[var(--label-2)] mt-1.5 leading-relaxed">
                  {serverConfirmedEmpty
                    ? "当前会话还没有消息，可以直接开始对话"
                    : !activeSession && draftProjectName
                    ? `目标项目：${draftProjectName} · 发送首条消息后才会创建并显示在对话列表`
                    : "发送首条消息后才会创建并显示在对话列表，或点击左上角「对话」按项目浏览历史与实时对话"}
                </p>
              </>
            )}
          </div>
        )}

        <div ref={attachRowsObserver} className="chat-rows max-w-3xl mx-auto flex flex-col gap-5">
          {activeDevice && messages.length > 0 && (hasMoreHistory || loadingHistory) && (
            <div className="flex justify-center pt-1">
              <button
                type="button"
                disabled={loadingHistory}
                onClick={triggerLoadMoreHistory}
                data-testid="load-more-history-btn"
                className="ios-press inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-[var(--fill-4)] text-[12.5px] font-medium text-[var(--label-2)] disabled:opacity-60"
              >
                {loadingHistory ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--ios-blue)]" />
                    <span>正在加载更早历史对话...</span>
                  </>
                ) : (
                  <>
                    <ArrowUp className="w-3.5 h-3.5 text-[var(--ios-blue)]" />
                    <span>向上滑动或点击加载更早历史对话</span>
                  </>
                )}
              </button>
            </div>
          )}
          {messages.map((m, idx) => {
            const { cleanContent, combinedThinking } = splitInlineThoughts(
              m.content,
              m.thinking
            );
            const isLastStreaming =
              running && idx === messages.length - 1 && m.role === "assistant";

            if (m.role === "user") {
              const feedbackMeta = parseArtifactFeedbackMessage(m.content);
              const approval = feedbackMeta?.approved ? parseApprovalMessage(m.content) : null;
              const bubbleText = feedbackMeta ? feedbackMeta.extraText.trim() : cleanContent;
              const parsedSkills = parsePromptSkills(bubbleText, commandMap);
              return (
                <div key={m.id} data-turn-id={m.id} className="group flex flex-col items-end gap-1.5">
                  {m.images && m.images.length > 0 && (
                    <div className="flex flex-wrap justify-end gap-1.5 max-w-[80%]">
                      {m.images.map((img, i) => {
                        const src = `data:${img.mimeType};base64,${img.dataBase64}`;
                        const single = m.images!.length === 1;
                        return (
                          <img
                            key={i}
                            src={src}
                            alt={img.name || "attachment"}
                            onClick={() => setZoomImg(src)}
                            className={
                              single
                                ? "max-w-[210px] max-h-[260px] w-auto h-auto object-cover rounded-[18px] cursor-pointer bg-[var(--fill-3)] ring-[0.5px] ring-black/10 dark:ring-white/10 shadow-[0_1px_4px_rgba(0,0,0,0.08)]"
                                : "w-[116px] h-[116px] object-cover rounded-[16px] cursor-pointer bg-[var(--fill-3)] ring-[0.5px] ring-black/10 dark:ring-white/10"
                            }
                          />
                        );
                      })}
                    </div>
                  )}
                  {approval && (
                    <ApprovalChip
                      artifactPath={approval.artifactPath}
                      artifactTitle={approval.artifactTitle}
                      onOpenFile={onOpenFile}
                    />
                  )}
                  {feedbackMeta && !feedbackMeta.approved && (
                    <span className="inline-flex max-w-full items-center gap-1.5 min-h-[30px] pl-2.5 pr-3 py-1 rounded-full bg-[var(--fill-4)] text-[14px] leading-[19px]">
                      <FileText className="w-4 h-4 shrink-0 text-[var(--ios-blue)]" strokeWidth={2} />
                      <span className="shrink-0 text-[var(--label-2)]">文档批注 ·</span>
                      <button
                        type="button"
                        disabled={!onOpenFile}
                        onClick={() => onOpenFile?.(feedbackMeta.artifactPath)}
                        className="ios-press min-w-0 truncate font-medium text-[var(--ios-blue)] text-left"
                      >
                        {feedbackMeta.artifactTitle}
                      </button>
                    </span>
                  )}
                  {parsedSkills.invoked.length > 0 && (
                    <div className="flex flex-col items-end gap-1.5 w-full">
                      {parsedSkills.invoked.map((cmd) => (
                        <SkillInvocationCard
                          key={cmd.name}
                          command={cmd}
                          onInspect={setInspectingSkill}
                        />
                      ))}
                    </div>
                  )}
                  {parsedSkills.cleanProse &&
                    (() => {
                      const proseLen = parsedSkills.cleanProse.length;
                      const proseLineCount = parsedSkills.cleanProse.split("\n").length;
                      const isLongBrief = proseLen > 140 || proseLineCount > 3;
                      const actionsExpanded =
                        activeUserActionMsgId === m.id || copiedMsgId === m.id;
                      return (
                        <div
                          role="button"
                          tabIndex={0}
                          aria-expanded={actionsExpanded}
                          aria-label="展开或收起该条提问的复制与重新编辑操作"
                          onClick={() => {
                            const sel = window.getSelection?.()?.toString() || "";
                            if (sel) return;
                            setActiveUserActionMsgId((cur) => (cur === m.id ? null : m.id));
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setActiveUserActionMsgId((cur) => (cur === m.id ? null : m.id));
                            }
                          }}
                          className={
                            isLongBrief
                              ? "w-full max-w-[94%] rounded-[16px] px-4 py-3 bg-[var(--fill-4)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] focus-visible:ring-2 focus-visible:ring-[var(--ios-blue)] outline-none text-[var(--label)] text-[15.5px] leading-[1.66] whitespace-pre-wrap break-words select-text cursor-pointer"
                              : "max-w-[85%] rounded-[18px] rounded-br-[6px] px-3.5 py-2 bg-[var(--accent-soft)] ring-[0.5px] ring-inset ring-[rgba(37,99,235,0.16)] focus-visible:ring-2 focus-visible:ring-[var(--ios-blue)] outline-none text-[var(--label)] text-[15.5px] leading-[1.6] whitespace-pre-wrap break-words select-text cursor-pointer"
                          }
                        >
                          {parsedSkills.segments.map((seg, si) => {
                            if (seg.type === "skill") {
                              return (
                                <InlineSkillPill
                                  key={`${seg.command.name}-${si}`}
                                  command={seg.command}
                                  variant="neutral"
                                  onInspect={setInspectingSkill}
                                />
                              );
                            }
                            const parts = seg.value.split(
                              /(\[历史对话:\s*[^\]()]+?\s*\([A-Za-z0-9_-]{6,16}\)\])/g
                            );
                            return (
                              <span key={si}>
                                {parts.map((part, pi) => {
                                  const m = /^\[历史对话:\s*([^\]()]+?)\s*\(([A-Za-z0-9_-]{6,16})\)\]$/.exec(
                                    part
                                  );
                                  if (m && onOpenHistorySession) {
                                    return (
                                      <button
                                        key={pi}
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onOpenHistorySession(m[2]!);
                                        }}
                                        className="inline-flex items-center gap-1 px-1.5 py-0.5 mx-0.5 rounded-[6px] bg-[var(--fill-3)] text-[var(--ios-blue)] text-[12.5px] font-medium align-baseline"
                                      >
                                        💬 {m[1]!.trim()}
                                      </button>
                                    );
                                  }
                                  return <span key={pi}>{part}</span>;
                                })}
                              </span>
                            );
                          })}
                        </div>
                      );
                    })()}
                  {bubbleText && (
                    <div
                      className={`items-center gap-1.5 text-[var(--label-2)] transition-opacity ${
                        activeUserActionMsgId === m.id || copiedMsgId === m.id
                          ? "flex ios-anim-fade"
                          : "hidden lg:flex lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            if (!navigator.clipboard?.writeText) {
                              throw new Error("Clipboard unavailable");
                            }
                            await navigator.clipboard.writeText(bubbleText);
                            setCopiedMsgId(m.id);
                            onToast("已复制提问内容");
                            window.setTimeout(() => {
                              setCopiedMsgId((cur) => (cur === m.id ? null : cur));
                            }, 1200);
                          } catch {
                            onToast("复制失败，请长按气泡手动复制");
                          }
                        }}
                        title="复制消息"
                        aria-label="复制该条提问"
                        className="ios-press h-7 px-2.5 rounded-full bg-[var(--fill-4)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] inline-flex items-center gap-1 text-[12px] font-medium active:text-[var(--label)]"
                      >
                        {copiedMsgId === m.id ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-[var(--ios-green)]" strokeWidth={2.3} />
                            <span>已复制</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" strokeWidth={1.9} />
                            <span>复制</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setText((prev) =>
                            prev.trim() ? `${prev.trimEnd()}\n${bubbleText}` : bubbleText
                          );
                          setActiveUserActionMsgId(null);
                          textareaRef.current?.focus();
                        }}
                        title="放回输入框重新编辑"
                        aria-label="重新编辑该条提问"
                        className="ios-press h-7 px-2.5 rounded-full bg-[var(--fill-4)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] inline-flex items-center gap-1 text-[12px] font-medium active:text-[var(--label)]"
                      >
                        <Pencil className="w-3.5 h-3.5" strokeWidth={1.9} />
                        <span>重新编辑</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            }

            if (m.role === "system") {
              const prevMsg = idx > 0 ? messages[idx - 1] : undefined;
              const nextMsg = idx < messages.length - 1 ? messages[idx + 1] : undefined;
              if (m.id.includes("brain-err-") && nextMsg?.role === "assistant") {
                return null;
              }
              const notice = formatSystemNoticeForDisplay(cleanContent, prevMsg?.role, {
                isRunning: running,
                isLast: idx === messages.length - 1
              });
              if (notice.hidden) {
                return null;
              }
              const showRecoveryActions =
                notice.isRecoverableFailure && idx === messages.length - 1 && !running;
              return (
                <div key={m.id} data-turn-id={m.id} className="flex flex-col items-center gap-2 my-1">
                  <div className="max-w-[90%] px-3.5 py-2 rounded-[16px] bg-[var(--fill-4)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] text-[13px] leading-[19px] text-[var(--label-2)] text-center whitespace-pre-wrap break-words">
                    {notice.isRetrying ? (
                      <div className="inline-flex items-center justify-center gap-2">
                        <ThinkingDots className="text-[var(--ios-orange)] shrink-0" size={5} />
                        <span>{notice.displayText}</span>
                      </div>
                    ) : (
                      notice.displayText
                    )}
                    {showRecoveryActions && (
                      <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                        <button
                          type="button"
                          disabled={!deviceOnline || !relayConnected || sending || loadingSession || syncingSession}
                          onClick={() => {
                            isNearBottomRef.current = true;
                            if (prevMsg?.role === "assistant") {
                              void onSendPrompt("请继续完成刚才中断的步骤", []);
                            } else if (prevMsg?.role === "user") {
                              const retryText = prevMsg.content.trim();
                              const retryImgs = prevMsg.images ?? [];
                              if (retryText || retryImgs.length > 0) {
                                void onSendPrompt(retryText, retryImgs);
                              } else {
                                void onSendPrompt("请继续完成刚才中断的步骤", []);
                              }
                            } else {
                              void onSendPrompt("请继续完成刚才中断的步骤", []);
                            }
                          }}
                          className="ios-press min-h-[44px] disabled:opacity-50 px-3 rounded-full bg-[var(--ios-blue)] text-white text-[12px] font-medium inline-flex items-center gap-1 shadow-xs"
                        >
                          <span>继续执行</span>
                        </button>
                        <button
                          type="button"
                          disabled={!deviceOnline || !relayConnected || sending || loadingSession || syncingSession}
                          onClick={() => {
                            setAttachOpen(false);
                            setSidePopoverOpen(false);
                            setModelPopoverOpen(true);
                          }}
                          className="ios-press min-h-[44px] disabled:opacity-50 px-3 rounded-full bg-[var(--bg-elevated)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] text-[var(--label)] text-[12px] font-medium inline-flex items-center gap-1"
                        >
                          <span>切换模型</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            }

            // Assistant turn: no bubble, full-width editorial stream
            const toolCalls = m.toolCalls ?? EMPTY_TOOL_CALLS;
            const turnChanges = turnChangesFor(m);
            const timeline = timelineFor(m, combinedThinking);
            const hasActionableArtifacts =
              toolCalls.length > 0 && extractActionableArtifacts(toolCalls, projectDir).length > 0;
            const turnResolvedStates = hasActionableArtifacts
              ? computeTurnArtifactResolutionMap(messages, idx, projectDir)
              : EMPTY_ARTIFACT_RESOLUTION;
            const turnLabel = m.promptPreview || activeSession?.title || "本轮代码变更";
            const ago = formatAgo(m.createdAt);
            const askCalls = toolCalls.length > 0 ? getAskQuestionCalls(toolCalls) : [];
            const askCardIds = askCalls.map(
              (call) => `${sessionScope}:${call.toolCallId}:${(call.questions[0]?.question ?? "").slice(0, 32)}`
            );
            const hasConvQuestions = cleanContent.includes("```agy-qa");
            const nextUserContent =
              askCalls.length > 0 || hasConvQuestions
                ? messages.slice(idx + 1).find((x) => x.role === "user")?.content
                : undefined;
            const msgHasUnansweredAsk = askCalls.some((call, aIdx) => {
              const cid = askCardIds[aIdx];
              const fallback =
                askCalls.length === 1 &&
                !hasConvQuestions &&
                hasValidParsedAnswer(nextUserContent, call.questions.length)
                  ? nextUserContent
                  : null;
              return !(call.answerText ?? localAnswers[cid] ?? fallback);
            });
            const isActivelyGenerating = isLastStreaming && !msgHasUnansweredAsk;
            const {
              displayContent: assistantProse,
              questionSets: convQuestionSets,
              streamingPendingQuestion
            } = extractConversationalQuestions(cleanContent, isActivelyGenerating);
            const showThinkingPlaceholder =
              !receipt && isActivelyGenerating &&
              !assistantProse &&
              !streamingPendingQuestion &&
              convQuestionSets.length === 0 &&
              toolCalls.length === 0 &&
              !combinedThinking;

            return (
              <div key={m.id} data-turn-id={m.id} className="w-full min-w-0 flex flex-col gap-3"
                onClickCapture={event => {
                  if (event.target instanceof Element && event.target.closest("button[aria-expanded], [aria-label='执行时间线'] button")) {
                    pauseFollowForDetails();
                  }
                }}>
                {m.images && m.images.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {m.images.map((img, i) => {
                      const src = `data:${img.mimeType};base64,${img.dataBase64}`;
                      const single = m.images!.length === 1;
                      return (
                        <img
                          key={i}
                          src={src}
                          alt={img.name || "attachment"}
                          onClick={() => setZoomImg(src)}
                          className={
                            single
                              ? "max-w-[220px] max-h-[260px] w-auto h-auto object-cover rounded-[18px] cursor-pointer bg-[var(--fill-3)] ring-[0.5px] ring-black/10 dark:ring-white/10 shadow-[0_1px_4px_rgba(0,0,0,0.08)]"
                              : "w-[116px] h-[116px] object-cover rounded-[16px] cursor-pointer bg-[var(--fill-3)] ring-[0.5px] ring-black/10 dark:ring-white/10"
                          }
                        />
                      );
                    })}
                  </div>
                )}

                <TurnTimeline
                  key={`${activeContextKey}:${m.id}`}
                  entries={timeline}
                  isStreaming={isActivelyGenerating}
                  onOpenFile={onOpenFile}
                />

                <SubagentCalloutCards
                  toolCalls={toolCalls}
                  steps={m.steps}
                  activeOverview={activeOverview}
                  onOpenSubsessionTab={onOpenSubsessionTab}
                  onOpenOverviewTab={onOpenOverviewTab}
                />

                {assistantProse ? (
                  <div data-assistant-prose="1" className="min-w-0">
                    {(liveReveal && liveReveal.messageId === m.id) || isActivelyGenerating ? (
                      <StreamingMarkdownView
                        messageId={m.id}
                        content={assistantProse}
                        animateFromLen={
                          liveReveal && liveReveal.messageId === m.id
                            ? liveReveal.fromLen
                            : isActivelyGenerating
                              ? 0
                              : null
                        }
                        isStreaming={isActivelyGenerating}
                        onOpenFile={onOpenFile}
                        onOpenLocalPreview={onOpenLocalPreview}
                        onOpenHistorySession={onOpenHistorySession}
                        onRevealProgress={() => {
                          const el = scrollRef.current;
                          if (el && isNearBottomRef.current) {
                            el.scrollTop = el.scrollHeight;
                          }
                        }}
                      />
                    ) : (
                      <MarkdownView
                        content={assistantProse}
                        onOpenFile={onOpenFile}
                        onOpenLocalPreview={onOpenLocalPreview}
                        onOpenHistorySession={onOpenHistorySession}
                      />
                    )}
                  </div>
                ) : showThinkingPlaceholder ? (
                  <div className="flex items-center gap-2 ios-subhead text-[var(--label-2)] py-0.5">
                    <ThinkingDots className="text-[var(--ios-blue)]" size={6} />
                    <span>正在思考...</span>
                  </div>
                ) : null}

                {streamingPendingQuestion && (
                  <div className="inline-flex items-center gap-2 px-3 py-2 rounded-[12px] bg-[var(--fill-4)] ios-subhead text-[var(--ios-indigo)]">
                    <ThinkingDots size={5} />
                    <span>正在生成互动提问卡片…</span>
                  </div>
                )}

                <TurnResults
                  key={`results:${activeContextKey}:${m.id}`}
                  entries={timeline}
                  messageId={m.id}
                  toolCalls={toolCalls}
                  resolvedStates={turnResolvedStates}
                  projectDir={projectDir}
                  turnChanges={turnChanges}
                  turnLabel={turnLabel}
                  disabled={deviceOffline || running}
                  onOpenFile={onOpenFile}
                  onOpenTurnReview={onOpenTurnReview}
                  onApprove={submitArtifactApprove}
                  onComment={submitArtifactComment}
                />

                <TurnStepsCard toolCalls={toolCalls} isStreaming={isActivelyGenerating} />

                {convQuestionSets.map((qaSet, qIdx) => {
                  const cardId = `${sessionScope}:${m.id}:${qaSet.id}`;
                  const fallbackAnswer =
                    qIdx === 0 &&
                    convQuestionSets.length === 1 &&
                    askCalls.length === 0 &&
                    hasValidParsedAnswer(nextUserContent, qaSet.questions.length)
                      ? nextUserContent
                      : null;
                  return (
                    <QuestionCard
                      key={cardId}
                      toolCallId={cardId}
                      questions={qaSet.questions}
                      answerText={localAnswers[cardId] ?? fallbackAnswer}
                      disabled={deviceOffline || isActivelyGenerating}
                      submitting={submittingQuestionId === cardId}
                      onSubmit={(message: string) => submitQuestionAnswer(cardId, message)}
                    />
                  );
                })}

                {askCalls.map((call, aIdx) => {
                  const askCardId = askCardIds[aIdx];
                  const fallbackAnswer =
                    askCalls.length === 1 &&
                    convQuestionSets.length === 0 &&
                    hasValidParsedAnswer(nextUserContent, call.questions.length)
                      ? nextUserContent
                      : null;
                  const resolvedAnswer =
                    call.answerText ?? localAnswers[askCardId] ?? fallbackAnswer;
                  return (
                    <QuestionCard
                      key={askCardId}
                      toolCallId={askCardId}
                      questions={call.questions}
                      answerText={resolvedAnswer}
                      disabled={deviceOffline}
                      submitting={submittingQuestionId === askCardId}
                      hintText={
                        idx === messages.length - 1 && running && !resolvedAnswer
                          ? "点击选项后提交，将在手机端无缝续接推进"
                          : undefined
                      }
                      onSubmit={(message: string) =>
                        submitQuestionAnswer(askCardId, message)
                      }
                    />
                  );
                })}

                {/* Turn footer actions */}
                {!isLastStreaming &&
                  (assistantProse ||
                    convQuestionSets.length > 0 ||
                    askCalls.length > 0 ||
                    turnChanges.length > 0) && (
                  <div className="flex items-center gap-0.5 -ml-2 text-[var(--label-3)]">
                    {assistantProse && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            if (!navigator.clipboard?.writeText) {
                              throw new Error("Clipboard unavailable");
                            }
                            await navigator.clipboard.writeText(assistantProse);
                            setCopiedMsgId(m.id);
                            onToast("已复制回复内容");
                            window.setTimeout(() => {
                              setCopiedMsgId((cur) => (cur === m.id ? null : cur));
                            }, 1200);
                          } catch {
                            onToast("复制失败，请长按正文手动复制");
                          }
                        }}
                        title="复制回复"
                        aria-label="复制该条回复"
                        className={`${footerBtn} active:text-[var(--label)]`}
                      >
                        {copiedMsgId === m.id ? (
                          <Check className="w-[18px] h-[18px] text-[var(--ios-green)]" strokeWidth={2} />
                        ) : (
                          <Copy className="w-[18px] h-[18px]" strokeWidth={1.8} />
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        const snippet = (assistantProse || turnLabel).slice(0, 120).trim();
                        if (!snippet) return;
                        setText((prev) =>
                          prev ? `${prev}\n> ${snippet}\n` : `关于「${snippet}」：\n`
                        );
                        textareaRef.current?.focus();
                      }}
                      title="引用继续追问"
                      aria-label="引用继续追问"
                      className={`${footerBtn} active:text-[var(--label)]`}
                    >
                      <CornerUpLeft className="w-[18px] h-[18px]" strokeWidth={1.8} />
                    </button>

                    {ago && (
                      <span className="ml-1.5 ios-caption text-[var(--label-3)] tabular-nums">
                        {ago}
                      </span>
                    )}
                  </div>
                )}

                {isLastStreaming && <TurnFocusLine toolCalls={toolCalls} isStreaming />}
              </div>
            );
          })}

          {showPendingAssistant && messages.length > 0 && (
            <div className="flex items-center gap-2 ios-subhead text-[var(--label-2)] py-0.5">
              <ThinkingDots className="text-[var(--ios-blue)]" size={6} />
              <span>正在思考...</span>
            </div>
          )}
        </div>
      </div>

      {/* Scroll to bottom */}
      {showScrollBtn && (
        <button
          type="button"
          onClick={scrollToBottom}
          aria-label="回到底部"
          className="ios-press ios-glass-strong absolute right-4 z-30 w-11 h-11 rounded-full flex items-center justify-center text-[var(--label)] shadow-[0_2px_12px_rgba(0,0,0,0.14)] ios-anim-pop"
          style={{ bottom: `${(drawerHalfOpen ? 0 : composerH) + 12}px` }}
        >
          <ArrowDown className="w-[18px] h-[18px]" strokeWidth={2.2} />
        </button>
      )}

      {/* Floating composer */}
      {activeDevice && (
        <div
          ref={composerRef}
          className="absolute inset-x-0 bottom-0 z-30 pointer-events-none"
        >
          <div className="max-w-3xl mx-auto px-3 flex flex-col gap-2 pb-2">

            {/* Permission request panel */}
            {permissionRequest && (
              <div
                role="alertdialog"
                aria-label="需要核准操作"
                className="pointer-events-auto ios-anim-sheet rounded-[18px] bg-[var(--bg-grouped-2)] p-4 space-y-3"
                style={{ boxShadow: "var(--pop-shadow)" }}
              >
                <div className="flex items-center gap-2">
                  <span className="w-8 h-8 rounded-full bg-[rgba(255,149,0,0.15)] text-[var(--ios-orange)] flex items-center justify-center shrink-0">
                    <ShieldAlert className="w-[18px] h-[18px]" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="ios-headline text-[var(--label)]">需要你核准操作</div>
                    <div className="ios-footnote text-[var(--label-2)] line-clamp-2">
                      {permissionRequest.title}
                    </div>
                  </div>
                  {permissionMoreCount > 0 && (
                    <span
                      className="shrink-0 px-2 py-0.5 rounded-full bg-[rgba(255,149,0,0.15)] ios-caption font-semibold text-[var(--ios-orange)] tabular-nums"
                      aria-label={`还有 ${permissionMoreCount} 条待批准`}
                    >
                      还有 {permissionMoreCount} 条
                    </span>
                  )}
                </div>
                {permissionElsewhereTitle !== null && (
                  <div
                    data-testid="permission-elsewhere"
                    className="flex items-center gap-2 px-3 py-2 rounded-[10px] bg-[rgba(255,149,0,0.10)]"
                  >
                    <span className="flex-1 min-w-0 ios-footnote text-[var(--label)]">
                      <span className="text-[var(--label-2)]">来自另一个会话：</span>
                      <span className="font-medium break-words line-clamp-2">
                        {permissionElsewhereTitle || "未命名会话"}
                      </span>
                    </span>
                    {onOpenPermissionSession && (
                      <button
                        type="button"
                        onClick={onOpenPermissionSession}
                        className="ios-press shrink-0 ios-footnote font-semibold text-[var(--ios-blue)] min-h-[32px] px-1"
                      >
                        打开会话
                      </button>
                    )}
                  </div>
                )}
                {permissionRequest.commandOrPath && (
                  <pre className="px-3 py-2.5 rounded-[10px] bg-[var(--fill-4)] font-mono text-[12.5px] leading-[18px] text-[var(--label)] overflow-x-auto max-h-32 whitespace-pre-wrap break-all">
                    {permissionRequest.commandOrPath}
                  </pre>
                )}
                {(() => {
                  const isRejectOpt = (o: { optionId: string; kind?: string }) =>
                    o.optionId.includes("reject") || Boolean(o.kind?.includes("reject"));
                  const isAlwaysAllowOpt = (o: { optionId: string; kind?: string; name?: string }) =>
                    !isRejectOpt(o) &&
                    (/always|global/i.test(`${o.optionId} ${o.kind ?? ""}`) ||
                      /始终允许|永久允许|总是允许|全局允许/.test(o.name ?? ""));
                  const allowOpts = permissionRequest.options.filter((o) => !isRejectOpt(o));
                  const rejectOpts = permissionRequest.options.filter((o) => isRejectOpt(o));
                  const primary = allowOpts[0];
                  const reject = rejectOpts[0];
                  const others = [...allowOpts.slice(1), ...rejectOpts.slice(1)];
                  const respond = async (optionId: string, withInstruction = false) => {
                    if (respondingPerm) return;
                    const instruction = withInstruction ? permissionInstruction.trim() : "";
                    setConfirmAlwaysOpt(null);
                    setRespondingPerm(true);
                    try {
                      await onRespondPermission(permissionRequest.requestId, optionId);
                      // ACP currently accepts only the selected allow/reject option. When the
                      // user adds a replacement instruction, send it as a normal follow-up prompt
                      // after the rejection instead of pretending it was part of the ACP decision.
                      if (instruction) {
                        await onSendPrompt(`我拒绝刚才的操作。请改为：${instruction}`, []);
                      }
                      setPermissionInstruction("");
                    } finally {
                      setRespondingPerm(false);
                    }
                  };
                  const requestAllowOrConfirm = (opt: {
                    optionId: string;
                    kind?: string;
                    name?: string;
                  }) => {
                    if (isAlwaysAllowOpt(opt)) {
                      setConfirmAlwaysOpt({
                        optionId: opt.optionId,
                        name: opt.name || "始终允许"
                      });
                      return;
                    }
                    void respond(opt.optionId);
                  };
                  return (
                    <div className="space-y-1">
                      {confirmAlwaysOpt && (
                        <div
                          role="alertdialog"
                          aria-label="确认长期允许"
                          className="mb-2 rounded-[12px] bg-[rgba(255,149,0,0.12)] ring-[0.5px] ring-inset ring-[rgba(255,149,0,0.32)] p-3 space-y-2"
                        >
                          <div className="ios-footnote font-semibold text-[var(--ios-orange)]">
                            确认启用「{confirmAlwaysOpt.name}」？
                          </div>
                          <p className="ios-caption text-[var(--label-2)] leading-relaxed">
                            开启后，今后同类操作将不再弹窗询问，请确认该操作安全可信。
                          </p>
                          <div className="grid grid-cols-2 gap-2">
                            <IOSButton
                              variant="gray"
                              size="sm"
                              disabled={respondingPerm}
                              onClick={() => setConfirmAlwaysOpt(null)}
                              className="w-full"
                            >
                              取消
                            </IOSButton>
                            <IOSButton
                              variant="filled"
                              size="sm"
                              disabled={respondingPerm}
                              onClick={() => void respond(confirmAlwaysOpt.optionId)}
                              className="w-full"
                            >
                              确认长期允许
                            </IOSButton>
                          </div>
                        </div>
                      )}
                      {rejectOpts.length > 0 && (
                        <div className="space-y-1.5 mb-2">
                          <label className="ios-caption text-[var(--label-2)]" htmlFor="permission-replacement-instruction">
                            可选：拒绝后告诉代理怎么改（会作为下一条指令发送）
                          </label>
                          <textarea
                            id="permission-replacement-instruction"
                            value={permissionInstruction}
                            onChange={(e) => setPermissionInstruction(e.target.value)}
                            rows={2}
                            placeholder="例如：不要修改生产配置，只检查并给出建议"
                            className="w-full resize-y rounded-[10px] bg-[var(--fill-4)] px-3 py-2 ios-footnote text-[var(--label)] placeholder:text-[var(--label-3)] outline-none"
                          />
                          {permissionInstruction.trim() && (
                            <button
                              type="button"
                              disabled={respondingPerm}
                              onClick={() => void respond(rejectOpts[0].optionId, true)}
                              className="ios-press min-h-[40px] w-full rounded-[10px] bg-[rgba(255,59,48,0.10)] ios-footnote font-semibold text-[var(--ios-red)] disabled:opacity-40"
                            >
                              拒绝并发送替代指令
                            </button>
                          )}
                        </div>
                      )}
                      <div className={`grid gap-2 ${primary && reject ? "grid-cols-2" : "grid-cols-1"}`}>
                        {reject && (
                          <IOSButton
                            variant="gray"
                            size="md"
                            disabled={respondingPerm}
                            onClick={() => void respond(reject.optionId)}
                            className="w-full"
                          >
                            {reject.name || "拒绝"}
                          </IOSButton>
                        )}
                        {primary && (
                          <IOSButton
                            variant="filled"
                            size="md"
                            disabled={respondingPerm}
                            onClick={() => requestAllowOrConfirm(primary)}
                            className="w-full"
                          >
                            {respondingPerm && <Loader2 className="w-4 h-4 animate-spin" />}
                            {primary.name || "允许"}
                          </IOSButton>
                        )}
                      </div>
                      {others.map((opt) => (
                        <button
                          key={opt.optionId}
                          type="button"
                          disabled={respondingPerm}
                          onClick={() =>
                            isRejectOpt(opt)
                              ? void respond(opt.optionId)
                              : requestAllowOrConfirm(opt)
                          }
                          className={`ios-press w-full min-h-[44px] ios-body disabled:opacity-40 ${
                            isRejectOpt(opt) ? "text-[var(--ios-red)]" : "text-[var(--ios-blue)]"
                          }`}
                        >
                          {opt.name}
                        </button>
                      ))}
                    </div>
                  );
                })()}
              </div>
            )}

            {/* Floating selection quote chip */}
            {selectedQuote && (
              <div
                aria-label="引用选中段落"
                className="pointer-events-auto rounded-[14px] ios-menu-glass px-3 py-2 flex items-center gap-2"
                style={{ boxShadow: "0 4px 18px rgba(0,0,0,0.10)" }}
              >
                <CornerUpLeft className="w-4 h-4 shrink-0 text-[var(--ios-blue)]" strokeWidth={2.2} />
                <span className="flex-1 min-w-0 truncate ios-footnote text-[var(--label-2)]">
                  「{selectedQuote}」
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const snippet = selectedQuote;
                    setText((prev) =>
                      prev ? `${prev}\n> ${snippet}\n` : `关于「${snippet}」：\n`
                    );
                    setSelectedQuote("");
                    document.getSelection?.()?.removeAllRanges();
                    textareaRef.current?.focus();
                  }}
                  className="ios-press shrink-0 min-h-[32px] px-2.5 rounded-full bg-[var(--ios-blue)] text-white ios-caption font-semibold"
                >
                  引用这段
                </button>
                <button
                  type="button"
                  aria-label="取消引用"
                  onClick={() => {
                    setSelectedQuote("");
                    document.getSelection?.()?.removeAllRanges();
                  }}
                  className="ios-press shrink-0 w-7 h-7 rounded-full flex items-center justify-center text-[var(--label-2)]"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Waiting queue tray */}
            {queuedMessages.length > 0 && (
              <div
                className="pointer-events-auto rounded-[14px] ios-menu-glass overflow-hidden"
                style={{ boxShadow: "0 4px 18px rgba(0,0,0,0.10)" }}
              >
                <div className="pl-4 pr-2 min-h-[40px] flex items-center justify-between gap-2">
                  <button type="button" aria-expanded={!queueCollapsed}
                    onClick={() => setQueueCollapsed(value => !value)}
                    className="ios-press min-h-[44px] flex-1 flex items-center gap-1.5 min-w-0 text-left">
                    <Clock className="w-4 h-4 text-[var(--ios-blue)] shrink-0" />
                    <span className="ios-footnote font-semibold text-[var(--label)] shrink-0">
                      等待队列 · {queuedMessages.length}
                    </span>
                    <span className="ios-caption text-[var(--label-2)] truncate">
                      {deviceOffline
                        ? "离线，等待连接"
                        : queuePaused
                          ? "已暂停自动发送"
                          : running
                            ? "本轮完成后自动发送"
                            : "当前空闲，可推入发送"}
                    </span>
                    <ChevronDown size={15} className={`shrink-0 text-[var(--label-2)] ${queueCollapsed ? "" : "rotate-180"}`} />
                  </button>
                  {!queueCollapsed && onClearQueuedPrompts && (
                    <button
                      type="button"
                      onClick={onClearQueuedPrompts}
                      className="ios-press h-9 px-2 ios-footnote text-[var(--ios-blue)] shrink-0"
                    >
                      清空
                    </button>
                  )}
                </div>
                {!queueCollapsed && (queuePaused || !running) && onResumeQueueAutoDrain && (
                  <>
                    <div className="ios-sep" />
                    <button
                      type="button"
                      disabled={deviceOffline}
                      onClick={onResumeQueueAutoDrain}
                      className="w-full min-h-[40px] px-4 flex items-center justify-center gap-1.5 ios-subhead font-semibold text-[var(--ios-blue)] active:bg-[var(--fill-2)] disabled:opacity-40"
                    >
                      <Play className="w-3.5 h-3.5" fill="currentColor" />
                      继续队列
                    </button>
                  </>
                )}
                {!queueCollapsed && <div className="max-h-40 overflow-y-auto overscroll-contain">
                  {queuedMessages.map((qItem, qIdx) => {
                    const isPushing = pushingQueueId === qItem.id;
                    return (
                      <div key={qItem.id}>
                        <div className="ios-sep ml-4" />
                        <div className="pl-4 pr-2 py-2 flex items-center gap-2 min-w-0">
                          <span className="ios-caption tabular-nums text-[var(--label-3)] shrink-0 w-4">
                            {qIdx + 1}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="ios-subhead text-[var(--label)] line-clamp-2 break-words leading-[20px]">
                              {(() => {
                                const qRaw = qItem.text.trim();
                                if (!qRaw) {
                                  const hasImg = qItem.images.length > 0;
                                  const hasAtt = Boolean(
                                    qItem.attachments && qItem.attachments.length > 0
                                  );
                                  if (hasImg && hasAtt) return "（图片与文件消息）";
                                  if (hasAtt) return "（仅文件消息）";
                                  return "（仅图片消息）";
                                }
                                const pq = parsePromptSkills(qRaw, commandMap);
                                if (pq.invoked.length === 0) return qRaw;
                                return (
                                  <span className="inline-flex flex-wrap items-center gap-1">
                                    {pq.invoked.map((cmd) => (
                                      <InlineSkillPill
                                        key={cmd.name}
                                        command={cmd}
                                        variant="neutral"
                                        onInspect={setInspectingSkill}
                                      />
                                    ))}
                                    {pq.cleanProse && <span>{pq.cleanProse}</span>}
                                  </span>
                                );
                              })()}
                            </div>
                                {qItem.images.length > 0 && (
                                  <div className="ios-caption text-[var(--label-2)] mt-0.5">
                                    附带 {qItem.images.length} 张图片
                                  </div>
                                )}
                                {qItem.attachments && qItem.attachments.length > 0 && (
                                  <div className="ios-caption text-[var(--label-2)] mt-0.5">
                                    附带 {qItem.attachments.length} 个文件
                                  </div>
                                )}
                              </div>
                              <div className="flex items-center gap-1 shrink-0">
                                {running && onSteerQueuedPrompt && (
                                  <button
                                    type="button"
                                    disabled={deviceOffline || isPushing || steering}
                                    onClick={() => void onSteerQueuedPrompt(qItem.id)}
                                    title="中断当前方向并立刻按此消息纠偏"
                                    className="ios-press min-h-[34px] px-2.5 rounded-full bg-[rgba(255,149,0,0.16)] text-[var(--ios-orange)] text-[13px] font-semibold inline-flex items-center gap-1 disabled:opacity-40"
                                  >
                                    纠偏
                                  </button>
                                )}
                                {onPushQueuedPrompt && (
                                  <button
                                    type="button"
                                    disabled={deviceOffline || isPushing || running}
                                    onClick={() => void onPushQueuedPrompt(qItem.id)}
                                    title={running ? "当前轮次运行中，请使用「纠偏」或等待完成" : "立即手动推入当前对话"}
                                    className="ios-press min-h-[34px] px-2.5 rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] text-[13px] font-semibold inline-flex items-center gap-1 disabled:opacity-40"
                                  >
                                    {isPushing && <Loader2 className="w-3 h-3 animate-spin" />}
                                    推入
                                  </button>
                                )}
                                {(onUpdateQueuedPrompt || onRemoveQueuedPrompt) && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (onUpdateQueuedPrompt) {
                                        setEditingQueueId(qItem.id);
                                        setEditingQueueText(qItem.text);
                                      } else if (onRemoveQueuedPrompt) {
                                        setText((prev) =>
                                          prev.trim() ? `${prev.trimEnd()}\n${qItem.text}` : qItem.text
                                        );
                                        if (qItem.images.length > 0) {
                                          setImages((prev) => [...prev, ...qItem.images].slice(0, 4));
                                        }
                                        if (qItem.attachments && qItem.attachments.length > 0) {
                                          setAttachments((prev) =>
                                            [...prev, ...qItem.attachments!].slice(0, 6)
                                          );
                                        }
                                        onRemoveQueuedPrompt(qItem.id);
                                        textareaRef.current?.focus();
                                      }
                                    }}
                                    title="原位编辑此排队消息（不影响下方输入框草稿）"
                                    className="ios-press h-7 px-2.5 rounded-full bg-[var(--fill-3)] text-[var(--label)] text-[13px] font-medium"
                                  >
                                    编辑
                                  </button>
                                )}
                                {onRemoveQueuedPrompt && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (editingQueueId === qItem.id) {
                                        setEditingQueueId(null);
                                        setEditingQueueText("");
                                      }
                                      onRemoveQueuedPrompt(qItem.id);
                                    }}
                                    title="移出队列"
                                    className="ios-press h-7 px-2.5 rounded-full bg-[rgba(255,59,48,0.12)] text-[var(--ios-red)] text-[13px] font-medium"
                                  >
                                    移除
                                  </button>
                                )}
                              </div>
                            </div>
                            {editingQueueId === qItem.id && onUpdateQueuedPrompt && (
                              <div className="px-3.5 pb-2.5 pt-1 space-y-2">
                                <textarea
                                  rows={2}
                                  value={editingQueueText}
                                  onChange={(e) => setEditingQueueText(e.target.value)}
                                  className="w-full rounded-[10px] bg-[var(--fill-4)] px-3 py-1.5 text-[14.5px] leading-[20px] text-[var(--label)] resize-none focus:outline-none ring-[0.5px] ring-inset ring-[var(--separator)]"
                                />
                                <div className="flex items-center justify-end gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingQueueId(null);
                                      setEditingQueueText("");
                                    }}
                                    className="ios-press h-7 px-2.5 rounded-full bg-[var(--fill-3)] text-[var(--label-2)] text-[12.5px] font-medium"
                                  >
                                    取消
                                  </button>
                                  <button
                                    type="button"
                                    disabled={
                                      !editingQueueText.trim() &&
                                      qItem.images.length === 0 &&
                                      !(qItem.attachments && qItem.attachments.length > 0)
                                    }
                                    onClick={() => {
                                      onUpdateQueuedPrompt(qItem.id, editingQueueText);
                                      setEditingQueueId(null);
                                      setEditingQueueText("");
                                    }}
                                    className="ios-press h-7 px-3 rounded-full bg-[var(--ios-blue)] text-white text-[12.5px] font-semibold disabled:opacity-40"
                                  >
                                    保存修改
                                  </button>
                                </div>
                              </div>
                            )}
                      </div>
                    );
                  })}
                </div>}
              </div>
            )}

            {/* Voice recording / transcribing chip */}
            {voiceState !== "idle" && (
              <div className="pointer-events-auto self-center ios-menu-glass rounded-full pl-3.5 pr-1.5 h-11 flex items-center gap-2 max-w-full"
                style={{ boxShadow: "0 4px 18px rgba(0,0,0,0.10)" }}
              >
                {voiceState === "recording" ? (
                  <>
                    <span className="w-2.5 h-2.5 rounded-full bg-[var(--ios-red)] animate-pulse shrink-0" />
                    <span className="ios-subhead font-medium text-[var(--label)] shrink-0">正在录音</span>
                    <span className="ios-subhead tabular-nums text-[var(--ios-red)] shrink-0">
                      {Math.floor(recordingSec / 60)}:{String(recordingSec % 60).padStart(2, "0")}
                    </span>
                    <button
                      type="button"
                      onClick={cancelVoiceRecording}
                      className="ios-press h-8 px-3 rounded-full bg-[var(--fill-3)] ios-footnote font-medium text-[var(--label)] shrink-0"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={finishVoiceRecording}
                      className="ios-press h-8 px-3 rounded-full bg-[var(--ios-blue)] ios-footnote font-semibold text-white shrink-0"
                    >
                      完成转文字
                    </button>
                  </>
                ) : (
                  <span className="flex items-center gap-2 ios-subhead text-[var(--label-2)] pr-2">
                    <Loader2 className="w-4 h-4 text-[var(--ios-blue)] animate-spin shrink-0" />
                    正在本机离线转写为简体中文...
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Glass bottom bar */}
          <div
            ref={glassBarRef}
            className="ios-glass ios-hairline-t pointer-events-auto"
            style={{
              paddingBottom: keyboardOpen
                ? "8px"
                : "max(env(safe-area-inset-bottom, 0px), 8px)"
            }}
          >
            <div className="max-w-3xl mx-auto relative px-3 pt-1.5">
              {/* Slash command palette (keyboard-safe dynamic maxHeight above composer bar) */}
              {slashOpen && (
                <div
                  data-no-edge-back="true"
                  style={{
                    transformOrigin: "bottom left",
                    boxShadow: "var(--pop-shadow)",
                    maxHeight: `${paletteMaxH}px`
                  }}
                  className="pointer-events-auto ios-anim-pop absolute bottom-full left-3 right-3 mb-1.5 z-40 rounded-[14px] ios-menu-glass flex flex-col overflow-hidden ring-[0.5px] ring-inset ring-[var(--separator)]"
                >
                  <div className="shrink-0 pl-3.5 pr-1 h-9 flex items-center justify-between ios-hairline-b">
                    <span className="ios-caption font-semibold text-[var(--label-2)]">
                      技能与快捷指令 · {filteredCommands.length}
                    </span>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setSlashOpen(false)}
                      aria-label="关闭快捷指令"
                      className="ios-press w-9 h-9 flex items-center justify-center text-[var(--label-2)]"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <div
                    ref={slashScrollRef}
                    className="flex-1 min-h-0 overflow-y-auto overscroll-contain"
                  >
                    {filteredCommands.slice(0, 40).map((cmd, i) => {
                      const desc = cleanSkillDescription(cmd.description);
                      return (
                        <div key={cmd.name}>
                          {i > 0 && <div className="ios-sep ml-12" />}
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              const currentPos =
                                textareaRef.current?.selectionStart ?? caretPos;
                              const rep = replaceActiveComposerToken(
                                text,
                                currentPos,
                                "slash",
                                cmd.name
                              );
                              setText(rep.text);
                              setCaretPos(rep.caret);
                              setSlashOpen(false);
                              requestAnimationFrame(() => {
                                const ta = textareaRef.current;
                                if (ta) {
                                  ta.focus();
                                  ta.setSelectionRange(rep.caret, rep.caret);
                                }
                              });
                            }}
                            className="w-full min-h-[48px] px-3 py-2 text-left active:bg-[var(--fill-2)] flex items-center gap-2.5"
                          >
                            <span className="w-7 h-7 rounded-[8px] bg-[rgba(88,86,214,0.14)] dark:bg-[rgba(94,92,230,0.24)] text-[var(--ios-indigo)] flex items-center justify-center shrink-0">
                              {getSkillIcon(cmd.name, "w-[15px] h-[15px]")}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1.5 min-w-0">
                                <span className="font-mono text-[15px] font-semibold text-[var(--label)] truncate">
                                  /{cmd.name}
                                </span>
                                <span className="px-1.5 rounded-full bg-[rgba(88,86,214,0.12)] text-[10.5px] leading-[15px] font-medium text-[var(--ios-indigo)] shrink-0">
                                  {skillSourceLabel(cmd.source)}
                                </span>
                              </span>
                              {desc && (
                                <span className="block ios-footnote text-[var(--label-2)] line-clamp-1 mt-0.5">
                                  {desc}
                                </span>
                              )}
                            </span>
                          </button>
                        </div>
                      );
                    })}
                    {filteredCommands.length === 0 && (
                      <div className="px-4 py-5 text-center ios-footnote text-[var(--label-2)]">
                        未匹配到指令，可直接输入并发送
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* @ mention palette */}
              {mentionOpen && (() => {
                const showFiles = mentionCategory === "all" || mentionCategory === "files";
                const showHistory = mentionCategory === "all" || mentionCategory === "history";
                const showRules = mentionCategory === "all" || mentionCategory === "rules";
                const filesSlice = showFiles
                  ? filteredMentions.slice(0, mentionCategory === "all" ? 25 : 45)
                  : [];
                const historySlice = showHistory
                  ? filteredHistorySessions.slice(0, mentionCategory === "all" ? 6 : 12)
                  : [];
                const rulesSlice = showRules
                  ? filteredRules.slice(0, mentionCategory === "all" ? 6 : 20)
                  : [];
                const totalShown = filesSlice.length + historySlice.length + rulesSlice.length;

                const insertCustomMention = (inserted: string) => {
                  const currentPos = textareaRef.current?.selectionStart ?? caretPos;
                  const tok = extractActiveComposerToken(text, currentPos);
                  let nextText: string;
                  let nextCaret: number;
                  if (tok && tok.kind === "mention") {
                    const before = text.slice(0, tok.tokenStart);
                    const rawAfter = text.slice(tok.tokenEnd);
                    const after = rawAfter.startsWith(" ") ? rawAfter.slice(1) : rawAfter;
                    nextText = `${before}${inserted}${after}`;
                    nextCaret = before.length + inserted.length;
                  } else {
                    const before = text.slice(0, currentPos);
                    const after = text.slice(currentPos);
                    const pad = before.length > 0 && !/\s$/.test(before) ? " " : "";
                    nextText = `${before}${pad}${inserted}${after}`;
                    nextCaret = before.length + pad.length + inserted.length;
                  }
                  setText(nextText);
                  setCaretPos(nextCaret);
                  setMentionOpen(false);
                  requestAnimationFrame(() => {
                    const ta = textareaRef.current;
                    if (ta) {
                      ta.focus();
                      ta.setSelectionRange(nextCaret, nextCaret);
                    }
                  });
                };

                return (
                <div
                  data-no-edge-back="true"
                  style={{
                    transformOrigin: "bottom left",
                    boxShadow: "var(--pop-shadow)",
                    maxHeight: `${paletteMaxH}px`
                  }}
                  className="pointer-events-auto ios-anim-pop absolute bottom-full left-3 right-3 mb-1.5 z-40 rounded-[14px] ios-menu-glass flex flex-col overflow-hidden ring-[0.5px] ring-inset ring-[var(--separator)]"
                >
                  <div className="shrink-0 pl-3.5 pr-1 h-9 flex items-center justify-between ios-hairline-b">
                    <span className="ios-caption font-semibold text-[var(--label-2)]">
                      引用 · {totalShown}
                    </span>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setMentionOpen(false)}
                      aria-label="关闭引用面板"
                      className="ios-press w-9 h-9 flex items-center justify-center text-[var(--label-2)]"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <div className="shrink-0 px-3 py-1.5 flex items-center gap-1.5 overflow-x-auto ios-hairline-b">
                    {(
                      [
                        { id: "all", label: "全部" },
                        { id: "files", label: `文件 ${filteredMentions.length}` },
                        { id: "history", label: `历史对话 ${filteredHistorySessions.length}` },
                        { id: "rules", label: `规则 ${filteredRules.length}` }
                      ] as const
                    ).map((chip) => {
                      const active = mentionCategory === chip.id;
                      return (
                        <button
                          key={chip.id}
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => setMentionCategory(chip.id)}
                          className={`ios-press shrink-0 px-2.5 h-6 rounded-full text-[11.5px] font-medium transition-colors ${
                            active
                              ? "bg-[var(--ios-blue)] text-white"
                              : "bg-[var(--fill-3)] text-[var(--label-2)]"
                          }`}
                        >
                          {chip.label}
                        </button>
                      );
                    })}
                  </div>
                  <div
                    ref={mentionScrollRef}
                    className="flex-1 min-h-0 overflow-y-auto overscroll-contain"
                  >
                    {historySlice.length > 0 && (
                      <div>
                        {mentionCategory === "all" && (
                          <div className="px-4 pt-2 pb-1 text-[11px] font-semibold text-[var(--label-3)]">
                            历史对话
                          </div>
                        )}
                        {historySlice.map((s, i) => {
                          const title = s.title || "未命名对话";
                          return (
                            <div key={s.sessionId}>
                              {i > 0 && <div className="ios-sep ml-12" />}
                              <button
                                type="button"
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() =>
                                  insertCustomMention(
                                    `[历史对话: ${title} (${s.sessionId.slice(0, 8)})] `
                                  )
                                }
                                className="w-full min-h-[44px] px-4 py-1.5 text-left active:bg-[var(--fill-2)] flex items-center gap-3"
                              >
                                <span className="w-5 flex justify-center shrink-0">
                                  <Clock className="w-[17px] h-[17px] text-[var(--ios-indigo)]" />
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="block ios-callout text-[var(--label)] truncate">
                                    {title}
                                  </span>
                                  <span className="block text-[11.5px] text-[var(--label-2)] truncate">
                                    {(s.projectName ? `${s.projectName} · ` : "") +
                                      s.sessionId.slice(0, 8)}
                                  </span>
                                </span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {rulesSlice.length > 0 && (
                      <div>
                        {mentionCategory === "all" && (
                          <div className="px-4 pt-2 pb-1 text-[11px] font-semibold text-[var(--label-3)]">
                            规则文档
                          </div>
                        )}
                        {rulesSlice.map((r, i) => {
                          const refTarget =
                            r.scope === "global" || /\s/.test(r.relativePath)
                              ? `@"${r.path}" `
                              : `@${r.relativePath} `;
                          return (
                            <div key={r.path}>
                              {i > 0 && <div className="ios-sep ml-12" />}
                              <button
                                type="button"
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => insertCustomMention(refTarget)}
                                className="w-full min-h-[44px] px-4 py-1.5 text-left active:bg-[var(--fill-2)] flex items-center gap-3"
                              >
                                <span className="w-5 flex justify-center shrink-0">
                                  <FileText className="w-[17px] h-[17px] text-[var(--ios-orange)]" />
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="flex items-center gap-1.5 min-w-0">
                                    <span className="ios-callout text-[var(--label)] truncate">
                                      {r.name}
                                    </span>
                                    <span className="shrink-0 px-1.5 rounded-full bg-[var(--fill-3)] text-[10px] leading-[15px] text-[var(--label-2)]">
                                      {r.scope === "global" ? "全局" : "项目"}
                                    </span>
                                  </span>
                                  <span className="block font-mono text-[12px] text-[var(--label-2)] truncate">
                                    {r.relativePath}
                                  </span>
                                </span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {filesSlice.length > 0 && (
                      <div>
                        {mentionCategory === "all" && (historySlice.length > 0 || rulesSlice.length > 0) && (
                          <div className="px-4 pt-2 pb-1 text-[11px] font-semibold text-[var(--label-3)]">
                            项目文件
                          </div>
                        )}
                        {filesSlice.map((ent, i) => {
                          const refLabel = ent.relativePath || ent.name;
                          return (
                            <div key={ent.path}>
                              {i > 0 && <div className="ios-sep ml-12" />}
                              <button
                                type="button"
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => {
                                  const currentPos =
                                    textareaRef.current?.selectionStart ?? caretPos;
                                  if (ent.type === "dir") {
                                    const rep = replaceActiveComposerToken(
                                      text,
                                      currentPos,
                                      "mention",
                                      refLabel,
                                      { isDirectory: true }
                                    );
                                    setText(rep.text);
                                    setCaretPos(rep.caret);
                                    requestAnimationFrame(() => {
                                      const ta = textareaRef.current;
                                      if (ta) {
                                        ta.focus();
                                        ta.setSelectionRange(rep.caret, rep.caret);
                                      }
                                    });
                                    return;
                                  }
                                  const rep = replaceActiveComposerToken(
                                    text,
                                    currentPos,
                                    "mention",
                                    refLabel
                                  );
                                  setText(rep.text);
                                  setCaretPos(rep.caret);
                                  setMentionOpen(false);
                                  requestAnimationFrame(() => {
                                    const ta = textareaRef.current;
                                    if (ta) {
                                      ta.focus();
                                      ta.setSelectionRange(rep.caret, rep.caret);
                                    }
                                  });
                                }}
                                className="w-full min-h-[44px] px-4 py-1.5 text-left active:bg-[var(--fill-2)] flex items-center gap-3"
                              >
                                <span className="w-5 flex justify-center shrink-0">
                                  {ent.type === "dir" ? (
                                    <FolderOpen className="w-[18px] h-[18px] text-[var(--ios-blue)]" />
                                  ) : (
                                    <FileCode2 className="w-[18px] h-[18px] text-[var(--ios-blue)]" />
                                  )}
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="block ios-callout text-[var(--label)] truncate">
                                    {ent.name}
                                  </span>
                                  {refLabel !== ent.name && (
                                    <span className="block font-mono text-[12px] text-[var(--label-2)] truncate">
                                      {refLabel}
                                    </span>
                                  )}
                                </span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {totalShown === 0 && (
                      <div className="px-4 py-5 text-center ios-footnote text-[var(--label-2)]">
                        {mentionCategory === "history"
                          ? "没有匹配的历史对话"
                          : mentionCategory === "rules"
                            ? "未发现规则文档"
                            : "没有匹配的引用项"}
                      </div>
                    )}
                  </div>
                </div>
                );
              })()}

              {/* Attachment panel ("+") */}
              {attachOpen && (
                <div
                  data-no-edge-back="true"
                  style={{
                    transformOrigin: "bottom left",
                    boxShadow: "var(--pop-shadow)",
                    maxHeight: `${paletteMaxH}px`
                  }}
                  className="pointer-events-auto ios-anim-pop absolute bottom-full left-3 right-3 mb-1.5 z-40 rounded-[18px] ios-menu-glass p-3 overflow-y-auto overscroll-contain ring-[0.5px] ring-inset ring-[var(--separator)]"
                >
                  <div className={`grid gap-2 ${onOpenBestOfN ? "grid-cols-3 sm:grid-cols-6" : "grid-cols-3 sm:grid-cols-5"}`}>
                    {(
                      [
                        {
                          key: "image",
                          label: "拍照/图片",
                          icon: <ImagePlus className="w-[22px] h-[22px]" strokeWidth={1.9} />,
                          bg: "var(--ios-blue)",
                          disabled: false,
                          run: () => fileInputRef.current?.click()
                        },
                        {
                          key: "doc",
                          label: "附加文件",
                          icon: <Paperclip className="w-[22px] h-[22px]" strokeWidth={1.9} />,
                          bg: "var(--ios-green)",
                          disabled: false,
                          run: () => docInputRef.current?.click()
                        },
                        {
                          key: "mention",
                          label: "引用文件",
                          icon: <AtSign className="w-[22px] h-[22px]" strokeWidth={1.9} />,
                          bg: "var(--ios-indigo)",
                          disabled: false,
                          run: () => {
                            setMentionOpen(true);
                            setSlashOpen(false);
                          }
                        },
                        {
                          key: "slash",
                          label: "快捷指令",
                          icon: <Slash className="w-[22px] h-[22px]" strokeWidth={1.9} />,
                          bg: "var(--ios-orange)",
                          disabled: false,
                          run: () => {
                            setSlashOpen(true);
                            setMentionOpen(false);
                          }
                        },
                        ...(onOpenBestOfN
                          ? [
                              {
                                key: "bestofn",
                                label: "多方案",
                                icon: <GitBranch className="w-[22px] h-[22px]" strokeWidth={1.9} />,
                                bg: "#5856d6",
                                disabled: deviceOffline,
                                run: () => onOpenBestOfN()
                              }
                            ]
                          : []),
                        {
                          key: "voice",
                          label: voiceState === "recording" ? "完成录音" : "语音输入",
                          icon: <Mic className="w-[22px] h-[22px]" strokeWidth={1.9} />,
                          bg: "var(--ios-red)",
                          disabled: voiceState === "transcribing",
                          run: () => void toggleVoice()
                        }
                      ] as Array<{
                        key: string;
                        label: string;
                        icon: ReactNode;
                        bg: string;
                        disabled: boolean;
                        run: () => void;
                      }>
                    ).map((tile) => (
                      <button
                        key={tile.key}
                        type="button"
                        disabled={tile.disabled}
                        onClick={() => {
                          setAttachOpen(false);
                          tile.run();
                        }}
                        className="ios-press flex flex-col items-center gap-1.5 py-1 disabled:opacity-40"
                      >
                        <span
                          className="w-12 h-12 rounded-[14px] flex items-center justify-center text-white"
                          style={{ background: tile.bg }}
                        >
                          {tile.icon}
                        </span>
                        <span className="ios-caption text-[var(--label)] whitespace-nowrap">
                          {tile.label}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Compact in-place model selector popover */}
              {modelPopoverOpen && (
                <div
                  data-no-edge-back="true"
                  style={{
                    transformOrigin: "bottom left",
                    boxShadow: "var(--pop-shadow)",
                    maxHeight: `${paletteMaxH}px`
                  }}
                  className="pointer-events-auto ios-anim-pop absolute bottom-full left-3 mb-1.5 z-40 w-[min(344px,calc(100%-24px))] rounded-[16px] ios-menu-glass flex flex-col overflow-hidden ring-[0.5px] ring-inset ring-[var(--separator)]"
                >
                  <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
                    {models.map((m, i) => {
                      const active = activeModelId === m.id;
                      const isCodexOpt = m.id === "codex" || m.id.startsWith("codex:");
                      const quotaGroup = findQuotaGroupForModel(modelUsage, m.id, m.name);
                      const quotaBucket5h = quotaGroup?.buckets.find((b) => b.window === "5h");
                      const quotaBucketWeek = quotaGroup?.buckets.find((b) => b.window === "weekly");
                      const minQuota = quotaGroup ? getPrimaryRemainingFraction(quotaGroup) : null;
                      const codexToday = isCodexOpt
                        ? modelUsage?.windows.today.byModel.find(
                            (it) =>
                              it.source === "codex" &&
                              (m.id === "codex" || it.modelId.toLowerCase() === m.id.toLowerCase())
                          )
                        : undefined;
                      const compactQuota =
                        quotaBucket5h && quotaBucketWeek ? (
                          <span
                            className={`px-1.5 py-0.5 rounded-full text-[11px] tabular-nums whitespace-nowrap ${
                              getQuotaTone(minQuota ?? 1).badge
                            }`}
                          >
                            5h {formatQuotaPercent(quotaBucket5h.remainingFraction)}% · 周{" "}
                            {formatQuotaPercent(quotaBucketWeek.remainingFraction)}%
                          </span>
                        ) : minQuota !== null ? (
                          <span
                            className={`px-1.5 py-0.5 rounded-full text-[11px] tabular-nums whitespace-nowrap ${
                              getQuotaTone(minQuota).badge
                            }`}
                          >
                            余 {formatQuotaPercent(minQuota)}%
                          </span>
                        ) : isCodexOpt && codexToday ? (
                          <span className="px-1.5 py-0.5 rounded-full bg-[var(--fill-3)] text-[11px] text-[var(--label-2)] tabular-nums whitespace-nowrap">
                            今日 {formatCompactTokens(codexToday.totalTokens)}
                          </span>
                        ) : null;
                      const tagProfile = getModelTagProfile(m, codexFallbackSlug);
                      return (
                        <div key={m.id}>
                          {i > 0 && <div className="ios-sep ml-3" />}
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              setModelPopoverOpen(false);
                              setModelMoreOpen(false);
                              if (m.id !== activeModelId) {
                                void onUpdateConfig({ model: m.id });
                              }
                            }}
                            className="w-full px-3 py-2 text-left active:bg-[var(--fill-2)] flex flex-col gap-1"
                          >
                            <span className="w-full flex items-center justify-between gap-2">
                              <span className="min-w-0 inline-flex items-center gap-1.5">
                                <span
                                  className={`text-[14.5px] leading-[20px] truncate ${
                                    active
                                      ? "font-semibold text-[var(--ios-blue)]"
                                      : "text-[var(--label)]"
                                  }`}
                                >
                                  {formatModelDisplayName(m, codexFallbackSlug)}
                                </span>
                                {isCodexOpt && (
                                  <span className="px-1.5 rounded-full bg-[var(--fill-3)] text-[var(--label-2)] text-[10px] leading-[15px] font-medium shrink-0">
                                    本机 CLI
                                  </span>
                                )}
                              </span>
                              <span className="flex items-center gap-1.5 shrink-0">
                                {compactQuota}
                                <span className="w-4 flex justify-center">
                                  {active && (
                                    <Check className="w-4 h-4 text-[var(--ios-blue)]" strokeWidth={2.7} />
                                  )}
                                </span>
                              </span>
                            </span>
                            {renderModelTagPills(tagProfile, "w-full")}
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  {/* Collapsible low-frequency settings footer */}
                  <div className="shrink-0 ios-hairline-t">
                    <div className="min-h-[38px] px-3 flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => setModelMoreOpen((v) => !v)}
                        aria-expanded={modelMoreOpen}
                        className="ios-press flex-1 min-w-0 py-2 flex items-center gap-1.5 text-left"
                      >
                        <SlidersHorizontal
                          className="w-3.5 h-3.5 text-[var(--label-2)] shrink-0"
                          strokeWidth={2}
                        />
                        <span className="text-[12.5px] font-medium text-[var(--label)] shrink-0">
                          更多设置
                        </span>
                        <span className="text-[12px] text-[var(--label-2)] truncate">
                          {thoughtShortLabel ? `${policyLabel} · ${thoughtShortLabel}` : policyLabel}
                        </span>
                        <ChevronDown
                          className={`w-3.5 h-3.5 text-[var(--label-3)] shrink-0 transition-transform duration-150 ${
                            modelMoreOpen ? "rotate-180" : ""
                          }`}
                          strokeWidth={2.2}
                        />
                      </button>
                      {onOpenUsage && (
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setModelPopoverOpen(false);
                            setModelMoreOpen(false);
                            onOpenUsage();
                          }}
                          className="ios-press py-2 pl-2 text-[12.5px] font-medium text-[var(--ios-blue)] shrink-0"
                        >
                          用量
                        </button>
                      )}
                    </div>

                    {modelMoreOpen && (
                      <div
                        style={{ maxHeight: `${Math.max(76, Math.floor(paletteMaxH * 0.55))}px` }}
                        className="px-3 pb-3 pt-2 space-y-2.5 ios-hairline-t bg-[var(--fill-4)]/45 overflow-y-auto overscroll-contain ios-anim-fade"
                      >
                        <div>
                          <div className="text-[11.5px] font-medium text-[var(--label-2)] mb-1">
                            执行模式
                          </div>
                          <SegmentedControl<ExecPolicy>
                            options={execPolicyOptions}
                            value={effectivePolicy}
                            onChange={(p) => {
                              if (p === effectivePolicy) return;
                              void onUpdateConfig({ execPolicy: p });
                            }}
                          />
                          {!supportsMobileApproval && (
                            <div className="text-[11px] leading-[15px] text-[var(--label-2)] mt-1">
                              {effectiveChannel === "codex"
                                ? "Codex 非交互 CLI 仅支持「全自动」与「只读规划 (-s read-only)」"
                                : "桌面直连模式暂不支持手机端工具审批弹窗"}
                            </div>
                          )}
                        </div>
                        <div>
                          <div className="text-[11.5px] font-medium text-[var(--label-2)] mb-1">
                            思考深度
                          </div>
                          {supportedThoughtOptions.length > 0 ? (
                            <SegmentedControl<ThoughtLevel>
                              options={supportedThoughtOptions}
                              value={effectiveThoughtValue}
                              onChange={(lvl) => {
                                if (lvl === effectiveThoughtValue) return;
                                void onUpdateConfig({ thoughtLevel: lvl });
                              }}
                            />
                          ) : (
                            <div className="rounded-[9px] bg-[var(--fill-3)] px-3 py-1.5 text-[12px] text-[var(--label-2)]">
                              自动编排深度（Orchestrator 无需手动设档）
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Compact in-place side-question recovery popover */}
              {sidePopoverOpen && mergedSideQuestions.length > 0 && (
                <div
                  data-no-edge-back="true"
                  style={{
                    transformOrigin: "bottom left",
                    boxShadow: "var(--pop-shadow)",
                    maxHeight: `${paletteMaxH}px`
                  }}
                  className="pointer-events-auto ios-anim-pop absolute bottom-full left-3 right-3 sm:right-auto sm:w-[330px] mb-1.5 z-40 rounded-[16px] ios-menu-glass flex flex-col overflow-hidden ring-[0.5px] ring-inset ring-[var(--separator)]"
                >
                  <div className="shrink-0 pl-3.5 pr-1 h-9 flex items-center justify-between ios-hairline-b">
                    <span className="ios-caption font-semibold text-[var(--label-2)] flex items-center gap-1.5">
                      <GitBranch className="w-3.5 h-3.5 text-[var(--ios-orange)]" strokeWidth={2.2} />
                      旁路对话记录 · {mergedSideQuestions.length}
                    </span>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setSidePopoverOpen(false)}
                      aria-label="关闭旁路对话列表"
                      className="ios-press w-9 h-9 flex items-center justify-center text-[var(--label-2)]"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
                    {mergedSideQuestions.map((sq, idx) => (
                      <div key={sq.conversationId}>
                        {idx > 0 && <div className="ios-sep ml-3.5" />}
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setSidePopoverOpen(false);
                            if (onOpenSubsessionTab) {
                              onOpenSubsessionTab(sq.conversationId, sq.title, "side_question");
                            } else {
                              onOpenOverviewTab?.();
                            }
                          }}
                          className="w-full min-h-[44px] px-3.5 py-2 text-left active:bg-[var(--fill-2)] flex items-center justify-between gap-2.5"
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            {sq.running ? (
                              <Loader2
                                className="w-3.5 h-3.5 shrink-0 text-[var(--ios-orange)] animate-spin"
                                strokeWidth={2.4}
                              />
                            ) : (
                              <GitBranch
                                className="w-3.5 h-3.5 shrink-0 text-[var(--ios-orange)]"
                                strokeWidth={2.1}
                              />
                            )}
                            <span className="text-[14px] font-medium text-[var(--label)] truncate">
                              {sq.title || "旁路快问"}
                            </span>
                          </span>
                          <span className="shrink-0 flex items-center gap-1">
                            {sq.running && (
                              <span className="px-1.5 py-0.5 rounded-full bg-[rgba(22,163,74,0.14)] text-[var(--ios-green)] text-[10.5px] font-semibold">
                                运行中
                              </span>
                            )}
                            <ChevronRight className="w-3.5 h-3.5 text-[var(--label-3)]" strokeWidth={2.3} />
                          </span>
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="shrink-0 ios-hairline-t px-3 py-1.5 flex items-center justify-between gap-2 bg-[var(--fill-4)]/40">
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setSidePopoverOpen(false);
                        setText((prev) =>
                          parseBtwPrompt(prev).isBtw ? prev : `/btw ${prev.trimStart()}`
                        );
                        requestAnimationFrame(() => {
                          const ta = textareaRef.current;
                          if (ta) {
                            ta.focus();
                            const end = ta.value.length;
                            ta.setSelectionRange(end, end);
                          }
                        });
                      }}
                      className="ios-press text-[12.5px] font-semibold text-[var(--ios-blue)] py-1"
                    >
                      + 新发起旁路快问
                    </button>
                    {onOpenOverviewTab && (
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setSidePopoverOpen(false);
                          onOpenOverviewTab();
                        }}
                        className="ios-press text-[12px] font-medium text-[var(--label-2)] py-1"
                      >
                        打开总览
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Compact live-steer action bar above composer when running with unsent draft */}
              {running && onSteerPrompt && (text.trim() || images.length > 0 || attachments.length > 0) && (
                <div className="pb-1.5 flex items-center justify-between gap-2">
                  <span className="ios-caption text-[var(--label-2)] truncate">
                    点发送加入队列，或立刻按当前内容纠偏
                  </span>
                  <button
                    type="button"
                    disabled={deviceOffline || steering}
                    onClick={() => {
                      const originKey = activeContextKeyRef.current;
                      const originText = text;
                      const draftImgs = images;
                      const draftAtts = attachments.length > 0 ? attachments : undefined;
                      setSteering(true);
                      void onSteerPrompt(originText, draftImgs, draftAtts)
                        .then((ok) => {
                          if (
                            ok !== false &&
                            activeContextKeyRef.current === originKey &&
                            latestDraftRef.current.text === originText
                          ) {
                            setText("");
                            setImages([]);
                            setAttachments([]);
                            clearComposerDraft(originKey);
                          }
                        })
                        .finally(() => setSteering(false));
                    }}
                    className="ios-press shrink-0 h-8 px-3 rounded-full bg-[rgba(255,149,0,0.18)] text-[var(--ios-orange)] text-[12.5px] font-semibold inline-flex items-center gap-1 disabled:opacity-45"
                  >
                    {steering && <Loader2 className="w-3 h-3 animate-spin" />}
                    立刻纠偏
                  </button>
                </div>
              )}

              {(activeDevice || draftParsedSkills.invoked.length > 0) && (
                <div className="flex items-center gap-1.5 pb-1 overflow-x-auto no-scrollbar">
                  {activeDevice && (
                    <button
                      type="button"
                      disabled={!canOpenConfig}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setAttachOpen(false);
                        setSlashOpen(false);
                        setMentionOpen(false);
                        setSidePopoverOpen(false);
                        setModelPopoverOpen((open) => {
                          if (!open) setModelMoreOpen(false);
                          return !open;
                        });
                      }}
                      aria-expanded={modelPopoverOpen}
                      aria-label={`切换模型或执行权限，当前：${subtitleModel}`}
                      className={`ios-press min-h-[44px] pl-2.5 pr-2 rounded-full text-[12.5px] font-medium text-[var(--label)] inline-flex items-center gap-1 shrink-0 max-w-[210px] disabled:opacity-45 transition-colors ${
                        modelPopoverOpen ? "bg-[var(--fill-2)]" : "bg-[var(--fill-3)]"
                      }`}
                    >
                      <Sparkles className="w-3.5 h-3.5 text-[var(--ios-blue)] shrink-0" strokeWidth={2.1} />
                      <span className="truncate">{subtitleModel}</span>
                      {/* Which permission mode is on is always in view, "auto" included. */}
                      <span
                        className={`shrink-0 ${
                          effectivePolicy === "auto" ? "text-[var(--label-2)]" : "text-[var(--ios-orange)]"
                        }`}
                      >
                        · {policyLabel}
                      </span>
                      <ChevronDown
                        className={`w-3.5 h-3.5 text-[var(--label-3)] shrink-0 transition-transform duration-150 ${
                          modelPopoverOpen ? "rotate-180" : ""
                        }`}
                        strokeWidth={2.2}
                      />
                    </button>
                  )}

                  {messages.length > 0 && (
                    <ReadingMenu key={readingKey} onJump={jumpTo}
                      hasBookmark={() => readingMarks.current.has(readingKey)}
                      onOpen={() => {
                        setAttachOpen(false);
                        setSlashOpen(false);
                        setMentionOpen(false);
                        setSidePopoverOpen(false);
                        setModelPopoverOpen(false);
                      }} />
                  )}
                  {activeDevice && !parentSessionReturn && mergedSideQuestions.length > 0 && (
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setAttachOpen(false);
                        setSlashOpen(false);
                        setMentionOpen(false);
                        setModelPopoverOpen(false);
                        setModelMoreOpen(false);
                        if (mergedSideQuestions.length === 1 && onOpenSubsessionTab) {
                          const sq = mergedSideQuestions[0]!;
                          onOpenSubsessionTab(sq.conversationId, sq.title, "side_question");
                        } else {
                          setSidePopoverOpen((v) => !v);
                        }
                      }}
                      aria-expanded={sidePopoverOpen}
                      aria-label={`查看当前会话的 ${mergedSideQuestions.length} 条旁路对话`}
                      className={`ios-press min-h-[44px] px-2.5 rounded-full text-[12px] font-semibold inline-flex items-center gap-1 shrink-0 ring-[0.5px] ring-inset transition-colors ${
                        sidePopoverOpen
                          ? "bg-[rgba(234,88,12,0.18)] text-[var(--ios-orange)] ring-[rgba(234,88,12,0.35)]"
                          : "bg-[rgba(234,88,12,0.10)] dark:bg-[rgba(245,158,11,0.16)] text-[var(--ios-orange)] ring-[rgba(234,88,12,0.24)]"
                      }`}
                    >
                      {runningSideCount > 0 ? (
                        <Loader2 className="w-3 h-3 shrink-0 animate-spin" strokeWidth={2.5} />
                      ) : (
                        <GitBranch className="w-3 h-3 shrink-0" strokeWidth={2.3} />
                      )}
                      <span className="tabular-nums">旁路 · {mergedSideQuestions.length}</span>
                    </button>
                  )}

                  {activeDevice && !parentSessionReturn && (
                    <>
                      <button
                        type="button"
                        disabled={!deviceOnline}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setAttachOpen(false);
                          setSlashOpen(false);
                          setMentionOpen(false);
                          setModelPopoverOpen(false);
                          setModelMoreOpen(false);
                          setSidePopoverOpen(false);
                          const parsedBtw = parseBtwPrompt(text);
                          const next = parsedBtw.isBtw
                            ? parsedBtw.question
                            : `/btw ${text.trimStart()}`;
                          setText(next);
                          setCaretPos(next.length);
                          requestAnimationFrame(() => {
                            const ta = textareaRef.current;
                            if (ta) {
                              ta.focus();
                              ta.setSelectionRange(next.length, next.length);
                            }
                          });
                        }}
                        className={`ios-press min-h-[44px] px-2.5 rounded-[9px] text-[12px] font-medium inline-flex items-center gap-1 shrink-0 ring-[0.5px] ring-inset disabled:opacity-45 transition-colors ${
                          parseBtwPrompt(text).isBtw
                            ? "bg-[var(--accent-soft)] text-[var(--ios-blue)] ring-[rgba(37,99,235,0.28)] font-semibold"
                            : "bg-[var(--fill-4)] text-[var(--label-2)] ring-[var(--border-subtle)]"
                        }`}
                      >
                        <GitBranch className="w-3 h-3 shrink-0" strokeWidth={2.1} />
                        <span>旁路快问</span>
                      </button>

                      <button
                        type="button"
                        disabled={!deviceOnline}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setAttachOpen(false);
                          setSlashOpen(false);
                          setModelPopoverOpen(false);
                          setModelMoreOpen(false);
                          setSidePopoverOpen(false);
                          const ta = textareaRef.current;
                          const pos = ta?.selectionStart ?? text.length;
                          const before = text.slice(0, pos);
                          const after = text.slice(pos);
                          const needsSpace = before.length > 0 && !/\s$/.test(before);
                          const inserted = `${before}${needsSpace ? " @" : "@"}${after}`;
                          const nextCaret = before.length + (needsSpace ? 2 : 1);
                          setText(inserted);
                          setCaretPos(nextCaret);
                          setMentionOpen(true);
                          requestAnimationFrame(() => {
                            const el = textareaRef.current;
                            if (el) {
                              el.focus();
                              el.setSelectionRange(nextCaret, nextCaret);
                            }
                          });
                        }}
                        className="ios-press min-h-[44px] px-2.5 rounded-[9px] bg-[var(--fill-4)] text-[var(--label-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] text-[12px] font-medium inline-flex items-center gap-0.5 shrink-0 disabled:opacity-45"
                      >
                        <AtSign className="w-3 h-3 shrink-0" strokeWidth={2.2} />
                        <span>引用文件</span>
                      </button>
                    </>
                  )}

                  {sessionConfig?.contextUsage &&
                    typeof sessionConfig.contextUsage.used === "number" &&
                    sessionConfig.contextUsage.used > 0 && (
                      <span
                        title={
                          typeof sessionConfig.contextUsage.size === "number" &&
                          sessionConfig.contextUsage.size > 0
                            ? `当前上下文窗口：${formatCompactTokens(sessionConfig.contextUsage.used)} / ${formatCompactTokens(sessionConfig.contextUsage.size)}`
                            : `当前上下文用量：${formatCompactTokens(sessionConfig.contextUsage.used)}`
                        }
                        className="h-7 px-2.5 rounded-full bg-[var(--fill-4)] text-[12px] tabular-nums text-[var(--label-2)] inline-flex items-center shrink-0"
                      >
                        {typeof sessionConfig.contextUsage.size === "number" &&
                        sessionConfig.contextUsage.size > 0
                          ? `上下文 ${Math.min(
                              100,
                              Math.round(
                                (sessionConfig.contextUsage.used /
                                  sessionConfig.contextUsage.size) *
                                  100
                              )
                            )}%`
                          : `上下文 ${formatCompactTokens(sessionConfig.contextUsage.used)}`}
                      </span>
                    )}
                </div>
              )}
              <ComposerSkillChips
                skills={draftParsedSkills.invoked}
                onInspect={setInspectingSkill}
                onRemove={(skillName) => {
                  setText((prev) => removeSkillFromDraft(prev, skillName));
                  textareaRef.current?.focus();
                }}
              />
              {images.length > 0 && (
                <div className="flex gap-2 overflow-x-auto no-scrollbar pb-2 pt-1 pl-12">
                  {images.map((img, i) => (
                    <div key={i} className="relative shrink-0">
                      <img
                        src={`data:${img.mimeType};base64,${img.dataBase64}`}
                        alt="upload"
                        className="w-14 h-14 object-cover rounded-[12px] bg-[var(--fill-3)]"
                      />
                      <button
                        type="button"
                        onClick={() => setImages((prev) => prev.filter((_, j) => j !== i))}
                        aria-label="移除图片"
                        className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[rgba(60,60,67,0.85)] text-white flex items-center justify-center ring-2 ring-[var(--bg-system)]"
                      >
                        <X className="w-3 h-3" strokeWidth={2.6} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {attachments.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pb-2 pt-0.5 pl-12">
                  {attachments.map((att) => (
                    <span
                      key={att.name}
                      className="inline-flex items-center gap-1.5 h-7 pl-2.5 pr-1.5 rounded-full bg-[var(--fill-3)] text-[12.5px] font-medium text-[var(--label)] max-w-[220px]"
                    >
                      <FileText className="w-3.5 h-3.5 shrink-0 text-[var(--ios-blue)]" strokeWidth={2} />
                      <span className="truncate">{att.name}</span>
                      <button
                        type="button"
                        onClick={() =>
                          setAttachments((prev) => prev.filter((x) => x.name !== att.name))
                        }
                        aria-label={`移除文件 ${att.name}`}
                        className="w-4 h-4 rounded-full bg-[var(--fill-2)] text-[var(--label-2)] flex items-center justify-center shrink-0"
                      >
                        <X className="w-2.5 h-2.5" strokeWidth={2.6} />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(e) => {
                  void handleFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              <input
                ref={docInputRef}
                type="file"
                accept="application/pdf,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.rtf,.epub,.zip,.txt,.md,.markdown,.json,.jsonl,.yaml,.yml,.toml,.xml,.csv,.tsv,.log,.sql,.sh,.zsh,.py,.ts,.tsx,.js,.jsx,.mjs,.cjs,.css,.scss,.html,.go,.rs,.java,.kt,.swift,.c,.h,.cpp,.hpp,.diff,.patch"
                multiple
                className="hidden"
                onChange={(e) => {
                  void handleDocFiles(e.target.files);
                  e.target.value = "";
                }}
              />

              <div className="flex items-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setAttachOpen((v) => !v);
                    setSlashOpen(false);
                    setMentionOpen(false);
                    setModelPopoverOpen(false);
                    setModelMoreOpen(false);
                    setSidePopoverOpen(false);
                  }}
                  aria-label={attachOpen ? "收起附件面板" : "添加图片、引用文件或快捷指令"}
                  aria-expanded={attachOpen}
                  className="ios-press w-11 h-11 rounded-full bg-[var(--fill-3)] text-[var(--label-2)] flex items-center justify-center shrink-0"
                >
                  <Plus
                    className={`w-5 h-5 transition-transform duration-200 ${
                      attachOpen ? "rotate-45" : ""
                    }`}
                    strokeWidth={2.2}
                  />
                </button>

                <div className="flex-1 min-w-0 rounded-[20px] bg-[var(--bg-grouped-2)] ring-1 ring-inset ring-[var(--border-strong)] focus-within:ring-[1.5px] focus-within:ring-[var(--ios-blue)] flex items-end transition-shadow">
                  <textarea
                    ref={textareaRef}
                    rows={1}
                    value={text}
                    onFocus={() => {
                      if (blurTimerRef.current) {
                        window.clearTimeout(blurTimerRef.current);
                        blurTimerRef.current = null;
                      }
                      setAttachOpen(false);
                      setModelPopoverOpen(false);
                      setModelMoreOpen(false);
                      setSidePopoverOpen(false);
                      onComposerFocusChange?.(true);
                    }}
                    onBlur={() => {
                      if (blurTimerRef.current) window.clearTimeout(blurTimerRef.current);
                      blurTimerRef.current = window.setTimeout(() => {
                        blurTimerRef.current = null;
                        onComposerFocusChange?.(false);
                      }, 120);
                    }}
                    onChange={(e) => {
                      const v = e.target.value;
                      const pos = e.target.selectionStart ?? v.length;
                      setText(v);
                      setCaretPos(pos);
                      const tok = extractActiveComposerToken(v, pos);
                      setSlashOpen(tok?.kind === "slash");
                      setMentionOpen(tok?.kind === "mention");
                    }}
                    onSelect={(e) => {
                      const pos = e.currentTarget.selectionStart ?? e.currentTarget.value.length;
                      setCaretPos(pos);
                    }}
                    onPaste={handleComposerPaste}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void handleSend();
                      }
                    }}
                    placeholder={
                      activeDevice
                        ? deviceOnline
                          ? running
                            ? hasPendingAskQuestion
                              ? "直接输入回答，或在上方卡片点选…"
                              : "回答中，新消息会排队；/btw 可立即旁路提问"
                            : isCodexActive
                              ? `向 ${subtitleModel} 下达指令`
                              : "给 Antigravity 下达指令"
                          : linkRevoked
                            ? "配对已被电脑端取消，请重新配对"
                            : "电脑离线，等待重连..."
                        : "请先绑定电脑"
                    }
                    className="flex-1 min-w-0 px-3.5 py-[9px] bg-transparent text-[16px] leading-[22px] text-[var(--label)] placeholder:text-[var(--label-2)] resize-none min-h-[40px] max-h-[168px] focus:outline-none"
                  />
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                    {/*
                      One primary button, always the same size and in the same place. What a
                      tap will do (send, queue, answer, side question) is shown by its icon and
                      colour and spelled out in the placeholder and the label; the stop button
                      sits next to it while a turn is running.
                    */}
                    {primaryAction && (
                      <button
                        type="button"
                        disabled={!canSendNow}
                        onClick={() => void handleSend()}
                        title={primaryAction.label}
                        aria-label={primaryAction.label}
                        data-action={primaryAction.kind}
                        className={`ios-press w-11 h-11 rounded-full text-white flex items-center justify-center disabled:opacity-40 ios-anim-pop ${
                          primaryAction.kind === "side"
                            ? "bg-[var(--ios-indigo)]"
                            : "bg-[var(--ios-blue)]"
                        }`}
                      >
                        {primaryAction.kind === "side" ? (
                          <GitBranch className="w-[18px] h-[18px]" strokeWidth={2.3} />
                        ) : primaryAction.kind === "queue" ? (
                          <ListPlus className="w-[20px] h-[20px]" strokeWidth={2.2} />
                        ) : (
                          <ArrowUp className="w-[21px] h-[21px]" strokeWidth={2.5} />
                        )}
                      </button>
                    )}
                    {running ? (
                      <button
                        type="button"
                        onClick={() => void onCancelTurn()}
                        title="中途打断"
                        aria-label="中途打断"
                        className="ios-press w-11 h-11 rounded-full bg-[var(--ios-red)] text-white flex items-center justify-center shrink-0"
                      >
                        <Square className="w-3.5 h-3.5" fill="currentColor" strokeWidth={0} />
                      </button>
                    ) : primaryAction ? null : (
                      <button
                        type="button"
                        disabled={voiceState === "transcribing"}
                        onClick={() => void toggleVoice()}
                        title={
                          voiceState === "recording"
                            ? "点击完成录音并转文字"
                            : voiceState === "transcribing"
                              ? "正在转写语音..."
                              : "语音输入（本地离线转文字）"
                        }
                        aria-label="语音输入"
                        className={`ios-press w-11 h-11 rounded-full flex items-center justify-center disabled:opacity-80 ${
                          voiceState === "recording"
                            ? "bg-[var(--ios-red)] text-white animate-pulse"
                            : voiceState === "transcribing"
                              ? "bg-[var(--fill-3)] text-[var(--ios-blue)]"
                              : "bg-[var(--fill-3)] text-[var(--label-2)]"
                        }`}
                      >
                        {voiceState === "transcribing" ? (
                          <Loader2 className="w-[18px] h-[18px] animate-spin" />
                        ) : voiceState === "recording" ? (
                          <Square className="w-3 h-3" fill="currentColor" strokeWidth={0} />
                        ) : (
                          <Mic className="w-5 h-5" strokeWidth={1.9} />
                        )}
                      </button>
                    )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Model / thought / policy sheet */}
      <IOSSheet
        open={configSheetOpen}
        onClose={() => setConfigSheetOpen(false)}
        title="模型与权限"
        grouped
        right={
          <SheetTextButton bold onClick={() => setConfigSheetOpen(false)}>
            完成
          </SheetTextButton>
        }
      >
        <div className="pt-2 pb-2 space-y-6">
          <div>
            <div className="px-8 pb-1.5 ios-section-header">执行模式</div>
            <div className="mx-4">
              <SegmentedControl<ExecPolicy>
                options={execPolicyOptions}
                value={effectivePolicy}
                onChange={(p) => {
                  if (p === effectivePolicy) return;
                  void onUpdateConfig({ execPolicy: p });
                }}
              />
            </div>
            <div className="px-8 pt-1.5 ios-footnote text-[var(--label-2)]">
              {!supportsMobileApproval
                ? effectivePolicy === "plan"
                  ? effectiveChannel === "codex"
                    ? "只读规划：本机 Codex CLI 运行于只读沙箱 (-s read-only)，只做分析与规划，不修改任何文件。"
                    : "只读规划：向桌面会话注入只读规划指令约束（仅检索分析与产出方案；批准方案后将自动切回全自动执行）。"
                  : effectiveChannel === "codex"
                    ? "全自动：当前为本机 Codex CLI 非交互通道（不支持手机逐条审批弹窗；如需零写保护请切至「只读规划」）。"
                    : "全自动：当前为桌面端直连通道（工具权限由桌面端接管，如需只读检索请切至「只读规划」）。"
                : effectivePolicy === "ask"
                  ? "交互审批：AI 执行写操作前会在手机上弹出面板，由你允许或拒绝。"
                  : effectivePolicy === "plan"
                    ? "只读规划：ACP 引擎运行于只读规划模式，AI 只做分析和规划，不会修改任何文件。"
                    : "全自动：免审批流畅执行，高危越权操作仍会升级至手机核准。"}
            </div>
          </div>

          <div>
            <div className="px-8 pb-1.5 ios-section-header">思考深度</div>
            <div className="mx-4">
              {supportedThoughtOptions.length > 0 ? (
                <SegmentedControl<ThoughtLevel>
                  options={supportedThoughtOptions}
                  value={effectiveThoughtValue}
                  onChange={(lvl) => {
                    if (lvl === effectiveThoughtValue) return;
                    void onUpdateConfig({ thoughtLevel: lvl });
                  }}
                />
              ) : (
                <div className="rounded-[10px] bg-[var(--bg-grouped-2)] px-4 py-2.5 ios-footnote text-[var(--label-2)]">
                  自动编排深度（Orchestrator 编排模型无需手动设档）
                </div>
              )}
            </div>
          </div>

          <ListSection
            header="模型"
            headerRight={
              onOpenUsage ? (
                <button
                  type="button"
                  onClick={() => {
                    setConfigSheetOpen(false);
                    onOpenUsage();
                  }}
                  className="ios-press ios-footnote text-[var(--ios-blue)] inline-flex items-center gap-0.5 shrink-0"
                >
                  用量明细
                  <ChevronRight className="w-3.5 h-3.5" strokeWidth={2.4} />
                </button>
              ) : undefined
            }
          >
            {models.map((m) => {
              const active = activeModelId === m.id;
              const isCodexOpt = m.id === "codex" || m.id.startsWith("codex:");
              const quotaGroup = findQuotaGroupForModel(modelUsage, m.id, m.name);
              const quotaBucket5h = quotaGroup?.buckets.find((b) => b.window === "5h");
              const quotaBucketWeek = quotaGroup?.buckets.find((b) => b.window === "weekly");
              const minQuota = quotaGroup ? getPrimaryRemainingFraction(quotaGroup) : null;
              const codexToday = isCodexOpt
                ? modelUsage?.windows.today.byModel.find(
                    (it) =>
                      it.source === "codex" &&
                      (m.id === "codex" || it.modelId.toLowerCase() === m.id.toLowerCase())
                  )
                : undefined;
              const quotaPill =
                quotaBucket5h && quotaBucketWeek ? (
                  <span
                    className={`px-2 py-0.5 rounded-full text-[12px] tabular-nums whitespace-nowrap ${
                      getQuotaTone(minQuota ?? 1).badge
                    }`}
                  >
                    5h {formatQuotaPercent(quotaBucket5h.remainingFraction)}% · 周{" "}
                    {formatQuotaPercent(quotaBucketWeek.remainingFraction)}%
                  </span>
                ) : minQuota !== null ? (
                  <span
                    className={`px-2 py-0.5 rounded-full text-[12px] tabular-nums whitespace-nowrap ${
                      getQuotaTone(minQuota).badge
                    }`}
                  >
                    余 {formatQuotaPercent(minQuota)}%
                  </span>
                ) : isCodexOpt && codexToday ? (
                  <span className="px-2 py-0.5 rounded-full bg-[var(--fill-3)] text-[12px] text-[var(--label-2)] tabular-nums whitespace-nowrap">
                    今日 {formatCompactTokens(codexToday.totalTokens)}
                  </span>
                ) : null;
              const tagProfile = getModelTagProfile(m, codexFallbackSlug);
              return (
                <ListRow
                  key={m.id}
                  onClick={() => {
                    setConfigSheetOpen(false);
                    if (m.id !== activeModelId) {
                      void onUpdateConfig({ model: m.id });
                    }
                  }}
                  title={
                    <span className="inline-flex items-center gap-1.5 max-w-full">
                      <span className={`truncate ${active ? "font-semibold" : ""}`}>
                        {formatModelDisplayName(m, codexFallbackSlug)}
                      </span>
                      {isCodexOpt && (
                        <span className="px-1.5 rounded-full bg-[var(--fill-3)] text-[var(--label-2)] text-[10.5px] leading-[16px] font-medium shrink-0">
                          本机 CLI
                        </span>
                      )}
                    </span>
                  }
                  subtitle={renderModelTagPills(tagProfile, "mt-0.5")}
                  multilineSubtitle
                  accessory={
                    <span className="flex items-center gap-2 shrink-0">
                      {quotaPill}
                      <span className="w-5 flex justify-center">
                        {active && (
                          <Check className="w-5 h-5 text-[var(--ios-blue)]" strokeWidth={2.6} />
                        )}
                      </span>
                    </span>
                  }
                />
              );
            })}
          </ListSection>
        </div>
      </IOSSheet>

      {/* Rename sheet */}
      <IOSSheet
        open={headerRenameOpen && Boolean(activeSession)}
        onClose={() => setHeaderRenameOpen(false)}
        title="重命名对话"
        grouped
        left={<SheetTextButton onClick={() => setHeaderRenameOpen(false)}>取消</SheetTextButton>}
        right={
          <SheetTextButton
            bold
            onClick={() => {
              if (!activeSession) return;
              void onUpdateMeta(activeSession.sessionId, {
                customTitle: headerRenameDraft.trim()
              });
              setHeaderRenameOpen(false);
            }}
          >
            保存
          </SheetTextButton>
        }
      >
        <form
          className="pt-3 pb-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!activeSession) return;
            void onUpdateMeta(activeSession.sessionId, {
              customTitle: headerRenameDraft.trim()
            });
            setHeaderRenameOpen(false);
          }}
        >
          <div className="mx-4 rounded-[10px] bg-[var(--bg-grouped-2)] flex items-center pl-4 pr-1 min-h-[44px]">
            <input
              type="text"
              autoFocus
              value={headerRenameDraft}
              onChange={(e) => setHeaderRenameDraft(e.target.value)}
              placeholder="输入新标题"
              className="flex-1 min-w-0 bg-transparent ios-body text-[var(--label)] placeholder:text-[var(--label-3)] focus:outline-none py-2.5"
            />
            {headerRenameDraft && (
              <button
                type="button"
                onClick={() => setHeaderRenameDraft("")}
                aria-label="清空标题"
                className="w-9 h-9 flex items-center justify-center text-[var(--label-3)]"
              >
                <span className="w-[18px] h-[18px] rounded-full bg-[var(--label-3)] text-[var(--bg-grouped-2)] flex items-center justify-center">
                  <X className="w-3 h-3" strokeWidth={3} />
                </span>
              </button>
            )}
          </div>
          <div className="px-8 pt-1.5 ios-footnote text-[var(--label-2)]">
            留空保存可恢复默认标题。
          </div>
        </form>
      </IOSSheet>

      {/* Delete confirmation (two-step) */}
      <IOSSheet
        open={headerConfirmDelete && Boolean(activeSession)}
        onClose={() => {
          if (!headerDeleting) setHeaderConfirmDelete(false);
        }}
        grouped
      >
        <div className="px-4 pt-2 pb-2 space-y-3">
          <div className="text-center px-4">
            <div className="ios-headline text-[var(--label)]">永久删除此对话？</div>
            <div className="ios-footnote text-[var(--label-2)] mt-1">
              桌面端的对话记录也会同步删除，且无法恢复。
            </div>
          </div>
          <IOSButton
            variant="destructive"
            disabled={headerDeleting}
            onClick={async () => {
              if (!onDeleteSession || !activeSession) return;
              setHeaderDeleting(true);
              try {
                await onDeleteSession(activeSession.sessionId);
                setHeaderConfirmDelete(false);
              } finally {
                setHeaderDeleting(false);
              }
            }}
          >
            {headerDeleting ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Trash2 className="w-4 h-4" />
            )}
            删除对话
          </IOSButton>
          <IOSButton
            variant="gray"
            disabled={headerDeleting}
            onClick={() => setHeaderConfirmDelete(false)}
          >
            取消
          </IOSButton>
        </div>
      </IOSSheet>

      {/* Skill inspector sheet */}
      <SkillDetailSheet
        skill={inspectingSkill}
        onClose={() => setInspectingSkill(null)}
        onInsert={(sk) => {
          setText((prev) => {
            const re = new RegExp(`(^|\\s)\\/${sk.name}(?=$|\\s)`, "i");
            if (re.test(prev)) return prev;
            return `${prev ? `${prev.trimEnd()} ` : ""}/${sk.name} `;
          });
          window.setTimeout(() => textareaRef.current?.focus(), 60);
        }}
      />

      {/* Image zoom lightbox */}
      {zoomImg && (
        <div
          onClick={() => setZoomImg(null)}
          className="fixed inset-0 z-[80] bg-black flex items-center justify-center p-4 ios-anim-fade"
        >
          <img src={zoomImg} alt="zoom" className="max-w-full max-h-full object-contain" />
        </div>
      )}
    </div>
  );
}
