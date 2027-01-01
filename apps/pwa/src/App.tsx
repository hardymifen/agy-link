import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState
} from "react";
import type {
  ConversationOverview,
  CreateProjectResult,
  DeviceInfo,
  ExecPolicy,
  FilePreviewResult,
  ModelOption,
  ModelUsageReport,
  PromptFileAttachment,
  PromptImage,
  SessionConfigState,
  SessionMeta,
  SessionSummary,
  SlashCommandItem,
  ThoughtLevel,
  TranscriptItem,
  TurnFileChange,
  ReviewAnnotation
} from "@agy-link/protocol";
import { formatReviewAnnotationBundle } from "@agy-link/protocol";
import { Lock, ScanFace } from "lucide-react";
import { detectKeyboardViewport } from "./utils/artifact-utils";
import { IOSButton } from "./components/ios";
import {
  formatBiometricError,
  getSavedBiometricLock,
  verifyBiometricUnlock
} from "./store/webauthn-lock";
import {
  IdentityStorageUnavailableError,
  clearDeviceKeyCache,
  getActiveDeviceId,
  getSavedPinHash,
  getSavedPinLength,
  savePinLength,
  verifyPin,
  loadDefaultModelPrefs,
  loadOrCreateClientProfile,
  loadPairedDevices,
  loadThemeMode,
  saveDefaultModelPrefs,
  savePairedDevices,
  saveThemeMode,
  setActiveDeviceId,
  type ClientProfile,
  type PairedDevice,
  type ThemeMode
} from "./store/crypto-store";
import {
  AgyLinkClient,
  type DevicePresence,
  rememberPairLink,
  type PairProgress
} from "./store/link-client";
import { ToastHost } from "./components/ToastHost";
import {
  addApproval,
  clearApprovals,
  clearDeviceRevoked,
  markDeviceRevoked,
  pickApproval,
  pruneExpiredApprovals,
  removeApproval,
  replaceApprovals,
  showToast,
  uiStore,
  useStore
} from "./store/ui-store";
import { pushMayBeActive, syncPush } from "./store/push-client";
import {
  PIN_FULL_TRY_UNITS,
  RELOCK_AFTER_MS,
  clearVerifiedUnlock,
  formatLockoutRemaining,
  loadLastVerifiedUnlockAt,
  loadPinLockout,
  pinLockoutRemainingMs,
  recordVerifiedUnlock,
  registerPinFailure,
  savePinLockout,
  shouldRequireLockVerification
} from "./store/pin-lockout";
import {
  applyOptimisticSessionMetaPatch,
  clearComposerDraft,
  clearComposerDraftsByPrefix,
  getComposerDraft,
  setComposerDraft,
  clearDeviceCache,
  commitSessionMetaMutationSuccess,
  consumeArmedQueueAutoDrain,
  createQueueAutoDrainMachineState,
  createSessionMetaMutationTracker,
  deleteCachedSession,
  evaluateQueueAutoDrain,
  flushCachedSessions,
  getCachedDevice,
  getCachedDeviceSync,
  getCachedSession,
  getCachedSessionSync,
  getWebRelockAfterMs,
  loadFullPendingQueuesFromIdb,
  loadLastSessionIdSync,
  loadQueuedStateSync,
  persistSessionQueue,
  reconcileHydratedPendingQueues,
  removeAutoDrainKeys,
  rollbackOptimisticSessionMetaPatch,
  saveCachedDevice,
  saveCachedSession,
  setActiveCachedSessionKey,
  syncSessionsRunningForAutoDrain
} from "./store/session-cache";
import {
  computeChatBootHydrating,
  fastSessionLoadParams,
  fastWatchParams,
  isCachedSessionFresh
} from "./store/session-load-policy";
import {
  INITIAL_SESSION_LOAD_STATE,
  describeSessionLoadPhase,
  reduceSessionLoadState,
  type SessionLoadAction,
  type SessionLoadState
} from "./store/session-load-state";
import { reduceReceipt } from "./store/turn-workspace";
import { isConfirmedEmpty } from "./store/session-status";
import {
  observeCodexReply,
  observeSnapshot,
  observeTurn,
  reconcileActivity,
  transcriptFailure,
  type ActivityIndex
} from "./store/session-activity";
import {
  commitLoadMetric,
  estimateJsonUtf8Bytes,
  markLoadStage,
  startLoadMetric
} from "./store/load-metrics";
import { ChatView, type QueuedPromptItem } from "./components/ChatView";
// Settings and usage panels are opened rarely: keep them out of the startup bundle.
const DevicesView = lazy(() =>
  import("./components/DevicesView").then((m) => ({ default: m.DevicesView }))
);
const UsageModal = lazy(() =>
  import("./components/UsageModal").then((m) => ({ default: m.UsageModal }))
);
import { SessionDrawer } from "./components/SessionDrawer";
const PairModal = lazy(() =>
  import("./components/PairModal").then((m) => ({ default: m.PairModal }))
);
const AutomationsSheet = lazy(() =>
  import("./components/AutomationsSheet").then((m) => ({ default: m.AutomationsSheet }))
);
const BestOfNModal = lazy(() =>
  import("./components/BestOfNModal").then((m) => ({ default: m.BestOfNModal }))
);
import { UpdatePromptBanner } from "./components/UpdatePromptBanner";
import {
  applyUpdate,
  checkForUpdate,
  dismissUpdate,
  usePwaUpdate
} from "./store/pwa-update";
import type { DrawerSnap, InspectorTab } from "./components/BottomInspectorDrawer";
const BottomInspectorDrawer = lazy(() =>
  import("./components/BottomInspectorDrawer").then((m) => ({
    default: m.BottomInspectorDrawer
  }))
);
import {
  computeLatestArtifactResolutionMap,
  formatArtifactApprovalMessage,
  formatArtifactCommentMessage,
  parseApprovalMessage,
  resolveSupportedThoughtLevelsForModel
} from "./utils/artifact-utils";
import type { TurnSummaryOption } from "./components/ReviewTabView";
import {
  extractLiveTurnFileChanges,
  getBaseName,
  normalizePathKey,
  parseUnifiedGitDiff
} from "./utils/diff-utils";
import {
  detectNewAssistantContent,
  mergeResyncedMessages,
  upsertBrainTranscriptItems
} from "./utils/sync-utils";
import { useScreenWakeLock } from "./utils/wake-lock";
import {
  acquireTopOverlay,
  applyTopSurfaceColors,
  subscribeTopOverlays,
  type BaseTopColor
} from "./utils/top-surface";
import {
  consumePendingNativeEvents,
  isNativeIOSApp,
  postNativeNotification,
  subscribeNativeEvent,
  syncNativeBadgeCount,
  type NativeNotificationActionEvent,
  type NativeSharedPayloadEvent,
  type NativeShortcutEvent
} from "./utils/native-bridge";

const LAST_MOBILE_VIEW_KEY = "agy_link_last_mobile_view_v1";

function readLastMobileView(): "list" | "chat" {
  try {
    return localStorage.getItem(LAST_MOBILE_VIEW_KEY) === "chat" ? "chat" : "list";
  } catch {
    return "list";
  }
}

function persistLastMobileView(view: "list" | "chat"): void {
  try {
    localStorage.setItem(LAST_MOBILE_VIEW_KEY, view);
  } catch {
    // ignore storage errors
  }
}

function buildDraftSessionConfig(
  deviceId: string | null | undefined,
  baseCfg:
    | (Pick<SessionConfigState, "model" | "thoughtLevel" | "execPolicy"> &
        Partial<
          Pick<
            SessionConfigState,
            "availableThoughtLevels" | "availableCommands"
          >
        >)
    | null
    | undefined,
  availableModels: ModelOption[] = [],
  skills: SlashCommandItem[] = []
): SessionConfigState {
  const saved = loadDefaultModelPrefs(deviceId);
  const preferredModel = baseCfg?.model || saved?.model || "";
  const preferredThought: ThoughtLevel =
    baseCfg?.thoughtLevel ?? saved?.thoughtLevel ?? "high";
  const preferredPolicy: ExecPolicy =
    baseCfg?.execPolicy ?? saved?.execPolicy ?? "auto";

  let model = preferredModel;
  const isPrefCodex =
    model === "codex" || model.toLowerCase().startsWith("codex:");
  if (availableModels.length > 0) {
    const hasExact = availableModels.some((m) => m.id === model);
    if (!model || (isPrefCodex && !hasExact)) {
      let tierMatch: ModelOption | undefined;
      if (isPrefCodex) {
        const tierSuffix = model.match(/^codex:gpt-6(?:\.\d+)?-([a-z0-9_-]+)$/i)?.[1]?.toLowerCase();
        if (tierSuffix) {
          tierMatch = availableModels.find((m) =>
            new RegExp(`^codex:gpt-6(?:\\.\\d+)?-${tierSuffix}$`, "i").test(m.id)
          );
        }
      }
      const firstCodex = isPrefCodex
        ? availableModels.find(
            (m) => m.id === "codex" || m.id.toLowerCase().startsWith("codex:")
          )
        : undefined;
      model = tierMatch?.id ?? firstCodex?.id ?? availableModels[0].id;
    }
  } else if (!model) {
    model = "gemini-4-neon";
  }

  const modelOpt = availableModels.find((m) => m.id === model);
  const supported = resolveSupportedThoughtLevelsForModel(model, modelOpt);
  const clampedThought: ThoughtLevel =
    supported.length === 0
      ? "high"
      : supported.includes(preferredThought)
        ? preferredThought
        : supported.includes("high")
          ? "high"
          : supported[supported.length - 1]!;
  const labelMap: Record<ThoughtLevel, string> = {
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "Extra"
  };

  return {
    sessionId: "",
    model,
    thoughtLevel: clampedThought,
    execPolicy:
      (model === "codex" || model.toLowerCase().startsWith("codex:")) && preferredPolicy === "ask"
        ? "auto"
        : preferredPolicy,
    availableModels,
    availableThoughtLevels: supported.map((id) => ({ id, name: labelMap[id] ?? id })),
    availableCommands:
      baseCfg?.availableCommands && baseCfg.availableCommands.length > 0
        ? baseCfg.availableCommands
        : skills
  };
}

/**
 * Asks a computer which approval requests are still waiting. This is what brings a request
 * back after the phone was away or restarted; computers that predate the call just refuse it.
 */
function syncPendingApprovals(client: AgyLinkClient, deviceId: string): void {
  if (client.isRevoked(deviceId)) return;
  void client
    .call<{ pending?: unknown }>(deviceId, "permission.list", {}, 15_000)
    .then((res) => replaceApprovals(deviceId, res?.pending))
    .catch(() => undefined);
}

export function App() {
  const [profile, setProfile] = useState<ClientProfile | null>(null);
  const [profileInitRetryKey, setProfileInitRetryKey] = useState(0);
  const [identityStorageError, setIdentityStorageError] = useState(false);
  const [client, setClient] = useState<AgyLinkClient | null>(null);
  const [devices, setDevices] = useState<PairedDevice[]>(() => loadPairedDevices());
  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const [activeDeviceId, setActiveDevId] = useState<string | null>(() =>
    getActiveDeviceId()
  );
  const [presence, setPresence] = useState<Record<string, DevicePresence>>({});
  const [relayConnected, setRelayConnected] = useState(false);

  const [theme, setTheme] = useState<ThemeMode>(() => loadThemeMode());
  // Approval requests and removed pairings live in the UI store (see store/ui-store.ts).
  const approvalsByDevice = useStore(uiStore, (s) => s.approvalsByDevice);
  const revokedDeviceIds = useStore(uiStore, (s) => s.revokedDeviceIds);

  const [pairOpen, setPairOpen] = useState(false);
  const [initialPairCode, setInitialPairCode] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [mobileView, setMobileView] = useState<"list" | "chat">(() => readLastMobileView());
  const mobileViewRef = useRef<"list" | "chat">(readLastMobileView());
  const [chatPushAnim, setChatPushAnim] = useState(false);
  const [edgeSwipeX, setEdgeSwipeX] = useState(0);
  const edgeSwipeRef = useRef<{ x: number; y: number; t: number; locked: boolean | null } | null>(
    null
  );
  const [pinShakeSeq, setPinShakeSeq] = useState(0);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [isDesktopLg, setIsDesktopLg] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 1024px)").matches
      : false
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 1024px)");
    const onChange = (ev: MediaQueryListEvent) => setIsDesktopLg(ev.matches);
    setIsDesktopLg(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [viewportBox, setViewportBox] = useState<{ top: number; height: number } | null>(null);

  const [deviceInfo, setDeviceInfo] = useState<DeviceInfo | null>(null);
  const [modelUsage, setModelUsage] = useState<ModelUsageReport | null>(null);
  const [loadingUsage, setLoadingUsage] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [usageOpen, setUsageOpen] = useState(false);
  const [skills, setSkills] = useState<SlashCommandItem[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activityIndex, setActivityIndex] = useState<ActivityIndex>(() => new Map());
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [hydratingCache, setHydratingCache] = useState(() => loadPairedDevices().length > 0);
  const [initialDeviceSynced, setInitialDeviceSynced] = useState(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [syncingSession, setSyncingSession] = useState(false);
  const [sessionLoadError, setSessionLoadError] = useState<string | null>(null);
  const [sessionLoadState, setSessionLoadState] = useState<SessionLoadState>(
    INITIAL_SESSION_LOAD_STATE
  );
  const dispatchSessionLoad = useCallback((action: SessionLoadAction) => {
    setSessionLoadState((prev) => reduceSessionLoadState(prev, action));
  }, []);
  const deviceInfoReqSeqRef = useRef(0);
  const skillsReqSeqRef = useRef(0);
  const lastSkillsFetchRef = useRef<{ key: string; at: number } | null>(null);
  const activeLoadMetricIdRef = useRef<string | null>(null);
  const clientCreatedAtRef = useRef(0);
  const initialUsageTimerRef = useRef<number | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [draftTarget, setDraftTarget] = useState<{
    cwd: string;
    projectId?: string;
    projectName?: string;
  } | null>(null);
  const [parentSessionReturn, setParentSessionReturn] = useState<{
    sessionId: string;
    title: string;
    cwd?: string;
  } | null>(null);
  const [sideQuestionTitle, setSideQuestionTitle] = useState<{
    sessionId: string;
    title: string;
  } | null>(null);
  const draftConfigDirtyRef = useRef(false);
  const [sessionConfig, setSessionConfig] = useState<SessionConfigState | null>(null);
  const [messages, setMessages] = useState<TranscriptItem[]>([]);
  const [running, setRunning] = useState(false);
  const [receipt, dispatchReceipt] = useReducer(reduceReceipt, null);
  const receiptSeq = useRef(0);
  const [historyState, setHistoryState] = useState<{
    sessionId: string | null;
    hasMore: boolean;
    oldestLineIdx: number;
    loading: boolean;
  }>({ sessionId: null, hasMore: false, oldestLineIdx: 0, loading: false });
  const historyStateRef = useRef(historyState);
  historyStateRef.current = historyState;
  // Same function identity for the whole life of the app, so memoised message bodies are not
  // re-rendered just because this component rendered again.
  const openFileRef = useRef<(fp: string, lr?: string) => void>(() => undefined);
  openFileRef.current = (fp, lr) => void handleOpenFile(fp, lr);
  const stableOpenFile = useCallback((fp: string, lr?: string) => openFileRef.current(fp, lr), []);
  const [usageEverOpened, setUsageEverOpened] = useState(false);
  const historyPrefetchRef = useRef<{
    key: string;
    promise: Promise<{ items: TranscriptItem[]; oldestLineIdx: number; hasMoreHistory: boolean }>;
  } | null>(null);
  const sessionListInFlightRef = useRef(new Map<string, { dirty: boolean }>());
  const [liveReveal, setLiveReveal] = useState<{
    messageId: string;
    fromLen: number;
  } | null>(null);
  const liveRevealRef = useRef<{ messageId: string; fromLen: number } | null>(null);
  liveRevealRef.current = liveReveal;
  const [queuedPromptsByKey, setQueuedPromptsByKey] = useState<
    Record<string, QueuedPromptItem[]>
  >(() => loadQueuedStateSync().queues);
  const [queuePausedByKey, setQueuePausedByKey] = useState<Record<string, boolean>>(
    () => loadQueuedStateSync().paused
  );
  const queuedPromptsRef = useRef<Record<string, QueuedPromptItem[]>>(queuedPromptsByKey);
  queuedPromptsRef.current = queuedPromptsByKey;
  const queuePausedRef = useRef<Record<string, boolean>>(queuePausedByKey);
  queuePausedRef.current = queuePausedByKey;
  const mutatedQueueKeysRef = useRef<Set<string>>(new Set());
  const [pushingQueueId, setPushingQueueId] = useState<string | null>(null);
  const autoDrainMachineRef = useRef(createQueueAutoDrainMachineState());
  const autoDrainingRef = useRef(false);
  const metaMutationTrackerRef = useRef(createSessionMetaMutationTracker());
  const [screenShot, setScreenShot] = useState<{
    dataBase64: string;
    capturedAt: string;
    mimeType: string;
  } | null>(null);

  const [locked, setLocked] = useState(() => {
    if (isNativeIOSApp()) return false;
    const lockConfigured = Boolean(getSavedBiometricLock() || getSavedPinHash());
    return shouldRequireLockVerification({
      lockConfigured,
      relockAfterMs: getWebRelockAfterMs(RELOCK_AFTER_MS),
      lastUnlockedAt: loadLastVerifiedUnlockAt(),
      now: Date.now()
    });
  });
  const [unlockingBiometric, setUnlockingBiometric] = useState(false);
  const [biometricError, setBiometricError] = useState<string | null>(null);
  const [showPinFallback, setShowPinFallback] = useState(() => !getSavedBiometricLock());
  const biometricInFlightRef = useRef(false);
  const autoBioTriggeredRef = useRef(false);
  const [lockWakeEpoch, setLockWakeEpoch] = useState(0);
  const [pinAttempt, setPinAttempt] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinLockout, setPinLockout] = useState(() => loadPinLockout());
  /** Re-renders the lock screen while a wait is counting down. */
  const [, setLockClock] = useState(0);
  const hiddenAtRef = useRef<number | null>(null);

  // Re-verify Face ID / PIN only when the configured unlock cycle (default 7 days) has expired.
  // When running inside the iOS Native Shell, NativeLockManager handles Dynamic Island Face ID directly.
  useEffect(() => {
    if (isNativeIOSApp()) return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        if (!biometricInFlightRef.current) {
          hiddenAtRef.current = Date.now();
        }
        return;
      }
      const wasHidden = hiddenAtRef.current !== null;
      hiddenAtRef.current = null;
      const lockConfigured = Boolean(getSavedBiometricLock() || getSavedPinHash());
      if (
        shouldRequireLockVerification({
          lockConfigured,
          relockAfterMs: getWebRelockAfterMs(RELOCK_AFTER_MS),
          lastUnlockedAt: loadLastVerifiedUnlockAt(),
          now: Date.now(),
          wasHidden
        })
      ) {
        autoBioTriggeredRef.current = false;
        setLockWakeEpoch((n) => n + 1);
        setPinAttempt("");
        setPinError(null);
        setBiometricError(null);
        setShowPinFallback(!getSavedBiometricLock());
        setPinLockout(loadPinLockout());
        setLocked(true);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (!locked) return;
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  }, [locked]);

  useEffect(() => {
    if (!locked || pinLockout.lockedUntil <= Date.now()) return;
    const t = window.setInterval(() => setLockClock((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [locked, pinLockout.lockedUntil]);

  const [inspectorSnap, setInspectorSnap] = useState<DrawerSnap>("closed");
  const [inspectorTabs, setInspectorTabs] = useState<InspectorTab[]>([]);
  const [activeInspectorTabId, setActiveInspectorTabId] = useState<string | null>(null);
  const [activeOverview, setActiveOverview] = useState<ConversationOverview | null>(null);
  const [allDevicesMode, setAllDevicesMode] = useState(false);
  const [sessionsByDevice, setSessionsByDevice] = useState<Record<string, SessionSummary[]>>({});
  const [automationsOpen, setAutomationsOpen] = useState(false);
  const [automationsUnreadCount, setAutomationsUnreadCount] = useState(0);
  const [automationsRefreshPulse, setAutomationsRefreshPulse] = useState(0);
  const [incomingSharePayload, setIncomingSharePayload] = useState<{
    id: number;
    text?: string;
    images?: PromptImage[];
    attachments?: PromptFileAttachment[];
  } | null>(null);
  const [voiceTriggerSeq, setVoiceTriggerSeq] = useState(0);
  const shareSeqRef = useRef(0);
  const automationRefreshTimerRef = useRef<number | null>(null);
  const [bestOfNOpen, setBestOfNOpen] = useState(false);
  const [bestOfNGroups, setBestOfNGroups] = useState<
    Array<{
      id: string;
      deviceId: string;
      prompt: string;
      variants: Array<{ sessionId: string; label: string; branch: string; hint?: string }>;
    }>
  >(() => {
    try {
      const raw = window.localStorage.getItem("agy_link_bestofn_v1");
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });
  const [overviewDirtyPulse, setOverviewDirtyPulse] = useState(0);
  const [gitDiffState, setGitDiffState] = useState<{
    branch: string;
    files: TurnFileChange[];
    loading: boolean;
    nonce: number;
  }>({ branch: "", files: [], loading: false, nonce: 0 });
  const [loadingScreenShot, setLoadingScreenShot] = useState(false);
  const fileReqSeqMap = useRef<Record<string, number>>({});
  const globalFileReqSeqRef = useRef(0);
  const contextEpochRef = useRef(0);
  const gitDiffReqSeq = useRef(0);
  const deviceRefreshSeqRef = useRef(0);
  const sessionListReqSeqRef = useRef(0);
  const overviewReqSeqRef = useRef(0);
  const sessionLoadSeqRef = useRef(0);
  const usageReqSeqRef = useRef(0);
  const usagePendingRetriesRef = useRef(0);
  const modelUsageRef = useRef<ModelUsageReport | null>(null);
  modelUsageRef.current = modelUsage;
  const usageOpenRef = useRef(false);
  usageOpenRef.current = usageOpen;
  const seenBrainIdsRef = useRef<Set<string>>(new Set());

  const activeSessionRef = useRef<string | null>(null);
  activeSessionRef.current = activeSessionId;
  const activeDeviceIdRef = useRef<string | null>(null);
  const watchedSessionRef = useRef<string | null>(null);
  const runningRef = useRef(false);
  runningRef.current = running;
  const activeOnlineRef = useRef(false);
  const needsActiveSessionResyncRef = useRef(false);
  const lastResumeAtRef = useRef(0);
  const lastPromptSentRef = useRef<{ sessionId: string; at: number } | null>(null);
  const lastSyncedSessionRef = useRef<{
    sessionId: string;
    updatedAt?: string;
    running?: boolean;
    at: number;
  } | null>(null);
  const resyncInFlightByKeyRef = useRef<Set<string>>(new Set());
  const pendingResyncByKeyRef = useRef<Set<string>>(new Set());
  const coldLoadInFlightByKeyRef = useRef<Set<string>>(new Set());
  const latestChunkRevByKeyRef = useRef<Map<string, number>>(new Map());
  const pendingDeepLinkRef = useRef<{ deviceId?: string; sessionId?: string } | null>(
    null
  );
  const [deepLinkNonce, setDeepLinkNonce] = useState(0);
  const followUpSyncTimerRef = useRef<number | null>(null);
  const lastHotReloadAtRef = useRef(0);
  const lastLiveChunkAtRef = useRef(0);
  const sessionsRef = useRef<SessionSummary[]>([]);
  sessionsRef.current = sessions;
  const deviceInfoRef = useRef<DeviceInfo | null>(null);
  deviceInfoRef.current = deviceInfo;
  const skillsRef = useRef<SlashCommandItem[]>([]);
  skillsRef.current = skills;
  const messagesRef = useRef<TranscriptItem[]>([]);
  messagesRef.current = messages;
  const sessionConfigRef = useRef<SessionConfigState | null>(null);
  sessionConfigRef.current = sessionConfig;
  const configUpdateSeqRef = useRef(0);
  const pwaUpdate = usePwaUpdate();
  const clientRef = useRef<AgyLinkClient | null>(null);
  clientRef.current = client;
  const initialDeviceSyncedRef = useRef(false);
  initialDeviceSyncedRef.current = initialDeviceSynced;
  const loadingSessionRef = useRef(false);
  loadingSessionRef.current = loadingSession;
  const draftTargetRef = useRef(draftTarget);
  draftTargetRef.current = draftTarget;
  const pendingOnlineSyncRef = useRef<{
    deviceId: string;
    sessionId: string;
    cachedUpdatedAt: string;
  } | null>(null);

  const eventHandlerRef = useRef<
    (devId: string, event: string, data: unknown) => void
  >(() => undefined);
  const reconnectHandlerRef = useRef<() => void>(() => undefined);
  const revalidateSessionRef = useRef<
    (
      devId: string,
      sessionId: string,
      summary: SessionSummary | undefined,
      loadSeq: number
    ) => Promise<void>
  >(async () => undefined);
  const resumeHandlerRef = useRef<(fromFocus?: boolean) => Promise<void>>(
    async () => undefined
  );
  const flushActiveSessionRef = useRef<() => void>(() => undefined);

  function updateLoadingSession(next: boolean) {
    loadingSessionRef.current = next;
    setLoadingSession(next);
  }

  function updateInitialDeviceSynced(next: boolean) {
    initialDeviceSyncedRef.current = next;
    setInitialDeviceSynced(next);
  }

  const hasUnparsedImagePath = (msgs: TranscriptItem[] | null | undefined) =>
    Boolean(
      msgs?.some(
        (m) => m.role === "user" && /\[(?:Attached image|Attachment):/i.test(m.content)
      )
    );

  // Theme application (dark class); dynamic status-bar/theme-color sync lives below once view state is declared
  useEffect(() => {
    saveThemeMode(theme);
  }, [theme]);

  // Detect mobile soft keyboard via visualViewport and clamp container while keyboard is open
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    let lastUnscrolledLayoutHeight = Math.max(
      window.innerHeight,
      document.documentElement?.clientHeight || 0
    );
    const onResize = () => {
      const res = detectKeyboardViewport({
        vvHeight: vv.height,
        vvOffsetTop: vv.offsetTop,
        innerHeight: window.innerHeight,
        clientHeight: document.documentElement?.clientHeight || 0,
        lastUnscrolledLayoutHeight
      });
      lastUnscrolledLayoutHeight = res.nextUnscrolledLayoutHeight;
      setKeyboardOpen(res.isKeyboardOpen);
      setViewportBox(res.isKeyboardOpen ? { top: vv.offsetTop, height: vv.height } : null);
    };
    onResize();
    window.addEventListener("resize", onResize);
    vv.addEventListener("resize", onResize);
    vv.addEventListener("scroll", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      vv.removeEventListener("resize", onResize);
      vv.removeEventListener("scroll", onResize);
    };
  }, []);

  // Check ?pair=CODE and ?session=...&device=... deep-link query params on boot & SW push clicks
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("pair");
    // A scanned pairing link also carries a one-time secret in the fragment; keep it for the
    // claim and remove it from the address bar and history.
    const hadPairFragment = Boolean(code) && /(^|[#&])ps=/.test(window.location.hash);
    if (code) rememberPairLink(window.location.href);
    const targetSession = params.get("session")?.trim() || "";
    const targetDevice = params.get("device")?.trim() || "";
    let changed = false;

    if (code) {
      setInitialPairCode(code.trim().toUpperCase());
      setPairOpen(true);
      params.delete("pair");
      changed = true;
    }
    if (targetSession || targetDevice) {
      pendingDeepLinkRef.current = {
        ...(targetDevice ? { deviceId: targetDevice } : {}),
        ...(targetSession ? { sessionId: targetSession } : {})
      };
      params.delete("session");
      params.delete("device");
      changed = true;
    }
    if (changed) {
      const nextUrl =
        window.location.pathname +
        (params.toString() ? `?${params.toString()}` : "") +
        (hadPairFragment ? "" : window.location.hash);
      window.history.replaceState({}, "", nextUrl);
    }

    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      const onSwMessage = (ev: MessageEvent) => {
        const data = ev.data as { type?: string; sessionId?: string; deviceId?: string } | null;
        if (data?.type === "OPEN_SESSION" && (data.sessionId || data.deviceId)) {
          pendingDeepLinkRef.current = {
            ...(data.deviceId ? { deviceId: data.deviceId } : {}),
            ...(data.sessionId ? { sessionId: data.sessionId } : {})
          };
          setDeepLinkNonce((n) => n + 1);
        }
      };
      navigator.serviceWorker.addEventListener("message", onSwMessage);
      return () => {
        navigator.serviceWorker.removeEventListener("message", onSwMessage);
      };
    }
    return undefined;
  }, []);

  // Init client profile & WebSocket (uses eventHandlerRef to avoid stale closures)
  useEffect(() => {
    let mounted = true;
    let instance: AgyLinkClient | null = null;

    void loadOrCreateClientProfile()
      .then((prof) => {
        if (!mounted) return;
        setIdentityStorageError(false);
        setProfile(prof);
        const cli = new AgyLinkClient(prof);
        instance = cli;
        const currentDevices = loadPairedDevices();
        setDevices(currentDevices);
        setActiveDevId(getActiveDeviceId());
        cli.setDevices(currentDevices);
        cli.setRevokedDevices(uiStore.get().revokedDeviceIds);
        cli.onRevoked((deviceId) => {
          markDeviceRevoked(deviceId);
          setActivityIndex(prev => reconcileActivity(prev, deviceId, []));
          clearApprovals(deviceId);
        });

        cli.onStatus((c) => {
          setRelayConnected(c);
          if (!c) {
            needsActiveSessionResyncRef.current = true;
          }
        });
        cli.onPresence((p) => setPresence(p));
        cli.onEvent((devId, event, data) => {
          eventHandlerRef.current(devId, event, data);
        });
        cli.onReconnect(() => {
          reconnectHandlerRef.current();
        });

        cli.connect();
        clientCreatedAtRef.current = Date.now();
        setClient(cli);
      })
      .catch((err) => {
        if (!mounted) return;
        if (err instanceof IdentityStorageUnavailableError) {
          console.warn("[agy-link] identity storage temporarily unavailable:", err.message);
        } else {
          console.warn("[agy-link] failed to load client profile:", err);
        }
        setIdentityStorageError(true);
      });

    return () => {
      mounted = false;
      instance?.destroy();
    };
  }, [profileInitRetryKey]);

  useEffect(() => {
    if (!identityStorageError || typeof window === "undefined") return;
    let triggered = false;
    const retryOnce = () => {
      if (triggered) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      triggered = true;
      setProfileInitRetryKey((k) => k + 1);
    };
    const autoTimer =
      profileInitRetryKey < 4
        ? window.setTimeout(() => {
            retryOnce();
          }, 1100)
        : null;
    document.addEventListener("visibilitychange", retryOnce);
    window.addEventListener("focus", retryOnce);
    return () => {
      if (autoTimer !== null) window.clearTimeout(autoTimer);
      document.removeEventListener("visibilitychange", retryOnce);
      window.removeEventListener("focus", retryOnce);
    };
  }, [identityStorageError, profileInitRetryKey]);

  const activeDevice = useMemo(() => {
    if (devices.length === 0) return null;
    return devices.find((d) => d.deviceId === activeDeviceId) ?? devices[0];
  }, [devices, activeDeviceId]);
  activeDeviceIdRef.current = activeDevice?.deviceId ?? null;

  // Keep html/body background & <meta name="theme-color"> aligned with the top surface
  // behind iOS Dynamic Island / status bar across every view, modal backdrop, and theme
  const hasActiveDevice = Boolean(activeDevice);
  const clientReady = Boolean(profile && client);
  useEffect(() => {
    if (!devicesOpen) return;
    let release: (() => void) | null = null;
    const sync = () => {
      const wide = typeof window !== "undefined" && window.innerWidth >= 640;
      if (wide && !release) {
        release = acquireTopOverlay("slideover-dim");
      } else if (!wide && release) {
        release();
        release = null;
      }
    };
    sync();
    window.addEventListener("resize", sync);
    return () => {
      window.removeEventListener("resize", sync);
      release?.();
    };
  }, [devicesOpen]);

  useLayoutEffect(() => {
    const computeBaseHex = (): BaseTopColor => {
      const dark =
        theme === "dark" ||
        (theme === "system" &&
          window.matchMedia("(prefers-color-scheme: dark)").matches);
      document.documentElement.classList.toggle("dark", dark);
      const w = typeof window !== "undefined" ? window.innerWidth : 0;
      const isNarrow = w < 1024;
      return dark
        ? "#0b0e14"
        : locked
          ? "#ffffff"
          : !clientReady
            ? isNarrow && devices.length > 0 && mobileView !== "chat"
              ? "#f4f6fa"
              : "#ffffff"
            : devicesOpen && w < 640
              ? "#f4f6fa"
              : isNarrow && hasActiveDevice && mobileView === "list"
                ? "#f4f6fa"
                : "#ffffff";
    };
    const applyTopColor = (forceReplace = false) => {
      applyTopSurfaceColors(computeBaseHex(), forceReplace);
    };
    applyTopColor(true);
    // Re-trigger meta theme-color replacement after the 380ms iOS slide transition settles
    const settleTimer = window.setTimeout(() => applyTopColor(true), 420);
    const unsubOverlays = subscribeTopOverlays(() => applyTopColor(false));
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onMq = () => applyTopColor(true);
    const onResize = () => applyTopColor(false);
    mq.addEventListener("change", onMq);
    window.addEventListener("resize", onResize);
    return () => {
      window.clearTimeout(settleTimer);
      unsubOverlays();
      mq.removeEventListener("change", onMq);
      window.removeEventListener("resize", onResize);
    };
  }, [theme, locked, clientReady, devices.length, devicesOpen, hasActiveDevice, mobileView]);

  useEffect(() => {
    persistLastMobileView(hasActiveDevice ? mobileView : "chat");
  }, [hasActiveDevice, mobileView]);

  useEffect(() => {
    if (activeDevice && activeDevice.deviceId !== activeDeviceId) {
      setActiveDevId(activeDevice.deviceId);
      setActiveDeviceId(activeDevice.deviceId);
    }
  }, [activeDevice, activeDeviceId]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.sessionId === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );

  const activeProjectDir = useMemo(
    () =>
      activeSession?.projectPath ||
      activeSession?.cwd ||
      draftTarget?.cwd ||
      deviceInfo?.defaultCwd ||
      "",
    [
      activeSession?.projectPath,
      activeSession?.cwd,
      draftTarget?.cwd,
      deviceInfo?.defaultCwd
    ]
  );
  const activeProjectDirRef = useRef(activeProjectDir);
  activeProjectDirRef.current = activeProjectDir;

  const latestArtifactStates = useMemo(
    () => computeLatestArtifactResolutionMap(messages, activeProjectDir),
    [messages, activeProjectDir]
  );

  // Keep phone screen awake while a live turn is actively running in the foreground
  useScreenWakeLock(Boolean(running || activeSession?.running));

  // Sync device list into WS client
  useEffect(() => {
    client?.setDevices(devices);
  }, [client, devices]);

  // Fetch device info, skills, and sessions when active device comes online
  // A computer that removed this phone's pairing is treated as unreachable: nothing is asked
  // of it until the user pairs again.
  const activeRevoked = Boolean(
    activeDevice && revokedDeviceIds.includes(activeDevice.deviceId)
  );
  const activeOnline = activeDevice
    ? Boolean(presence[activeDevice.deviceId]?.online) && !activeRevoked
    : false;

  const pausedSessionIds = useMemo(() => {
    const ids = new Set<string>();
    if (!activeDevice) return ids;
    const prefix = `${activeDevice.deviceId}::`;
    for (const [key, paused] of Object.entries(queuePausedByKey)) {
      if (paused && key.startsWith(prefix) && queuedPromptsByKey[key]?.length) {
        ids.add(key.slice(prefix.length));
      }
    }
    return ids;
  }, [activeDevice, queuePausedByKey, queuedPromptsByKey]);

  const deviceApprovals = activeDevice ? approvalsByDevice[activeDevice.deviceId] : undefined;
  const approvalPick = useMemo(
    () => pickApproval(deviceApprovals ?? [], activeSessionId),
    [deviceApprovals, activeSessionId]
  );
  const pendingApprovalSessionIds = useMemo(
    () => new Set((deviceApprovals ?? []).map((a) => a.sessionId).filter(Boolean)),
    [deviceApprovals]
  );

  // Tell the computers whether the app is on screen, so a phone that has system notifications
  // turned on is not also buzzed for something the user is already looking at. Only worth
  // sending when a notification could be shown at all.
  const presenceRef = useRef(presence);
  presenceRef.current = presence;
  const noPresenceCallRef = useRef(new Set<string>());
  const onlineDeviceKey = devices
    .filter((d) => presence[d.deviceId]?.online && !revokedDeviceIds.includes(d.deviceId))
    .map((d) => d.deviceId)
    .join(",");
  useEffect(() => {
    if (!client || !onlineDeviceKey) return;
    const report = () => {
      if (!pushMayBeActive()) return;
      const visible = document.visibilityState === "visible";
      for (const deviceId of onlineDeviceKey.split(",")) {
        if (noPresenceCallRef.current.has(deviceId)) continue;
        if (!presenceRef.current[deviceId]?.online) continue;
        void client.call(deviceId, "app.presence", { visible }, 8000).catch((err) => {
          // A computer that predates the call: stop asking it.
          if (err instanceof Error && /unknown rpc method/i.test(err.message)) {
            noPresenceCallRef.current.add(deviceId);
          }
        });
        if (visible) void syncPush(client, deviceId).catch(() => undefined);
      }
    };
    report();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") report();
    }, 25_000);
    document.addEventListener("visibilitychange", report);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", report);
    };
  }, [client, onlineDeviceKey]);

  // Older computers never say when a request timed out: forget it after the computer's limit.
  useEffect(() => {
    const t = window.setInterval(() => pruneExpiredApprovals(), 20_000);
    return () => window.clearInterval(t);
  }, []);

  // Older history pages are fetched on demand via "加载更早历史" (do not auto-prefetch on slow links).

  // Resolve push-notification / ?device=&session= deep links once device & sessions ready
  useEffect(() => {
    const link = pendingDeepLinkRef.current;
    if (!link || !client) return;
    if (link.deviceId && activeDevice?.deviceId !== link.deviceId) {
      const matchDev = devices.find((d) => d.deviceId === link.deviceId);
      if (matchDev) {
        handleSwitchDevice(matchDev.deviceId);
      }
      return;
    }
    if (!link.sessionId || !activeDevice) {
      if (!link.sessionId) pendingDeepLinkRef.current = null;
      return;
    }
    const targetSummary = sessions.find((s) => s.sessionId === link.sessionId);
    if (targetSummary) {
      pendingDeepLinkRef.current = null;
      void handleSelectSession(targetSummary);
      return;
    }
    if (activeOnline && !loadingSessions) {
      const sid = link.sessionId;
      pendingDeepLinkRef.current = null;
      void handleOpenSideQuestionInMain(sid, sid.slice(0, 8));
    }
  }, [client, devices, activeDevice?.deviceId, sessions, activeOnline, loadingSessions, deepLinkNonce]);
  activeOnlineRef.current = activeOnline;

  useEffect(() => {
    let cancelled = false;
    void loadFullPendingQueuesFromIdb().then(({ queues: idbQueues, paused: idbPaused }) => {
      if (cancelled) return;
      const reconciled = reconcileHydratedPendingQueues({
        localQueues: queuedPromptsRef.current,
        localPaused: queuePausedRef.current,
        idbQueues,
        idbPaused,
        mutatedKeys: mutatedQueueKeysRef.current
      });
      if (reconciled.changed) {
        queuedPromptsRef.current = reconciled.queues;
        queuePausedRef.current = reconciled.paused;
        setQueuedPromptsByKey(reconciled.queues);
        setQueuePausedByKey(reconciled.paused);
        for (const k of reconciled.reconciledMutatedKeys) {
          persistSessionQueue(k, reconciled.queues[k] ?? [], Boolean(reconciled.paused[k]));
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Hydrate cached device snapshot & last viewed session immediately on mount or device switch (0ms cold resume)
  useEffect(() => {
    const devId = activeDevice?.deviceId;
    if (!devId) {
      setHydratingCache(false);
      return;
    }
    setHydratingCache(true);
    const startRefreshSeq = deviceRefreshSeqRef.current;
    let cancelled = false;

    const syncLastSid = loadLastSessionIdSync(devId);
    if (
      syncLastSid &&
      !pendingDeepLinkRef.current &&
      activeSessionRef.current === null &&
      !draftTargetRef.current &&
      readLastMobileView() === "chat"
    ) {
      const m = startLoadMetric("cold-boot");
      activeLoadMetricIdRef.current = m.loadId;
      markLoadStage("cache-read-start", undefined, m.loadId);
      const syncCached = getCachedSessionSync(devId, syncLastSid);
      if (syncCached && syncCached.messages.length > 0) {
        markLoadStage("cache-read-end", { cacheHit: true }, m.loadId);
        const bootLoadSeq = activateSessionContext({
          deviceId: devId,
          sessionId: syncLastSid,
          messages: syncCached.messages,
          config: syncCached.config,
          running: false,
          hasMoreHistory: syncCached.hasMoreHistory,
          oldestLineIdx: syncCached.oldestLineIdx
        });
        dispatchSessionLoad({
          type: "begin",
          deviceId: devId,
          sessionId: syncLastSid,
          generation: bootLoadSeq,
          hasReadableMessages: true,
          online: activeOnlineRef.current
        });
        markLoadStage("cache-rendered", { cacheHit: true }, m.loadId);
        updateLoadingSession(false);
        pendingOnlineSyncRef.current = {
          deviceId: devId,
          sessionId: syncLastSid,
          cachedUpdatedAt: syncCached.updatedAt
        };
      } else {
        const bootLoadSeq = activateSessionContext({
          deviceId: devId,
          sessionId: syncLastSid,
          messages: [],
          config: null,
          running: false
        });
        dispatchSessionLoad({
          type: "begin",
          deviceId: devId,
          sessionId: syncLastSid,
          generation: bootLoadSeq,
          hasReadableMessages: false,
          online: activeOnlineRef.current
        });
        updateLoadingSession(true);
        pendingOnlineSyncRef.current = {
          deviceId: devId,
          sessionId: syncLastSid,
          cachedUpdatedAt: ""
        };
      }
    }
    const startLoadSeq = sessionLoadSeqRef.current;

    const applyDeviceSnapshot = async (
      snap: Awaited<ReturnType<typeof getCachedDevice>>
    ) => {
      if (cancelled || activeDeviceIdRef.current !== devId) {
        return;
      }
      const noNewerNetworkRefresh = deviceRefreshSeqRef.current === startRefreshSeq;
      if (snap && noNewerNetworkRefresh) {
        if (snap.deviceInfo) {
          setDeviceInfo(snap.deviceInfo);
          if (
            !activeSessionRef.current &&
            !sessionConfigRef.current &&
            !draftConfigDirtyRef.current
          ) {
            setSessionConfig(
              buildDraftSessionConfig(
                devId,
                null,
                snap.deviceInfo.availableModels ?? [],
                snap.skills ?? []
              )
            );
          }
        }
        if (snap.modelUsage) setModelUsage(snap.modelUsage);
        if (snap.skills.length > 0) setSkills(snap.skills);
        if (snap.sessions.length > 0) setSessions(snap.sessions);
      }

      const targetSid = snap?.lastSessionId || syncLastSid;
      if (
        targetSid &&
        !pendingDeepLinkRef.current &&
        (activeSessionRef.current === null ||
          (activeSessionRef.current === targetSid && messagesRef.current.length === 0)) &&
        !draftTargetRef.current &&
        sessionLoadSeqRef.current === startLoadSeq
      ) {
        const cached = await getCachedSession(devId, targetSid);
        if (
          cancelled ||
          activeDeviceIdRef.current !== devId ||
          draftTargetRef.current ||
          messagesRef.current.length > 0 ||
          (activeSessionRef.current !== null && activeSessionRef.current !== targetSid)
        ) {
          return;
        }
        if (cached && cached.messages.length > 0) {
          // Hydrate cached messages in place if this session is already active on screen,
          // avoiding bumping sessionLoadSeqRef and aborting an already-in-flight brain.watch.
          const loadSeq =
            activeSessionRef.current === targetSid
              ? (() => {
                  commitActiveMessages(devId, targetSid, () => cached.messages);
                  sessionConfigRef.current = cached.config;
                  setSessionConfig(cached.config);
                  updateSessionHistoryState(targetSid, {
                    hasMore: Boolean(cached.hasMoreHistory),
                    oldestLineIdx: cached.oldestLineIdx ?? 0,
                    loading: false
                  });
                  return sessionLoadSeqRef.current;
                })()
              : activateSessionContext({
                  deviceId: devId,
                  sessionId: targetSid,
                  messages: cached.messages,
                  config: cached.config,
                  running: false,
                  hasMoreHistory: cached.hasMoreHistory,
                  oldestLineIdx: cached.oldestLineIdx
                });
          dispatchSessionLoad({
            type: "cache-hit",
            deviceId: devId,
            sessionId: targetSid,
            generation: loadSeq,
            online: activeOnlineRef.current
          });
          if (readLastMobileView() === "chat") {
            mobileViewRef.current = "chat";
            setMobileView("chat");
          }
          updateLoadingSession(false);
          setSyncingSession(false);
          if (clientRef.current && activeOnlineRef.current) {
            if (!resyncInFlightByKeyRef.current.has(`${devId}::${targetSid}`)) {
              const sum = sessionsRef.current.find((s) => s.sessionId === targetSid);
              void revalidateSessionRef.current(devId, targetSid, sum, loadSeq);
            }
          } else {
            pendingOnlineSyncRef.current = {
              deviceId: devId,
              sessionId: targetSid,
              cachedUpdatedAt: cached.updatedAt
            };
          }
        } else if (readLastMobileView() === "chat") {
          const loadSeq =
            activeSessionRef.current === targetSid
              ? sessionLoadSeqRef.current
              : activateSessionContext({
                  deviceId: devId,
                  sessionId: targetSid,
                  messages: [],
                  config: null,
                  running: false
                });
          mobileViewRef.current = "chat";
          setMobileView("chat");
          updateLoadingSession(true);
          if (clientRef.current && activeOnlineRef.current) {
            if (!resyncInFlightByKeyRef.current.has(`${devId}::${targetSid}`)) {
              const sum = sessionsRef.current.find((s) => s.sessionId === targetSid);
              void revalidateSessionRef.current(devId, targetSid, sum, loadSeq);
            }
          } else {
            pendingOnlineSyncRef.current = {
              deviceId: devId,
              sessionId: targetSid,
              cachedUpdatedAt: ""
            };
          }
        }
      }
    };

    const syncSnap = getCachedDeviceSync(devId);
    const hydrationPromise = syncSnap
      ? applyDeviceSnapshot(syncSnap)
      : getCachedDevice(devId).then((snap) => applyDeviceSnapshot(snap));

    void hydrationPromise.finally(() => {
      if (!cancelled && activeDeviceIdRef.current === devId) {
        setHydratingCache(false);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [activeDevice?.deviceId]);

  function getSafeSyncedUpdatedAt(devId: string, sid: string): string | undefined {
    if (
      lastSyncedSessionRef.current?.sessionId === sid &&
      lastSyncedSessionRef.current.updatedAt
    ) {
      return lastSyncedSessionRef.current.updatedAt;
    }
    return getCachedSessionSync(devId, sid)?.updatedAt;
  }

  // Persist active session messages & config to L1/L2 cache cleanly (debounced)
  useEffect(() => {
    const devId = activeDevice?.deviceId;
    const sid = activeSessionId;
    if (!devId || !sid || loadingSession || messages.length === 0) return;
    const timer = window.setTimeout(() => {
      if (activeDeviceIdRef.current !== devId || activeSessionRef.current !== sid) return;
      saveCachedSession({
        deviceId: devId,
        sessionId: sid,
        messages,
        config: sessionConfig,
        updatedAt: getSafeSyncedUpdatedAt(devId, sid),
        hasMoreHistory:
          historyStateRef.current.sessionId === sid
            ? historyStateRef.current.hasMore
            : undefined,
        oldestLineIdx:
          historyStateRef.current.sessionId === sid
            ? historyStateRef.current.oldestLineIdx
            : undefined
      });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [activeDevice?.deviceId, activeSessionId, messages, sessionConfig, loadingSession, historyState.hasMore, historyState.oldestLineIdx]);

  function updateSessionHistoryState(
    sid: string,
    patch: { hasMore?: boolean; oldestLineIdx?: number; loading?: boolean }
  ) {
    setHistoryState((prev) => {
      const base =
        prev.sessionId === sid
          ? prev
          : { sessionId: sid, hasMore: false, oldestLineIdx: 0, loading: false };
      const next = {
        sessionId: sid,
        hasMore: patch.hasMore !== undefined ? patch.hasMore : base.hasMore,
        oldestLineIdx:
          patch.oldestLineIdx !== undefined ? patch.oldestLineIdx : base.oldestLineIdx,
        loading: patch.loading !== undefined ? patch.loading : base.loading
      };
      historyStateRef.current = next;
      return next;
    });
  }

  function activateSessionContext(params: {
    deviceId: string | null;
    sessionId: string | null;
    messages: TranscriptItem[];
    config: SessionConfigState | null;
    running: boolean;
    resetInspector?: boolean;
    hasMoreHistory?: boolean;
    oldestLineIdx?: number;
  }): number {
    const nextSeq = ++sessionLoadSeqRef.current;
    const sessionChanged = activeSessionRef.current !== params.sessionId;
    contextEpochRef.current++;
    dispatchReceipt({ type: "clear" });
    activeDeviceIdRef.current = params.deviceId;
    activeSessionRef.current = params.sessionId;
    setActiveCachedSessionKey(params.deviceId, params.sessionId);
    messagesRef.current = params.messages;
    sessionConfigRef.current = params.config;
    runningRef.current = params.running;
    seenBrainIdsRef.current = new Set(params.messages.map((m) => m.id));
    setActiveSessionId(params.sessionId);
    setSessionLoadError(null);
    if (!params.sessionId) {
      const cleared = { sessionId: null, hasMore: false, oldestLineIdx: 0, loading: false };
      historyStateRef.current = cleared;
      setHistoryState(cleared);
    } else if (
      sessionChanged ||
      params.hasMoreHistory !== undefined ||
      params.oldestLineIdx !== undefined
    ) {
      const nextHist = {
        sessionId: params.sessionId,
        hasMore: Boolean(params.hasMoreHistory),
        oldestLineIdx: params.oldestLineIdx ?? 0,
        loading: false
      };
      historyStateRef.current = nextHist;
      setHistoryState(nextHist);
    }
    if (sessionChanged) {
      setActiveOverview(null);
    }
    setMessages(params.messages);
    setSessionConfig(params.config);
    setRunning(params.running);
    if (params.resetInspector) {
      resetWorkspaceAndInspector(true);
    }
    return nextSeq;
  }

  function clearEmptyOptimisticPlaceholder(expectedDevId: string, expectedSid: string) {
    commitActiveMessages(expectedDevId, expectedSid, (prev) =>
      prev.some(
        (m) =>
          m.id.startsWith("opt-turn-") &&
          !m.content &&
          !m.thinking &&
          (!m.toolCalls || m.toolCalls.length === 0)
      )
        ? prev.filter(
            (m) =>
              !(
                m.id.startsWith("opt-turn-") &&
                !m.content &&
                !m.thinking &&
                (!m.toolCalls || m.toolCalls.length === 0)
              )
          )
        : prev
    );
  }

  function commitActiveMessages(
    expectedDevId: string,
    expectedSid: string,
    updater: (prev: TranscriptItem[]) => TranscriptItem[]
  ): { prev: TranscriptItem[]; next: TranscriptItem[] } | null {
    if (
      activeDeviceIdRef.current !== expectedDevId ||
      activeSessionRef.current !== expectedSid
    ) {
      return null;
    }
    const prev = messagesRef.current;
    const next = updater(prev);
    if (next === prev) return { prev, next };
    messagesRef.current = next;
    seenBrainIdsRef.current = new Set(next.map((m) => m.id));
    setMessages(next);
    return { prev, next };
  }

  function flushActiveSessionToCache() {
    const devId = activeDeviceIdRef.current;
    const sid = activeSessionRef.current;
    if (!devId || !sid || loadingSessionRef.current || messagesRef.current.length === 0) {
      void flushCachedSessions();
      return;
    }
    saveCachedSession({
      deviceId: devId,
      sessionId: sid,
      messages: messagesRef.current,
      config: sessionConfigRef.current,
      updatedAt: getSafeSyncedUpdatedAt(devId, sid),
      hasMoreHistory:
        historyStateRef.current.sessionId === sid
          ? historyStateRef.current.hasMore
          : undefined,
      oldestLineIdx:
        historyStateRef.current.sessionId === sid
          ? historyStateRef.current.oldestLineIdx
          : undefined,
      immediate: true
    });
  }
  flushActiveSessionRef.current = flushActiveSessionToCache;

  function recordIdleSnapshot(
    deviceId: string, sessionId: string, items: TranscriptItem[], startedAt: number, isRunning: boolean
  ) {
    if (isRunning || (lastPromptSentRef.current?.sessionId === sessionId &&
      lastPromptSentRef.current.at >= startedAt)) return;
    setActivityIndex(prev => observeSnapshot(prev, deviceId, sessionId, items, startedAt));
  }

  async function revalidateSessionInBackground(
    devId: string,
    sessionId: string,
    summary: SessionSummary | undefined,
    loadSeq: number
  ) {
    const cli = clientRef.current;
    if (!cli) return;
    const snapshotStartedAt = Date.now();
    const resyncKey = `${devId}::${sessionId}`;
    if (resyncInFlightByKeyRef.current.has(resyncKey)) {
      pendingResyncByKeyRef.current.add(resyncKey);
      return;
    }
    resyncInFlightByKeyRef.current.add(resyncKey);
    setSyncingSession(true);
    dispatchSessionLoad({
      type: "sync-started",
      deviceId: devId,
      sessionId,
      generation: loadSeq
    });
    const metricId = activeLoadMetricIdRef.current ?? undefined;
    markLoadStage("sync-sent", { isSnapshot: true }, metricId);
    const isStillTarget = () =>
      sessionLoadSeqRef.current === loadSeq &&
      activeDeviceIdRef.current === devId &&
      activeSessionRef.current === sessionId;

    try {
      let nextItems: TranscriptItem[] | null = null;
      let nextConfig: SessionConfigState | null = sessionConfigRef.current;
      let resolvedRunning: boolean | undefined = summary?.running;
      let snapshotRev: number | undefined;
      let nextHasMore: boolean | undefined;
      let nextOldestLineIdx: number | undefined;
      const revBefore = latestChunkRevByKeyRef.current.get(resyncKey) ?? 0;

      if (!summary || summary.source === "brain") {
        watchedSessionRef.current = sessionId;
        const res = await cli.call<{
          items: TranscriptItem[];
          config?: SessionConfigState;
          running?: boolean;
          watchToken?: string;
          snapshotRev?: number;
          hasMoreHistory?: boolean;
          oldestLineIdx?: number;
        }>(devId, "brain.watch", fastWatchParams(sessionId));
        if (!isStillTarget()) {
          if (res.watchToken) {
            void cli
              .call(devId, "brain.unwatch", { sessionId, watchToken: res.watchToken })
              .catch(() => undefined);
          }
          return;
        }
        snapshotRev = res.snapshotRev;
        nextHasMore = res.hasMoreHistory;
        nextOldestLineIdx = res.oldestLineIdx;
        if (res.config) {
          nextConfig = res.config;
          sessionConfigRef.current = res.config;
          setSessionConfig(res.config);
        }
        if (typeof res.running === "boolean") {
          resolvedRunning = res.running;
        }
        nextItems = res.items;
        markLoadStage(
          "sync-result",
          { payloadBytes: estimateJsonUtf8Bytes(res), pageCount: 1 },
          metricId
        );
      } else {
        const res = await cli.call<{
          config: SessionConfigState;
          transcript: TranscriptItem[];
          running?: boolean;
          watching?: boolean;
          watchToken?: string;
          snapshotRev?: number;
          hasMoreHistory?: boolean;
          oldestLineIdx?: number;
        }>(devId, "session.load", fastSessionLoadParams(sessionId, summary.cwd));
        if (!isStillTarget()) {
          if (res.watching && res.watchToken) {
            void cli
              .call(devId, "brain.unwatch", { sessionId, watchToken: res.watchToken })
              .catch(() => undefined);
          }
          return;
        }
        snapshotRev = res.snapshotRev;
        nextHasMore = res.hasMoreHistory;
        nextOldestLineIdx = res.oldestLineIdx;
        nextConfig = res.config;
        sessionConfigRef.current = res.config;
        setSessionConfig(res.config);
        if (typeof res.running === "boolean") {
          resolvedRunning = res.running;
        }
        nextItems = res.transcript;
        if (res.watching) {
          watchedSessionRef.current = sessionId;
        } else {
          void startBackgroundWatch(devId, sessionId, loadSeq);
        }
      }

      if (!isStillTarget()) return;
      if (typeof resolvedRunning === "boolean") {
        runningRef.current = resolvedRunning;
        setRunning(resolvedRunning);
      }

      const curHist = historyStateRef.current;
      const preservedOlderLoaded =
        curHist.sessionId === sessionId &&
        typeof nextOldestLineIdx === "number" &&
        curHist.oldestLineIdx > 0 &&
        curHist.oldestLineIdx < nextOldestLineIdx;
      if (!preservedOlderLoaded && typeof nextHasMore === "boolean") {
        updateSessionHistoryState(sessionId, {
          hasMore: nextHasMore,
          oldestLineIdx: nextOldestLineIdx ?? 0
        });
      }

      const promptAt =
        lastPromptSentRef.current?.sessionId === sessionId
          ? lastPromptSentRef.current.at
          : undefined;
      const latestRevNow = latestChunkRevByKeyRef.current.get(resyncKey) ?? 0;
      const hasNewerChunkThanSnapshot =
        latestRevNow > revBefore &&
        typeof snapshotRev === "number" &&
        snapshotRev < latestRevNow;
      if (nextItems) {
        const committed = commitActiveMessages(devId, sessionId, (prevMsgs) => {
          if (hasNewerChunkThanSnapshot) {
            return upsertBrainTranscriptItems(prevMsgs, nextItems!);
          }
          const merged = mergeResyncedMessages(
            prevMsgs,
            nextItems!,
            Boolean(resolvedRunning),
            promptAt
          );
          if (merged.messages.length === 0 && resolvedRunning) {
            return prevMsgs;
          }
          const diff = detectNewAssistantContent(prevMsgs, merged.messages);
          if (diff) {
            setLiveReveal((cur) =>
              cur && cur.messageId === diff.messageId ? cur : diff
            );
          }
          return merged.messages;
        });
        if (committed) {
          if (!hasNewerChunkThanSnapshot) {
            recordIdleSnapshot(devId, sessionId, nextItems, snapshotStartedAt, Boolean(resolvedRunning));
          }
          dispatchSessionLoad({
            type: "sync-succeeded",
            deviceId: devId,
            sessionId,
            generation: loadSeq,
            hasReadableMessages: committed.next.length > 0
          });
          setSessionLoadError(null);
          markLoadStage("messages-committed", undefined, metricId);
          if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(() => {
              markLoadStage("messages-painted", undefined, metricId);
              commitLoadMetric(metricId);
            });
          } else {
            commitLoadMetric(metricId);
          }
          const mergedMeta = mergeResyncedMessages(
            committed.prev,
            nextItems,
            Boolean(resolvedRunning),
            promptAt
          );
          const effectiveHist = historyStateRef.current;
          const syncedUpdatedAt =
            !resolvedRunning && !mergedMeta.needsFollowUp
              ? (summary?.updatedAt ?? getSafeSyncedUpdatedAt(devId, sessionId))
              : getSafeSyncedUpdatedAt(devId, sessionId);
          saveCachedSession({
            deviceId: devId,
            sessionId,
            messages: committed.next,
            config: nextConfig,
            updatedAt: syncedUpdatedAt,
            hasMoreHistory:
              effectiveHist.sessionId === sessionId ? effectiveHist.hasMore : nextHasMore,
            oldestLineIdx:
              effectiveHist.sessionId === sessionId
                ? effectiveHist.oldestLineIdx
                : nextOldestLineIdx
          });
          lastSyncedSessionRef.current = {
            sessionId,
            updatedAt: syncedUpdatedAt,
            running: Boolean(resolvedRunning),
            at: Date.now()
          };
          const chatVisible =
            (typeof window !== "undefined" && window.innerWidth >= 1024) ||
            mobileViewRef.current === "chat";
          if (document.visibilityState === "visible" && chatVisible && !resolvedRunning) {
            setSessions((prev) =>
              prev.map((item) =>
                item.sessionId === sessionId && (item.unread || item.meta.markedAsUnread)
                  ? {
                      ...item,
                      unread: false,
                      meta: { ...item.meta, markedAsUnread: false }
                    }
                  : item
              )
            );
          }
          if (mergedMeta.needsFollowUp) {
            if (followUpSyncTimerRef.current) {
              window.clearTimeout(followUpSyncTimerRef.current);
            }
            followUpSyncTimerRef.current = window.setTimeout(() => {
              followUpSyncTimerRef.current = null;
              if (isStillTarget()) {
                void revalidateSessionInBackground(devId, sessionId, summary, loadSeq);
              }
            }, 1500);
          }
        }
      }
    } catch (err) {
      // Keep cached transcript visible on transient background sync failure; surface retry if cold empty
      if (isStillTarget()) {
        const msg =
          err instanceof Error ? err.message : "网络较慢或连接波动，未能拉取该会话记录";
        dispatchSessionLoad({
          type: "sync-failed",
          deviceId: devId,
          sessionId,
          generation: loadSeq,
          online: activeOnlineRef.current,
          errorCode: "SYNC_FAILED"
        });
        markLoadStage("sync-complete", { failureKind: "sync-error" }, metricId);
        commitLoadMetric(metricId);
        if (messagesRef.current.length === 0) {
          setSessionLoadError(msg);
        }
      }
    } finally {
      resyncInFlightByKeyRef.current.delete(resyncKey);
      const shouldRetry = pendingResyncByKeyRef.current.delete(resyncKey);
      const stillSameSession =
        activeDeviceIdRef.current === devId && activeSessionRef.current === sessionId;
      if (stillSameSession) {
        if (shouldRetry) {
          const latestSummary = sessionsRef.current.find((s) => s.sessionId === sessionId);
          void revalidateSessionInBackground(
            devId,
            sessionId,
            latestSummary,
            sessionLoadSeqRef.current
          );
        } else if (isStillTarget()) {
          setSyncingSession(false);
          updateLoadingSession(false);
        } else {
          // Another call bumped loadSeq for the same session without starting its own flight
          // (or its flight already settled); never leave loading/syncing spinners wedged.
          setSyncingSession(false);
          if (messagesRef.current.length > 0 || !activeOnlineRef.current) {
            updateLoadingSession(false);
          }
        }
      }
    }
  }
  revalidateSessionRef.current = revalidateSessionInBackground;

  async function fetchModelUsage(
    devId: string,
    force = false,
    userTriggered = false
  ): Promise<void> {
    if (!client) return;
    const reqSeq = ++usageReqSeqRef.current;
    setLoadingUsage(true);
    if (userTriggered) {
      setUsageError(null);
    }
    try {
      const res = await client.call<ModelUsageReport>(
        devId,
        "usage.get",
        { force },
        35_000
      );
      if (usageReqSeqRef.current !== reqSeq || activeDeviceIdRef.current !== devId) {
        return;
      }
      setModelUsage(res);
      setUsageError(null);
      saveCachedDevice(devId, { modelUsage: res });
      // The computer was still reading its logs: ask again shortly for the complete figures.
      if (res.localScanPending && usagePendingRetriesRef.current < 6) {
        usagePendingRetriesRef.current += 1;
        window.setTimeout(() => {
          if (usageReqSeqRef.current === reqSeq && activeDeviceIdRef.current === devId) {
            void fetchModelUsage(devId, false, false);
          }
        }, 4000);
      } else if (!res.localScanPending) {
        usagePendingRetriesRef.current = 0;
      }
    } catch (err) {
      if (usageReqSeqRef.current !== reqSeq || activeDeviceIdRef.current !== devId) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const isOldDaemon = msg.includes("Unknown RPC method");
      if (userTriggered) {
        const friendly = isOldDaemon
          ? "该电脑端版本较旧，更新并重启本机服务后即可查看模型用量"
          : `获取模型用量失败：${msg}`;
        setUsageError(friendly);
        showToast(friendly);
      }
    } finally {
      if (usageReqSeqRef.current === reqSeq && activeDeviceIdRef.current === devId) {
        setLoadingUsage(false);
      }
    }
  }

  function handleOpenUsage() {
    setUsageEverOpened(true);
    setUsageOpen(true);
    if (!activeDevice || !activeOnline) return;
    const cur = modelUsageRef.current;
    const ageMs = cur?.fetchedAt ? Date.now() - Date.parse(cur.fetchedAt) : Number.POSITIVE_INFINITY;
    if (!cur || !Number.isFinite(ageMs) || ageMs > 30_000) {
      void fetchModelUsage(activeDevice.deviceId, false, true);
    }
  }

  function hotReloadActiveSession(
    overrideDevId?: string,
    opts: { force?: boolean; alsoRefreshList?: boolean } = {}
  ) {
    const cli = clientRef.current;
    if (!cli) return;
    const devId = overrideDevId ?? activeDeviceIdRef.current;
    const sid = activeSessionRef.current;
    if (!devId || !sid || draftTargetRef.current) return;
    if (!activeOnlineRef.current) return;

    const inFlightKey = `${devId}::${sid}`;
    const hasActiveFetch =
      coldLoadInFlightByKeyRef.current.has(inFlightKey) ||
      resyncInFlightByKeyRef.current.has(inFlightKey);
    if (hasActiveFetch || (!opts.force && loadingSessionRef.current)) return;

    const now = Date.now();
    if (!opts.force && now - lastHotReloadAtRef.current < 800) return;
    lastHotReloadAtRef.current = now;

    if (messagesRef.current.length === 0) {
      setSessionLoadError(null);
      updateLoadingSession(true);
    }
    const summary = sessionsRef.current.find((s) => s.sessionId === sid);
    void revalidateSessionInBackground(
      devId,
      sid,
      summary,
      sessionLoadSeqRef.current
    );
    if (opts.alsoRefreshList !== false) {
      refreshSessionsOnly(devId);
    }
  }

  useEffect(() => {
    dispatchSessionLoad({ type: "connection-changed", online: activeOnline });
  }, [activeOnline, dispatchSessionLoad]);

  useEffect(() => {
    if (!client || !activeDevice || !activeOnline) return;
    void refreshDeviceData(activeDevice.deviceId);
  }, [client, activeDevice?.deviceId, activeOnline]);

  // Running-turn safety watchdog: self-heals if a streaming event was lost while active
  useEffect(() => {
    if (
      !client ||
      !activeDevice ||
      !activeOnline ||
      !activeSessionId ||
      draftTarget ||
      !(running || Boolean(activeSession?.running))
    ) {
      return;
    }
    const devId = activeDevice.deviceId;
    const id = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastLiveChunkAtRef.current < 7500) return;
      hotReloadActiveSession(devId, { force: true, alsoRefreshList: false });
    }, 8000);
    return () => window.clearInterval(id);
  }, [
    client,
    activeDevice?.deviceId,
    activeOnline,
    activeSessionId,
    draftTarget,
    running,
    activeSession?.running
  ]);

  resumeHandlerRef.current = async (fromFocus = false) => {
    const cli = clientRef.current;
    if (!cli) return;
    const now = Date.now();
    // Skip redundant ping probes right after initial cold-boot socket creation so slow tunnels aren't torn down
    if (now - clientCreatedAtRef.current < 4000 && !needsActiveSessionResyncRef.current) {
      return;
    }
    if (now - lastResumeAtRef.current < (fromFocus ? 1500 : 600)) return;
    lastResumeAtRef.current = now;

    const alive = await cli.ensureAliveAndResume(4500);
    if (!alive) {
      needsActiveSessionResyncRef.current = true;
      return;
    }

    const devId = activeDeviceIdRef.current;
    if (alive && activeOnlineRef.current && devId) {
      needsActiveSessionResyncRef.current = false;
      hotReloadActiveSession(devId, { force: true, alsoRefreshList: false });
      void refreshDeviceData(devId, { resyncActiveSession: false });
      setOverviewDirtyPulse((v) => v + 1);
    }
    if (alive) {
      cli.notifyNetworkResume(1500);
    }
  };

  // Foreground resume & network recovery handler: verifies WebSocket liveness (killing zombie sockets)
  // and immediately hot-reloads the active conversation in parallel with device state refresh.
  useEffect(() => {
    if (!client) return;

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        needsActiveSessionResyncRef.current = true;
        flushActiveSessionRef.current();
      } else if (document.visibilityState === "visible") {
        void resumeHandlerRef.current(false);
      }
    };

    const onPageShow = () => {
      void resumeHandlerRef.current(false);
    };

    const onOnline = () => {
      needsActiveSessionResyncRef.current = true;
      client.notifyNetworkResume(1500);
      void resumeHandlerRef.current(false);
    };

    const onFocus = () => {
      void resumeHandlerRef.current(!needsActiveSessionResyncRef.current);
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("focus", onFocus);
    };
  }, [client]);

  useEffect(() => {
    const devId = activeDevice?.deviceId;
    const sid = activeSessionId;
    if (!client || !devId || !activeOnline || !sid || draftTarget || loadingSession) return;
    const delayMs = activeOverview?.sessionId === sid ? 180 : 350;
    const timer = window.setTimeout(() => {
      refreshActiveOverview(devId, sid);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [client, activeDevice?.deviceId, activeOnline, activeSessionId, Boolean(draftTarget), loadingSession, overviewDirtyPulse]);

  const hasActiveBackgroundItems = Boolean(
    activeSessionId &&
      (running ||
        activeSession?.running ||
        (activeSession?.activeSubagentCount ?? 0) > 0 ||
        (activeSession?.activeTaskCount ?? 0) > 0 ||
        (activeOverview?.sessionId === activeSessionId &&
          (activeOverview.subagents.some((sa) => sa.running) ||
            activeOverview.backgroundTasks.some((t) => t.running) ||
            activeOverview.sideQuestions.some((sq) => sq.running))))
  );

  useEffect(() => {
    const devId = activeDevice?.deviceId;
    const sid = activeSessionId;
    if (
      !client ||
      !devId ||
      !activeOnline ||
      !sid ||
      draftTarget ||
      loadingSession ||
      !hasActiveBackgroundItems
    ) {
      return;
    }
    const overviewDrawerVisible =
      inspectorSnap !== "closed" && activeInspectorTabId === "overview";
    if (overviewDrawerVisible) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      refreshActiveOverview(devId, sid);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [
    client,
    activeDevice?.deviceId,
    activeOnline,
    activeSessionId,
    Boolean(draftTarget),
    hasActiveBackgroundItems,
    inspectorSnap,
    activeInspectorTabId
  ]);

  async function refreshDeviceData(
    devId: string,
    opts: { forceUsage?: boolean; resyncActiveSession?: boolean } = {}
  ) {
    const cli = clientRef.current;
    if (!cli) return;
    const reqSeq = ++deviceRefreshSeqRef.current;
    const infoSeq = ++deviceInfoReqSeqRef.current;
    const skSeq = ++skillsReqSeqRef.current;
    const slSeq = ++sessionListReqSeqRef.current;
    const slFlight = { dirty: false };
    sessionListInFlightRef.current.set(devId, slFlight);
    setLoadingSessions(true);
    syncPendingApprovals(cli, devId);

    // 1. Fire active or restorable conversation sync immediately (never blocked by device.info/skills/session.list)
    const savedLastSid = loadLastSessionIdSync(devId);
    const earlySid =
      activeSessionRef.current ||
      (!pendingDeepLinkRef.current &&
      !draftTargetRef.current &&
      mobileViewRef.current === "chat"
        ? savedLastSid
        : null);
    const earlyPending = pendingOnlineSyncRef.current;
    const earlyNeedsResync =
      Boolean(earlySid) &&
      !draftTargetRef.current &&
      (needsActiveSessionResyncRef.current ||
        Boolean(opts.resyncActiveSession) ||
        messagesRef.current.length === 0);
    let triggeredEarlyResync = false;
    if (
      earlyNeedsResync &&
      earlySid &&
      activeSessionRef.current === earlySid &&
      (!earlyPending || earlyPending.deviceId !== devId || earlyPending.sessionId !== earlySid)
    ) {
      needsActiveSessionResyncRef.current = false;
      triggeredEarlyResync = true;
      const cachedSummary = sessionsRef.current.find((s) => s.sessionId === earlySid);
      void revalidateSessionInBackground(
        devId,
        earlySid,
        cachedSummary,
        sessionLoadSeqRef.current
      );
    } else if (
      earlySid &&
      earlyPending &&
      earlyPending.deviceId === devId &&
      earlyPending.sessionId === earlySid &&
      messagesRef.current.length === 0 &&
      activeSessionRef.current === earlySid
    ) {
      // Cold empty session whose ID is already known: start fast watch immediately in parallel with session.list
      pendingOnlineSyncRef.current = null;
      needsActiveSessionResyncRef.current = false;
      triggeredEarlyResync = true;
      const cachedSummary = sessionsRef.current.find((s) => s.sessionId === earlySid);
      updateLoadingSession(true);
      void revalidateSessionInBackground(
        devId,
        earlySid,
        cachedSummary,
        sessionLoadSeqRef.current
      );
    }

    // 2. Fire device.info independently with its own request sequence (never blocks chat or session.list)
    void cli
      .call<DeviceInfo>(devId, "device.info")
      .then((info) => {
        if (deviceInfoReqSeqRef.current !== infoSeq || activeDeviceIdRef.current !== devId) {
          return;
        }
        setDeviceInfo(info);
        saveCachedDevice(devId, { deviceInfo: info });
        if (
          !activeSessionRef.current &&
          (!sessionConfigRef.current ||
            (!sessionConfigRef.current.sessionId && !draftConfigDirtyRef.current))
        ) {
          setSessionConfig(
            buildDraftSessionConfig(
              devId,
              sessionConfigRef.current,
              info.availableModels ?? [],
              skillsRef.current
            )
          );
        }
      })
      .catch(() => undefined);

    // 3. Fire skills.list independently with its own request sequence (never blocks chat or session.list)
    const skillCwd = activeProjectDirRef.current;
    lastSkillsFetchRef.current = { key: `${devId}::${skillCwd ?? ""}`, at: Date.now() };
    void cli
      .call<{ skills: SlashCommandItem[] }>(
        devId,
        "skills.list",
        skillCwd ? { cwd: skillCwd } : {}
      )
      .then((res) => {
        if (skillsReqSeqRef.current !== skSeq || activeDeviceIdRef.current !== devId) {
          return;
        }
        setSkills(res.skills);
        saveCachedDevice(devId, { skills: res.skills });
      })
      .catch(() => undefined);

    // 4. Only await session.list to reconcile list & discover restorable session when none is active
    try {
      const listStartedAt = Date.now();
      const slValue = await cli.call<{ sessions: SessionSummary[] }>(devId, "session.list");
      if (
        deviceRefreshSeqRef.current !== reqSeq ||
        activeDeviceIdRef.current !== devId
      ) {
        return;
      }
      if (sessionListReqSeqRef.current === slSeq) {
        setActivityIndex(prev => reconcileActivity(prev, devId, slValue.sessions, listStartedAt));
        setSessions((prev) => {
          const curSid = activeSessionRef.current;
          if (!curSid || slValue.sessions.some((s) => s.sessionId === curSid)) {
            return slValue.sessions;
          }
          const preserved = prev.find((s) => s.sessionId === curSid);
          return preserved && !preserved.meta.deleted && !preserved.meta.isSideQuestion
            ? [...slValue.sessions, preserved]
            : slValue.sessions;
        });
        saveCachedDevice(devId, { sessions: slValue.sessions });
      }

      if (opts.forceUsage || usageOpenRef.current) {
        void fetchModelUsage(devId, Boolean(opts.forceUsage), false);
      } else {
        if (initialUsageTimerRef.current !== null) {
          window.clearTimeout(initialUsageTimerRef.current);
        }
        initialUsageTimerRef.current = window.setTimeout(() => {
          initialUsageTimerRef.current = null;
          if (activeDeviceIdRef.current === devId && activeOnlineRef.current) {
            void fetchModelUsage(devId, false, false);
          }
        }, 1600);
      }

      const fetchedList = slValue.sessions;

      // Reconcile any cached session hydrated offline / on cold boot OR auto-restore last/latest session in Chat view
      const pending = pendingOnlineSyncRef.current;
      const curSid = activeSessionRef.current;

      if (
        !curSid &&
        !pendingDeepLinkRef.current &&
        !draftTargetRef.current &&
        mobileViewRef.current === "chat" &&
        fetchedList.length > 0
      ) {
        const savedSid = loadLastSessionIdSync(devId);
        const autoTarget =
          (savedSid ? fetchedList.find((s) => s.sessionId === savedSid) : undefined) ??
          fetchedList.find((s) => !s.meta.archived && !s.meta.deleted && !s.isCliTemp) ??
          fetchedList[0];
        if (autoTarget) {
          pendingOnlineSyncRef.current = null;
          needsActiveSessionResyncRef.current = false;
          void handleSelectSession(autoTarget);
          return;
        }
      }

      const shouldForceResync =
        Boolean(curSid) &&
        !draftTargetRef.current &&
        (needsActiveSessionResyncRef.current ||
          Boolean(opts.resyncActiveSession) ||
          messagesRef.current.length === 0);

      if (pending && pending.deviceId === devId && pending.sessionId === curSid) {
        pendingOnlineSyncRef.current = null;
        needsActiveSessionResyncRef.current = false;
        const freshSummary = fetchedList.find((s) => s.sessionId === pending.sessionId);
        if (!freshSummary && messagesRef.current.length === 0 && fetchedList.length > 0) {
          const fallback =
            fetchedList.find((s) => !s.meta.archived && !s.meta.deleted && !s.isCliTemp) ??
            fetchedList[0];
          if (fallback) {
            void handleSelectSession(fallback);
            return;
          }
        }
        const isFresh =
          !shouldForceResync &&
          Boolean(freshSummary) &&
          isCachedSessionFresh({
            messages: messagesRef.current,
            running: Boolean(freshSummary!.running),
            unread: Boolean(freshSummary!.unread),
            markedAsUnread: Boolean(freshSummary!.meta.markedAsUnread),
            hasUnparsedImage: hasUnparsedImagePath(messagesRef.current),
            hasMoreHistoryKnown: true,
            cachedUpdatedAt: pending.cachedUpdatedAt,
            serverUpdatedAt: freshSummary!.updatedAt,
            hasConfig: sessionConfigRef.current !== null
          });
        if (isFresh) {
          updateLoadingSession(false);
          dispatchSessionLoad({
            type: "sync-succeeded",
            deviceId: devId,
            sessionId: pending.sessionId,
            generation: sessionLoadSeqRef.current,
            hasReadableMessages: messagesRef.current.length > 0
          });
          void startBackgroundWatch(devId, pending.sessionId, sessionLoadSeqRef.current);
        } else {
          if (messagesRef.current.length === 0) {
            updateLoadingSession(true);
          }
          void revalidateSessionInBackground(
            devId,
            pending.sessionId,
            freshSummary,
            sessionLoadSeqRef.current
          );
        }
      } else if (shouldForceResync && curSid && !triggeredEarlyResync) {
        needsActiveSessionResyncRef.current = false;
        const freshSummary = fetchedList.find((s) => s.sessionId === curSid);
        if (messagesRef.current.length === 0) {
          updateLoadingSession(true);
        }
        void revalidateSessionInBackground(
          devId,
          curSid,
          freshSummary,
          sessionLoadSeqRef.current
        );
      } else if (needsActiveSessionResyncRef.current) {
        needsActiveSessionResyncRef.current = false;
      }
    } catch (err) {
      if (
        deviceRefreshSeqRef.current !== reqSeq ||
        activeDeviceIdRef.current !== devId
      ) {
        return;
      }
      showToast(err instanceof Error ? err.message : "同步会话列表失败");
    } finally {
      if (sessionListInFlightRef.current.get(devId) === slFlight) {
        sessionListInFlightRef.current.delete(devId);
      }
      if (
        sessionListReqSeqRef.current === slSeq &&
        activeDeviceIdRef.current === devId
      ) {
        setLoadingSessions(false);
        updateInitialDeviceSynced(true);
      }
      if (slFlight.dirty && activeDeviceIdRef.current === devId && activeOnlineRef.current) {
        window.setTimeout(() => refreshSessionsOnly(devId), 0);
      }
    }
  }

  function refreshSessionsOnly(devId: string) {
    const cli = clientRef.current;
    if (!cli) return;
    // One list request per computer at a time. Change notifications that arrive while one is
    // in flight are folded into a single follow-up request instead of piling up.
    const inFlight = sessionListInFlightRef.current.get(devId);
    if (inFlight) {
      inFlight.dirty = true;
      return;
    }
    const flight = { dirty: false };
    sessionListInFlightRef.current.set(devId, flight);
    const slSeq = ++sessionListReqSeqRef.current;
    const listStartedAt = Date.now();
    void cli
      .call<{ sessions: SessionSummary[] }>(devId, "session.list")
      .finally(() => {
        if (sessionListInFlightRef.current.get(devId) === flight) {
          sessionListInFlightRef.current.delete(devId);
        }
        if (flight.dirty && activeDeviceIdRef.current === devId) {
          window.setTimeout(() => refreshSessionsOnly(devId), 0);
        }
      })
      .then((r) => {
        if (
          activeDeviceIdRef.current === devId &&
          sessionListReqSeqRef.current === slSeq
        ) {
          setActivityIndex(prev => reconcileActivity(prev, devId, r.sessions, listStartedAt));
          setSessions((prev) => {
            const curSid = activeSessionRef.current;
            if (!curSid || r.sessions.some((s) => s.sessionId === curSid)) {
              return r.sessions;
            }
            const preserved = prev.find((s) => s.sessionId === curSid);
            return preserved && !preserved.meta.deleted && !preserved.meta.isSideQuestion
              ? [...r.sessions, preserved]
              : r.sessions;
          });
          saveCachedDevice(devId, { sessions: r.sessions });

          const curSid = activeSessionRef.current;
          if (
            curSid &&
            !draftTargetRef.current &&
            !loadingSessionRef.current &&
            !resyncInFlightByKeyRef.current.has(`${devId}::${curSid}`) &&
            document.visibilityState === "visible"
          ) {
            const freshSummary = r.sessions.find((s) => s.sessionId === curSid);
            if (freshSummary) {
              const last = lastSyncedSessionRef.current;
              const promptAge =
                lastPromptSentRef.current?.sessionId === curSid
                  ? Date.now() - lastPromptSentRef.current.at
                  : Number.POSITIVE_INFINITY;
              if (freshSummary.running && !runningRef.current) {
                runningRef.current = true;
                setRunning(true);
              } else if (!freshSummary.running && runningRef.current && promptAge > 2500) {
                runningRef.current = false;
                setRunning(false);
                clearEmptyOptimisticPlaceholder(devId, curSid);
              }
              const missedTurnDone =
                runningRef.current && !freshSummary.running && promptAge > 2500;
              const desktopTurnFinished = Boolean(
                last &&
                  last.sessionId === curSid &&
                  last.running &&
                  !freshSummary.running
              );
              // The list can be older than the transcript we just loaded (it is often opened
              // from a cached list). If the computer took our snapshot after this entry's
              // `updatedAt`, the change is already on screen: remember the new stamp and do
              // not load the whole conversation a second time.
              const snapAt = cli.getSnapshotServerTime(devId, curSid);
              const freshMs = freshSummary.updatedAt ? Date.parse(freshSummary.updatedAt) : NaN;
              const coveredBySnapshot =
                snapAt !== undefined && Number.isFinite(freshMs) && freshMs <= snapAt - 1500;
              if (
                coveredBySnapshot &&
                last?.sessionId === curSid &&
                freshSummary.updatedAt !== last.updatedAt
              ) {
                last.updatedAt = freshSummary.updatedAt;
              }
              const updatedWhileIdle = Boolean(
                !coveredBySnapshot &&
                  !freshSummary.running &&
                  freshSummary.updatedAt &&
                  last?.sessionId === curSid &&
                  last.updatedAt &&
                  freshSummary.updatedAt !== last.updatedAt &&
                  Date.now() - last.at > 1500
              );
              if (missedTurnDone || desktopTurnFinished || updatedWhileIdle) {
                void revalidateSessionInBackground(
                  devId,
                  curSid,
                  freshSummary,
                  sessionLoadSeqRef.current
                );
              }
              if (
                (freshSummary.activeSubagentCount ?? 0) > 0 ||
                (freshSummary.activeTaskCount ?? 0) > 0 ||
                freshSummary.running
              ) {
                setOverviewDirtyPulse((v) => v + 1);
              }
            }
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (
          activeDeviceIdRef.current === devId &&
          sessionListReqSeqRef.current === slSeq
        ) {
          setLoadingSessions(false);
          updateInitialDeviceSynced(true);
        }
      });
  }

  reconnectHandlerRef.current = () => {
    const cli = clientRef.current;
    const devId = activeDeviceIdRef.current;
    if (cli && devId) syncPendingApprovals(cli, devId);
    if (devId && activeOnlineRef.current) {
      needsActiveSessionResyncRef.current = false;
      if (activeSessionRef.current && !draftTargetRef.current) {
        hotReloadActiveSession(devId, { force: true, alsoRefreshList: true });
      } else if (!initialDeviceSyncedRef.current) {
        void refreshDeviceData(devId);
      } else {
        refreshSessionsOnly(devId);
      }
    } else {
      needsActiveSessionResyncRef.current = true;
    }
  };

  function refreshActiveOverview(devId: string, sid: string) {
    if (!client || !devId || !sid) return;
    const seq = ++overviewReqSeqRef.current;
    void client
      .call<{ overview: ConversationOverview }>(devId, "brain.overview", {
        sessionId: sid
      })
      .then((res) => {
        if (
          overviewReqSeqRef.current === seq &&
          activeDeviceIdRef.current === devId &&
          activeSessionRef.current === sid
        ) {
          setActiveOverview(res.overview);
        }
      })
      .catch(() => undefined);
  }

  async function handleApplyPwaUpdate(): Promise<void> {
    const res = await applyUpdate();
    if (!res.ok) {
      if (res.reason === "unreachable") {
        showToast("暂时无法连接更新服务，已保留本地缓存，请稍后重试");
      } else if (res.reason === "guard") {
        showToast("正在切换版本，请稍候再试");
      }
    }
  }

  async function handleManualCheckPwaUpdate(): Promise<void> {
    const res = await checkForUpdate({ force: true });
    if (res === "up-to-date") {
      showToast("当前已是最新版本");
    } else if (res === "failed") {
      showToast("检查更新失败，请检查网络后重试");
    }
  }

  /** Fetches one page of older turns; a repeated request for the same page shares the result. */
  function fetchHistoryPage(devId: string, sid: string, beforeLineIdx: number) {
    const key = `${devId}::${sid}::${beforeLineIdx}`;
    const cached = historyPrefetchRef.current;
    if (cached && cached.key === key) return cached.promise;
    const promise = client!.call<{
      items: TranscriptItem[];
      oldestLineIdx: number;
      hasMoreHistory: boolean;
    }>(devId, "session.history", {
      sessionId: sid,
      beforeLineIdx,
      maxTurns: 12
    });
    historyPrefetchRef.current = { key, promise };
    promise.catch(() => {
      if (historyPrefetchRef.current?.key === key) historyPrefetchRef.current = null;
    });
    return promise;
  }

  async function handleLoadMoreHistory(): Promise<void> {
    if (!client || !activeDevice || !activeOnline) return;
    const devId = activeDevice.deviceId;
    const sid = activeSessionRef.current;
    const cur = historyStateRef.current;
    if (!sid || cur.sessionId !== sid || !cur.hasMore || cur.loading || cur.oldestLineIdx <= 0) {
      return;
    }
    const reqEpoch = contextEpochRef.current;
    const reqBefore = cur.oldestLineIdx;
    updateSessionHistoryState(sid, { loading: true });
    try {
      // Usually already on its way (or here) thanks to the prefetch below.
      const page = await fetchHistoryPage(devId, sid, reqBefore);
      if (
        activeDeviceIdRef.current !== devId ||
        contextEpochRef.current !== reqEpoch ||
        activeSessionRef.current !== sid
      ) {
        return;
      }
      const committed = commitActiveMessages(devId, sid, (prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const older = page.items.filter((m) => !seen.has(m.id));
        return older.length > 0 ? [...older, ...prev] : prev;
      });
      updateSessionHistoryState(sid, {
        hasMore: Boolean(page.hasMoreHistory),
        oldestLineIdx: page.oldestLineIdx ?? 0,
        loading: false
      });
      if (committed) {
        saveCachedSession({
          deviceId: devId,
          sessionId: sid,
          messages: committed.next,
          config: sessionConfigRef.current,
          updatedAt: getSafeSyncedUpdatedAt(devId, sid),
          hasMoreHistory: Boolean(page.hasMoreHistory),
          oldestLineIdx: page.oldestLineIdx ?? 0
        });
      }
    } catch {
      if (activeSessionRef.current === sid) {
        updateSessionHistoryState(sid, { loading: false });
      }
    }
  }

  eventHandlerRef.current = (devId: string, event: string, data: unknown) => {
    const rec = (data ?? {}) as Record<string, unknown>;

    // Approval requests are kept whichever conversation (or computer) is open: the agent is
    // blocked until someone answers, so the card must still be there when the user gets to it.
    if (event === "permission.request") {
      if (addApproval(devId, data)) {
        const sid = typeof rec.sessionId === "string" ? rec.sessionId : "";
        const reqId = typeof rec.requestId === "string" ? rec.requestId : "";
        if (isNativeIOSApp()) {
          postNativeNotification({
            title: "有操作等待批准",
            body: "解锁后可直接允许或回复指令",
            category: "AGY_APPROVAL",
            sessionId: sid || undefined,
            deviceId: devId,
            requestId: reqId || undefined
          });
        }
        if (devId !== activeDeviceIdRef.current) {
          const name = devicesRef.current.find((d) => d.deviceId === devId)?.deviceName;
          showToast(`${name ? `「${name}」` : "另一台电脑"}有操作在等你批准，切换到它即可处理`);
        } else if (sid && sid !== activeSessionRef.current) {
          const title = sessionsRef.current.find((s) => s.sessionId === sid)?.title;
          showToast(title ? `「${title}」在等你批准` : "另一个会话在等你批准");
        }
      }
      return;
    }
    if (event === "permission.resolved") {
      removeApproval(devId, String(rec.requestId ?? ""));
      return;
    }

    if (event === "automation.updated") {
      if (devId === activeDeviceIdRef.current && clientRef.current) {
        if (automationRefreshTimerRef.current) {
          window.clearTimeout(automationRefreshTimerRef.current);
        }
        automationRefreshTimerRef.current = window.setTimeout(() => {
          automationRefreshTimerRef.current = null;
          setAutomationsRefreshPulse((p) => p + 1);
          void clientRef.current
            ?.call<{ unreadCount?: number }>(devId, "automation.list", {}, 6_000)
            .then((res) => {
              if (activeDeviceIdRef.current === devId && typeof res?.unreadCount === "number") {
                setAutomationsUnreadCount(res.unreadCount);
              }
            })
            .catch(() => undefined);
        }, 300);
      }
      return;
    }

    if (event === "sessions.changed" && devId !== activeDeviceIdRef.current) {
      if (clientRef.current) {
        void clientRef.current
          .call<{ sessions?: SessionSummary[] }>(devId, "session.list", {}, 10_000)
          .then((res) => {
            if (Array.isArray(res?.sessions)) {
              setSessionsByDevice((prev) => ({ ...prev, [devId]: res.sessions! }));
            }
          })
          .catch(() => undefined);
      }
      return;
    }

    if (!activeDeviceIdRef.current || devId !== activeDeviceIdRef.current) return;

    if (event === "sessions.changed") {
      refreshSessionsOnly(devId);
      setOverviewDirtyPulse((v) => v + 1);
      return;
    }

    if (event === "brain.overview.dirty") {
      const sid = String(rec.sessionId ?? "");
      if (!sid || sid === activeSessionRef.current) {
        setOverviewDirtyPulse((v) => v + 1);
      }
      return;
    }

    if (event === "brain.transcript.chunk") {
      const sid = String(rec.sessionId ?? "");
      const items = (rec.items ?? []) as TranscriptItem[];
      const chunkRev = typeof rec.rev === "number" ? rec.rev : 0;
      if (sid && rec.upsert && !rec.reset && items.length === 2 && items[0]?.id?.startsWith("codex-u-") &&
          chunkRev > (latestChunkRevByKeyRef.current.get(`${devId}::${sid}`) ?? 0)) {
        const at = Date.now();
        setActivityIndex(prev => observeCodexReply(prev, devId, sid, items, at));
      }
      if (!sid || sid !== activeSessionRef.current) return;
      setOverviewDirtyPulse((v) => v + 1);
      if (chunkRev > 0) {
        const revKey = `${devId}::${sid}`;
        const prevRev = latestChunkRevByKeyRef.current.get(revKey) ?? 0;
        if (chunkRev > prevRev) {
          latestChunkRevByKeyRef.current.set(revKey, chunkRev);
        }
      }
      const resetFlag = Boolean(rec.reset);
      if (items.length > 0 || resetFlag) {
        lastLiveChunkAtRef.current = Date.now();
        const committed = commitActiveMessages(devId, sid, (prevMsgs) =>
          upsertBrainTranscriptItems(prevMsgs, items, { reset: resetFlag })
        );
        if (!committed) return;
        const diff = detectNewAssistantContent(committed.prev, committed.next);
        if (diff) {
          setLiveReveal((cur) =>
            cur && cur.messageId === diff.messageId ? cur : diff
          );
        }
        const curSummary = sessionsRef.current.find((it) => it.sessionId === sid);
        lastSyncedSessionRef.current = {
          sessionId: sid,
          updatedAt: curSummary?.updatedAt,
          running: runningRef.current,
          at: Date.now()
        };
      }
      return;
    }

    if (event !== "session.event") return;
    const sid = String(rec.sessionId ?? "");
    // Keep outcomes for background conversations too, but never render per token.
    if (sid && (rec.kind === "turn_done" || rec.kind === "error" || rec.kind === "turn_start" ||
      rec.kind === "user_message" || (rec.kind === "run_state" && rec.running === true))) {
      const at = Date.now();
      setActivityIndex(prev => observeTurn(prev, devId, sid, rec, at));
    }
    if (!sid || !activeSessionRef.current || sid !== activeSessionRef.current) {
      return;
    }

    const kind = String(rec.kind ?? "");
    if (kind === "turn_start" || kind === "turn_done" || kind === "error" || kind === "run_state") {
      dispatchReceipt({ type: "clear" });
    }
    switch (kind) {
      case "user_message": {
        const origin = String(rec.originClientId ?? "");
        if (origin && origin === profile?.clientId) break;
        const msgText = String(rec.text ?? "");
        const imgs = (rec.images ?? []) as PromptImage[];
        commitActiveMessages(devId, sid, (prev) => [
          ...prev,
          {
            id: `sync-user-${Date.now()}`,
            role: "user",
            content: msgText,
            images: imgs.length > 0 ? imgs : undefined,
            createdAt: typeof rec.createdAt === "string" ? rec.createdAt : undefined
          }
        ]);
        break;
      }
      case "run_state": {
        const isRun = Boolean(rec.running);
        runningRef.current = isRun;
        setRunning(isRun);
        if (isRun) {
          lastLiveChunkAtRef.current = Date.now();
        } else {
          clearEmptyOptimisticPlaceholder(devId, sid);
        }
        setOverviewDirtyPulse((v) => v + 1);
        break;
      }
      case "turn_start": {
        lastLiveChunkAtRef.current = Date.now();
        runningRef.current = true;
        setRunning(true);
        setOverviewDirtyPulse((v) => v + 1);
        setLiveReveal(null);
        commitActiveMessages(devId, sid, (prev) => {
          const last = prev[prev.length - 1];
          if (
            last &&
            last.role === "assistant" &&
            last.id.startsWith("opt-turn-") &&
            !last.content &&
            !last.thinking &&
            (!last.toolCalls || last.toolCalls.length === 0)
          ) {
            return prev;
          }
          return [
            ...prev,
            {
              id: `turn-${Date.now()}`,
              role: "assistant",
              content: "",
              thinking: "",
              toolCalls: []
            }
          ];
        });
        break;
      }
      case "thought_delta": {
        lastLiveChunkAtRef.current = Date.now();
        const delta = String(rec.text ?? "");
        commitActiveMessages(devId, sid, (prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (last && last.role === "assistant") {
            next[next.length - 1] = {
              ...last,
              thinking: (last.thinking ?? "") + delta
            };
          } else {
            next.push({
              id: `turn-${Date.now()}`,
              role: "assistant",
              content: "",
              thinking: delta,
              toolCalls: []
            });
          }
          return next;
        });
        break;
      }
      case "text_delta": {
        lastLiveChunkAtRef.current = Date.now();
        const delta = String(rec.text ?? "");
        commitActiveMessages(devId, sid, (prevMsgs) => {
          const lastPrev = prevMsgs[prevMsgs.length - 1];
          if (lastPrev && lastPrev.role === "assistant") {
            const targetId = lastPrev.id;
            if (!liveRevealRef.current || liveRevealRef.current.messageId !== targetId) {
              setLiveReveal({ messageId: targetId, fromLen: lastPrev.content.length });
            }
            const next = [...prevMsgs];
            next[next.length - 1] = {
              ...lastPrev,
              content: (lastPrev.content ?? "") + delta
            };
            return next;
          }
          const newId = `msg-${Date.now()}`;
          setLiveReveal({ messageId: newId, fromLen: 0 });
          return [
            ...prevMsgs,
            {
              id: newId,
              role: "assistant",
              content: delta
            }
          ];
        });
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const tcId = String(rec.toolCallId ?? "tc");
        const explicitTitle =
          typeof rec.title === "string" && rec.title.trim()
            ? rec.title.trim()
            : typeof rec.toolKind === "string" && rec.toolKind.trim()
              ? rec.toolKind.trim()
              : "";
        const status =
          (rec.status as "pending" | "running" | "completed" | "failed") ||
          (kind === "tool_call" ? "running" : "completed");
        commitActiveMessages(devId, sid, (prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (!last || last.role !== "assistant") return prev;
          const existingTools = [...(last.toolCalls ?? [])];
          const idx = existingTools.findIndex((t) => t.id === tcId);
          if (idx >= 0) {
            existingTools[idx] = {
              ...existingTools[idx],
              name: explicitTitle || existingTools[idx].name,
              status,
              input: rec.rawInput ?? existingTools[idx].input,
              output: rec.rawOutput ?? rec.content ?? existingTools[idx].output
            };
          } else {
            existingTools.push({
              id: tcId,
              name: explicitTitle || "tool",
              status,
              input: rec.rawInput,
              output: rec.rawOutput ?? rec.content
            });
          }
          next[next.length - 1] = { ...last, toolCalls: existingTools };
          return next;
        });
        break;
      }
      case "commands_update": {
        const cmds = (rec.commands ?? []) as SlashCommandItem[];
        setSessionConfig((prev) =>
          prev ? { ...prev, availableCommands: cmds } : prev
        );
        break;
      }
      case "config_update": {
        const cfg = rec.config as SessionConfigState;
        if (cfg) {
          sessionConfigRef.current = cfg;
          setSessionConfig(cfg);
        }
        break;
      }
      case "mode_update": {
        const rawPolicy =
          typeof rec.execPolicy === "string"
            ? (rec.execPolicy as ExecPolicy)
            : typeof rec.modeId === "string"
              ? rec.modeId === "plan"
                ? ("plan" as ExecPolicy)
                : rec.modeId === "default" || rec.modeId === "ask" || rec.modeId === "accept-edits"
                  ? ("ask" as ExecPolicy)
                  : rec.modeId === "auto"
                    ? ("auto" as ExecPolicy)
                    : null
              : null;
        if (rawPolicy) {
          setSessionConfig((prev) => {
            if (!prev) return prev;
            const next = { ...prev, execPolicy: rawPolicy };
            sessionConfigRef.current = next;
            return next;
          });
        }
        break;
      }
      case "session_info": {
        const newTitle = typeof rec.title === "string" ? rec.title.trim() : "";
        if (newTitle && sid) {
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionId === sid && !s.meta.customTitle ? { ...s, title: newTitle } : s
            )
          );
        }
        break;
      }
      case "usage_update": {
        const used = typeof rec.used === "number" ? rec.used : undefined;
        const size = typeof rec.size === "number" ? rec.size : undefined;
        if (used !== undefined || size !== undefined) {
          setSessionConfig((prev) => {
            if (!prev) return prev;
            const next = { ...prev, contextUsage: { used, size } };
            sessionConfigRef.current = next;
            return next;
          });
        }
        break;
      }
      case "permission_auto_approved": {
        const title = String(rec.title ?? "操作");
        showToast(`全自动放行: ${title}`);
        break;
      }
      case "turn_done": {
        const stopReason = typeof rec.stopReason === "string" ? rec.stopReason : "end_turn";
        const isUncertain =
          Boolean(rec.uncertain) ||
          stopReason === "bridge_disconnected" ||
          stopReason === "max_turn_time";
        if (isUncertain && sid) {
          const qKey = `${devId}::${sid}`;
          const qItems = queuedPromptsRef.current[qKey] ?? [];
          if (qItems.length > 0 && !queuePausedRef.current[qKey]) {
            mutatedQueueKeysRef.current.add(qKey);
            const nextPaused = { ...queuePausedRef.current, [qKey]: true };
            queuePausedRef.current = nextPaused;
            setQueuePausedByKey(nextPaused);
            persistSessionQueue(qKey, qItems, true);
          }
          showToast(
            stopReason === "bridge_disconnected"
              ? "桌面连接中断，已暂停队列自动发送，请确认桌面端状态"
              : "等待桌面轮询超时，已暂停队列自动发送"
          );
        }
        runningRef.current = false;
        setRunning(false);
        clearEmptyOptimisticPlaceholder(devId, sid);
        setOverviewDirtyPulse((v) => v + 1);
        if (sid) {
          const curSummary = sessionsRef.current.find((it) => it.sessionId === sid);
          lastSyncedSessionRef.current = {
            sessionId: sid,
            updatedAt: curSummary?.updatedAt,
            running: false,
            at: Date.now()
          };
        }
        if (sid && sid === activeSessionRef.current && document.visibilityState === "visible") {
          void client
            ?.call(devId, "session.meta.update", {
              sessionId: sid,
              patch: { lastViewedAt: new Date().toISOString() }
            })
            .catch(() => undefined);
        }
        refreshSessionsOnly(devId);
        if (usageOpenRef.current) {
          void fetchModelUsage(devId, true, false);
        }
        break;
      }
      case "error": {
        runningRef.current = false;
        setRunning(false);
        clearEmptyOptimisticPlaceholder(devId, sid);
        setOverviewDirtyPulse((v) => v + 1);
        const msg = String(rec.message ?? "执行出错");
        commitActiveMessages(devId, sid, (prev) => [
          ...prev,
          { id: `err-${Date.now()}`, role: "system", content: `错误: ${msg}` }
        ]);
        break;
      }
      default:
        break;
    }
  };

  function resetWorkspaceAndInspector(preserveSeq = false) {
    if (followUpSyncTimerRef.current) {
      window.clearTimeout(followUpSyncTimerRef.current);
      followUpSyncTimerRef.current = null;
    }
    if (!preserveSeq) {
      sessionLoadSeqRef.current++;
      contextEpochRef.current++;
      dispatchReceipt({ type: "clear" });
    }
    gitDiffReqSeq.current++;
    fileReqSeqMap.current = {};
    setLoadingScreenShot(false);
    if (!preserveSeq) {
      seenBrainIdsRef.current.clear();
    }
    setLiveReveal(null);
    setInspectorSnap("closed");
    setInspectorTabs([]);
    setActiveInspectorTabId(null);
    setGitDiffState((prev) => ({
      branch: "",
      files: [],
      loading: false,
      nonce: prev.nonce + 1
    }));
  }

  function openChatView() {
    if (mobileViewRef.current !== "chat") {
      mobileViewRef.current = "chat";
      persistLastMobileView("chat");
      setMobileView("chat");
      if (typeof window !== "undefined" && window.innerWidth < 1024) {
        setChatPushAnim(true);
        window.setTimeout(() => setChatPushAnim(false), 420);
      }
    }
  }

  function goBackToList() {
    mobileViewRef.current = "list";
    persistLastMobileView("list");
    setMobileView("list");
    setChatPushAnim(false);
    flushActiveSessionToCache();
    if (activeDeviceIdRef.current) {
      refreshSessionsOnly(activeDeviceIdRef.current);
    }
  }

  function handleSwitchDevice(id: string) {
    mobileViewRef.current = "list";
    persistLastMobileView("list");
    setMobileView("list");
    flushActiveSessionToCache();
    pendingOnlineSyncRef.current = null;
    const prevDevId = activeDeviceIdRef.current;
    if (watchedSessionRef.current && client && prevDevId) {
      void client
        .call(prevDevId, "brain.unwatch", {
          sessionId: watchedSessionRef.current
        })
        .catch(() => undefined);
      watchedSessionRef.current = null;
    }
    deviceRefreshSeqRef.current++;
    setActiveDevId(id);
    setActiveDeviceId(id);
    updateInitialDeviceSynced(false);
    setHydratingCache(true);
    updateLoadingSession(false);
    setSyncingSession(false);
    setDraftTarget(null);
    setParentSessionReturn(null);
    setSideQuestionTitle(null);
    draftConfigDirtyRef.current = false;
    activateSessionContext({
      deviceId: id,
      sessionId: null,
      messages: [],
      config: buildDraftSessionConfig(id, null, [], []),
      running: false,
      resetInspector: true
    });
    setDeviceInfo(null);
    setModelUsage(null);
    setLoadingUsage(false);
    setUsageError(null);
    setUsageOpen(false);
    setSessions([]);
    setSkills([]);
    setScreenShot(null);
    setAutomationsUnreadCount(0);
    setAutomationsOpen(false);
  }

  async function handlePairCode(code: string, onProgress?: (p: PairProgress) => void) {
    if (!client) return;
    const paired = await client.pairWithCode(code, onProgress);
    clearDeviceRevoked(paired.deviceId);
    setDevices((prev) => {
      const next = [...prev.filter((d) => d.deviceId !== paired.deviceId), paired];
      savePairedDevices(next);
      return next;
    });
    handleSwitchDevice(paired.deviceId);
    showToast(`已绑定「${paired.deviceName}」 · 安全码 ${paired.safetyCode}`);
  }

  async function startBackgroundWatch(
    devId: string,
    sessionId: string,
    loadSeq?: number
  ) {
    const cli = clientRef.current;
    if (!cli) return;
    if (watchedSessionRef.current && watchedSessionRef.current !== sessionId) {
      void cli
        .call(devId, "brain.unwatch", { sessionId: watchedSessionRef.current })
        .catch(() => undefined);
    }
    watchedSessionRef.current = sessionId;
    try {
      const res = await cli.call<{
        items: TranscriptItem[];
        config?: SessionConfigState;
      }>(devId, "brain.watch", { sessionId, skipInitial: true });
      if (
        res.config &&
        activeDeviceIdRef.current === devId &&
        activeSessionRef.current === sessionId &&
        (loadSeq === undefined || sessionLoadSeqRef.current === loadSeq)
      ) {
        sessionConfigRef.current = res.config;
        setSessionConfig(res.config);
      }
    } catch {
      // Non-fatal
    }
  }

  // Refresh project-scoped skills when switching to a different project directory
  useEffect(() => {
    const devId = activeDevice?.deviceId;
    if (!client || !devId || !activeOnline || !activeProjectDir) return;
    const fetchKey = `${devId}::${activeProjectDir}`;
    const last = lastSkillsFetchRef.current;
    if (last && last.key === fetchKey && Date.now() - last.at < 10_000) return;
    lastSkillsFetchRef.current = { key: fetchKey, at: Date.now() };
    let cancelled = false;
    void client
      .call<{ skills: SlashCommandItem[] }>(devId, "skills.list", {
        cwd: activeProjectDir
      })
      .then((res) => {
        if (!cancelled && activeDeviceIdRef.current === devId && Array.isArray(res.skills)) {
          setSkills(res.skills);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, activeDevice?.deviceId, activeOnline, activeProjectDir]);

  async function handleSelectSession(s: SessionSummary, explicitDevId?: string) {
    const cli = clientRef.current;
    const devId = explicitDevId ?? activeDeviceIdRef.current ?? activeDevice?.deviceId;
    if (!cli || !devId) return;
    const targetOnline =
      devId === activeDevice?.deviceId
        ? activeOnlineRef.current
        : Boolean(presence[devId]?.online) && !revokedDeviceIds.includes(devId);
    openChatView();

    // If re-tapping the currently open session, keep UI instant and silently hot-reload latest
    if (
      activeSessionRef.current === s.sessionId &&
      !draftTargetRef.current &&
      messagesRef.current.length > 0 &&
      !loadingSessionRef.current
    ) {
      hotReloadActiveSession(devId, { force: true, alsoRefreshList: false });
      return;
    }

    flushActiveSessionToCache();
    pendingOnlineSyncRef.current = null;

    if (watchedSessionRef.current && watchedSessionRef.current !== s.sessionId) {
      void cli
        .call(devId, "brain.unwatch", { sessionId: watchedSessionRef.current })
        .catch(() => undefined);
      watchedSessionRef.current = null;
    }

    let cached = getCachedSessionSync(devId, s.sessionId);
    const hasSyncCache = Boolean(cached && cached.messages.length > 0);
    setDraftTarget(null);
    setParentSessionReturn(null);
    setSideQuestionTitle(null);
    draftConfigDirtyRef.current = false;
    updateLoadingSession(false);
    setSyncingSession(false);

    const loadSeq = activateSessionContext({
      deviceId: devId,
      sessionId: s.sessionId,
      messages: hasSyncCache && cached ? cached.messages : [],
      config: hasSyncCache && cached ? cached.config : null,
      running: Boolean(s.running),
      resetInspector: true,
      hasMoreHistory: cached?.hasMoreHistory,
      oldestLineIdx: cached?.oldestLineIdx
    });
    const m = startLoadMetric("select-session");
    activeLoadMetricIdRef.current = m.loadId;
    markLoadStage("cache-read-start", undefined, m.loadId);
    dispatchSessionLoad({
      type: "begin",
      deviceId: devId,
      sessionId: s.sessionId,
      generation: loadSeq,
      hasReadableMessages: hasSyncCache,
      online: targetOnline
    });
    if (hasSyncCache) {
      markLoadStage("cache-rendered", { cacheHit: true }, m.loadId);
    }
    saveCachedDevice(devId, { lastSessionId: s.sessionId });
    setSessions((prev) => {
      const cleanItem: SessionSummary =
        s.unread || s.meta.markedAsUnread
          ? {
              ...s,
              unread: false,
              meta: { ...s.meta, markedAsUnread: false }
            }
          : s;
      const exists = prev.some((item) => item.sessionId === s.sessionId);
      return exists
        ? prev.map((item) => (item.sessionId === s.sessionId ? cleanItem : item))
        : [...prev, cleanItem];
    });

    // L2 IndexedDB cache lookup (scoped to deviceId::sessionId) if L1 missed
    if (!cached) {
      cached = await getCachedSession(devId, s.sessionId);
      if (
        sessionLoadSeqRef.current !== loadSeq ||
        activeDeviceIdRef.current !== devId ||
        activeSessionRef.current !== s.sessionId
      ) {
        return;
      }
      if (cached && cached.messages.length > 0) {
        commitActiveMessages(devId, s.sessionId, () => cached!.messages);
        sessionConfigRef.current = cached.config;
        setSessionConfig(cached.config);
        updateSessionHistoryState(s.sessionId, {
          hasMore: Boolean(cached.hasMoreHistory),
          oldestLineIdx: cached.oldestLineIdx ?? 0,
          loading: false
        });
      }
    }

    const hasCachedMessages = Boolean(cached && cached.messages.length > 0);
    const isOnlineNow = activeOnlineRef.current;
    if (hasCachedMessages && cached) {
      updateLoadingSession(false);
      dispatchSessionLoad({
        type: "cache-hit",
        deviceId: devId,
        sessionId: s.sessionId,
        generation: loadSeq,
        online: isOnlineNow
      });

      if (!isOnlineNow) {
        pendingOnlineSyncRef.current = {
          deviceId: devId,
          sessionId: s.sessionId,
          cachedUpdatedAt: cached.updatedAt
        };
        setSyncingSession(false);
        return;
      }

      const isCacheFresh = isCachedSessionFresh({
        messages: cached.messages,
        running: Boolean(s.running),
        unread: Boolean(s.unread),
        markedAsUnread: Boolean(s.meta.markedAsUnread),
        hasUnparsedImage: hasUnparsedImagePath(cached.messages),
        hasMoreHistoryKnown: typeof cached.hasMoreHistory === "boolean",
        cachedUpdatedAt: cached.updatedAt,
        serverUpdatedAt: s.updatedAt,
        hasConfig: cached.config !== null
      });

      if (isCacheFresh) {
        setSyncingSession(false);
        dispatchSessionLoad({
          type: "sync-succeeded",
          deviceId: devId,
          sessionId: s.sessionId,
          generation: loadSeq,
          hasReadableMessages: true
        });
        commitLoadMetric(m.loadId);
        lastSyncedSessionRef.current = {
          sessionId: s.sessionId,
          updatedAt: s.updatedAt,
          running: Boolean(s.running),
          at: Date.now()
        };
        void startBackgroundWatch(devId, s.sessionId, loadSeq);
        return;
      }

      // Stale / running / unread -> keep cached transcript rendered immediately, sync silently in background
      await revalidateSessionInBackground(devId, s.sessionId, s, loadSeq);
      return;
    }

    // Cold cache miss -> show skeleton & fetch full transcript
    dispatchSessionLoad({
      type: "cache-miss",
      deviceId: devId,
      sessionId: s.sessionId,
      generation: loadSeq,
      online: isOnlineNow
    });
    if (!isOnlineNow) {
      pendingOnlineSyncRef.current = {
        deviceId: devId,
        sessionId: s.sessionId,
        cachedUpdatedAt: ""
      };
      updateLoadingSession(false);
      setSyncingSession(false);
      showToast("设备连接中，暂未缓存该会话");
      return;
    }

    updateLoadingSession(true);
    setSyncingSession(false);
    markLoadStage("sync-sent", { isSnapshot: true }, m.loadId);

    const isStillSelected = () =>
      sessionLoadSeqRef.current === loadSeq &&
      activeDeviceIdRef.current === devId &&
      activeSessionRef.current === s.sessionId;
    const revKey = `${devId}::${s.sessionId}`;
    const snapshotStartedAt = Date.now();
    const revBeforeCold = latestChunkRevByKeyRef.current.get(revKey) ?? 0;
    coldLoadInFlightByKeyRef.current.add(revKey);

    try {
      if (s.source === "brain") {
        watchedSessionRef.current = s.sessionId;
        const res = await cli.call<{
          items: TranscriptItem[];
          config?: SessionConfigState;
          running?: boolean;
          watchToken?: string;
          snapshotRev?: number;
          hasMoreHistory?: boolean;
          oldestLineIdx?: number;
        }>(
          devId,
          "brain.watch",
          fastWatchParams(s.sessionId)
        );
        if (!isStillSelected()) {
          if (res.watchToken) {
            void cli
              .call(devId, "brain.unwatch", {
                sessionId: s.sessionId,
                watchToken: res.watchToken
              })
              .catch(() => undefined);
          }
          return;
        }
        markLoadStage(
          "sync-result",
          { payloadBytes: estimateJsonUtf8Bytes(res), pageCount: 1 },
          m.loadId
        );
        if (res.config) {
          sessionConfigRef.current = res.config;
          setSessionConfig(res.config);
        }
        const isRun = typeof res.running === "boolean" ? res.running : Boolean(s.running);
        runningRef.current = isRun;
        setRunning(isRun);
        updateSessionHistoryState(s.sessionId, {
          hasMore: Boolean(res.hasMoreHistory),
          oldestLineIdx: res.oldestLineIdx ?? 0,
          loading: false
        });
        const latestRev = latestChunkRevByKeyRef.current.get(revKey) ?? 0;
        const preserveNewer =
          latestRev > revBeforeCold &&
          typeof res.snapshotRev === "number" &&
          res.snapshotRev < latestRev;
        commitActiveMessages(devId, s.sessionId, (prevMsgs) =>
          preserveNewer ? upsertBrainTranscriptItems(prevMsgs, res.items) : res.items
        );
        if (!preserveNewer) recordIdleSnapshot(devId, s.sessionId, res.items, snapshotStartedAt, isRun);
        dispatchSessionLoad({
          type: "sync-succeeded",
          deviceId: devId,
          sessionId: s.sessionId,
          generation: loadSeq,
          hasReadableMessages: messagesRef.current.length > 0
        });
        markLoadStage("messages-committed", undefined, m.loadId);
        commitLoadMetric(m.loadId);
        saveCachedSession({
          deviceId: devId,
          sessionId: s.sessionId,
          messages: messagesRef.current,
          config: res.config ?? null,
          updatedAt: s.updatedAt,
          hasMoreHistory: Boolean(res.hasMoreHistory),
          oldestLineIdx: res.oldestLineIdx ?? 0
        });
        lastSyncedSessionRef.current = {
          sessionId: s.sessionId,
          updatedAt: s.updatedAt,
          running: isRun,
          at: Date.now()
        };
      } else {
        const res = await cli.call<{
          config: SessionConfigState;
          transcript: TranscriptItem[];
          running?: boolean;
          watching?: boolean;
          watchToken?: string;
          snapshotRev?: number;
          hasMoreHistory?: boolean;
          oldestLineIdx?: number;
        }>(devId, "session.load", fastSessionLoadParams(s.sessionId, s.cwd));
        if (!isStillSelected()) {
          if (res.watching && res.watchToken) {
            void cli
              .call(devId, "brain.unwatch", {
                sessionId: s.sessionId,
                watchToken: res.watchToken
              })
              .catch(() => undefined);
          }
          return;
        }
        markLoadStage(
          "sync-result",
          { payloadBytes: estimateJsonUtf8Bytes(res), pageCount: 1 },
          m.loadId
        );
        sessionConfigRef.current = res.config;
        setSessionConfig(res.config);
        const isRun = typeof res.running === "boolean" ? res.running : Boolean(s.running);
        runningRef.current = isRun;
        setRunning(isRun);
        updateSessionHistoryState(s.sessionId, {
          hasMore: Boolean(res.hasMoreHistory),
          oldestLineIdx: res.oldestLineIdx ?? 0,
          loading: false
        });
        const latestRev = latestChunkRevByKeyRef.current.get(revKey) ?? 0;
        const preserveNewer =
          latestRev > revBeforeCold &&
          typeof res.snapshotRev === "number" &&
          res.snapshotRev < latestRev;
        commitActiveMessages(devId, s.sessionId, (prevMsgs) =>
          preserveNewer
            ? upsertBrainTranscriptItems(prevMsgs, res.transcript)
            : res.transcript
        );
        if (!preserveNewer) recordIdleSnapshot(devId, s.sessionId, res.transcript, snapshotStartedAt, isRun);
        dispatchSessionLoad({
          type: "sync-succeeded",
          deviceId: devId,
          sessionId: s.sessionId,
          generation: loadSeq,
          hasReadableMessages: messagesRef.current.length > 0
        });
        markLoadStage("messages-committed", undefined, m.loadId);
        commitLoadMetric(m.loadId);
        saveCachedSession({
          deviceId: devId,
          sessionId: s.sessionId,
          messages: messagesRef.current,
          config: res.config,
          updatedAt: s.updatedAt,
          hasMoreHistory: Boolean(res.hasMoreHistory),
          oldestLineIdx: res.oldestLineIdx ?? 0
        });
        lastSyncedSessionRef.current = {
          sessionId: s.sessionId,
          updatedAt: s.updatedAt,
          running: isRun,
          at: Date.now()
        };
        if (res.watching) {
          watchedSessionRef.current = s.sessionId;
        } else {
          void startBackgroundWatch(devId, s.sessionId, loadSeq);
        }
      }
    } catch (err) {
      if (!isStillSelected()) return;
      try {
        watchedSessionRef.current = s.sessionId;
        const res = await cli.call<{
          items: TranscriptItem[];
          config?: SessionConfigState;
          hasMoreHistory?: boolean;
          oldestLineIdx?: number;
        }>(
          devId,
          "brain.watch",
          fastWatchParams(s.sessionId)
        );
        if (!isStillSelected()) return;
        setSessionLoadError(null);
        if (res.config) {
          sessionConfigRef.current = res.config;
          setSessionConfig(res.config);
        }
        updateSessionHistoryState(s.sessionId, {
          hasMore: Boolean(res.hasMoreHistory),
          oldestLineIdx: res.oldestLineIdx ?? 0,
          loading: false
        });
        commitActiveMessages(devId, s.sessionId, () => res.items);
        recordIdleSnapshot(devId, s.sessionId, res.items, snapshotStartedAt, Boolean(s.running));
        dispatchSessionLoad({
          type: "sync-succeeded",
          deviceId: devId,
          sessionId: s.sessionId,
          generation: loadSeq,
          hasReadableMessages: res.items.length > 0
        });
        markLoadStage("messages-committed", undefined, m.loadId);
        commitLoadMetric(m.loadId);
        saveCachedSession({
          deviceId: devId,
          sessionId: s.sessionId,
          messages: res.items,
          config: res.config ?? null,
          updatedAt: s.updatedAt,
          hasMoreHistory: Boolean(res.hasMoreHistory),
          oldestLineIdx: res.oldestLineIdx ?? 0
        });
        lastSyncedSessionRef.current = {
          sessionId: s.sessionId,
          updatedAt: s.updatedAt,
          running: Boolean(s.running),
          at: Date.now()
        };
      } catch (fallbackErr) {
        if (isStillSelected()) {
          dispatchSessionLoad({
            type: "sync-failed",
            deviceId: devId,
            sessionId: s.sessionId,
            generation: loadSeq,
            online: activeOnlineRef.current,
            errorCode: "SYNC_FAILED"
          });
          markLoadStage("sync-complete", { failureKind: "sync-error" }, m.loadId);
          commitLoadMetric(m.loadId);
          if (messagesRef.current.length === 0) {
            setSessionLoadError(
              fallbackErr instanceof Error
                ? fallbackErr.message
                : err instanceof Error
                  ? err.message
                  : "加载会话失败"
            );
          }
        }
      }
      if (isStillSelected() && messagesRef.current.length === 0) {
        showToast(err instanceof Error ? err.message : "加载会话失败");
      }
    } finally {
      coldLoadInFlightByKeyRef.current.delete(revKey);
      if (sessionLoadSeqRef.current === loadSeq) {
        updateLoadingSession(false);
      }
    }
  }

  function handleStartNewDraft(
    cwd: string,
    projectId?: string,
    projectName?: string
  ) {
    openChatView();
    flushActiveSessionToCache();
    pendingOnlineSyncRef.current = null;
    const devId = activeDeviceIdRef.current;
    if (watchedSessionRef.current && client && devId) {
      void client
        .call(devId, "brain.unwatch", {
          sessionId: watchedSessionRef.current
        })
        .catch(() => undefined);
      watchedSessionRef.current = null;
    }
    const carriedCfg = buildDraftSessionConfig(
      devId,
      sessionConfigRef.current,
      sessionConfigRef.current?.availableModels?.length
        ? sessionConfigRef.current.availableModels
        : deviceInfoRef.current?.availableModels ?? [],
      sessionConfigRef.current?.availableCommands?.length
        ? sessionConfigRef.current.availableCommands
        : skillsRef.current
    );
    updateLoadingSession(false);
    setSyncingSession(false);
    setDraftTarget({ cwd, projectId, projectName });
    setParentSessionReturn(null);
    setSideQuestionTitle(null);
    draftConfigDirtyRef.current = false;
    activateSessionContext({
      deviceId: devId,
      sessionId: null,
      messages: [],
      config: carriedCfg,
      running: false,
      resetInspector: true
    });
  }

  async function handleCreateProject(parentDir: string, name: string): Promise<void> {
    if (!client || !activeDevice) {
      throw new Error("当前设备未连接");
    }
    const devId = activeDevice.deviceId;
    const res = await client.call<CreateProjectResult>(devId, "project.create", {
      parentDir,
      name
    });
    const prevInfo = deviceInfoRef.current;
    if (prevInfo) {
      const nextInfo: DeviceInfo = {
        ...prevInfo,
        workspaceRoots: res.workspaceRoots
      };
      setDeviceInfo(nextInfo);
      saveCachedDevice(devId, { deviceInfo: nextInfo });
    }
    handleStartNewDraft(res.projectPath, res.projectId, res.projectName);
    showToast(
      res.created
        ? `已新建项目「${res.projectName}」`
        : `已关联已有目录「${res.projectName}」`
    );
  }

  async function handleCreateSession(
    cwd: string,
    projectId?: string,
    initialCfg?: Pick<SessionConfigState, "model" | "thoughtLevel" | "execPolicy">,
    initialTitle?: string
  ): Promise<string | null> {
    if (!client || !activeDevice) return null;
    const devId = activeDevice.deviceId;
    const createSeq = sessionLoadSeqRef.current;
    const createEpoch = contextEpochRef.current;
    const trimmedTitle = initialTitle?.trim() || "";
    const res = await client.call<{ config: SessionConfigState; cwd: string }>(
      devId,
      "session.create",
      {
        cwd,
        execPolicy: initialCfg?.execPolicy ?? "auto",
        ...(projectId ? { projectId } : {}),
        ...(initialCfg?.model ? { model: initialCfg.model } : {}),
        ...(initialCfg?.thoughtLevel ? { thoughtLevel: initialCfg.thoughtLevel } : {}),
        ...(trimmedTitle ? { title: trimmedTitle } : {})
      }
    );
    if (
      sessionLoadSeqRef.current !== createSeq ||
      contextEpochRef.current !== createEpoch ||
      activeDeviceIdRef.current !== devId
    ) {
      return null;
    }
    const newSeq = activateSessionContext({
      deviceId: devId,
      sessionId: res.config.sessionId,
      messages: [],
      config: res.config,
      running: false,
      resetInspector: false
    });
    saveCachedDevice(devId, { lastSessionId: res.config.sessionId });
    void startBackgroundWatch(devId, res.config.sessionId, newSeq);
    return res.config.sessionId;
  }

  async function handleSendPrompt(
    text: string,
    images: PromptImage[],
    attachments?: PromptFileAttachment[]
  ): Promise<boolean> {
    if (!client || !activeDevice) return false;
    const validAttachments = attachments ?? [];
    if (!text.trim() && images.length === 0 && validAttachments.length === 0) return false;

    const devId = activeDevice.deviceId;
    let reqEpoch = contextEpochRef.current;
    const sendTargetCwd =
      activeSession?.cwd ?? draftTarget?.cwd ?? deviceInfoRef.current?.defaultCwd ?? ".";
    let sid = activeSessionRef.current;
    let newlyCreated = false;
    if (!sid) {
      const desiredCfg =
        sessionConfigRef.current ??
        buildDraftSessionConfig(
          devId,
          null,
          deviceInfoRef.current?.availableModels ?? [],
          skillsRef.current
        );
      const seedTitle =
        text.trim() ||
        (validAttachments[0]?.name ? `文件分析：${validAttachments[0].name.trim()}` : "") ||
        (images.length > 0 ? "图片分析对话" : "");
      sid = await handleCreateSession(
        draftTarget?.cwd || deviceInfoRef.current?.defaultCwd || ".",
        draftTarget?.projectId ?? activeSession?.projectId,
        desiredCfg,
        seedTitle
      );
      if (!sid) return false;
      if (activeDeviceIdRef.current !== devId || activeSessionRef.current !== sid) {
        return false;
      }
      reqEpoch = contextEpochRef.current;
      newlyCreated = true;
      setDraftTarget(null);
      draftConfigDirtyRef.current = false;
      const latestCfg = sessionConfigRef.current;
      if (
        desiredCfg &&
        (!latestCfg ||
          latestCfg.model !== desiredCfg.model ||
          latestCfg.thoughtLevel !== desiredCfg.thoughtLevel ||
          latestCfg.execPolicy !== desiredCfg.execPolicy)
      ) {
        try {
          const updated = await client.call<{ config: SessionConfigState }>(
            devId,
            "session.setConfig",
            {
              sessionId: sid,
              model: desiredCfg.model,
              thoughtLevel: desiredCfg.thoughtLevel,
              execPolicy: desiredCfg.execPolicy
            }
          );
          if (
            activeDeviceIdRef.current !== devId ||
            contextEpochRef.current !== reqEpoch ||
            activeSessionRef.current !== sid
          ) {
            return false;
          }
          sessionConfigRef.current = updated.config;
          setSessionConfig(updated.config);
        } catch {
          if (
            activeDeviceIdRef.current !== devId ||
            contextEpochRef.current !== reqEpoch ||
            activeSessionRef.current !== sid
          ) {
            return false;
          }
          // Non-fatal; prompt proceeds with default session config
        }
      }
    }
    if (!sid) return false;

    // If watching a desktop-only brain session:
    // - when Sidecar is connected for "antigravity", ensure brain.watch without spawning ACP
    // - otherwise resume it in ACP seamlessly while keeping background watch
    const currentSummary = sessionsRef.current.find((s) => s.sessionId === sid);
    if (currentSummary?.source === "brain") {
      if (
        deviceInfoRef.current?.desktopBridgeConnected &&
        (currentSummary.appDataDir ?? "antigravity") === "antigravity"
      ) {
        if (watchedSessionRef.current !== sid) {
          void startBackgroundWatch(devId, sid, sessionLoadSeqRef.current);
        }
      } else {
        const loaded = await client.call<{
          config: SessionConfigState;
          watching?: boolean;
        }>(
          devId,
          "session.load",
          { sessionId: sid, cwd: currentSummary.cwd }
        );
        if (
          activeDeviceIdRef.current !== devId ||
          contextEpochRef.current !== reqEpoch ||
          activeSessionRef.current !== sid
        ) {
          return false;
        }
        sessionConfigRef.current = loaded.config;
        setSessionConfig(loaded.config);
        setSessions((prev) =>
          prev.map((s) => (s.sessionId === sid ? { ...s, source: "both" } : s))
        );
        if (loaded.watching) {
          watchedSessionRef.current = sid;
        } else {
          void startBackgroundWatch(devId, sid, sessionLoadSeqRef.current);
        }
      }
    }

    if (
      activeDeviceIdRef.current !== devId ||
      contextEpochRef.current !== reqEpoch ||
      activeSessionRef.current !== sid
    ) {
      return false;
    }

    // Approving a Plan/Artifact ("Proceed") automatically exits read-only "plan" mode
    const isSideNow = Boolean(
      currentSummary?.meta.isSideQuestion ||
        (sideQuestionTitle && sideQuestionTitle.sessionId === sid)
    );
    if (
      !isSideNow &&
      sessionConfigRef.current?.execPolicy === "plan" &&
      parseApprovalMessage(text) !== null
    ) {
      // The computer puts back the mode used before planning and announces it; show it at once
      // when this phone already knows which one that is.
      const back = currentSummary?.meta.execPolicyBeforePlan;
      if (back && back !== "plan") {
        const nextCfg: SessionConfigState = {
          ...sessionConfigRef.current,
          execPolicy: back
        };
        sessionConfigRef.current = nextCfg;
        setSessionConfig(nextCfg);
      }
    }

    const userMsgId = `user-${Date.now()}`;
    const optTurnId = `opt-turn-${Date.now()}`;
    const attachmentTags = validAttachments.map((a) => `[已附文件: ${a.name}]`).join(" ");
    const displayContent = attachmentTags
      ? text.trim()
        ? `${text}\n\n${attachmentTags}`
        : attachmentTags
      : text;
    const request = ++receiptSeq.current;
    dispatchReceipt({ type: "send", request });
    const sentSessionId = sid;
    const sentAt = Date.now();
    lastPromptSentRef.current = { sessionId: sid, at: sentAt };
    setActivityIndex(prev => observeTurn(prev, devId, sentSessionId, { kind: "user_message" }, sentAt));
    commitActiveMessages(devId, sid, (prev) => [
      ...prev,
      {
        id: userMsgId,
        role: "user",
        content: displayContent,
        images: images.length > 0 ? images : undefined,
        createdAt: new Date().toISOString()
      },
      {
        id: optTurnId,
        role: "assistant",
        content: "",
        thinking: "",
        toolCalls: []
      }
    ]);
    runningRef.current = true;
    setRunning(true);

    let promptRes: {
      started: boolean;
      sessionId?: string;
      relayedFromSessionId?: string;
      config?: SessionConfigState;
    };
    try {
      promptRes = await client.call<{
        started: boolean;
        sessionId?: string;
        relayedFromSessionId?: string;
        config?: SessionConfigState;
      }>(devId, "session.prompt", {
        sessionId: sid,
        text,
        images,
        ...(validAttachments.length > 0 ? { attachments: validAttachments } : {}),
        cwd: sendTargetCwd
      });
      if (typeof promptRes?.started !== "boolean") throw new Error("电脑未确认接收，请检查会话记录");
      dispatchReceipt({ type: "ack", request, started: promptRes.started });
      if (!promptRes.started) throw new Error("电脑未启动本轮任务");
    } catch (err) {
      dispatchReceipt({ type: "reject", request });
      if (
        activeDeviceIdRef.current === devId &&
        contextEpochRef.current === reqEpoch &&
        activeSessionRef.current === sid
      ) {
        commitActiveMessages(devId, sid, (prev) => {
          const optMsg = prev.find((m) => m.id === optTurnId);
          const producedOutput = Boolean(
            optMsg &&
              (optMsg.content ||
                optMsg.thinking ||
                (optMsg.toolCalls && optMsg.toolCalls.length > 0))
          );
          if (producedOutput) return prev;
          return prev.filter((m) => m.id !== optTurnId && m.id !== userMsgId);
        });
        runningRef.current = false;
        setRunning(false);
      }
      throw err;
    }

    if (
      activeDeviceIdRef.current !== devId ||
      contextEpochRef.current !== reqEpoch ||
      activeSessionRef.current !== sid
    ) {
      return true;
    }

    if (promptRes?.sessionId && promptRes.sessionId !== sid) {
      const nextSid = promptRes.sessionId;
      if (watchedSessionRef.current === sid) {
        void client.call(devId, "brain.unwatch", { sessionId: sid }).catch(() => undefined);
      }
      watchedSessionRef.current = nextSid;

      const contPrefix = `cont-${sid.slice(0, 8)}-`;
      const relayedMsgs = messagesRef.current.map((m) =>
        m.id === userMsgId || m.id === optTurnId || m.id.startsWith("cont-")
          ? m
          : { ...m, id: `${contPrefix}${m.id}` }
      );
      activeSessionRef.current = nextSid;
      setActiveSessionId(nextSid);
      commitActiveMessages(devId, nextSid, () => relayedMsgs);
      lastPromptSentRef.current = { sessionId: nextSid, at: Date.now() };
      runningRef.current = true;
      setRunning(true);
      if (promptRes.config) {
        sessionConfigRef.current = promptRes.config;
        setSessionConfig(promptRes.config);
      }

      const prevSummary = sessionsRef.current.find((s) => s.sessionId === sid);
      const isRelayedSide = Boolean(
        (sideQuestionTitle && sideQuestionTitle.sessionId === sid) ||
          prevSummary?.meta.isSideQuestion ||
          currentSummary?.meta.isSideQuestion
      );
      if (sideQuestionTitle && sideQuestionTitle.sessionId === sid) {
        setSideQuestionTitle({ sessionId: nextSid, title: sideQuestionTitle.title });
      }
      if (!isRelayedSide) {
        const nextSummary: SessionSummary = prevSummary
          ? {
              ...prevSummary,
              sessionId: nextSid,
              running: true,
              unread: false,
              updatedAt: new Date().toISOString()
            }
          : {
              sessionId: nextSid,
              cwd: sendTargetCwd,
              title: currentSummary?.title || text.trim().slice(0, 40) || "对话",
              updatedAt: new Date().toISOString(),
              source: "brain",
              running: true,
              unread: false,
              appDataDir: "antigravity",
              projectId: currentSummary?.projectId,
              projectName: currentSummary?.projectName,
              projectPath: currentSummary?.projectPath ?? sendTargetCwd,
              meta: { ...(currentSummary?.meta ?? { sessionId: nextSid }), sessionId: nextSid }
            };

        const nextSessionsList = [
          nextSummary,
          ...sessionsRef.current.filter((s) => s.sessionId !== sid && s.sessionId !== nextSid)
        ];
        setSessions(nextSessionsList);
        saveCachedDevice(devId, {
          lastSessionId: nextSid,
          sessions: nextSessionsList
        });
      }
      saveCachedSession({
        deviceId: devId,
        sessionId: nextSid,
        messages: relayedMsgs,
        config: promptRes.config ?? sessionConfigRef.current,
        updatedAt: new Date().toISOString()
      });
      void deleteCachedSession(devId, sid);

      void startBackgroundWatch(devId, nextSid, sessionLoadSeqRef.current);
      refreshSessionsOnly(devId);
      showToast("已衔接作答，正在手机端继续推进");
      return true;
    }

    if (newlyCreated) {
      refreshSessionsOnly(devId);
    }
    return true;
  }

  async function handleCancelTurn() {
    if (!client || !activeDevice || !activeSessionId) return;
    const devId = activeDevice.deviceId;
    const sid = activeSessionId;
    const reqEpoch = contextEpochRef.current;
    const qKey = `${devId}::${sid}`;
    const qItems = queuedPromptsRef.current[qKey] ?? [];
    if (qItems.length > 0) {
      mutatedQueueKeysRef.current.add(qKey);
      const nextPaused = { ...queuePausedRef.current, [qKey]: true };
      queuePausedRef.current = nextPaused;
      setQueuePausedByKey(nextPaused);
      persistSessionQueue(qKey, qItems, true);
    }
    try {
      const res = await client.call<{ cancelled?: boolean; reason?: string }>(
        devId,
        "session.cancel",
        {
          sessionId: sid
        }
      );
      if (
        activeDeviceIdRef.current !== devId ||
        contextEpochRef.current !== reqEpoch ||
        activeSessionRef.current !== sid
      ) {
        return;
      }
      if (res.cancelled === false) {
        showToast(res.reason || "桌面客户端运行中，请在 Antigravity 桌面端点击停止");
        return false;
      }
      runningRef.current = false;
      setRunning(false);
      dispatchReceipt({ type: "clear" });
      showToast("已发送中断指令");
      return true;
    } catch (err) {
      if (
        activeDeviceIdRef.current === devId &&
        contextEpochRef.current === reqEpoch &&
        activeSessionRef.current === sid
      ) {
        showToast(err instanceof Error ? err.message : "中断指令发送失败");
      }
      return false;
    }
  }

  async function handleUpdateConfig(patch: {
    model?: string;
    thoughtLevel?: ThoughtLevel;
    execPolicy?: ExecPolicy;
  }): Promise<boolean> {
    if (!client || !activeDevice) return false;
    const devId = activeDevice.deviceId;
    const sid = activeSessionRef.current;
    const reqEpoch = contextEpochRef.current;
    if (!sid) {
      const nextCfg = buildDraftSessionConfig(
        devId,
        {
          model: patch.model ?? sessionConfigRef.current?.model ?? "gemini-4-neon",
          thoughtLevel: patch.thoughtLevel ?? sessionConfigRef.current?.thoughtLevel ?? "high",
          execPolicy: patch.execPolicy ?? sessionConfigRef.current?.execPolicy ?? "auto",
          availableThoughtLevels: sessionConfigRef.current?.availableThoughtLevels,
          availableCommands: sessionConfigRef.current?.availableCommands
        },
        sessionConfigRef.current?.availableModels?.length
          ? sessionConfigRef.current.availableModels
          : deviceInfoRef.current?.availableModels ?? [],
        skillsRef.current
      );
      draftConfigDirtyRef.current = true;
      sessionConfigRef.current = nextCfg;
      setSessionConfig(nextCfg);
      saveDefaultModelPrefs(devId, {
        model: nextCfg.model,
        thoughtLevel: nextCfg.thoughtLevel,
        execPolicy: nextCfg.execPolicy
      });
      return true;
    }
    const reqSeq = ++configUpdateSeqRef.current;
    const prevCfg = sessionConfigRef.current;
    if (prevCfg) {
      const nextModel = patch.model ?? prevCfg.model;
      const modelOpt = prevCfg.availableModels.find((m) => m.id === nextModel);
      const supported = resolveSupportedThoughtLevelsForModel(nextModel, modelOpt, prevCfg);
      const rawThought = patch.thoughtLevel ?? prevCfg.thoughtLevel;
      const clampedThought: ThoughtLevel =
        supported.length === 0
          ? "high"
          : supported.includes(rawThought)
            ? rawThought
            : supported.includes("high")
              ? "high"
              : supported[supported.length - 1]!;
      const labelMap: Record<ThoughtLevel, string> = {
        low: "Low",
        medium: "Medium",
        high: "High",
        xhigh: "Extra"
      };
      const optimisticCfg: SessionConfigState = {
        ...prevCfg,
        model: nextModel,
        thoughtLevel: clampedThought,
        availableThoughtLevels: supported.map((id) => ({ id, name: labelMap[id] ?? id })),
        ...(patch.execPolicy !== undefined ? { execPolicy: patch.execPolicy } : {})
      };
      sessionConfigRef.current = optimisticCfg;
      setSessionConfig(optimisticCfg);
      saveDefaultModelPrefs(devId, {
        model: optimisticCfg.model,
        thoughtLevel: optimisticCfg.thoughtLevel,
        execPolicy: optimisticCfg.execPolicy
      });
    }
    try {
      const res = await client.call<{ config: SessionConfigState }>(
        devId,
        "session.setConfig",
        { sessionId: sid, ...patch }
      );
      if (
        activeDeviceIdRef.current !== devId ||
        contextEpochRef.current !== reqEpoch ||
        activeSessionRef.current !== sid ||
        configUpdateSeqRef.current !== reqSeq
      ) {
        return false;
      }
      sessionConfigRef.current = res.config;
      setSessionConfig(res.config);
      saveDefaultModelPrefs(devId, {
        model: res.config.model,
        thoughtLevel: res.config.thoughtLevel,
        execPolicy: res.config.execPolicy
      });
      return true;
    } catch (err) {
      if (
        activeDeviceIdRef.current === devId &&
        contextEpochRef.current === reqEpoch &&
        activeSessionRef.current === sid &&
        configUpdateSeqRef.current === reqSeq
      ) {
        if (prevCfg) {
          sessionConfigRef.current = prevCfg;
          setSessionConfig(prevCfg);
          saveDefaultModelPrefs(devId, {
            model: prevCfg.model,
            thoughtLevel: prevCfg.thoughtLevel,
            execPolicy: prevCfg.execPolicy
          });
        }
        showToast(err instanceof Error ? err.message : "更新会话配置失败");
      }
      return false;
    }
  }

  /** Opens the conversation the shown approval request belongs to. */
  function handleOpenApprovalSession() {
    const sid = approvalPick.request?.sessionId;
    const target = sid ? sessions.find((s) => s.sessionId === sid) : undefined;
    if (target) void handleSelectSession(target);
    else showToast("这个会话不在当前列表里，可以直接在这里批准或拒绝");
  }

  /** "立即重试" on the connection rail: drop the socket, connect again, then reload. */
  async function handleRetryLink() {
    if (!client) return;
    client.forceReconnect();
    const alive = await client.ensureAliveAndResume(2500);
    const devId = activeDeviceIdRef.current;
    if (!alive) {
      showToast("还没有连上中继服务器，请检查手机网络");
      return;
    }
    if (!devId) return;
    needsActiveSessionResyncRef.current = true;
    await refreshDeviceData(devId, { resyncActiveSession: true });
    if (!activeOnlineRef.current) {
      showToast("已连上中继，但电脑端还没有上线");
    }
  }

  async function handleRespondPermission(
    requestId: string,
    optionId: string | null
  ) {
    if (!client || !activeDevice) return;
    const devId = activeDevice.deviceId;
    try {
      const res = await client.call<{ ok?: boolean }>(devId, "permission.respond", {
        requestId,
        optionId
      });
      removeApproval(devId, requestId);
      if (res?.ok === false) {
        showToast("该审批请求已过期或已处理");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "发送审批失败，请重试");
    }
  }

  // Keep current device sessions mirrored in sessionsByDevice for the All-Devices view
  useEffect(() => {
    if (!activeDevice?.deviceId) return;
    const devId = activeDevice.deviceId;
    setSessionsByDevice((prev) => (prev[devId] === sessions ? prev : { ...prev, [devId]: sessions }));
  }, [activeDevice?.deviceId, sessions]);

  // Fetch session lists from other online devices when All-Devices mode opens
  useEffect(() => {
    if (!allDevicesMode || !client) return;
    let cancelled = false;
    for (const d of devices) {
      if (d.deviceId === activeDevice?.deviceId) continue;
      if (!presence[d.deviceId]?.online || revokedDeviceIds.includes(d.deviceId)) continue;
      void client
        .call<{ sessions?: SessionSummary[] }>(d.deviceId, "session.list", {}, 10_000)
        .then((res) => {
          if (cancelled || !Array.isArray(res?.sessions)) return;
          setSessionsByDevice((prev) => ({ ...prev, [d.deviceId]: res.sessions! }));
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [allDevicesMode, client, devices, activeDevice?.deviceId, presence, revokedDeviceIds]);

  const aggregatedSessions = useMemo(() => {
    const out: Array<{
      deviceId: string;
      deviceName: string;
      online: boolean;
      needsApproval: boolean;
      session: SessionSummary;
    }> = [];
    for (const d of devices) {
      const list = sessionsByDevice[d.deviceId] ?? (d.deviceId === activeDevice?.deviceId ? sessions : []);
      const approvalIds = new Set(
        (approvalsByDevice[d.deviceId] ?? []).map((a) => a.sessionId).filter(Boolean)
      );
      const isOnline =
        Boolean(presence[d.deviceId]?.online) && !revokedDeviceIds.includes(d.deviceId);
      for (const s of list) {
        if (s.meta.archived) continue;
        out.push({
          deviceId: d.deviceId,
          deviceName: d.deviceName,
          online: isOnline,
          needsApproval: approvalIds.has(s.sessionId),
          session: s
        });
      }
    }
    return out.sort((a, b) => {
      if (a.needsApproval !== b.needsApproval) return a.needsApproval ? -1 : 1;
      if (Boolean(a.session.running) !== Boolean(b.session.running)) return a.session.running ? -1 : 1;
      const ua = Boolean(a.session.unread || a.session.meta.markedAsUnread);
      const ub = Boolean(b.session.unread || b.session.meta.markedAsUnread);
      if (ua !== ub) return ua ? -1 : 1;
      return String(b.session.updatedAt || "").localeCompare(String(a.session.updatedAt || ""));
    });
  }, [devices, sessionsByDevice, activeDevice?.deviceId, sessions, approvalsByDevice, presence, revokedDeviceIds]);

  // Refresh automation unread badge lightly when active device comes online
  useEffect(() => {
    if (!client || !activeDevice || !activeOnline) return;
    let cancelled = false;
    void client
      .call<{ unreadCount?: number }>(activeDevice.deviceId, "automation.list", {}, 6_000)
      .then((res) => {
        if (!cancelled && typeof res?.unreadCount === "number") {
          setAutomationsUnreadCount(res.unreadCount);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, activeDevice?.deviceId, activeOnline]);

  // Sync native iOS icon badge count (approvals + unread automations)
  useEffect(() => {
    if (!isNativeIOSApp()) return;
    const totalApprovals = Object.values(approvalsByDevice).reduce(
      (acc, list) => acc + list.length,
      0
    );
    syncNativeBadgeCount(totalApprovals + automationsUnreadCount);
  }, [approvalsByDevice, automationsUnreadCount]);

  // Handle iOS native v2.0 events (quick actions, shared files/text, notification actions)
  useEffect(() => {
    if (!isNativeIOSApp()) return;
    const handleShortcut = (ev: NativeShortcutEvent) => {
      if (ev.shortcut === "automations") {
        setAutomationsOpen(true);
      } else if (ev.shortcut === "new_chat" || ev.shortcut === "voice_task") {
        handleStartNewDraft(
          currentProjectDir || deviceInfo?.defaultCwd || ".",
          activeSession?.projectId ?? draftTarget?.projectId,
          activeSession?.projectName ?? draftTarget?.projectName
        );
        if (ev.shortcut === "voice_task") {
          setVoiceTriggerSeq((n) => n + 1);
        }
      }
    };
    const handleShared = (ev: NativeSharedPayloadEvent & { error?: string }) => {
      if (ev.error) {
        showToast(ev.error);
        return;
      }
      const piece = [ev.text, ev.url].filter(Boolean).join("\n");
      if (!piece && !ev.fileName) return;
      if (!activeSessionId) {
        handleStartNewDraft(currentProjectDir || deviceInfo?.defaultCwd || ".");
      }
      const payloadId = ++shareSeqRef.current;
      if (ev.fileName && ev.dataBase64) {
        const isImg = /^image\//i.test(ev.mimeType || "");
        if (isImg) {
          setIncomingSharePayload({
            id: payloadId,
            text: piece || undefined,
            images: [
              {
                name: ev.fileName,
                mimeType: ev.mimeType || "image/png",
                dataBase64: ev.dataBase64
              }
            ]
          });
        } else {
          setIncomingSharePayload({
            id: payloadId,
            text: piece || undefined,
            attachments: [
              {
                name: ev.fileName,
                mimeType: ev.mimeType || "application/octet-stream",
                content: "",
                dataBase64: ev.dataBase64,
                size: Math.floor((ev.dataBase64.length * 3) / 4)
              }
            ]
          });
        }
      } else {
        setIncomingSharePayload({ id: payloadId, text: piece });
      }
      showToast("已带入系统分享内容");
    };
    const handleNotif = (ev: NativeNotificationActionEvent) => {
      if (ev.action === "OPEN" && ev.sessionId) {
        const targetDev = ev.deviceId || activeDevice?.deviceId;
        if (targetDev && targetDev !== activeDevice?.deviceId) {
          handleSwitchDevice(targetDev);
        }
        const hit =
          (targetDev ? sessionsByDevice[targetDev] : sessions)?.find(
            (s) => s.sessionId === ev.sessionId
          );
        if (hit && targetDev) {
          void handleSelectSession(hit, targetDev);
        }
        return;
      }
      if (!client || !ev.deviceId) return;
      if (ev.action === "APPROVE_ONCE" && ev.requestId) {
        const reqObj = (approvalsByDevice[ev.deviceId] ?? []).find(
          (a) => a.requestId === ev.requestId
        );
        const allowOpt =
          reqObj?.options.find((o) => o.kind === "allow_once") ??
          reqObj?.options.find((o) => o.kind?.startsWith("allow")) ??
          reqObj?.options[0];
        if (!allowOpt) {
          showToast("审批选项已失效，请打开会话处理");
          return;
        }
        void client
          .call<{ ok?: boolean }>(ev.deviceId, "permission.respond", {
            requestId: ev.requestId,
            optionId: allowOpt.optionId
          })
          .then((res) => {
            removeApproval(ev.deviceId!, ev.requestId!);
            showToast(res?.ok === false ? "该审批请求已过期或已处理" : "已通过通知栏允许一次");
          })
          .catch((err) => {
            showToast(err instanceof Error ? err.message : "通知栏批准失败");
          });
      } else if (ev.action === "DENY" && ev.requestId) {
        void client
          .call<{ ok?: boolean }>(ev.deviceId, "permission.respond", {
            requestId: ev.requestId,
            optionId: null
          })
          .then((res) => {
            removeApproval(ev.deviceId!, ev.requestId!);
            showToast(res?.ok === false ? "该审批请求已过期或已处理" : "已通过通知栏拒绝");
          })
          .catch((err) => {
            showToast(err instanceof Error ? err.message : "通知栏拒绝失败");
          });
      } else if (ev.action === "REPLY_TEXT" && ev.replyText && ev.sessionId) {
        const targetDev = ev.deviceId;
        const targetSid = ev.sessionId;
        const reply = ev.replyText;
        const rejectFirst = ev.requestId
          ? client
              .call<{ ok?: boolean }>(targetDev, "permission.respond", {
                requestId: ev.requestId,
                optionId: null
              })
              .then(() => removeApproval(targetDev, ev.requestId!))
              .catch(() => undefined)
          : Promise.resolve();
        void rejectFirst
          .then(() =>
            client.call(targetDev, "session.prompt", {
              sessionId: targetSid,
              text: reply
            })
          )
          .then(() => showToast("已从通知栏发送替代指令"))
          .catch((err) => {
            showToast(err instanceof Error ? err.message : "通知栏回复发送失败");
          });
      }
    };
    const offShortcut = subscribeNativeEvent<NativeShortcutEvent>("agy:native-shortcut", handleShortcut);
    const offShared = subscribeNativeEvent<NativeSharedPayloadEvent>("agy:native-shared-payload", handleShared);
    const offNotif = subscribeNativeEvent<NativeNotificationActionEvent>("agy:native-notification-action", handleNotif);
    if (client) {
      void consumePendingNativeEvents().then((events) => {
        for (const ev of events) {
          if (ev.type === "shortcut") handleShortcut(ev);
          else if (ev.type === "shared") handleShared(ev);
          else if (ev.type === "notification_action") handleNotif(ev);
        }
      });
    }
    return () => {
      offShortcut();
      offShared();
      offNotif();
    };
  }, [client, activeDevice, activeSessionId, activeSession, draftTarget, deviceInfo, approvalsByDevice, sessionsByDevice, sessions]);

  async function handleSteerPrompt(
    steerText: string,
    steerImages: PromptImage[],
    steerAttachments?: PromptFileAttachment[]
  ): Promise<boolean> {
    if (!client || !activeDevice || !activeSessionId) {
      showToast("请先打开一个正在执行的对话");
      return false;
    }
    try {
      const res = await client.call<{ steered?: boolean; reason?: string }>(
        activeDevice.deviceId,
        "session.steer",
        {
          sessionId: activeSessionId,
          text: steerText,
          images: steerImages,
          attachments: steerAttachments,
          cwd: currentProjectDir || deviceInfo?.defaultCwd || "."
        },
        15_000
      );
      if (res?.steered) {
        showToast("已按新指令实时纠偏");
        return true;
      }
      showToast(res?.reason || "当前暂不支持实时纠偏，已保留输入内容");
      return false;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (/unknown rpc method/i.test(msg)) {
        // Explicit compatibility fallback ONLY for older daemon builds without session.steer
        const cancelled = await handleCancelTurn();
        if (!cancelled) return false;
        await new Promise((r) => setTimeout(r, 400));
        const sent = await handleSendPrompt(steerText, steerImages, steerAttachments);
        return Boolean(sent);
      }
      showToast(msg || "实时纠偏未确认送达，已保留输入内容");
      return false;
    }
  }

  async function handleSteerQueuedPrompt(id: string) {
    const key = activeQueueKey();
    if (!key || pushingQueueId) return;
    const list = queuedPromptsRef.current[key] ?? [];
    const item = list.find((q) => q.id === id);
    if (!item) return;

    setPushingQueueId(id);
    mutatedQueueKeysRef.current.add(key);
    const remaining = list.filter((q) => q.id !== id);
    const nextQueues = { ...queuedPromptsRef.current };
    if (remaining.length === 0) delete nextQueues[key];
    else nextQueues[key] = remaining;
    queuedPromptsRef.current = nextQueues;
    setQueuedPromptsByKey(nextQueues);
    persistSessionQueue(key, remaining, Boolean(queuePausedRef.current[key]));

    try {
      const ok = await handleSteerPrompt(item.text, item.images, item.attachments);
      if (!ok) {
        const cur = (queuedPromptsRef.current[key] ?? []).filter((q) => q.id !== item.id);
        const restored = [item, ...cur];
        const rq = { ...queuedPromptsRef.current, [key]: restored };
        queuedPromptsRef.current = rq;
        setQueuedPromptsByKey(rq);
        persistSessionQueue(key, restored, Boolean(queuePausedRef.current[key]));
      }
    } finally {
      setPushingQueueId(null);
    }
  }

  function persistBestOfN(next: typeof bestOfNGroups) {
    setBestOfNGroups(next);
    try {
      window.localStorage.setItem("agy_link_bestofn_v1", JSON.stringify(next.slice(0, 20)));
    } catch {
      // ignore
    }
  }

  async function handleLaunchBestOfN(params: {
    prompt: string;
    count: 2 | 3;
    hints: string[];
    baseBranch: string;
  }) {
    if (!client || !activeDevice || !activeOnline) {
      throw new Error("当前电脑不在线，无法启动多方案并行");
    }
    const devId = activeDevice.deviceId;
    const baseCwd = currentProjectDir || deviceInfo?.defaultCwd || ".";
    const stamp = Date.now().toString(36).slice(-5);
    const variants: Array<{ sessionId: string; label: string; branch: string; hint?: string }> = [];
    const failedLabels: string[] = [];

    for (let i = 0; i < params.count; i++) {
      const label = `方案 ${String.fromCharCode(65 + i)}`;
      const branch = `bestof-${stamp}-${String.fromCharCode(97 + i)}`;
      const hint = params.hints[i] || "";
      try {
        const wt = await client.call<{
          path: string;
          branch: string;
          projectId?: string;
          projectName?: string;
        }>(
          devId,
          "workspace.gitWorktreeAdd",
          { path: baseCwd, baseBranch: params.baseBranch || "HEAD", newBranch: branch },
          25_000
        );
        const created = await client.call<{
          config?: SessionConfigState;
          cwd?: string;
        }>(
          devId,
          "session.create",
          {
            cwd: wt.path,
            projectId: wt.projectId,
            projectName: wt.projectName
          },
          20_000
        );
        const newSid = created?.config?.sessionId;
        if (!newSid) {
          throw new Error("创建方案会话未返回有效编号");
        }
        const fullPrompt = hint
          ? `【${label} · ${hint}】\n${params.prompt}`
          : params.prompt;
        await client.call(
          devId,
          "session.prompt",
          { sessionId: newSid, text: fullPrompt, cwd: wt.path },
          30_000
        );
        variants.push({ sessionId: newSid, label, branch: wt.branch, hint });
      } catch {
        failedLabels.push(label);
      }
    }

    if (variants.length === 0) {
      throw new Error("所有并行方案均启动失败，请确认当前目录为已初始化的代码仓库");
    }

    const group = {
      id: `bon-${stamp}`,
      deviceId: devId,
      prompt: params.prompt,
      variants
    };
    persistBestOfN([group, ...bestOfNGroups]);
    refreshSessionsOnly(devId);
    showToast(
      failedLabels.length > 0
        ? `已启动 ${variants.length} 个方案（${failedLabels.join("、")} 启动失败）`
        : `已启动 ${variants.length} 个隔离方案并行执行`
    );
    const first = variants[0];
    if (first) {
      const existing = sessionsRef.current.find((s) => s.sessionId === first.sessionId);
      const summary: SessionSummary = existing ?? {
        sessionId: first.sessionId,
        title: `${first.label} · ${params.prompt.slice(0, 24)}`,
        cwd: baseCwd,
        updatedAt: new Date().toISOString(),
        running: true,
        source: "acp",
        meta: { sessionId: first.sessionId }
      };
      void handleSelectSession(summary, devId);
    }
  }

  const activeBestOfNGroup = useMemo(() => {
    if (!activeSessionId) return null;
    return (
      bestOfNGroups.find((g) => g.variants.some((v) => v.sessionId === activeSessionId)) ?? null
    );
  }, [bestOfNGroups, activeSessionId]);

  function handleOpenHistorySession(idPrefix: string) {
    const clean = idPrefix.trim().toLowerCase();
    if (!clean) return;
    const localHits = sessions.filter((s) => s.sessionId.toLowerCase().startsWith(clean));
    if (localHits.length === 1) {
      void handleSelectSession(localHits[0]!);
      return;
    }
    if (localHits.length > 1) {
      showToast("匹配到多个历史对话，请从对话列表精确打开");
      return;
    }
    const crossHits: Array<{ devId: string; session: SessionSummary }> = [];
    for (const [devId, list] of Object.entries(sessionsByDevice)) {
      for (const s of list) {
        if (s.sessionId.toLowerCase().startsWith(clean)) {
          crossHits.push({ devId, session: s });
        }
      }
    }
    if (crossHits.length === 1) {
      const hit = crossHits[0]!;
      if (hit.devId !== activeDevice?.deviceId) handleSwitchDevice(hit.devId);
      void handleSelectSession(hit.session, hit.devId);
      return;
    }
    if (crossHits.length > 1) {
      showToast("匹配到多个历史对话，请从对话列表精确打开");
      return;
    }
    showToast("未在当前列表中找到对应历史对话");
  }

  async function handleResumeBrainSession() {
    if (!client || !activeDevice || !activeSession) return;
    const devId = activeDevice.deviceId;
    const reqEpoch = contextEpochRef.current;
    const sid = activeSession.sessionId;
    try {
      await client.call(devId, "brain.unwatch", { sessionId: sid });
      const res = await client.call<{ config: SessionConfigState; watching?: boolean }>(
        devId,
        "session.load",
        { sessionId: sid, cwd: activeSession.cwd }
      );
      if (
        activeDeviceIdRef.current !== devId ||
        contextEpochRef.current !== reqEpoch ||
        activeSessionRef.current !== sid
      ) {
        return;
      }
      sessionConfigRef.current = res.config;
      setSessionConfig(res.config);
      if (res.watching) {
        watchedSessionRef.current = sid;
      } else {
        void startBackgroundWatch(devId, sid, sessionLoadSeqRef.current);
      }
      setSessions((prev) =>
        prev.map((s) => (s.sessionId === sid ? { ...s, source: "both" } : s))
      );
      showToast("已接力到手机端，现在可以直接发指令");
    } catch (err) {
      if (
        activeDeviceIdRef.current === devId &&
        contextEpochRef.current === reqEpoch &&
        activeSessionRef.current === sid
      ) {
        showToast(err instanceof Error ? err.message : "接力会话失败，请重试");
      }
    }
  }

  async function handleUpdateMeta(sessionId: string, patch: Partial<SessionMeta>) {
    if (!client || !activeDevice) return;
    const devId = activeDevice.deviceId;
    const reqEpoch = contextEpochRef.current;

    // Scoped per-session, per-field optimistic UI update & version tracking
    const optimistic = applyOptimisticSessionMetaPatch(
      sessionsRef.current,
      metaMutationTrackerRef.current,
      devId,
      sessionId,
      patch
    );
    const token = optimistic.token;
    sessionsRef.current = optimistic.sessions;
    setSessions(optimistic.sessions);

    try {
      const res = await client.call<{ meta: SessionMeta }>(
        devId,
        "session.meta.update",
        { sessionId, patch }
      );
      if (
        activeDeviceIdRef.current !== devId ||
        contextEpochRef.current !== reqEpoch
      ) {
        return;
      }
      setSessions((prev) => {
        const next = commitSessionMetaMutationSuccess(
          prev,
          metaMutationTrackerRef.current,
          token,
          patch,
          res.meta
        );
        sessionsRef.current = next;
        saveCachedDevice(devId, { sessions: next });
        return next;
      });

      if (patch.markedAsUnread === true) showToast("已标记为未读");
      else if (patch.markedAsUnread === false) showToast("已标记为已读");
      else if (typeof patch.customTitle === "string") {
        showToast(patch.customTitle.trim() ? "已重命名对话" : "已恢复默认标题");
        refreshSessionsOnly(devId);
      } else if (patch.archived === true) showToast("已归档对话");
      else if (patch.archived === false) showToast("已恢复对话");
      else if (patch.pinned === true) showToast("已置顶对话");
      else if (patch.pinned === false) showToast("已取消置顶");
      else if (patch.starred === true) showToast("已收藏对话");
      else if (patch.starred === false) showToast("已取消收藏");
    } catch (err) {
      if (
        activeDeviceIdRef.current === devId &&
        contextEpochRef.current === reqEpoch
      ) {
        setSessions((prev) => {
          const next = rollbackOptimisticSessionMetaPatch(
            prev,
            metaMutationTrackerRef.current,
            token
          );
          sessionsRef.current = next;
          saveCachedDevice(devId, { sessions: next });
          return next;
        });
      }
      showToast(err instanceof Error ? err.message : "更新会话状态失败");
    }
  }

  async function handleDeleteSession(sessionId: string) {
    if (!client || !activeDevice) return;
    const devId = activeDevice.deviceId;
    const reqEpoch = contextEpochRef.current;
    try {
      await client.call<{ deleted: boolean; via?: string }>(
        devId,
        "session.delete",
        { sessionId }
      );
      if (
        activeDeviceIdRef.current !== devId ||
        contextEpochRef.current !== reqEpoch
      ) {
        return;
      }
      if (watchedSessionRef.current === sessionId) {
        watchedSessionRef.current = null;
      }
      setSessions((prev) => {
        const next = prev.filter((s) => s.sessionId !== sessionId);
        saveCachedDevice(devId, {
          sessions: next,
          ...(activeSessionRef.current === sessionId ? { lastSessionId: null } : {})
        });
        return next;
      });
      void deleteCachedSession(devId, sessionId);
      const qKey = `${devId}::${sessionId}`;
      mutatedQueueKeysRef.current.add(qKey);
      clearComposerDraft(qKey);
      removeAutoDrainKeys(autoDrainMachineRef.current, qKey);
      persistSessionQueue(qKey, [], false);
      if (qKey in queuedPromptsRef.current) {
        const nextQueues = { ...queuedPromptsRef.current };
        delete nextQueues[qKey];
        queuedPromptsRef.current = nextQueues;
        setQueuedPromptsByKey(nextQueues);
      }
      if (qKey in queuePausedRef.current) {
        const nextPaused = { ...queuePausedRef.current };
        delete nextPaused[qKey];
        queuePausedRef.current = nextPaused;
        setQueuePausedByKey(nextPaused);
      }
      if (activeSessionRef.current === sessionId) {
        mobileViewRef.current = "list";
        persistLastMobileView("list");
        setMobileView("list");
        pendingOnlineSyncRef.current = null;
        updateLoadingSession(false);
        setSyncingSession(false);
        setParentSessionReturn(null);
        setSideQuestionTitle(null);
        activateSessionContext({
          deviceId: devId,
          sessionId: null,
          messages: [],
          config: buildDraftSessionConfig(
            devId,
            sessionConfigRef.current,
            deviceInfoRef.current?.availableModels ?? [],
            skillsRef.current
          ),
          running: false,
          resetInspector: true
        });
      }
      showToast("已永久删除对话");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "删除对话失败");
    }
  }

  async function handleQuickScreenshot() {
    if (!client || !activeDevice) return;
    const devId = activeDevice.deviceId;
    const reqEpoch = contextEpochRef.current;
    handleOpenScreenTab();
    setLoadingScreenShot(true);
    try {
      const shot = await client.call<{
        mimeType: string;
        dataBase64: string;
        capturedAt: string;
      }>(devId, "screen.capture", {}, 20_000);
      if (
        activeDeviceIdRef.current !== devId ||
        contextEpochRef.current !== reqEpoch
      ) {
        return;
      }
      setScreenShot(shot);
      showToast("已截取最新桌面画面");
    } catch (err) {
      if (
        activeDeviceIdRef.current === devId &&
        contextEpochRef.current === reqEpoch
      ) {
        showToast(err instanceof Error ? err.message : "截屏失败");
      }
    } finally {
      setLoadingScreenShot(false);
    }
  }

  function activeQueueKey(): string | null {
    if (!activeDevice) return null;
    return `${activeDevice.deviceId}::${activeSessionId ?? "__draft__"}`;
  }

  function handleEnqueuePrompt(
    text: string,
    images: PromptImage[],
    attachments?: PromptFileAttachment[]
  ) {
    const key = activeQueueKey();
    if (!key) return;
    if (!text.trim() && images.length === 0 && !(attachments && attachments.length > 0)) return;
    const item: QueuedPromptItem = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      text,
      images,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      createdAt: new Date().toISOString()
    };
    mutatedQueueKeysRef.current.add(key);
    const nextItems = [...(queuedPromptsRef.current[key] ?? []), item];
    const nextQueues = { ...queuedPromptsRef.current, [key]: nextItems };
    queuedPromptsRef.current = nextQueues;
    setQueuedPromptsByKey(nextQueues);
    persistSessionQueue(key, nextItems, Boolean(queuePausedRef.current[key]));
    if (activeSessionRef.current && activeDevice) {
      saveCachedDevice(activeDevice.deviceId, { lastSessionId: activeSessionRef.current });
      flushActiveSessionToCache();
    }
    showToast("已加入等待队列，可随时点击「推入」提前发送");
  }

  function handleUpdateQueuedPrompt(id: string, nextText: string) {
    const key = activeQueueKey();
    if (!key) return;
    const list = queuedPromptsRef.current[key] ?? [];
    if (!list.some((it) => it.id === id)) return;
    mutatedQueueKeysRef.current.add(key);
    const nextItems = list.map((it) => (it.id === id ? { ...it, text: nextText } : it));
    const nextQueues = { ...queuedPromptsRef.current, [key]: nextItems };
    queuedPromptsRef.current = nextQueues;
    setQueuedPromptsByKey(nextQueues);
    persistSessionQueue(key, nextItems, Boolean(queuePausedRef.current[key]));
    showToast("已更新队列消息");
  }

  function handleRemoveQueuedPrompt(id: string) {
    const key = activeQueueKey();
    if (!key) return;
    mutatedQueueKeysRef.current.add(key);
    const nextItems = (queuedPromptsRef.current[key] ?? []).filter((item) => item.id !== id);
    const nextQueues = { ...queuedPromptsRef.current };
    if (nextItems.length === 0) delete nextQueues[key];
    else nextQueues[key] = nextItems;
    queuedPromptsRef.current = nextQueues;
    setQueuedPromptsByKey(nextQueues);

    let nextPausedFlag = Boolean(queuePausedRef.current[key]);
    if (nextItems.length === 0 && nextPausedFlag) {
      nextPausedFlag = false;
      const nextPaused = { ...queuePausedRef.current };
      delete nextPaused[key];
      queuePausedRef.current = nextPaused;
      setQueuePausedByKey(nextPaused);
    }
    persistSessionQueue(key, nextItems, nextPausedFlag);
  }

  function handleClearQueuedPrompts() {
    const key = activeQueueKey();
    if (!key) return;
    mutatedQueueKeysRef.current.add(key);
    const nextQueues = { ...queuedPromptsRef.current };
    delete nextQueues[key];
    queuedPromptsRef.current = nextQueues;
    setQueuedPromptsByKey(nextQueues);

    if (queuePausedRef.current[key]) {
      const nextPaused = { ...queuePausedRef.current };
      delete nextPaused[key];
      queuePausedRef.current = nextPaused;
      setQueuePausedByKey(nextPaused);
    }
    persistSessionQueue(key, [], false);
  }

  async function handlePushQueuedPrompt(id: string, explicitQueueKey?: string) {
    const originQueueKey = explicitQueueKey ?? activeQueueKey();
    if (!originQueueKey || pushingQueueId) return;
    const list = queuedPromptsRef.current[originQueueKey] ?? [];
    const target = list.find((item) => item.id === id);
    if (!target) return;

    setPushingQueueId(id);
    mutatedQueueKeysRef.current.add(originQueueKey);
    const remaining = list.filter((item) => item.id !== id);
    const nextQueues = { ...queuedPromptsRef.current };
    if (remaining.length === 0) delete nextQueues[originQueueKey];
    else nextQueues[originQueueKey] = remaining;
    queuedPromptsRef.current = nextQueues;
    setQueuedPromptsByKey(nextQueues);

    if (queuePausedRef.current[originQueueKey]) {
      const nextPaused = { ...queuePausedRef.current };
      delete nextPaused[originQueueKey];
      queuePausedRef.current = nextPaused;
      setQueuePausedByKey(nextPaused);
    }
    persistSessionQueue(originQueueKey, remaining, false);

    const restoreToOriginHead = () => {
      const existing = (queuedPromptsRef.current[originQueueKey] ?? []).filter(
        (item) => item.id !== target.id
      );
      const restored = [target, ...existing];
      const restoredQueues = { ...queuedPromptsRef.current, [originQueueKey]: restored };
      queuedPromptsRef.current = restoredQueues;
      setQueuedPromptsByKey(restoredQueues);
      persistSessionQueue(
        originQueueKey,
        restored,
        Boolean(queuePausedRef.current[originQueueKey])
      );
    };

    try {
      const sent = await handleSendPrompt(target.text, target.images, target.attachments);
      if (!sent) {
        restoreToOriginHead();
        return;
      }
      showToast("已推入当前对话");
    } catch (err) {
      restoreToOriginHead();
      showToast(err instanceof Error ? err.message : "推入消息失败");
    } finally {
      setPushingQueueId(null);
    }
  }

  function handleResumeQueueAutoDrain() {
    const key = activeQueueKey();
    if (!key) return;
    mutatedQueueKeysRef.current.add(key);
    if (queuePausedRef.current[key]) {
      const nextPaused = { ...queuePausedRef.current };
      delete nextPaused[key];
      queuePausedRef.current = nextPaused;
      setQueuePausedByKey(nextPaused);
    }
    const list = queuedPromptsRef.current[key] ?? [];
    persistSessionQueue(key, list, false);
    const isNowRunning = running || Boolean(activeSession?.running);
    if (!isNowRunning && list.length > 0 && activeOnline && !loadingSession) {
      void handlePushQueuedPrompt(list[0].id, key);
    }
  }

  // Auto-drain the head queued message when the current turn transitions running -> idle
  const effectiveRunningNow = running || Boolean(activeSession?.running);
  // A missed turn_start (e.g. after reconnect) should not pin "accepted" forever.
  useEffect(() => {
    if (receipt && receipt.phase !== "sending" &&
        (activeSession?.running || (receipt.phase === "accepted" && !effectiveRunningNow))) {
      dispatchReceipt({ type: "clear" });
    }
  }, [receipt, effectiveRunningNow, activeSession?.running]);
  const currentQueueKey = activeDevice
    ? `${activeDevice.deviceId}::${activeSessionId ?? "__draft__"}`
    : null;
  const currentQueue = currentQueueKey ? (queuedPromptsByKey[currentQueueKey] ?? []) : [];
  const currentQueuePaused = currentQueueKey ? Boolean(queuePausedByKey[currentQueueKey]) : false;

  useEffect(() => {
    syncSessionsRunningForAutoDrain(
      autoDrainMachineRef.current,
      activeDevice?.deviceId,
      sessions,
      queuedPromptsByKey,
      queuePausedByKey,
      currentQueueKey
    );
    const decision = evaluateQueueAutoDrain(autoDrainMachineRef.current, {
      currentQueueKey,
      effectiveRunningNow,
      queueLength: currentQueue.length,
      queuePaused: currentQueuePaused,
      activeOnline,
      loadingSession,
      autoDraining: autoDrainingRef.current,
      headItemId: currentQueue[0]?.id ?? null
    });
    if (!decision.shouldScheduleDrain || !decision.targetQueueKey || !decision.targetItemId) {
      return;
    }
    const targetKey = decision.targetQueueKey;
    const timer = window.setTimeout(() => {
      if (autoDrainingRef.current) return;
      const latestList = queuedPromptsRef.current[targetKey] ?? [];
      if (latestList.length === 0 || queuePausedRef.current[targetKey]) {
        consumeArmedQueueAutoDrain(autoDrainMachineRef.current, targetKey);
        return;
      }
      const liveKey = activeDeviceIdRef.current
        ? `${activeDeviceIdRef.current}::${activeSessionRef.current ?? "__draft__"}`
        : null;
      if (liveKey !== targetKey) {
        return;
      }
      consumeArmedQueueAutoDrain(autoDrainMachineRef.current, targetKey);
      autoDrainingRef.current = true;
      void handlePushQueuedPrompt(latestList[0]!.id, targetKey).finally(() => {
        autoDrainingRef.current = false;
      });
    }, 280);
    return () => window.clearTimeout(timer);
  }, [
    activeDevice?.deviceId,
    sessions,
    queuedPromptsByKey,
    queuePausedByKey,
    effectiveRunningNow,
    currentQueueKey,
    currentQueue,
    currentQueuePaused,
    activeOnline,
    loadingSession
  ]);

  function handleRemoveDevice(deviceId: string) {
    setActivityIndex(prev => reconcileActivity(prev, deviceId, []));
    clearDeviceRevoked(deviceId);
    clearApprovals(deviceId);
    clearDeviceKeyCache(deviceId);
    void clearDeviceCache(deviceId);
    const prefix = `${deviceId}::`;
    clearComposerDraftsByPrefix(prefix);
    removeAutoDrainKeys(autoDrainMachineRef.current, (k) => k.startsWith(prefix));
    const nextQueues: Record<string, QueuedPromptItem[]> = {};
    for (const [k, v] of Object.entries(queuedPromptsRef.current)) {
      if (k.startsWith(prefix)) mutatedQueueKeysRef.current.add(k);
      else nextQueues[k] = v;
    }
    queuedPromptsRef.current = nextQueues;
    setQueuedPromptsByKey(nextQueues);
    const nextPaused: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(queuePausedRef.current)) {
      if (!k.startsWith(prefix)) nextPaused[k] = v;
    }
    queuePausedRef.current = nextPaused;
    setQueuePausedByKey(nextPaused);
    setDevices((prev) => {
      const next = prev.filter((d) => d.deviceId !== deviceId);
      savePairedDevices(next);
      return next;
    });
    if (activeDeviceId === deviceId) {
      deviceRefreshSeqRef.current++;
      resetWorkspaceAndInspector();
      setActiveDevId(null);
      setActiveDeviceId(null);
      dispatchReceipt({ type: "clear" });
      setActiveSessionId(null);
      setMessages([]);
    }
    showToast("已解绑该电脑");
  }

  async function handleRevokeAllDevices() {
    const snapshot = [...devices];
    await Promise.allSettled(
      snapshot.map(async (d) => {
        if (client && presence[d.deviceId]?.online && !revokedDeviceIds.includes(d.deviceId)) {
          await client.call(d.deviceId, "push.unsubscribe", { endpoint: null }, 3000).catch(() => undefined);
        }
      })
    );
    for (const d of snapshot) {
      setActivityIndex((prev) => reconcileActivity(prev, d.deviceId, []));
      clearDeviceRevoked(d.deviceId);
      clearApprovals(d.deviceId);
      clearDeviceKeyCache(d.deviceId);
      void clearDeviceCache(d.deviceId);
      clearComposerDraftsByPrefix(`${d.deviceId}::`);
    }
    removeAutoDrainKeys(autoDrainMachineRef.current, () => true);
    for (const k of Object.keys(queuedPromptsRef.current)) {
      mutatedQueueKeysRef.current.add(k);
    }
    queuedPromptsRef.current = {};
    setQueuedPromptsByKey({});
    queuePausedRef.current = {};
    setQueuePausedByKey({});
    deviceRefreshSeqRef.current++;
    resetWorkspaceAndInspector();
    setDevices([]);
    savePairedDevices([]);
    setActiveDevId(null);
    setActiveDeviceId(null);
    dispatchReceipt({ type: "clear" });
    setActiveSessionId(null);
    setMessages([]);
    setDevicesOpen(false);
    showToast("已清除本机全部电脑授权");
  }

  async function refreshGitDiff(overrideCwd?: string) {
    if (!client || !activeDevice || !activeOnline) return;
    const targetCwd =
      overrideCwd ||
      activeSession?.projectPath ||
      activeSession?.cwd ||
      deviceInfo?.defaultCwd ||
      ".";
    const reqSeq = ++gitDiffReqSeq.current;
    setGitDiffState((prev) => ({ ...prev, loading: true }));
    try {
      const res = await client.call<{
        isGitRepo: boolean;
        branch: string;
        statusLines: string[];
        diff: string;
      }>(activeDevice.deviceId, "workspace.gitDiff", { path: targetCwd });
      if (gitDiffReqSeq.current !== reqSeq) return;
      const parsed = parseUnifiedGitDiff(res.diff, targetCwd);
      setGitDiffState((prev) => ({
        branch: res.isGitRepo ? res.branch : "非 Git 仓库",
        files: parsed,
        loading: false,
        nonce: prev.nonce + 1
      }));
    } catch {
      if (gitDiffReqSeq.current !== reqSeq) return;
      setGitDiffState((prev) => ({ ...prev, loading: false }));
    }
  }

  function handleOpenScreenTab() {
    setInspectorTabs((prev) => {
      if (prev.some((t) => t.id === "screen")) {
        return prev.filter((t) => t.id !== "picker");
      }
      return [...prev.filter((t) => t.id !== "picker"), { id: "screen", kind: "screen", title: "桌面屏幕" }];
    });
    setActiveInspectorTabId("screen");
    setInspectorSnap((s) => (s === "closed" ? "half" : s));
  }

  function handleOpenTurnReview(
    messageId: string,
    label: string,
    files: TurnFileChange[]
  ) {
    setInspectorTabs((prev) => {
      const existingIdx = prev.findIndex((t) => t.id === "review");
      const nextReview: InspectorTab = {
        id: "review",
        kind: "review",
        title: "Review",
        turnFilter: { messageId, label, files }
      };
      if (existingIdx >= 0) {
        const copy = [...prev];
        copy[existingIdx] = nextReview;
        return copy;
      }
      return [nextReview, ...prev];
    });
    setActiveInspectorTabId("review");
    setInspectorSnap((s) => (s === "closed" ? "half" : s));
  }

  function handleOpenWorkspaceReview() {
    setInspectorTabs((prev) => {
      const existingIdx = prev.findIndex((t) => t.id === "review");
      const nextReview: InspectorTab = {
        id: "review",
        kind: "review",
        title: "Review",
        turnFilter: null
      };
      if (existingIdx >= 0) {
        const copy = [...prev];
        copy[existingIdx] = nextReview;
        return copy;
      }
      return [nextReview, ...prev];
    });
    setActiveInspectorTabId("review");
    setInspectorSnap((s) => (s === "closed" ? "half" : s));
    void refreshGitDiff();
  }

  function handleSelectTurnFilter(messageId: string) {
    const targetMsg = messages.find((m) => m.id === messageId);
    if (!targetMsg) return;
    const files =
      targetMsg.fileChanges && targetMsg.fileChanges.length > 0
        ? targetMsg.fileChanges
        : extractLiveTurnFileChanges(targetMsg.toolCalls, activeProjectDirRef.current);
    const label = targetMsg.promptPreview || activeSession?.title || "本轮代码变更";
    handleOpenTurnReview(messageId, label, files);
  }

  function handleClearTurnFilter() {
    setInspectorTabs((prev) =>
      prev.map((t) =>
        t.id === "review" && t.kind === "review"
          ? { ...t, turnFilter: null }
          : t
      )
    );
    void refreshGitDiff();
  }

  function handleOpenOverviewTab() {
    if (!activeSessionId) {
      showToast("请先打开一个会话再查看概览");
      return;
    }
    setInspectorTabs((prev) => {
      if (prev.some((t) => t.id === "overview")) return prev;
      return [{ id: "overview", kind: "overview", title: "Overview" }, ...prev];
    });
    setActiveInspectorTabId("overview");
    setInspectorSnap((s) => (s === "closed" ? "half" : s));
  }

  function handleOpenSubsessionTab(
    sessionId: string,
    title: string,
    sessionKind: "subagent" | "side_question",
    subtitle?: string
  ) {
    const tabId = `sub:${sessionId}`;
    const cleanTitle = title.trim() || sessionId.slice(0, 8);
    setInspectorTabs((prev) => {
      const nextTab: InspectorTab = {
        id: tabId,
        kind: "subsession",
        title: cleanTitle,
        subtitle,
        sessionId,
        sessionKind
      };
      const idx = prev.findIndex((t) => t.id === tabId);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = nextTab;
        return copy;
      }
      return [...prev, nextTab];
    });
    setActiveInspectorTabId(tabId);
    setInspectorSnap((s) => (s === "closed" ? "half" : s));
  }

  async function handleAskSideQuestion(
    question: string,
    images: PromptImage[],
    attachments?: PromptFileAttachment[]
  ): Promise<boolean> {
    if (!client || !activeDevice) {
      throw new Error("设备未连接，请先连接或选择一台设备");
    }
    const cleanQ = question.trim();
    const validAttachments = attachments ?? [];
    if (!cleanQ && images.length === 0 && validAttachments.length === 0) return false;
    const devId = activeDevice.deviceId;
    const parentSid = activeSessionRef.current;
    const reqEpoch = contextEpochRef.current;
    const cwd =
      activeSession?.cwd ?? draftTarget?.cwd ?? deviceInfoRef.current?.defaultCwd ?? ".";
    const projectId = activeSession?.projectId ?? draftTarget?.projectId;
    const model = sessionConfigRef.current?.model;

    showToast("正在并行开启旁路快问...");
    const res = await client.call<{
      sessionId: string;
      title?: string;
      parentSessionId?: string;
      via?: string;
    }>(devId, "session.btw", {
      ...(parentSid ? { parentSessionId: parentSid } : {}),
      question: cleanQ,
      ...(images.length > 0 ? { images } : {}),
      ...(validAttachments.length > 0 ? { attachments: validAttachments } : {}),
      cwd,
      ...(projectId ? { projectId } : {}),
      ...(model ? { model } : {})
    });
    if (
      activeDeviceIdRef.current !== devId ||
      contextEpochRef.current !== reqEpoch ||
      activeSessionRef.current !== parentSid
    ) {
      showToast("旁路快问已在原对话启动，切回后可在概览查看");
      return true;
    }
    const sqTitle = res.title?.trim() || cleanQ.slice(0, 32) || "旁路快问";
    handleOpenSubsessionTab(
      res.sessionId,
      sqTitle,
      "side_question",
      parentSid ? "旁路分支提问 · 正在并行作答" : "旁路快问 · 正在并行作答"
    );
    setOverviewDirtyPulse((v) => v + 1);
    return true;
  }

  async function handleOpenSideQuestionInMain(
    sessionId: string,
    title: string,
    explicitParent?: { sessionId: string; title: string; cwd?: string }
  ) {
    if (!client || !activeDevice) return;
    openChatView();
    const devId = activeDevice.deviceId;
    const currentSid = activeSessionRef.current;
    const currentSummary = currentSid
      ? sessionsRef.current.find((s) => s.sessionId === currentSid) ?? null
      : null;
    const prevParent = explicitParent
      ? explicitParent
      : currentSid
        ? {
            sessionId: currentSid,
            title:
              currentSummary?.title ||
              (sideQuestionTitle?.sessionId === currentSid
                ? sideQuestionTitle.title
                : "原对话"),
            cwd: currentSummary?.cwd
          }
        : parentSessionReturn;

    flushActiveSessionToCache();
    pendingOnlineSyncRef.current = null;

    if (watchedSessionRef.current && watchedSessionRef.current !== sessionId) {
      void client
        .call(devId, "brain.unwatch", { sessionId: watchedSessionRef.current })
        .catch(() => undefined);
      watchedSessionRef.current = null;
    }

    let cached = getCachedSessionSync(devId, sessionId);
    const hasSyncCache = Boolean(cached && cached.messages.length > 0);
    setDraftTarget(null);
    draftConfigDirtyRef.current = false;
    if (prevParent && prevParent.sessionId !== sessionId) {
      setParentSessionReturn(prevParent);
    }
    setSideQuestionTitle({ sessionId, title });
    updateLoadingSession(false);
    setSyncingSession(hasSyncCache);

    const loadSeq = activateSessionContext({
      deviceId: devId,
      sessionId,
      messages: hasSyncCache && cached ? cached.messages : [],
      config: hasSyncCache && cached ? cached.config : null,
      running: false,
      resetInspector: true,
      hasMoreHistory: cached?.hasMoreHistory,
      oldestLineIdx: cached?.oldestLineIdx
    });

    if (!cached) {
      cached = await getCachedSession(devId, sessionId);
      if (
        sessionLoadSeqRef.current !== loadSeq ||
        activeDeviceIdRef.current !== devId ||
        activeSessionRef.current !== sessionId
      ) {
        return;
      }
      if (cached && cached.messages.length > 0) {
        commitActiveMessages(devId, sessionId, () => cached!.messages);
        sessionConfigRef.current = cached.config;
        setSessionConfig(cached.config);
        updateSessionHistoryState(sessionId, {
          hasMore: Boolean(cached.hasMoreHistory),
          oldestLineIdx: cached.oldestLineIdx ?? 0,
          loading: false
        });
      }
    }

    const hasCached = Boolean(cached && cached.messages.length > 0);
    if (hasCached) {
      updateLoadingSession(false);
      setSyncingSession(true);
    } else {
      updateLoadingSession(true);
      setSyncingSession(false);
    }

    const revKey = `${devId}::${sessionId}`;
    coldLoadInFlightByKeyRef.current.add(revKey);
    try {
      const revBeforeSide = latestChunkRevByKeyRef.current.get(revKey) ?? 0;
      watchedSessionRef.current = sessionId;
      const res = await client.call<{
        items: TranscriptItem[];
        config?: SessionConfigState;
        running?: boolean;
        watchToken?: string;
        snapshotRev?: number;
        hasMoreHistory?: boolean;
        oldestLineIdx?: number;
      }>(devId, "brain.watch", fastWatchParams(sessionId));
      if (
        sessionLoadSeqRef.current !== loadSeq ||
        activeDeviceIdRef.current !== devId ||
        activeSessionRef.current !== sessionId
      ) {
        if (res.watchToken) {
          void client
            .call(devId, "brain.unwatch", {
              sessionId,
              watchToken: res.watchToken
            })
            .catch(() => undefined);
        }
        return;
      }
      if (res.config) {
        sessionConfigRef.current = res.config;
        setSessionConfig(res.config);
      }
      if (typeof res.running === "boolean") {
        runningRef.current = res.running;
        setRunning(res.running);
      }
      updateSessionHistoryState(sessionId, {
        hasMore: Boolean(res.hasMoreHistory),
        oldestLineIdx: res.oldestLineIdx ?? 0,
        loading: false
      });
      const latestRevSide = latestChunkRevByKeyRef.current.get(revKey) ?? 0;
      const preserveNewerSide =
        latestRevSide > revBeforeSide &&
        typeof res.snapshotRev === "number" &&
        res.snapshotRev < latestRevSide;
      commitActiveMessages(devId, sessionId, (prevMsgs) =>
        preserveNewerSide ? upsertBrainTranscriptItems(prevMsgs, res.items) : res.items
      );
      dispatchSessionLoad({
        type: "sync-succeeded",
        deviceId: devId,
        sessionId,
        generation: loadSeq,
        hasReadableMessages: messagesRef.current.length > 0
      });
      saveCachedSession({
        deviceId: devId,
        sessionId,
        messages: messagesRef.current,
        config: res.config ?? cached?.config ?? null,
        hasMoreHistory: Boolean(res.hasMoreHistory),
        oldestLineIdx: res.oldestLineIdx ?? 0
      });
    } catch (err) {
      if (
        sessionLoadSeqRef.current !== loadSeq ||
        activeDeviceIdRef.current !== devId ||
        activeSessionRef.current !== sessionId
      ) {
        return;
      }
      dispatchSessionLoad({
        type: "sync-failed",
        deviceId: devId,
        sessionId,
        generation: loadSeq,
        online: activeOnlineRef.current,
        errorCode: "SIDE_LOAD_FAILED"
      });
      if (!hasCached) {
        showToast(err instanceof Error ? err.message : "打开分支对话失败");
      }
    } finally {
      coldLoadInFlightByKeyRef.current.delete(revKey);
      if (sessionLoadSeqRef.current === loadSeq) {
        updateLoadingSession(false);
        setSyncingSession(false);
      }
    }
  }

  async function handleReturnToParentSession() {
    if (!parentSessionReturn) return;
    const target = sessions.find((s) => s.sessionId === parentSessionReturn.sessionId);
    if (target) {
      await handleSelectSession(target);
      return;
    }
    const { sessionId, title } = parentSessionReturn;
    setParentSessionReturn(null);
    await handleOpenSideQuestionInMain(sessionId, title);
  }

  function handleToggleInspector() {
    if (inspectorSnap !== "closed") {
      setInspectorSnap("closed");
      return;
    }
    if (inspectorTabs.length > 0) {
      setInspectorSnap("half");
      if (!activeInspectorTabId) {
        setActiveInspectorTabId(inspectorTabs[0].id);
      }
      return;
    }
    if (activeSessionId) {
      handleOpenOverviewTab();
    } else {
      handleOpenWorkspaceReview();
    }
  }

  function handleOpenPickerTab() {
    setInspectorTabs((prev) => {
      if (prev.some((t) => t.id === "picker")) return prev;
      return [...prev, { id: "picker", kind: "picker", title: "打开文件" }];
    });
    setActiveInspectorTabId("picker");
    setInspectorSnap((s) => (s === "closed" ? "half" : s));
  }

  function handleOpenLocalPreview(url: string) {
    const clean = url.trim();
    if (!clean) return;
    setInspectorTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === "preview");
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { id: "preview", kind: "preview", title: "本地预览", url: clean };
        return next;
      }
      return [...prev, { id: "preview", kind: "preview", title: "本地预览", url: clean }];
    });
    setActiveInspectorTabId("preview");
    setInspectorSnap((s) => (s === "closed" ? "half" : s));
  }

  function handleCloseInspectorTab(tabId: string) {
    setInspectorTabs((prev) => {
      const closedIdx = prev.findIndex((t) => t.id === tabId);
      const next = prev.filter((t) => t.id !== tabId);
      if (next.length === 0) {
        setInspectorSnap("closed");
        setActiveInspectorTabId(null);
      } else if (activeInspectorTabId === tabId) {
        const nextIdx = Math.min(Math.max(0, closedIdx), next.length - 1);
        setActiveInspectorTabId(next[nextIdx].id);
      }
      return next;
    });
  }

  async function handleOpenFile(filePath: string, lineRange?: string) {
    if (!client || !activeDevice) {
      showToast("请先绑定并连接电脑后再预览文件");
      return;
    }
    if (!activeOnline) {
      showToast("当前电脑不在线，无法读取文件");
      return;
    }

    const devId = activeDevice.deviceId;
    const normKey = normalizePathKey(filePath);
    const tabId = `file:${normKey}`;
    const reqEpoch = contextEpochRef.current;
    const nextSeq = ++globalFileReqSeqRef.current;
    fileReqSeqMap.current[tabId] = nextSeq;

    const initialTab: InspectorTab = {
      id: tabId,
      kind: "file",
      title: getBaseName(normKey) || normKey,
      path: normKey,
      lineRange,
      loading: true,
      error: null,
      file: null
    };

    setInspectorTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = initialTab;
        return copy;
      }
      const withoutPicker = prev.filter((t) => t.id !== "picker");
      return [...withoutPicker, initialTab];
    });
    setActiveInspectorTabId(tabId);
    setInspectorSnap((s) => (s === "closed" ? "half" : s));

    const isTaskLogPath = /\/\.system_generated\/tasks\/[^/]+$/i.test(normKey);
    const previewCwd = activeProjectDirRef.current;
    try {
      const res = await client.call<FilePreviewResult>(
        devId,
        "file.preview",
        {
          path: filePath,
          lineRange,
          ...(previewCwd ? { cwd: previewCwd } : {}),
          ...(isTaskLogPath ? { tail: true } : {})
        }
      );
      if (
        contextEpochRef.current !== reqEpoch ||
        fileReqSeqMap.current[tabId] !== nextSeq
      ) {
        return;
      }
      setInspectorTabs((prev) =>
        prev.map((t) =>
          t.id === tabId && t.kind === "file"
            ? {
                ...t,
                title: res.name || t.title,
                path: res.path || filePath,
                lineRange: res.lineRange || lineRange,
                loading: false,
                error: null,
                file: res
              }
            : t
        )
      );
    } catch (err) {
      if (
        contextEpochRef.current !== reqEpoch ||
        fileReqSeqMap.current[tabId] !== nextSeq
      ) {
        return;
      }
      const errMsg = err instanceof Error ? err.message : "读取文件失败";
      setInspectorTabs((prev) =>
        prev.map((t) =>
          t.id === tabId && t.kind === "file"
            ? { ...t, loading: false, error: errMsg, file: null }
            : t
        )
      );
    }
  }

  async function handleRefreshFileTab(
    targetTabId: string,
    filePath: string,
    lineRange?: string,
    options?: { tail?: boolean }
  ) {
    if (!client || !activeDevice || !activeOnline) return;
    const devId = activeDevice.deviceId;
    const normKey = normalizePathKey(filePath);
    const reqEpoch = contextEpochRef.current;
    const isTaskLogPath = /\/\.system_generated\/tasks\/[^/]+$/i.test(normKey);
    const previewCwd = activeProjectDirRef.current;
    try {
      const res = await client.call<FilePreviewResult>(devId, "file.preview", {
        path: filePath,
        lineRange,
        ...(previewCwd ? { cwd: previewCwd } : {}),
        ...(options?.tail || isTaskLogPath ? { tail: true } : {})
      });
      if (
        contextEpochRef.current !== reqEpoch ||
        activeDeviceIdRef.current !== devId
      ) {
        return;
      }
      setInspectorTabs((prev) =>
        prev.map((t) =>
          (t.id === targetTabId || (t.kind === "file" && t.path === filePath)) && t.kind === "file"
            ? {
                ...t,
                title: res.name || t.title,
                path: res.path || filePath,
                lineRange: res.lineRange || lineRange,
                loading: false,
                error: null,
                file: res
              }
            : t
        )
      );
    } catch {
      // Quietly ignore transient background tail error
    }
  }

  async function handleFetchFileLines(
    filePath: string
  ): Promise<{ lines: string[]; truncated: boolean } | null> {
    if (!client || !activeDevice || !activeOnline) return null;
    const previewCwd = activeProjectDirRef.current;
    try {
      const res = await client.call<FilePreviewResult>(
        activeDevice.deviceId,
        "file.preview",
        { path: filePath, ...(previewCwd ? { cwd: previewCwd } : {}) }
      );
      if (res.isBase64) return null;
      return {
        lines: res.content.split(/\r?\n/),
        truncated: res.truncated
      };
    } catch {
      return null;
    }
  }

  const turnOptions = useMemo<TurnSummaryOption[]>(() => {
    const out: TurnSummaryOption[] = [];
    for (const m of messages) {
      if (m.role !== "assistant") continue;
      const fc =
        m.fileChanges && m.fileChanges.length > 0
          ? m.fileChanges
          : extractLiveTurnFileChanges(m.toolCalls, activeProjectDir);
      if (fc.length === 0) continue;
      const stats = fc.reduce(
        (acc, item) => ({ added: acc.added + item.added, removed: acc.removed + item.removed }),
        { added: 0, removed: 0 }
      );
      out.push({
        messageId: m.id,
        label: m.promptPreview || activeSession?.title || "代码变更",
        fileCount: fc.length,
        added: stats.added,
        removed: stats.removed
      });
    }
    return out.reverse();
  }, [messages, activeSession?.title]);

  // Keep open Review tab synced live with latest turn changes from messages
  const resolvedInspectorTabs = useMemo<InspectorTab[]>(() => {
    return inspectorTabs.map((t) => {
      if (t.kind !== "review" || !t.turnFilter) return t;
      const liveMsg = messages.find((m) => m.id === t.turnFilter!.messageId);
      if (!liveMsg) return t;
      const liveFiles =
        liveMsg.fileChanges && liveMsg.fileChanges.length > 0
          ? liveMsg.fileChanges
          : extractLiveTurnFileChanges(liveMsg.toolCalls, activeProjectDir);
      if (liveFiles.length === 0) return t;
      return {
        ...t,
        turnFilter: {
          ...t.turnFilter,
          files: liveFiles
        }
      };
    });
  }, [inspectorTabs, messages]);

  const activeReviewTab = resolvedInspectorTabs.find(
    (t): t is Extract<InspectorTab, { kind: "review" }> => t.kind === "review"
  );
  const reviewKey = activeReviewTab?.turnFilter
    ? `turn:${activeSessionId ?? ""}:${activeReviewTab.turnFilter.messageId}`
    : `git:${activeSessionId ?? ""}:${gitDiffState.nonce}`;

  function clearPinLockout() {
    const cleared = { units: 0, lockedUntil: 0 };
    savePinLockout(cleared);
    setPinLockout(cleared);
  }

  function pressPinDigit(d: string) {
    if (pinAttempt.length >= 6) return;
    // A wait only blocks the start of a new try, so a correct PIN that is being typed when the
    // limit is reached (see pin-lockout.ts on prefix checks) can still be finished.
    if (pinAttempt.length === 0 && pinLockoutRemainingMs(loadPinLockout(), Date.now()) > 0) {
      return;
    }
    const next = pinAttempt + d;
    setPinAttempt(next);
    setPinError(null);
    const knownLength = getSavedPinLength();
    if (next.length < 4) return;
    if (knownLength !== null && next.length !== knownLength) return;
    void (async () => {
      if (await verifyPin(next)) {
        savePinLength(next.length);
        recordVerifiedUnlock();
        hiddenAtRef.current = null;
        clearPinLockout();
        setLocked(false);
        setPinAttempt("");
        setPinError(null);
        return;
      }
      const complete = knownLength !== null || next.length >= 6;
      const state = registerPinFailure(
        loadPinLockout(),
        knownLength !== null ? PIN_FULL_TRY_UNITS : 1,
        Date.now()
      );
      savePinLockout(state);
      setPinLockout(state);
      if (!complete) return;
      const triesLeft = Math.ceil((5 * PIN_FULL_TRY_UNITS - state.units) / PIN_FULL_TRY_UNITS);
      setPinError(
        state.lockedUntil > Date.now()
          ? null
          : triesLeft <= 2 && triesLeft > 0
            ? `密码不正确，再输错 ${triesLeft} 次将暂时锁定`
            : "密码不正确"
      );
      setPinShakeSeq((s) => s + 1);
      window.setTimeout(() => setPinAttempt(""), 380);
    })();
  }

  const triggerBiometricUnlock = useCallback(async (opts?: { silentCancel?: boolean }) => {
    if (biometricInFlightRef.current) return;
    biometricInFlightRef.current = true;
    setUnlockingBiometric(true);
    setBiometricError(null);
    try {
      const ok = await verifyBiometricUnlock();
      if (ok) {
        recordVerifiedUnlock();
        hiddenAtRef.current = null;
        const cleared = { units: 0, lockedUntil: 0 };
        savePinLockout(cleared);
        setPinLockout(cleared);
        setLocked(false);
        setBiometricError(null);
      } else if (!opts?.silentCancel) {
        setBiometricError("面容 ID 验证未通过，请重试");
      }
    } catch (err) {
      const errName =
        err && typeof err === "object" && "name" in err
          ? String((err as { name?: unknown }).name || "")
          : "";
      if (opts?.silentCancel && (errName === "NotAllowedError" || errName === "AbortError")) {
        setBiometricError(null);
      } else {
        setBiometricError(formatBiometricError(err));
      }
    } finally {
      biometricInFlightRef.current = false;
      setUnlockingBiometric(false);
    }
  }, []);

  const handleLockWebNow = useCallback(() => {
    if (!getSavedBiometricLock() && !getSavedPinHash()) return;
    clearVerifiedUnlock();
    hiddenAtRef.current = null;
    autoBioTriggeredRef.current = false;
    setLockWakeEpoch((n) => n + 1);
    setPinAttempt("");
    setPinError(null);
    setBiometricError(null);
    setShowPinFallback(!getSavedBiometricLock());
    setPinLockout(loadPinLockout());
    setDevicesOpen(false);
    setLocked(true);
  }, []);

  // Automatically invoke Face ID immediately upon opening or waking onto the lock screen
  useEffect(() => {
    if (!locked) {
      autoBioTriggeredRef.current = false;
      return;
    }
    if (showPinFallback || !getSavedBiometricLock() || autoBioTriggeredRef.current) {
      return;
    }
    const tryInvoke = () => {
      if (document.visibilityState !== "visible" || autoBioTriggeredRef.current) return;
      autoBioTriggeredRef.current = true;
      void triggerBiometricUnlock({ silentCancel: true });
    };
    if (document.visibilityState === "visible") {
      tryInvoke();
      return;
    }
    document.addEventListener("visibilitychange", tryInvoke);
    return () => document.removeEventListener("visibilitychange", tryInvoke);
  }, [locked, showPinFallback, lockWakeEpoch, triggerBiometricUnlock]);

  const hasBioLock = Boolean(getSavedBiometricLock());
  const hasPinLock = Boolean(getSavedPinHash());
  const lockConfig = hasBioLock || hasPinLock;
  const showLockOverlay = locked && lockConfig;

  const lockOverlay = (() => {
    if (!showLockOverlay) return null;
    if (hasBioLock && !showPinFallback) {
      return (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="面容 ID 解锁"
          className="fixed inset-0 z-[200] flex flex-col items-center justify-center bg-[var(--bg-system)] text-[var(--label)] px-6 select-none"
          style={{
            paddingTop: "env(safe-area-inset-top, 0px)",
            paddingBottom: "max(env(safe-area-inset-bottom, 0px), 24px)"
          }}
        >
          <div className="w-full max-w-[320px] flex flex-col items-center text-center gap-4">
            <button
              type="button"
              disabled={unlockingBiometric}
              onClick={() => void triggerBiometricUnlock()}
              aria-label="立即唤起面容 ID"
              className="ios-press w-16 h-16 rounded-2xl bg-[var(--fill-3)] flex items-center justify-center"
            >
              <ScanFace
                className={`w-8 h-8 text-[var(--ios-blue)] ${unlockingBiometric ? "animate-pulse" : ""}`}
                strokeWidth={1.8}
              />
            </button>
            <div className="space-y-1">
              <h2 className="ios-title3">
                {unlockingBiometric ? "正在核验面容 ID…" : "面容 ID 解锁"}
              </h2>
              <p className="ios-footnote text-[var(--label-2)]">
                {unlockingBiometric
                  ? "请在系统面容确认框完成核验"
                  : "点击下方按钮或图标即可直接刷脸进入"}
              </p>
            </div>
            <IOSButton
              variant="filled"
              size="lg"
              className="w-full mt-2"
              disabled={unlockingBiometric}
              onClick={() => void triggerBiometricUnlock()}
            >
              {unlockingBiometric ? "正在核验面容 ID…" : "立即刷脸解锁"}
            </IOSButton>
            <p className="ios-footnote min-h-[20px] text-[var(--ios-red)]">
              {biometricError ?? ""}
            </p>
            {hasPinLock && (
              <button
                type="button"
                onClick={() => setShowPinFallback(true)}
                className="ios-footnote text-[var(--ios-blue)] active:opacity-60"
              >
                改用锁屏 PIN 解锁
              </button>
            )}
          </div>
        </div>
      );
    }
    const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "del"];
    const pinDots = getSavedPinLength() ?? 6;
    const lockoutLeftMs =
      pinAttempt.length === 0 ? pinLockoutRemainingMs(pinLockout, Date.now()) : 0;
    const lockedOut = lockoutLeftMs > 0;
    const letters: Record<string, string> = {
      "2": "ABC",
      "3": "DEF",
      "4": "GHI",
      "5": "JKL",
      "6": "MNO",
      "7": "PQRS",
      "8": "TUV",
      "9": "WXYZ"
    };
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label="输入锁屏密码"
        className="fixed inset-0 z-[200] flex flex-col items-center justify-center bg-[var(--bg-system)] text-[var(--label)] px-6 select-none"
        style={{
          paddingTop: "env(safe-area-inset-top, 0px)",
          paddingBottom: "max(env(safe-area-inset-bottom, 0px), 24px)"
        }}
      >
        <div className="flex flex-col items-center gap-3 mb-10">
          <Lock className="w-6 h-6 text-[var(--label-2)]" strokeWidth={2} />
          <h2 className="ios-title3">输入密码</h2>
          <div
            key={pinShakeSeq}
            className={`flex items-center gap-4 h-4 ${pinShakeSeq > 0 ? "ios-anim-shake" : ""}`}
          >
            {Array.from({ length: pinDots }, (_, i) => i).map((i) => (
              <span
                key={i}
                className={`w-[13px] h-[13px] rounded-full border-[1.5px] transition-colors duration-150 ${
                  i < pinAttempt.length
                    ? "bg-[var(--label)] border-[var(--label)]"
                    : "border-[var(--label-2)]"
                }`}
              />
            ))}
          </div>
          <p className="ios-footnote min-h-5 text-center text-[var(--ios-red)]" role="status">
            {lockedOut
              ? `输错次数过多，请 ${formatLockoutRemaining(lockoutLeftMs)}后再试`
              : (pinError ?? "")}
          </p>
          {hasBioLock && (
            <button
              type="button"
              onClick={() => {
                setPinAttempt("");
                setPinError(null);
                setShowPinFallback(false);
              }}
              className="ios-footnote text-[var(--ios-blue)] active:opacity-60"
            >
              改用面容 ID 解锁
            </button>
          )}
        </div>
        <div className="grid grid-cols-3 gap-x-6 gap-y-4">
          {keys.map((k, idx) =>
            k === "" ? (
              <span key={idx} />
            ) : k === "del" ? (
              <button
                key={idx}
                type="button"
                onClick={() => {
                  setPinAttempt((p) => p.slice(0, -1));
                  setPinError(null);
                }}
                className="w-[78px] h-[78px] rounded-full flex items-center justify-center ios-body text-[var(--label)] active:opacity-50"
              >
                {pinAttempt.length > 0 ? "删除" : ""}
              </button>
            ) : (
              <button
                key={idx}
                type="button"
                disabled={lockedOut}
                onClick={() => pressPinDigit(k)}
                className="w-[78px] h-[78px] rounded-full bg-[var(--fill-3)] active:bg-[var(--fill)] flex flex-col items-center justify-center transition-colors disabled:opacity-35"
              >
                <span className="text-[32px] leading-[36px] font-normal tabular-nums">{k}</span>
                {letters[k] && (
                  <span className="text-[10px] leading-3 tracking-[0.18em] font-semibold text-[var(--label-2)]">
                    {letters[k]}
                  </span>
                )}
              </button>
            )
          )}
        </div>
      </div>
    );
  })();

  if (!profile || !client) {
    return (
      <>
        <div
          inert={showLockOverlay || undefined}
          aria-hidden={showLockOverlay || undefined}
          className={`fixed inset-0 flex flex-col items-center justify-center gap-4 bg-[var(--agy-base-top-bg,var(--bg-system))] text-[var(--label)] px-6 ${
            showLockOverlay ? "pointer-events-none select-none" : ""
          }`}
        >
          <img
            src="./icons/icon-192.png?v=2"
            alt="AgyLink"
            width={72}
            height={72}
            className="w-[72px] h-[72px] rounded-[16px] shadow-[0_8px_24px_rgba(0,0,0,0.12)] animate-pulse"
          />
          <div className="w-32 h-[3px] rounded-full bg-[var(--fill-3)] overflow-hidden">
            <div className="h-full w-2/5 rounded-full bg-[var(--ios-blue)] agy-indeterminate-bar" />
          </div>
          <div className="ios-footnote text-[var(--label-2)] text-center">
            {identityStorageError
              ? "正在唤醒本地安全存储，稍候自动重试…"
              : "正在建立加密通道并恢复最近对话…"}
          </div>
          {identityStorageError && (
            <IOSButton
              variant="tinted"
              size="sm"
              onClick={() => setProfileInitRetryKey((k) => k + 1)}
            >
              立即重试
            </IOSButton>
          )}
        </div>
        {lockOverlay}
      </>
    );
  }

  const currentProjectDir = activeProjectDir;
  const effectiveMobileView: "list" | "chat" = activeDevice ? mobileView : "chat";
  const drawerBootLoading =
    loadingSessions ||
    hydratingCache ||
    (Boolean(activeDevice) && !initialDeviceSynced && !activeRevoked);
  const loadMatchesChat = Boolean(activeSessionId && sessionLoadState.sessionId === activeSessionId &&
    sessionLoadState.deviceId === activeDevice?.deviceId);
  const activeOutcome = activeDevice && activeSessionId
    ? activityIndex.get(`${activeDevice.deviceId}::${activeSessionId}`) : undefined;
  const turnIssue = activeOutcome?.kind === "failed" || activeOutcome?.kind === "unknown"
    ? activeOutcome.summary : transcriptFailure(messages, effectiveRunningNow);
  const chatBootHydrating = computeChatBootHydrating({
    hasActiveDevice: Boolean(activeDevice),
    activeSessionId,
    hydratingCache,
    initialDeviceSynced,
    activeRevoked,
    hasDraftTarget: Boolean(draftTarget),
    loadingSession,
    sessionLoadError,
    serverConfirmedForActive:
      loadMatchesChat && sessionLoadState.serverConfirmed
  });

  return (
    <>
    <div
      inert={showLockOverlay || undefined}
      aria-hidden={showLockOverlay || undefined}
      style={
        viewportBox
          ? { top: `${viewportBox.top}px`, height: `${viewportBox.height}px`, bottom: "auto" }
          : undefined
      }
      className={`fixed inset-0 flex bg-[var(--agy-effective-top-bg,var(--agy-base-top-bg,var(--bg-app)))] overflow-hidden ${
        showLockOverlay ? "pointer-events-none select-none" : ""
      }`}
    >
      {/* Non-transformed safe-area top cap below z-10 chat/modals so push transitions never expose header color seams */}
      <div
        id="agy-top-safe-cap"
        aria-hidden="true"
        className="absolute inset-x-0 top-0 z-[5] pointer-events-none"
        style={{
          height: "env(safe-area-inset-top, 0px)",
          backgroundColor: "var(--agy-base-top-bg, var(--bg-system))"
        }}
      />
      {/* Desktop Persistent Sidebar (only mounted on lg+ viewports to avoid dual-rendering all rows) */}
      {isDesktopLg && (
      <div className="hidden lg:flex h-full">
        <SessionDrawer
          key={`sidebar-${activeDevice?.deviceId ?? "none"}`}
          open={true}
          mode="sidebar"
          client={client}
          activeDeviceId={activeDevice?.deviceId ?? null}
          sessions={sessions}
          activeSessionId={activeSessionId}
          workspaceRoots={deviceInfo?.workspaceRoots ?? []}
          projectParentRoots={deviceInfo?.projectParentRoots ?? []}
          defaultCwd={deviceInfo?.defaultCwd ?? "."}
          loading={drawerBootLoading}
          modelUsage={modelUsage}
          loadingUsage={loadingUsage}
          onOpenUsage={handleOpenUsage}
          deviceName={activeDevice?.deviceName ?? null}
          deviceOnline={activeOnline}
          relayConnected={relayConnected}
          onRetryLink={handleRetryLink}
          devices={devices}
          presence={presence}
          revokedDeviceIds={revokedDeviceIds}
          onSwitchDevice={(devId) => {
            handleSwitchDevice(devId);
            const target = devices.find((d) => d.deviceId === devId);
            if (target) showToast(`已切换至「${target.deviceName}」`);
          }}
          allDevicesMode={allDevicesMode}
          onSetAllDevicesMode={setAllDevicesMode}
          aggregatedSessions={aggregatedSessions}
          onSelectAggregatedSession={(devId, s) => {
            if (devId !== activeDevice?.deviceId) handleSwitchDevice(devId);
            void handleSelectSession(s, devId);
          }}
          onOpenAutomations={() => setAutomationsOpen(true)}
          automationsUnreadCount={automationsUnreadCount}
          onOpenPair={() => setPairOpen(true)}
          pendingApprovalSessionIds={pendingApprovalSessionIds}
          pausedSessionIds={pausedSessionIds}
          activityIndex={activityIndex}
          onOpenDevices={() => setDevicesOpen(true)}
          onQuickNewSession={() =>
            handleStartNewDraft(
              currentProjectDir || deviceInfo?.defaultCwd || ".",
              activeSession?.projectId ?? draftTarget?.projectId,
              activeSession?.projectName ?? draftTarget?.projectName
            )
          }
          onClose={() => undefined}
          onSelectSession={(s) => void handleSelectSession(s)}
          onSelectSideQuestion={(sideId, sideTitle, parent) => {
            void handleOpenSideQuestionInMain(sideId, sideTitle, {
              sessionId: parent.sessionId,
              title: parent.title,
              cwd: parent.cwd
            });
          }}
          onCreateSession={(cwd, projectId, projectName) => {
            handleStartNewDraft(cwd, projectId, projectName);
          }}
          onCreateProject={handleCreateProject}
          onUpdateMeta={handleUpdateMeta}
          onDeleteSession={handleDeleteSession}
        />
      </div>
      )}

      {/* Mobile iOS Home: 「对话」 list page (always mounted underneath chat for native edge-swipe back) */}
      {!isDesktopLg && activeDevice && (
        <div
          className={`lg:hidden absolute inset-0 z-0 flex ${
            effectiveMobileView === "chat" && edgeSwipeX === 0 ? "invisible" : ""
          }`}
          style={
            effectiveMobileView === "chat" && edgeSwipeX > 0
              ? {
                  transform: `translateX(${Math.min(0, -90 + edgeSwipeX * 0.28)}px)`,
                  transition: edgeSwipeRef.current ? "none" : "transform 300ms var(--ease-ios)"
                }
              : undefined
          }
        >
          <SessionDrawer
            key={`page-${activeDevice.deviceId}`}
            open={true}
            mode="page"
            client={client}
            activeDeviceId={activeDevice.deviceId}
            sessions={sessions}
            activeSessionId={activeSessionId}
            readingSessionId={effectiveMobileView === "chat" ? activeSessionId : null}
            workspaceRoots={deviceInfo?.workspaceRoots ?? []}
            projectParentRoots={deviceInfo?.projectParentRoots ?? []}
            defaultCwd={deviceInfo?.defaultCwd ?? "."}
            loading={drawerBootLoading}
            modelUsage={modelUsage}
            loadingUsage={loadingUsage}
            onOpenUsage={handleOpenUsage}
            deviceName={activeDevice.deviceName}
            deviceOnline={activeOnline}
            relayConnected={relayConnected}
            onRetryLink={handleRetryLink}
            devices={devices}
            presence={presence}
            revokedDeviceIds={revokedDeviceIds}
            onSwitchDevice={(devId) => {
              handleSwitchDevice(devId);
              const target = devices.find((d) => d.deviceId === devId);
              if (target) showToast(`已切换至「${target.deviceName}」`);
            }}
            allDevicesMode={allDevicesMode}
            onSetAllDevicesMode={setAllDevicesMode}
            aggregatedSessions={aggregatedSessions}
            onSelectAggregatedSession={(devId, s) => {
              if (devId !== activeDevice?.deviceId) handleSwitchDevice(devId);
              void handleSelectSession(s);
            }}
            onOpenAutomations={() => setAutomationsOpen(true)}
            automationsUnreadCount={automationsUnreadCount}
            onOpenPair={() => setPairOpen(true)}
            pendingApprovalSessionIds={pendingApprovalSessionIds}
            pausedSessionIds={pausedSessionIds}
            activityIndex={activityIndex}
            onOpenDevices={() => setDevicesOpen(true)}
            onQuickNewSession={() =>
              handleStartNewDraft(
                currentProjectDir || deviceInfo?.defaultCwd || ".",
                activeSession?.projectId ?? draftTarget?.projectId,
                activeSession?.projectName ?? draftTarget?.projectName
              )
            }
            onClose={() => undefined}
            onSelectSession={(s) => void handleSelectSession(s)}
            onSelectSideQuestion={(sideId, sideTitle, parent) => {
              void handleOpenSideQuestionInMain(sideId, sideTitle, {
                sessionId: parent.sessionId,
                title: parent.title,
                cwd: parent.cwd
              });
            }}
            onCreateSession={(cwd, projectId, projectName) => {
              handleStartNewDraft(cwd, projectId, projectName);
            }}
            onCreateProject={handleCreateProject}
            onUpdateMeta={handleUpdateMeta}
            onDeleteSession={handleDeleteSession}
          />
        </div>
      )}

      {/* Main Column + Scoped Bottom/Right Inspector Container */}
      <div
        className={`flex-1 min-w-0 min-h-0 relative z-10 bg-[var(--bg-app)] ${
          effectiveMobileView === "list" ? "hidden lg:flex" : "flex"
        } ${chatPushAnim ? "ios-anim-push lg:[animation:none]" : ""}`}
        style={
          edgeSwipeX > 0
            ? {
                transform: `translateX(${edgeSwipeX}px)`,
                transition: edgeSwipeRef.current ? "none" : "transform 300ms var(--ease-ios)",
                boxShadow: "-12px 0 32px rgba(0,0,0,0.14)"
              }
            : undefined
        }
        onTouchStart={(e) => {
          if (typeof window === "undefined" || window.innerWidth >= 1024) return;
          if (effectiveMobileView !== "chat" || !activeDevice) return;
          if (inspectorSnap !== "closed" || devicesOpen || pairOpen || usageOpen) return;
          const targetEl = e.target as HTMLElement | null;
          if (targetEl?.closest("[data-no-edge-back], [role='dialog'], .md-table-scroll, pre")) {
            return;
          }
          const t = e.touches[0];
          if (!t || t.clientX > 22) return;
          edgeSwipeRef.current = { x: t.clientX, y: t.clientY, t: Date.now(), locked: null };
        }}
        onTouchMove={(e) => {
          const s = edgeSwipeRef.current;
          if (!s) return;
          const t = e.touches[0];
          if (!t) return;
          const dx = t.clientX - s.x;
          const dy = t.clientY - s.y;
          if (s.locked === null) {
            if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
            s.locked = dx > Math.abs(dy);
            if (!s.locked) {
              edgeSwipeRef.current = null;
              return;
            }
          }
          setEdgeSwipeX(Math.max(0, dx));
        }}
        onTouchEnd={(e) => {
          const s = edgeSwipeRef.current;
          edgeSwipeRef.current = null;
          if (!s || !s.locked) {
            setEdgeSwipeX(0);
            return;
          }
          const t = e.changedTouches[0];
          const dx = t ? t.clientX - s.x : edgeSwipeX;
          const dt = Math.max(1, Date.now() - s.t);
          if (dx > window.innerWidth * 0.33 || dx / dt > 0.5) {
            setEdgeSwipeX(window.innerWidth);
            window.setTimeout(() => {
              goBackToList();
              setEdgeSwipeX(0);
            }, 260);
          } else {
            setEdgeSwipeX(0);
          }
        }}
        onTouchCancel={() => {
          edgeSwipeRef.current = null;
          setEdgeSwipeX(0);
        }}
      >
        <main className="flex-1 flex flex-col min-w-0 min-h-0">
          <ChatView
            client={client}
            devices={devices}
            activeDevice={activeDevice}
            desktopBridgeConnected={Boolean(deviceInfo?.desktopBridgeConnected)}
            presence={presence}
            relayConnected={relayConnected}
            activeSession={activeSession}
            sessions={sessions}
            readingSessionId={activeSessionId}
            customTitle={
              !activeSession && sideQuestionTitle?.sessionId === activeSessionId
                ? sideQuestionTitle.title
                : undefined
            }
            parentSessionReturn={parentSessionReturn}
            onReturnToParentSession={() => void handleReturnToParentSession()}
            draftProjectName={draftTarget?.projectName}
            sessionConfig={sessionConfig}
            deviceModels={deviceInfo?.availableModels}
            modelUsage={modelUsage}
            onOpenUsage={handleOpenUsage}
            projectDir={currentProjectDir}
            messages={messages}
            loadingSession={loadingSession}
            syncingSession={syncingSession}
            loadingSessions={loadingSessions}
            bootHydrating={chatBootHydrating}
            loadPhaseText={
              loadMatchesChat
                ? describeSessionLoadPhase(sessionLoadState, {
                    deviceName: activeDevice?.deviceName,
                    sessionTitle: activeSession?.title,
                    relayConnected
                  })
                : ""
            }
            receipt={receipt?.phase}
            turnCompleted={activeOutcome?.kind === "completed" && messages.at(-1)?.role === "assistant"}
            turnIssue={turnIssue}
            serverConfirmedEmpty={isConfirmedEmpty(sessionLoadState, activeDevice?.deviceId, activeSessionId, messages.length)}
            sessionLoadError={sessionLoadError || (loadMatchesChat && sessionLoadState.phase === "error" && messages.length
              ? "当前为本地记录，最新消息尚未同步" : null)}
            onRetryLoadSession={() => {
              setSessionLoadError(null);
              if (!activeOnline || !relayConnected) {
                handleRetryLink();
              } else if (activeDevice && activeSessionId && messages.length) {
                void revalidateSessionInBackground(
                  activeDevice.deviceId, activeSessionId, activeSession ?? undefined, sessionLoadSeqRef.current
                );
              } else if (activeSession) {
                void handleSelectSession(activeSession);
              } else if (activeDevice && activeSessionId) {
                updateLoadingSession(true);
                void revalidateSessionInBackground(
                  activeDevice.deviceId,
                  activeSessionId,
                  undefined,
                  sessionLoadSeqRef.current
                );
              }
            }}
            running={running || Boolean(activeSession?.running)}
            liveReveal={liveReveal}
            hasOtherRunning={sessions.some(
              (s) => s.sessionId !== activeSessionId && !s.meta.archived && Boolean(s.running)
            )}
            hasOtherUnread={sessions.some(
              (s) =>
                !s.meta.archived &&
                !s.running &&
                (Boolean(s.meta.markedAsUnread) ||
                  (s.sessionId !== activeSessionId && Boolean(s.unread)))
            )}
            permissionRequest={approvalPick.request}
            permissionElsewhereTitle={
              approvalPick.request && approvalPick.elsewhere
                ? (sessions.find((s) => s.sessionId === approvalPick.request?.sessionId)?.title ??
                  "")
                : null
            }
            permissionMoreCount={approvalPick.more}
            onOpenPermissionSession={handleOpenApprovalSession}
            linkRevoked={activeRevoked}
            onRetryLink={handleRetryLink}
            skills={skills}
            onSwitchDevice={handleSwitchDevice}
            onOpenDrawer={() => goBackToList()}
            onOpenDevicesSheet={() => setDevicesOpen(true)}
            onOpenPair={() => setPairOpen(true)}
            onNewSession={() => {
              handleStartNewDraft(
                currentProjectDir || ".",
                activeSession?.projectId ?? draftTarget?.projectId,
                activeSession?.projectName ?? draftTarget?.projectName
              );
            }}
            onQuickScreenshot={() => void handleQuickScreenshot()}
            onSendPrompt={handleSendPrompt}
            onAskSideQuestion={handleAskSideQuestion}
            queuedMessages={currentQueue}
            queuePaused={currentQueuePaused}
            pushingQueueId={pushingQueueId}
            onEnqueuePrompt={handleEnqueuePrompt}
            onSteerPrompt={handleSteerPrompt}
            onSteerQueuedPrompt={handleSteerQueuedPrompt}
            onUpdateQueuedPrompt={handleUpdateQueuedPrompt}
            onPushQueuedPrompt={handlePushQueuedPrompt}
            onRemoveQueuedPrompt={handleRemoveQueuedPrompt}
            onClearQueuedPrompts={handleClearQueuedPrompts}
            onResumeQueueAutoDrain={handleResumeQueueAutoDrain}
            onCancelTurn={async () => {
              await handleCancelTurn();
            }}
            onUpdateConfig={handleUpdateConfig}
            onUpdateMeta={handleUpdateMeta}
            onDeleteSession={handleDeleteSession}
            onRespondPermission={handleRespondPermission}
            onResumeBrainSession={handleResumeBrainSession}
            onOpenFile={stableOpenFile}
            onOpenLocalPreview={handleOpenLocalPreview}
            onOpenHistorySession={handleOpenHistorySession}
            onOpenBestOfN={() => setBestOfNOpen(true)}
            bestOfNGroup={activeBestOfNGroup}
            onSelectBestOfNVariant={(sid) => {
              const target = sessions.find((s) => s.sessionId === sid);
              if (target) void handleSelectSession(target);
              else setActiveSessionId(sid);
            }}
            onAdoptBestOfNVariant={(_sid, label, branch) => {
              const msg = `我已对比各并行方案，决定采纳「${label}」（分支 ${branch}）。请帮我整理最终改动说明，并确认是否需要合并回主分支。`;
              void handleSendPrompt(msg, []);
              showToast(`已通知代理采纳「${label}」`);
            }}
            onOpenTurnReview={handleOpenTurnReview}
            onOpenOverviewTab={handleOpenOverviewTab}
            onOpenSubsessionTab={handleOpenSubsessionTab}
            activeOverview={activeOverview}
            hasMoreHistory={
              historyState.sessionId === activeSessionId ? historyState.hasMore : false
            }
            loadingHistory={
              historyState.sessionId === activeSessionId ? historyState.loading : false
            }
            onLoadMoreHistory={() => void handleLoadMoreHistory()}
            onOpenPickerTab={handleOpenPickerTab}
            onOpenWorkspaceReview={handleOpenWorkspaceReview}
            onToggleInspector={handleToggleInspector}
            inspectorOpen={inspectorSnap !== "closed"}
            inspectorTabCount={resolvedInspectorTabs.length}
            drawerHalfOpen={inspectorSnap === "half" && !keyboardOpen}
            keyboardOpen={keyboardOpen}
            incomingSharePayload={incomingSharePayload}
            voiceTriggerSeq={voiceTriggerSeq}
            onToast={showToast}
          />
        </main>

        {(inspectorSnap !== "closed" || resolvedInspectorTabs.length > 0) && (
        <Suspense fallback={null}>
        <BottomInspectorDrawer
          snap={inspectorSnap}
          onChangeSnap={setInspectorSnap}
          tabs={resolvedInspectorTabs}
          activeTabId={activeInspectorTabId}
          onSelectTab={setActiveInspectorTabId}
          onCloseTab={handleCloseInspectorTab}
          onOpenOverviewTab={handleOpenOverviewTab}
          onOpenPickerTab={handleOpenPickerTab}
          onOpenFileTab={stableOpenFile}
          onOpenLocalPreview={handleOpenLocalPreview}
          onRefreshFileTab={handleRefreshFileTab}
          onSubmitArtifactFeedback={async (artifactPath, action) => {
            if (running || Boolean(activeSession?.running)) {
              showToast("当前会话正在执行中，请等待本轮结束后再提交审阅");
              throw new Error("会话正在执行中");
            }
            const msg = action.approved
              ? formatArtifactApprovalMessage(artifactPath, action.comment, currentProjectDir)
              : formatArtifactCommentMessage(artifactPath, action.comment ?? "", currentProjectDir);
            try {
              const sent = await handleSendPrompt(msg, []);
              if (sent !== false) {
                showToast(action.approved ? "已批准执行该方案" : "已发送文档修改意见");
              }
            } catch (err) {
              showToast(err instanceof Error ? err.message : "提交文档审阅反馈失败");
              throw err;
            }
          }}
          onSubmitAnnotations={async (annotations: ReviewAnnotation[], summary: string) => {
            if (running || Boolean(activeSession?.running)) {
              showToast("当前会话正在执行中，请等待本轮结束后再提交批注");
              throw new Error("会话正在执行中");
            }
            const msg = formatReviewAnnotationBundle({
              sessionId: activeSessionId ?? "",
              annotations,
              summary
            });
            if (!msg) return;
            try {
              const sent = await handleSendPrompt(msg, []);
              if (sent !== false) showToast(`已打包发送 ${annotations.length} 条审阅批注`);
            } catch (err) {
              showToast(err instanceof Error ? err.message : "提交审阅批注失败");
              throw err;
            }
          }}
          onAcceptAndCommit={async (commitMessage: string, push: boolean) => {
            if (running || Boolean(activeSession?.running)) {
              showToast("当前会话正在执行中，请等待本轮结束后再验收提交");
              throw new Error("会话正在执行中");
            }
            const parts = [
              "我已验收当前改动，请检查确认无敏感信息后执行提交。",
              commitMessage ? `提交说明：${commitMessage}` : "请根据改动内容概括一条清晰的提交说明。",
              push ? "提交完成后请一并推送到远程仓库。" : "本次仅本地提交，暂不推送远端。"
            ];
            const sent = await handleSendPrompt(parts.join("\n"), []);
            if (sent === false) {
              throw new Error("发送验收提交指令失败，请检查连接后重试");
            }
            showToast("已发送验收提交指令");
          }}
          isSideQuestionSession={Boolean(
            activeSession?.meta.isSideQuestion ||
              (sideQuestionTitle && sideQuestionTitle.sessionId === activeSessionId)
          )}
          resolvedArtifactStates={latestArtifactStates}
          onOpenWorkspaceReview={handleOpenWorkspaceReview}
          onOpenScreenTab={() => void handleQuickScreenshot()}
          onOpenSubsessionTab={handleOpenSubsessionTab}
          onOpenSideQuestionInMain={(sid, title) =>
            void handleOpenSideQuestionInMain(sid, title)
          }
          reviewKey={reviewKey}
          turnOptions={turnOptions}
          onSelectTurnFilter={handleSelectTurnFilter}
          onClearTurnFilter={handleClearTurnFilter}
          gitDiffFiles={gitDiffState.files}
          gitBranch={gitDiffState.branch}
          loadingGitDiff={gitDiffState.loading}
          onRefreshGitDiff={() => void refreshGitDiff()}
          onFetchFileLines={handleFetchFileLines}
          screenShot={screenShot}
          loadingScreenShot={loadingScreenShot}
          onCaptureScreen={() => void handleQuickScreenshot()}
          client={client}
          activeDeviceId={activeDevice?.deviceId ?? null}
          deviceOnline={activeOnline}
          activeSessionId={activeSessionId}
          projectDir={currentProjectDir}
          liveOverview={activeOverview}
          overviewLivePulse={overviewDirtyPulse}
          parentRunning={running || Boolean(activeSession?.running)}
          onOverviewLoaded={(ov) => {
            if (ov.sessionId === activeSessionRef.current) {
              setActiveOverview(ov);
            }
          }}
          onToast={showToast}
        />
        </Suspense>
        )}
      </div>

      {/* Slide-Over Devices & Security Settings Sheet */}
      {devicesOpen && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-transparent sm:bg-black/30 ios-anim-fade"
          onClick={() => {
            setDevicesOpen(false);
            hotReloadActiveSession(undefined, { alsoRefreshList: false });
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full sm:max-w-md h-full bg-[var(--bg-grouped)] flex flex-col sm:shadow-2xl ios-anim-push"
          >
            <Suspense fallback={null}>
            <DevicesView
              client={client}
              devices={devices}
              activeDevice={activeDevice}
              deviceInfo={deviceInfo}
              modelUsage={modelUsage}
              loadingUsage={loadingUsage}
              onOpenUsage={handleOpenUsage}
              presence={presence}
              relayConnected={relayConnected}
              theme={theme}
              onChangeTheme={setTheme}
              onSelectDevice={(id) => {
                handleSwitchDevice(id);
                setDevicesOpen(false);
              }}
              onRemoveDevice={handleRemoveDevice}
              onRevokeAllDevices={handleRevokeAllDevices}
              onOpenPair={() => {
                setDevicesOpen(false);
                setPairOpen(true);
              }}
              onClose={() => {
                setDevicesOpen(false);
                hotReloadActiveSession(undefined, { alsoRefreshList: false });
              }}
              onToast={showToast}
              onLockNow={handleLockWebNow}
              pwaUpdate={pwaUpdate}
              onApplyPwaUpdate={() => void handleApplyPwaUpdate()}
              onCheckPwaUpdate={() => void handleManualCheckPwaUpdate()}
            />
            </Suspense>
          </div>
        </div>
      )}

      {pairOpen && (
        <Suspense fallback={null}>
          <PairModal
            open={pairOpen}
            initialCode={initialPairCode}
            onClose={() => setPairOpen(false)}
            onSubmitCode={handlePairCode}
          />
        </Suspense>
      )}

      {automationsOpen && (
        <Suspense fallback={null}>
          <AutomationsSheet
            open={automationsOpen}
            onClose={() => setAutomationsOpen(false)}
            client={client}
            activeDeviceId={activeDevice?.deviceId ?? null}
            deviceOnline={activeOnline}
            defaultCwd={currentProjectDir || deviceInfo?.defaultCwd || "."}
            onUnreadChange={setAutomationsUnreadCount}
            refreshPulse={automationsRefreshPulse}
            onOpenSession={(sid) => {
              const hit = sessions.find((s) => s.sessionId === sid);
              if (hit) void handleSelectSession(hit);
              else {
                setActiveSessionId(sid);
                setMobileView("chat");
                persistLastMobileView("chat");
              }
            }}
            onStartFollowUp={(cwd, promptText) => {
              handleStartNewDraft(cwd);
              setIncomingSharePayload({
                id: ++shareSeqRef.current,
                text: promptText
              });
              showToast("已预填巡检跟进内容，确认目录后即可发送");
            }}
            onToast={showToast}
          />
        </Suspense>
      )}

      {bestOfNOpen && (
        <Suspense fallback={null}>
          <BestOfNModal
            open={bestOfNOpen}
            onClose={() => setBestOfNOpen(false)}
            projectDir={currentProjectDir || deviceInfo?.defaultCwd || "."}
            deviceOnline={activeOnline}
            onLaunch={handleLaunchBestOfN}
            onToast={showToast}
          />
        </Suspense>
      )}

      {(usageOpen || usageEverOpened) && (
        <Suspense fallback={null}>
      <UsageModal
        open={usageOpen}
        onClose={() => {
          setUsageOpen(false);
          hotReloadActiveSession(undefined, { alsoRefreshList: false });
        }}
        deviceName={activeDevice?.deviceName ?? null}
        deviceOnline={activeOnline}
        usage={modelUsage}
        loading={loadingUsage}
        error={usageError}
        onRefresh={(force = true) => {
          if (activeDevice && activeOnline) {
            void fetchModelUsage(activeDevice.deviceId, force, true);
          }
        }}
      />
        </Suspense>
      )}

      {/* Update prompt banner */}
      <UpdatePromptBanner
        open={pwaUpdate.available && !pwaUpdate.dismissed}
        updating={pwaUpdate.updating}
        onUpdate={() => void handleApplyPwaUpdate()}
        onDismiss={dismissUpdate}
      />

      {identityStorageError && (
        <div
          role="alert"
          className="fixed inset-x-3 bottom-[max(16px,env(safe-area-inset-bottom))] z-50 mx-auto max-w-md rounded-2xl bg-[var(--menu-bg)] px-3.5 py-2.5 shadow-lg ring-1 ring-[var(--separator)] flex items-center justify-between gap-3 ios-glass"
        >
          <span className="text-[13px] leading-[18px] text-[var(--label)]">
            本地密钥库暂时不可用，已绑定电脑未丢失
          </span>
          <button
            type="button"
            onClick={() => setProfileInitRetryKey((k) => k + 1)}
            className="ios-press shrink-0 rounded-full bg-[var(--ios-blue)] px-3 py-1 text-[12.5px] font-medium text-white"
          >
            立即重试
          </button>
        </div>
      )}

      <ToastHost />
    </div>
    {lockOverlay}
    </>
  );
}
