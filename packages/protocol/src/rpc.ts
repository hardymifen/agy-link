import { z } from "zod";
import { PlatformSchema } from "./wire.js";

export const ExecPolicySchema = z.enum(["auto", "ask", "plan"]);
export type ExecPolicy = z.infer<typeof ExecPolicySchema>;

export const ThoughtLevelSchema = z.enum(["low", "medium", "high", "xhigh"]);
export type ThoughtLevel = z.infer<typeof ThoughtLevelSchema>;

export const PromptImageSchema = z.object({
  mimeType: z.string().min(1),
  dataBase64: z.string().min(1),
  name: z.string().optional()
});
export type PromptImage = z.infer<typeof PromptImageSchema>;

export const PromptFileAttachmentSchema = z.object({
  name: z.string().min(1),
  mimeType: z.string().optional(),
  content: z.string(),
  dataBase64: z.string().optional(),
  size: z.number().int().nonnegative().optional()
});
export type PromptFileAttachment = z.infer<typeof PromptFileAttachmentSchema>;

export const RpcRequestPayloadSchema = z.object({
  kind: z.literal("rpc.req"),
  reqId: z.string().min(1),
  method: z.string().min(1),
  params: z.record(z.unknown()).optional().default({})
});

export const RpcResponsePayloadSchema = z.object({
  kind: z.literal("rpc.res"),
  reqId: z.string().min(1),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string()
    })
    .optional()
});

export const RpcEventPayloadSchema = z.object({
  kind: z.literal("rpc.event"),
  event: z.string().min(1),
  data: z.unknown()
});

export const DecryptedPayloadSchema = z.discriminatedUnion("kind", [
  RpcRequestPayloadSchema,
  RpcResponsePayloadSchema,
  RpcEventPayloadSchema
]);

export type RpcRequestPayload = z.infer<typeof RpcRequestPayloadSchema>;
export type RpcResponsePayload = z.infer<typeof RpcResponsePayloadSchema>;
export type RpcEventPayload = z.infer<typeof RpcEventPayloadSchema>;
export type DecryptedPayload = z.infer<typeof DecryptedPayloadSchema>;

// --- Domain Data Contracts ---

export interface DeviceInfo {
  deviceId: string;
  deviceName: string;
  platform: z.infer<typeof PlatformSchema>;
  hostname: string;
  agyVersion: string | null;
  defaultCwd: string;
  workspaceRoots: string[];
  /** Explicit parent roots configured for creating new project directories from PWA. */
  projectParentRoots?: string[];
  defaultExecPolicy: ExecPolicy;
  uptimeSec: number;
  desktopBridgeConnected?: boolean;
  availableModels?: ModelOption[];
  /** Optional negotiated capabilities announced by the daemon build. */
  features?: {
    transcriptSyncV1?: boolean;
  };
}

export interface ModelOption {
  id: string;
  name: string;
  supportedThoughtLevels?: ThoughtLevel[];
}

export interface SlashCommandItem {
  name: string;
  description: string;
  source: "builtin" | "acp" | "skill" | "plugin";
}

export interface SessionMeta {
  sessionId: string;
  customTitle?: string;
  /** Auto-generated conversation title when Desktop did not populate its own summary (e.g. GPT/Codex turns). */
  autoTitle?: string;
  starred?: boolean;
  pinned?: boolean;
  archived?: boolean;
  execPolicy?: ExecPolicy;
  /** The policy in force before the session entered "plan", restored when the plan is approved. */
  execPolicyBeforePlan?: ExecPolicy;
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  totalTokens?: number;
  totalDurationMs?: number;
  turnCount?: number;
  lastModel?: string;
  lastThoughtLevel?: ThoughtLevel;
  lastModelUpdatedAt?: number;
  lastViewedAt?: string;
  markedAsUnread?: boolean;
  markedAsUnreadAt?: number;
  deleted?: boolean;
  continuedFromSessionId?: string;
  continuedFromCount?: number;
  continuedContextDelivered?: boolean;
  supersededBySessionId?: string;
  codexThreadId?: string;
  codexUpdatedAt?: string;
  parentSessionId?: string;
  isSideQuestion?: boolean;
}

export interface SessionSummary {
  sessionId: string;
  cwd: string;
  title: string;
  updatedAt: string;
  source: "acp" | "brain" | "both";
  running?: boolean;
  runState?: string;
  activeSubagentCount?: number;
  activeTaskCount?: number;
  /** Child /btw side-question conversations attached to this session. */
  sideQuestions?: ConversationSideQuestionItem[];
  unread?: boolean;
  appDataDir?: string;
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  isCliTemp?: boolean;
  meta: SessionMeta;
}

export interface TranscriptStep {
  kind: "thought" | "tool";
  text?: string;
  toolName?: string;
  status?: "pending" | "running" | "completed" | "failed";
  input?: unknown;
  output?: unknown;
}

export interface TurnDiffLine {
  type: "context" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface TurnDiffHunk {
  oldStart: number;
  newStart: number;
  lines: TurnDiffLine[];
}

export interface TurnFileChange {
  path: string;
  oldPath?: string;
  name: string;
  relativeDir: string;
  added: number;
  removed: number;
  isNew?: boolean;
  isDeleted?: boolean;
  binaryOrOversized?: boolean;
  section?: "staged" | "unstaged" | "untracked";
  hunks: TurnDiffHunk[];
}

export interface TranscriptItem {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  thinking?: string;
  toolCalls?: Array<{
    id: string;
    name: string;
    status: "pending" | "running" | "completed" | "failed";
    input?: unknown;
    output?: unknown;
  }>;
  steps?: TranscriptStep[];
  fileChanges?: TurnFileChange[];
  promptPreview?: string;
  images?: PromptImage[];
  createdAt?: string;
  model?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    thoughtTokens?: number;
    totalTokens?: number;
  };
}

export type ExecutionChannel = "desktop" | "acp" | "codex";

export interface SessionConfigState {
  sessionId: string;
  model: string;
  thoughtLevel: ThoughtLevel;
  execPolicy: ExecPolicy;
  executionChannel?: ExecutionChannel;
  availableModels: ModelOption[];
  availableThoughtLevels: Array<{ id: ThoughtLevel; name: string }>;
  availableCommands: SlashCommandItem[];
  contextUsage?: {
    used?: number;
    size?: number;
  };
}

export interface PermissionRequestEvent {
  requestId: string;
  sessionId: string;
  title: string;
  toolName?: string;
  commandOrPath?: string;
  description?: string;
  options: Array<{
    optionId: string;
    name: string;
    kind?: string;
  }>;
  createdAt: number;
}

/** A pending approval went away: answered (from any phone), cancelled, or timed out. */
export interface PermissionResolvedEvent {
  requestId: string;
  sessionId: string;
  outcome: "selected" | "cancelled" | "expired";
}

/** Per-phone system notification preferences stored alongside a Web Push subscription. */
export interface WebPushPrefs {
  notifyOnDone: boolean;
  notifyOnPermission: boolean;
  notifyOnError: boolean;
  showDetailsOnLockScreen: boolean;
}

/** What `push.info` tells a phone about system notifications (Web Push) from this computer. */
export interface WebPushInfo {
  /** The computer's VAPID public key (base64url), used as `applicationServerKey`. */
  publicKey: string;
  /** Whether the endpoint the phone asked about is registered for this phone. */
  subscribed: boolean;
  /** Per-phone notification channel & lock-screen privacy preferences. */
  prefs?: WebPushPrefs;
}

export interface NotifierConfig {
  enabled: boolean;
  notifyOnDone: boolean;
  notifyOnError: boolean;
  notifyOnPermission: boolean;
  feishuWebhook: string;
  wecomWebhook: string;
  barkUrl: string;
  customWebhook: string;
}

export interface WorkspaceEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  size?: number;
}

export interface WorkspaceSearchEntry {
  name: string;
  relativePath: string;
  path: string;
  type: "dir" | "file";
  size?: number;
}

export interface ArtifactItem {
  name: string;
  relativePath: string;
  path?: string;
  kind: "markdown" | "image" | "html" | "pdf" | "video" | "text";
  size: number;
  updatedAt: string;
}

export interface FilePreviewResult {
  path: string;
  name: string;
  kind: "markdown" | "image" | "html" | "code" | "pdf" | "video" | "text";
  mimeType: string;
  language?: string;
  content: string;
  isBase64: boolean;
  size: number;
  truncated: boolean;
  lineRange?: string;
}

export interface WorkspaceRuleItem {
  name: string;
  path: string;
  relativePath: string;
  scope: "project" | "global";
}

export interface WorkspaceDirEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
  isHidden: boolean;
}

export interface WorkspaceWorktreeItem {
  path: string;
  branch: string;
  isCurrent: boolean;
}

export interface WorkspaceDirBrowseResult {
  path: string;
  parentPath: string | null;
  canGoUp: boolean;
  entries: WorkspaceDirEntry[];
  isGitRepo: boolean;
  currentBranch: string;
  branches: string[];
  worktrees: WorkspaceWorktreeItem[];
}

export interface LocalPreviewFetchResult {
  ok: boolean;
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  html: string;
  hasHmrOrWs: boolean;
  errorCode?:
    | "invalid_url"
    | "connection_refused"
    | "timeout"
    | "tls_error"
    | "cross_origin_redirect"
    | "too_large"
    | "http_error"
    | "network_error";
  errorMessage?: string;
}

export interface ScreenInteractParams {
  kind: "click" | "type" | "key" | "scroll";
  xRatio?: number;
  yRatio?: number;
  text?: string;
  key?: "enter" | "escape" | "backspace" | "back" | "forward" | "reload" | "next_tab";
  deltaY?: number;
}

export interface ScreenInteractResult {
  ok: boolean;
  permissionRequired?: boolean;
  message?: string;
}

export interface PairBootstrapEvent {
  kind: "pair.accepted";
  clientId: string;
  clientName: string;
  publicJwk: JsonWebKey;
}

export interface ConversationSubagentItem {
  conversationId: string;
  typeName: string;
  role: string;
  state: string;
  running?: boolean;
  spawnStepIndex?: number;
  updatedAt?: string;
  latestActivity?: string;
  startedAt?: string;
}

export interface ConversationSideQuestionItem {
  conversationId: string;
  title: string;
  updatedAt?: string;
  running?: boolean;
}

export interface ConversationTaskItem {
  taskId: string;
  fileName: string;
  filePath: string;
  size: number;
  updatedAt: string;
  preview?: string;
  running?: boolean;
  title?: string;
  status?: "running" | "done" | "idle";
}

export interface ConversationGoalItem {
  stepIndex: number;
  text: string;
  createdAt?: string;
}

export interface ConversationOverview {
  sessionId: string;
  subagents: ConversationSubagentItem[];
  sideQuestions: ConversationSideQuestionItem[];
  backgroundTasks: ConversationTaskItem[];
  goals: ConversationGoalItem[];
}

export interface AudioTranscribeResult {
  text: string;
  language?: string;
  durationMs: number;
  engine: string;
}

export interface ModelQuotaBucket {
  id: string;
  name: string;
  window: "5h" | "weekly" | "other";
  remainingFraction: number;
  resetTime?: string;
  description?: string;
}

export interface ModelQuotaGroup {
  id: string;
  name: string;
  source: "antigravity" | "codex";
  description?: string;
  models: string[];
  buckets: ModelQuotaBucket[];
  note?: string;
}

export interface ModelTokenStat {
  modelId: string;
  modelName: string;
  source: "antigravity" | "codex";
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  totalTokens: number;
}

export interface ModelUsageWindowSummary {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  totalCalls: number;
  byModel: ModelTokenStat[];
}

export interface ModelUsageReport {
  fetchedAt: string;
  quotaGroups: ModelQuotaGroup[];
  quotaNote?: string;
  quotaError?: string;
  /** The computer is still reading its usage logs: the figures below are not complete yet. */
  localScanPending?: boolean;
  windows: {
    today: ModelUsageWindowSummary;
    week: ModelUsageWindowSummary;
    month: ModelUsageWindowSummary;
  };
}

export interface CreateProjectResult {
  projectId: string;
  projectName: string;
  projectPath: string;
  workspaceRoots: string[];
  created: boolean;
}

export interface TranscriptHistoryResult {
  items: TranscriptItem[];
  hasMoreHistory: boolean;
  oldestLineIdx: number;
  totalTurns?: number;
}

export interface WorkspaceGitCloneResult {
  path: string;
  repoName: string;
  branch: string;
}

export type AutomationScheduleKind = "interval" | "daily";

export interface AutomationTask {
  id: string;
  name: string;
  prompt: string;
  cwd: string;
  scheduleKind: AutomationScheduleKind;
  intervalMinutes?: number;
  dailyTime?: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number;
  nextRunAt?: number;
  lastStatus?: "idle" | "running" | "success" | "error";
}

export interface AutomationRunRecord {
  id: string;
  automationId: string;
  automationName: string;
  cwd: string;
  prompt: string;
  sessionId?: string;
  startedAt: number;
  finishedAt?: number;
  status: "running" | "success" | "error";
  summary: string;
  read: boolean;
  accepted?: boolean;
}

export interface AutomationListResult {
  tasks: AutomationTask[];
  runs: AutomationRunRecord[];
  unreadCount: number;
}

export interface InstalledPluginItem {
  id: string;
  name: string;
  description: string;
  source: "gemini";
  enabled: boolean;
  canToggle: boolean;
  skillCount: number;
  agentCount: number;
  version?: string;
}

export interface SessionSteerResult {
  steered: boolean;
  via?: "codex" | "acp" | "desktop";
  reason?: string;
}
