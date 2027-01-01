import { LinkRoute } from "./LinkRoute";
import { useEffect, useState, type ReactNode } from "react";
import type {
  DeviceInfo,
  InstalledPluginItem,
  ModelUsageReport,
  NotifierConfig
} from "@agy-link/protocol";
import {
  Activity,
  BarChart3,
  Bell,
  BellRing,
  Check,
  Copy,
  Info,
  Lock,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  ScanFace,
  ShieldCheck,
  Smartphone,
  Trash2
} from "lucide-react";
import {
  getSavedPinHash,
  hashPin,
  savePinHash,
  savePinLength,
  type PairedDevice,
  type ThemeMode
} from "../store/crypto-store";
import {
  clearBiometricLock,
  enrollBiometricLock,
  formatBiometricError,
  getSavedBiometricLock,
  isWebAuthnSupported
} from "../store/webauthn-lock";
import type { AgyLinkClient, DevicePresence } from "../store/link-client";
import {
  DEFAULT_WEB_PUSH_PREFS,
  disablePush,
  enablePush,
  pushStatusWithPrefs,
  pushSupport,
  updatePushPrefs,
  type PushState
} from "../store/push-client";
import { uiStore, useStore } from "../store/ui-store";
import { loadWebRelockMinutes, saveWebRelockMinutes } from "../store/session-cache";
import {
  clearVerifiedUnlock,
  loadLastVerifiedUnlockAt,
  recordVerifiedUnlock
} from "../store/pin-lockout";
import {
  formatCompactTokens,
  formatQuotaPercent,
  getPrimaryRemainingFraction,
  getQuotaTone,
  localizeBucketLabel,
  localizeGroupName,
  sortQuotaBuckets
} from "../utils/usage-utils";
import type { PwaUpdateState } from "../store/pwa-update";
import {
  getNativeIOSState,
  isNativeIOSApp,
  lockNativeAppNow,
  openNativeServerSettings,
  requestNativeNotificationPermission,
  setNativeBiometricEnabled,
  setNativeRelockMinutes,
  subscribeNativeIOSState
} from "../utils/native-bridge";
import {
  IOSNavBar,
  IOSSheet,
  IOSSwitch,
  ListRow,
  ListSection,
  SegmentedControl,
  SheetTextButton,
  cx,
  useTwoStepConfirm
} from "./ios";

interface DevicesViewProps {
  client: AgyLinkClient;
  devices: PairedDevice[];
  activeDevice: PairedDevice | null;
  deviceInfo?: DeviceInfo | null;
  modelUsage?: ModelUsageReport | null;
  loadingUsage?: boolean;
  onOpenUsage?: () => void;
  presence: Record<string, DevicePresence>;
  relayConnected: boolean;
  theme: ThemeMode;
  onChangeTheme: (t: ThemeMode) => void;
  onSelectDevice: (deviceId: string) => void;
  onRemoveDevice: (deviceId: string) => void;
  onRevokeAllDevices?: () => Promise<void> | void;
  onOpenPair: () => void;
  onClose?: () => void;
  onToast: (msg: string) => void;
  onLockNow?: () => void;
  pwaUpdate?: PwaUpdateState;
  onApplyPwaUpdate?: () => void;
  onCheckPwaUpdate?: () => void;
}

function platformLabel(p: string): string {
  if (p === "darwin") return "macOS";
  if (p === "win32") return "Windows";
  if (p === "linux") return "Linux";
  return "未知系统";
}

/** Settings-style text field row: label on the left, input on the right. */
function FieldRow({
  label,
  value,
  onChange,
  placeholder,
  type = "url"
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  type?: string;
}) {
  return (
    <label className="ios-list-row flex items-center pl-4 min-h-[44px] cursor-text">
      <span className="ios-list-row-body flex-1 min-w-0 flex items-center gap-3 pr-4 self-stretch">
        <span className="ios-body text-[var(--label)] w-[84px] shrink-0">{label}</span>
        <input
          type={type}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="flex-1 min-w-0 h-[44px] bg-transparent text-[17px] text-right text-[var(--label)] placeholder:text-[var(--label-3)] outline-none"
        />
      </span>
    </label>
  );
}

/** Centered blue/red action row (like iOS "Sign Out" rows). */
function ActionRow({
  children,
  onClick,
  disabled,
  destructive
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="ios-list-row ios-row-press w-full flex items-center pl-4 min-h-[44px] transition-colors disabled:opacity-40"
    >
      <span
        className={cx(
          "ios-list-row-body flex-1 min-w-0 flex items-center pr-4 py-[11px] self-stretch ios-body",
          destructive ? "text-[var(--ios-red)]" : "text-[var(--ios-blue)]"
        )}
      >
        {children}
      </span>
    </button>
  );
}

/** Settings icon square (29px, rounded 7px, white glyph). */
const iconCls = "w-[18px] h-[18px]";

export function DevicesView({
  client,
  devices,
  activeDevice,
  deviceInfo,
  modelUsage = null,
  loadingUsage = false,
  onOpenUsage,
  presence,
  relayConnected,
  theme,
  onChangeTheme,
  onSelectDevice,
  onRemoveDevice,
  onRevokeAllDevices,
  onOpenPair,
  onClose,
  onToast,
  onLockNow,
  pwaUpdate,
  onApplyPwaUpdate,
  onCheckPwaUpdate
}: DevicesViewProps) {
  const [notifier, setNotifier] = useState<NotifierConfig | null>(null);
  const [savingNotifier, setSavingNotifier] = useState(false);
  const [testingNotifier, setTestingNotifier] = useState(false);
  const nativeIOS = isNativeIOSApp();
  const [nativeBioState, setNativeBioState] = useState(() => getNativeIOSState());
  const [biometricEnabled, setBiometricEnabled] = useState(() =>
    nativeIOS
      ? (getNativeIOSState()?.biometricEnabled ?? true)
      : Boolean(getSavedBiometricLock())
  );
  const [enrollingBiometric, setEnrollingBiometric] = useState(false);
  const [pinEnabled, setPinEnabled] = useState(Boolean(getSavedPinHash()));
  const [webRelockMinutes, setWebRelockMinutes] = useState(() => loadWebRelockMinutes());
  const [pinSetupOpen, setPinSetupOpen] = useState(false);
  const [pinInput, setPinInput] = useState("");
  const [pingResult, setPingResult] = useState<Record<string, string>>({});
  const [pingingId, setPingingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const confirm = useTwoStepConfirm(3200);
  const revokedDeviceIds = useStore(uiStore, (s) => s.revokedDeviceIds);
  /** null: not known yet (the computer has to be asked whether it has this phone's subscription). */
  const [pushState, setPushState] = useState<PushState | null>(() => {
    const support = pushSupport();
    return support === "ok" ? null : support;
  });
  const [pushBusy, setPushBusy] = useState(false);
  const [pushPrefs, setPushPrefs] = useState(() => ({ ...DEFAULT_WEB_PUSH_PREFS }));
  const [savingPushPrefs, setSavingPushPrefs] = useState(false);
  const [testingPush, setTestingPush] = useState(false);
  /** The computer runs a version without system notifications: the section is left out. */
  const [pushMissingOnComputer, setPushMissingOnComputer] = useState(false);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [plugins, setPlugins] = useState<InstalledPluginItem[]>([]);
  const [loadingPlugins, setLoadingPlugins] = useState(false);
  const [togglingPluginId, setTogglingPluginId] = useState<string | null>(null);
  const [activePluginsDeviceId, setActivePluginsDeviceId] = useState<string | null>(null);

  useEffect(() => {
    setPlugins([]);
    setActivePluginsDeviceId(null);
    setPluginsOpen(false);
  }, [activeDevice?.deviceId]);

  async function loadPlugins() {
    if (!activeDevice || !activeOnline) return;
    const reqDevId = activeDevice.deviceId;
    setActivePluginsDeviceId(reqDevId);
    setLoadingPlugins(true);
    try {
      const res = await client.call<{ plugins: InstalledPluginItem[] }>(
        reqDevId,
        "plugins.list",
        {},
        8_000
      );
      if (activeDevice.deviceId !== reqDevId) return;
      setPlugins(res.plugins ?? []);
    } catch (err) {
      if (activeDevice.deviceId !== reqDevId) return;
      const msg = err instanceof Error ? err.message : "";
      onToast(
        /unknown rpc method/i.test(msg)
          ? "电脑端版本过旧，请先更新电脑端后再管理插件"
          : msg || "读取插件列表失败"
      );
    } finally {
      setLoadingPlugins(false);
    }
  }

  async function handleTogglePlugin(plugin: InstalledPluginItem) {
    if (!activeDevice || !activeOnline) return;
    const reqDevId = activeDevice.deviceId;
    if (activePluginsDeviceId && activePluginsDeviceId !== reqDevId) return;
    setTogglingPluginId(plugin.id);
    try {
      const res = await client.call<{ plugins: InstalledPluginItem[] }>(
        reqDevId,
        "plugins.toggle",
        { pluginId: plugin.id, enabled: !plugin.enabled },
        8_000
      );
      if (activeDevice.deviceId !== reqDevId) return;
      setPlugins(res.plugins ?? []);
      onToast(plugin.enabled ? `已停用「${plugin.name}」` : `已启用「${plugin.name}」`);
    } catch (err) {
      if (activeDevice.deviceId !== reqDevId) return;
      onToast(err instanceof Error ? err.message : "切换插件状态失败");
    } finally {
      setTogglingPluginId(null);
    }
  }

  const activeOnline = activeDevice
    ? Boolean(presence[activeDevice.deviceId]?.online) &&
      !revokedDeviceIds.includes(activeDevice.deviceId)
    : false;

  useEffect(() => {
    if (pushSupport() !== "ok") return;
    if (!activeDevice || !activeOnline) {
      setPushState(null);
      return;
    }
    let cancelled = false;
    setPushState(null);
    setPushMissingOnComputer(false);
    void pushStatusWithPrefs(client, activeDevice.deviceId)
      .then(({ state, prefs }) => {
        if (!cancelled) {
          setPushState(state);
          setPushPrefs(prefs);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        // A computer that predates system notifications does not know the call.
        const msg = err instanceof Error ? err.message : "";
        if (/unknown rpc method/i.test(msg)) {
          setPushMissingOnComputer(true);
        } else {
          setPushState("off");
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDevice?.deviceId, activeOnline]);

  async function togglePush(next: boolean) {
    if (!activeDevice || pushBusy) return;
    setPushBusy(true);
    try {
      if (next) {
        const state = await enablePush(client, activeDevice.deviceId);
        setPushState(state);
        if (state === "on") onToast("已开启：任务完成、等待审批或报错时，这台手机会收到系统通知");
        else if (state === "denied") onToast("系统已拒绝通知权限，请到系统设置里为本 App 打开通知");
      } else {
        await disablePush(client, activeDevice.deviceId);
        setPushState("off");
        onToast("已关闭这台手机的系统通知");
      }
    } catch (err) {
      // The browser registers with its vendor's push service first; on Android Chrome that is
      // Google's, which is not reachable from every network.
      const name = err instanceof Error ? err.name : "";
      onToast(
        name === "AbortError" || name === "NetworkError" || name === "InvalidStateError"
          ? "连不上浏览器厂商的推送服务（安卓 Chrome 需要能访问 Google）。可以改用下面的机器人推送"
          : err instanceof Error
            ? err.message
            : "操作失败，请重试"
      );
    } finally {
      setPushBusy(false);
    }
  }

  async function savePushPref(patch: Partial<typeof pushPrefs>) {
    if (!activeDevice || savingPushPrefs) return;
    const prev = pushPrefs;
    const next = { ...prev, ...patch };
    setPushPrefs(next);
    setSavingPushPrefs(true);
    try {
      const saved = await updatePushPrefs(client, activeDevice.deviceId, patch);
      setPushPrefs(saved);
    } catch (err) {
      setPushPrefs(prev);
      const msg = err instanceof Error ? err.message : "";
      onToast(
        /unknown rpc method/i.test(msg)
          ? "电脑端版本暂不支持单独设置手机通知选项，请先更新电脑端"
          : msg || "保存通知偏好失败"
      );
    } finally {
      setSavingPushPrefs(false);
    }
  }

  async function testPush() {
    if (!activeDevice || testingPush) return;
    setTestingPush(true);
    try {
      const res = await client.call<{ sent: number; errors: string[] }>(
        activeDevice.deviceId,
        "push.test"
      );
      if (res.sent > 0) onToast("已发出测试通知，几秒内应出现在通知栏");
      else onToast(`测试通知没有发出：${res.errors[0] ?? "推送服务没有响应"}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "测试通知失败");
    } finally {
      setTestingPush(false);
    }
  }

  useEffect(() => {
    confirm.reset();
    if (!activeDevice || !activeOnline) {
      setNotifier(null);
      return;
    }
    let cancelled = false;
    setNotifier(null);
    void client
      .call<{ notifier: NotifierConfig }>(activeDevice.deviceId, "notifier.get")
      .then((res) => {
        if (!cancelled) setNotifier(res.notifier);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDevice?.deviceId, activeOnline]);

  async function pingDevice(deviceId: string) {
    const t0 = performance.now();
    setPingingId(deviceId);
    try {
      await client.call(deviceId, "device.ping");
      const ms = Math.round(performance.now() - t0);
      setPingResult((prev) => ({ ...prev, [deviceId]: `${ms} ms` }));
      onToast(`端到端往返延迟: ${ms} ms`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Ping 失败");
    } finally {
      setPingingId((cur) => (cur === deviceId ? null : cur));
    }
  }

  async function saveNotifier() {
    if (!activeDevice || !notifier) return;
    setSavingNotifier(true);
    try {
      await client.call(activeDevice.deviceId, "notifier.set", { notifier });
      onToast("通知配置已通过 E2EE 保存到电脑端");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSavingNotifier(false);
    }
  }

  async function testNotifier() {
    if (!activeDevice) return;
    setTestingNotifier(true);
    try {
      const res = await client.call<{ sent: string[]; errors: string[] }>(
        activeDevice.deviceId,
        "notifier.test"
      );
      if (res.sent.length > 0) {
        onToast(`已发送测试通知到: ${res.sent.join(", ")}`);
      } else if (res.errors.length > 0) {
        onToast(`通知发送失败: ${res.errors.join("; ")}`);
      } else {
        onToast("请先填写至少一个通知 Webhook 地址");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "测试通知失败");
    } finally {
      setTestingNotifier(false);
    }
  }

  useEffect(() => {
    if (!nativeIOS) return;
    return subscribeNativeIOSState((st) => {
      setNativeBioState(st);
      setBiometricEnabled(st.biometricEnabled);
    });
  }, [nativeIOS]);

  async function toggleNativeBiometric(next: boolean) {
    if (enrollingBiometric) return;
    setEnrollingBiometric(true);
    try {
      const res = await setNativeBiometricEnabled(next);
      setBiometricEnabled(res.enabled);
      setNativeBioState(getNativeIOSState());
      if (res.ok) {
        onToast(
          res.enabled
            ? "已开启灵动岛无感刷脸锁屏（零底部抽屉）"
            : "已关闭原生面容 ID 锁屏"
        );
      } else if (res.error) {
        onToast(res.error);
      }
    } finally {
      setEnrollingBiometric(false);
    }
  }

  async function updateNativeRelock(mins: number) {
    const res = await setNativeRelockMinutes(mins);
    if (res.ok) {
      setNativeBioState(getNativeIOSState());
      onToast(
        mins <= 0
          ? "已设为每次打开或切回均需刷脸"
          : mins >= 10080
            ? "已设为每 7 天刷脸一次"
            : mins >= 1440
              ? "已设为每 24 小时刷脸一次"
              : "已设为每 1 小时刷脸一次"
      );
    }
  }

  function updateWebRelock(mins: number) {
    const saved = saveWebRelockMinutes(mins);
    if (saved > 0 && !loadLastVerifiedUnlockAt()) {
      recordVerifiedUnlock();
    }
    setWebRelockMinutes(saved);
    onToast(
      saved <= 0
        ? "已设为每次打开或切回均需解锁"
        : saved >= 10080
          ? "已设为每 7 天验证一次"
          : saved >= 1440
            ? "已设为每 24 小时验证一次"
            : "已设为每 1 小时验证一次"
    );
  }

  async function enablePin() {
    const cleanPin = pinInput.trim();
    if (!/^\d{4,6}$/.test(cleanPin)) {
      onToast("请输入 4~6 位数字 PIN");
      return;
    }
    const h = await hashPin(cleanPin);
    savePinHash(h);
    savePinLength(cleanPin.length);
    recordVerifiedUnlock();
    setPinEnabled(true);
    setPinSetupOpen(false);
    setPinInput("");
    onToast(biometricEnabled ? "备用 PIN 已设置" : "本地 PIN 锁已开启（默认每 7 天验证一次）");
  }

  function clearPin() {
    savePinHash(null);
    if (!getSavedBiometricLock()) {
      clearVerifiedUnlock();
    }
    setPinEnabled(false);
    onToast("已关闭本地 PIN 锁");
  }

  async function enableBiometric() {
    if (enrollingBiometric) return;
    if (!isWebAuthnSupported()) {
      onToast("当前浏览器不支持面容 ID，请使用 iPhone Safari");
      return;
    }
    // The PIN is the way back in when Face ID cannot be used (the passkey was deleted, the
    // keychain is off, the browser refuses). Without one, the only recovery is clearing the
    // site data and pairing every computer again, so a PIN has to exist first and is kept.
    if (!getSavedPinHash()) {
      setPinSetupOpen(true);
      onToast("请先设置备用 PIN，面容 ID 不可用时用它解锁");
      return;
    }
    setEnrollingBiometric(true);
    try {
      await enrollBiometricLock();
      setPinSetupOpen(false);
      setPinInput("");
      setBiometricEnabled(true);
      onToast("已开启面容 ID 锁屏，PIN 保留为备用");
    } catch (err) {
      onToast(formatBiometricError(err));
    } finally {
      setEnrollingBiometric(false);
    }
  }

  function disableBiometric() {
    clearBiometricLock();
    if (!getSavedPinHash()) {
      clearVerifiedUnlock();
    }
    setBiometricEnabled(false);
    onToast(getSavedPinHash() ? "已关闭面容 ID 锁屏，仍需 PIN 解锁" : "已关闭面容 ID 锁屏");
  }

  const bridgeConnected = Boolean(deviceInfo?.desktopBridgeConnected);

  const devicesFooter = (
    <div className="space-y-0.5">
      {activeDevice && activeOnline && (
        <div className="flex items-center gap-1.5">
          <span
            className={cx(
              "w-1.5 h-1.5 rounded-full shrink-0",
              bridgeConnected ? "bg-[var(--ios-green)]" : "bg-[var(--ios-gray)]"
            )}
          />
          <span>
            {bridgeConnected
              ? "桌面端实时直连 (Sidecar)"
              : "后台 ACP 模式（桌面端未连接）"}
          </span>
        </div>
      )}
      <div>
        连接线路：{relayConnected ? <LinkRoute client={client} detail /> : "重连中…"}
        <div>中继仅转发端到端密文</div>
      </div>
    </div>
  );

  return (
    <div className="flex-1 min-h-0 h-full w-full flex flex-col bg-[var(--bg-grouped)] text-[var(--label)]">
      <IOSNavBar
        grouped
        title="设置"
        left={
          <button
            type="button"
            onClick={onOpenPair}
            className="ios-press h-11 px-2 flex items-center gap-1 text-[var(--ios-blue)] ios-body"
          >
            <Plus className="w-[20px] h-[20px]" strokeWidth={2.2} />
            <span>绑定电脑</span>
          </button>
        }
        right={
          onClose ? (
            <SheetTextButton bold onClick={onClose}>
              完成
            </SheetTextButton>
          ) : undefined
        }
      />

      <div
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-5 space-y-8"
        style={{ paddingBottom: "max(env(safe-area-inset-bottom, 0px), 24px)" }}
      >
        {/* ------------ Paired computers ------------ */}
        <ListSection
          header={`已配对电脑${devices.length > 0 ? `（${devices.length}）` : ""}`}
          footer={devicesFooter}
        >
          {devices.length === 0 ? (
            <>
              <div className="px-4 py-4 ios-subhead text-[var(--label-2)] text-center leading-relaxed ios-list-row">
                <span className="ios-list-row-body block">
                  暂无绑定电脑。在电脑上获取 6 位配对码后，点下方按钮完成绑定。
                </span>
              </div>
              <ActionRow onClick={onOpenPair}>
                <span className="flex items-center gap-1.5">
                  <Plus className="w-[18px] h-[18px]" strokeWidth={2.2} />
                  绑定电脑
                </span>
              </ActionRow>
            </>
          ) : (
            devices.map((d) => {
              const revoked = revokedDeviceIds.includes(d.deviceId);
              const online = Boolean(presence[d.deviceId]?.online) && !revoked;
              const isCurrent = activeDevice?.deviceId === d.deviceId;
              const expanded = expandedId === d.deviceId;
              const armed = confirm.isArmed(`rm:${d.deviceId}`);
              const ping = pingResult[d.deviceId];
              const selectRow = () => {
                if (isCurrent) {
                  setExpandedId(expanded ? null : d.deviceId);
                } else {
                  onSelectDevice(d.deviceId);
                }
              };
              return (
                <div key={d.deviceId}>
                  <div
                    role="button"
                    tabIndex={0}
                    aria-label={isCurrent ? `${d.deviceName}（当前电脑）` : `切换到 ${d.deviceName}`}
                    onClick={selectRow}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        selectRow();
                      }
                    }}
                    className="ios-list-row flex items-center gap-3 pl-4 min-h-[60px] ios-row-press transition-colors cursor-pointer select-none outline-none"
                  >
                      <span
                        className={cx(
                          "w-[29px] h-[29px] rounded-[7px] flex items-center justify-center shrink-0 text-white",
                          online ? "bg-[var(--ios-blue)]" : "bg-[var(--ios-gray)]"
                        )}
                      >
                        <Monitor className={iconCls} strokeWidth={2} />
                      </span>
                      <span
                        className="ios-list-row-body flex-1 min-w-0 flex items-center gap-2 py-2 pr-1 self-stretch"
                        style={
                          expanded
                            ? { boxShadow: "inset 0 -0.5px 0 var(--separator)" }
                            : undefined
                        }
                      >
                        <span className="flex-1 min-w-0">
                          <span className="block ios-body truncate">{d.deviceName}</span>
                          <span className="flex items-center gap-1 ios-footnote text-[var(--label-2)] mt-0.5 tabular-nums min-w-0">
                            <span className="shrink-0">{platformLabel(d.platform)}</span>
                            <span className="shrink-0">·</span>
                            <ShieldCheck className="w-3 h-3 shrink-0" strokeWidth={2.2} />
                            <span className="truncate">安全码 {d.safetyCode}</span>
                            {ping && (
                              <>
                                <span className="shrink-0">·</span>
                                <span className="shrink-0">{ping}</span>
                              </>
                            )}
                          </span>
                        </span>
                        <span
                          className={cx(
                            "ios-subhead shrink-0",
                            revoked
                              ? "text-[var(--ios-red)]"
                              : online
                                ? "text-[var(--ios-green)]"
                                : "text-[var(--label-2)]"
                          )}
                        >
                          {revoked ? "已取消配对" : online ? "在线" : "离线"}
                        </span>
                        <span className="w-5 shrink-0 flex justify-center">
                          {isCurrent && (
                            <Check
                              className="w-[18px] h-[18px] text-[var(--ios-blue)]"
                              strokeWidth={2.8}
                            />
                          )}
                        </span>
                        <button
                          type="button"
                          aria-label={expanded ? "收起设备操作" : "设备操作"}
                          aria-expanded={expanded}
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpandedId(expanded ? null : d.deviceId);
                          }}
                          className="ios-press w-11 h-11 shrink-0 -mr-0.5 flex items-center justify-center text-[var(--ios-blue)]"
                        >
                          <Info className="w-[22px] h-[22px]" strokeWidth={1.9} />
                        </button>
                      </span>
                  </div>
                  {expanded && (
                    <div className="ios-list-row pl-[60px] ios-anim-fade">
                      <div className="ios-list-row-body flex items-center gap-2 pr-4 py-2.5">
                        {revoked ? (
                          <button
                            type="button"
                            onClick={onOpenPair}
                            className="ios-press flex-1 h-9 rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] ios-subhead font-semibold flex items-center justify-center gap-1.5"
                          >
                            <Plus className="w-4 h-4" strokeWidth={2.4} />
                            重新配对
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={!online || pingingId === d.deviceId}
                            onClick={() => void pingDevice(d.deviceId)}
                            className="ios-press flex-1 h-9 rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] ios-subhead font-semibold flex items-center justify-center gap-1.5 disabled:opacity-40"
                          >
                            <Activity className="w-4 h-4" strokeWidth={2.2} />
                            {pingingId === d.deviceId ? "测速中…" : "测速"}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            confirm.trigger(`rm:${d.deviceId}`, () => {
                              setExpandedId(null);
                              onRemoveDevice(d.deviceId);
                            })
                          }
                          title={armed ? "再次点击确认解绑" : "解绑"}
                          className={cx(
                            "ios-press flex-1 h-9 rounded-full ios-subhead font-semibold flex items-center justify-center gap-1.5 transition-colors",
                            armed
                              ? "bg-[var(--ios-red)] text-white"
                              : "bg-[rgba(255,59,48,0.12)] text-[var(--ios-red)]"
                          )}
                        >
                          <Trash2 className="w-4 h-4" strokeWidth={2.2} />
                          {armed ? "确认解绑" : "解绑"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
          {devices.length > 0 && onRevokeAllDevices && (
            <ActionRow
              destructive
              onClick={() =>
                confirm.trigger("revoke-all-devices", () => {
                  setExpandedId(null);
                  void onRevokeAllDevices();
                })
              }
            >
              {confirm.isArmed("revoke-all-devices")
                ? "再次点击确认清除全部授权"
                : "清除本机全部电脑授权"}
            </ActionRow>
          )}
        </ListSection>

        {/* ------------ Model usage ------------ */}
        {activeDevice && onOpenUsage && (
          <ListSection header="模型用量">
            {loadingUsage && !modelUsage ? (
              <div className="ios-list-row px-4">
                <div className="ios-list-row-body py-3 space-y-2 animate-pulse">
                  <div className="h-3.5 w-28 rounded bg-[var(--fill-3)]" />
                  <div className="h-1.5 w-full rounded-full bg-[var(--fill-3)]" />
                  <div className="ios-footnote text-[var(--label-2)]">
                    正在拉取当前电脑配额与消耗…
                  </div>
                </div>
              </div>
            ) : !modelUsage || modelUsage.quotaGroups.length === 0 ? (
              <ListRow
                icon={<BarChart3 className={iconCls} strokeWidth={2} />}
                iconBg="bg-[var(--ios-blue)]"
                title="暂无配额数据"
                subtitle={
                  activeOnline
                    ? "点「查看明细」获取各模型配额与今日消耗"
                    : "当前设备离线，暂无缓存用量数据"
                }
                multilineSubtitle
              />
            ) : (
              <>
                {modelUsage.quotaGroups.map((g) => {
                  const minFrac = getPrimaryRemainingFraction(g);
                  const sortedBuckets = sortQuotaBuckets(g.buckets);
                  return (
                    <div key={g.id} className="ios-list-row pl-4">
                      <div className="ios-list-row-body pr-4 py-[11px] space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="ios-body truncate">{localizeGroupName(g.name)}</span>
                          {minFrac !== null ? (
                            <span
                              className={cx(
                                "ios-subhead font-semibold tabular-nums shrink-0",
                                getQuotaTone(minFrac).text
                              )}
                            >
                              最低余 {formatQuotaPercent(minFrac)}%
                            </span>
                          ) : (
                            <span className="ios-subhead text-[var(--label-2)] shrink-0">
                              无周期限额
                            </span>
                          )}
                        </div>
                        {sortedBuckets.length > 0 && (
                          <div className="grid grid-cols-2 gap-x-4 gap-y-2">
                            {sortedBuckets.map((b) => {
                              const pct = formatQuotaPercent(b.remainingFraction);
                              const tone = getQuotaTone(b.remainingFraction);
                              return (
                                <div key={b.id} className="min-w-0 space-y-1">
                                  <div className="flex items-center justify-between gap-1 ios-caption text-[var(--label-2)] tabular-nums">
                                    <span className="truncate">{localizeBucketLabel(b)}</span>
                                    <span className={cx("font-semibold shrink-0", tone.text)}>
                                      {pct}%
                                    </span>
                                  </div>
                                  <div className="h-1 rounded-full bg-[var(--fill-3)] overflow-hidden">
                                    <div
                                      className={cx("h-full rounded-full", tone.bar)}
                                      style={{ width: `${pct === 0 ? 0 : Math.max(2, pct)}%` }}
                                    />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
                <ListRow
                  title="今日有效消耗"
                  detail={formatCompactTokens(modelUsage.windows.today.totalTokens)}
                />
                <ListRow
                  title="近 7 天"
                  detail={formatCompactTokens(modelUsage.windows.week.totalTokens)}
                />
              </>
            )}
            <ListRow
              title="查看明细"
              titleClassName="text-[var(--ios-blue)]"
              chevron
              onClick={() => {
                onClose?.();
                onOpenUsage();
              }}
            />
          </ListSection>
        )}

        {/* ------------ System notifications on this phone ------------ */}
        {activeDevice && !pushMissingOnComputer && (
          <ListSection
            header="系统通知（这台手机）"
            footer={
              nativeIOS
                ? "灵动岛原生应用采用前台零延迟直连流式传输与零底部抽屉面容解锁；iOS 系统后台 Web Push 横幅通知通过 Safari「添加到主屏幕」版送达，也可同时开启下方机器人推送。"
                : pushState === "needs-install"
                  ? "iPhone 需要先把本页「添加到主屏幕」，再从主屏幕图标打开，才能收到系统通知（iOS 16.4 及以上）。"
                  : pushState === "unsupported"
                    ? "这个浏览器不支持系统通知。可以改用下面的机器人推送。"
                    : pushState === "denied"
                      ? "通知权限已被拒绝。请到系统设置里为本 App 打开通知，再回来开启。"
                      : pushState === "elsewhere"
                        ? "系统通知目前开在另一台电脑上。一台手机同一时间只能接收一台电脑的系统通知，在这里开启会把它移过来。"
                        : "锁屏或 App 在后台时，由电脑直接通知这台手机，不需要机器人。正在看 App 时不会重复提醒。提醒哪些事由下面三个开关决定。"
            }
          >
            {nativeIOS && (
              <ListRow
                icon={<ScanFace className={iconCls} strokeWidth={2} />}
                iconBg="bg-[var(--ios-indigo)]"
                title="灵动岛原生直连模式"
                subtitle="当前原生端专享前台高速流式直连与零弹窗刷脸；如需系统锁屏横幅推送，可在 Safari 将同一地址「添加到主屏幕」开启通知，或配合下方机器人推送使用。"
                multilineSubtitle
              />
            )}
            {(!nativeIOS || (pushState !== "needs-install" && pushState !== "unsupported")) && (
              <ListRow
                icon={<BellRing className={iconCls} strokeWidth={2} />}
                iconBg="bg-[var(--ios-red)]"
                title="锁屏通知"
                subtitle={
                  !activeOnline
                    ? "电脑在线时才能开关"
                    : pushState === null
                      ? "正在查询…"
                      : undefined
                }
                accessory={
                  <IOSSwitch
                    label="锁屏通知"
                    checked={pushState === "on"}
                    disabled={
                      !activeOnline ||
                      pushBusy ||
                      pushState === null ||
                      pushState === "unsupported" ||
                      pushState === "needs-install" ||
                      pushState === "denied"
                    }
                    onChange={(v) => void togglePush(v)}
                  />
                }
              />
            )}
            {pushState === "on" && (
              <>
                <ListRow
                  title="等待审批时提醒"
                  accessory={
                    <IOSSwitch
                      label="等待审批时提醒"
                      checked={pushPrefs.notifyOnPermission}
                      disabled={!activeOnline || savingPushPrefs}
                      onChange={(v) => void savePushPref({ notifyOnPermission: v })}
                    />
                  }
                />
                <ListRow
                  title="任务完成时提醒"
                  accessory={
                    <IOSSwitch
                      label="任务完成时提醒"
                      checked={pushPrefs.notifyOnDone}
                      disabled={!activeOnline || savingPushPrefs}
                      onChange={(v) => void savePushPref({ notifyOnDone: v })}
                    />
                  }
                />
                <ListRow
                  title="执行报错时提醒"
                  accessory={
                    <IOSSwitch
                      label="执行报错时提醒"
                      checked={pushPrefs.notifyOnError}
                      disabled={!activeOnline || savingPushPrefs}
                      onChange={(v) => void savePushPref({ notifyOnError: v })}
                    />
                  }
                />
                <ListRow
                  title="锁屏显示内容详情"
                  subtitle="关闭时锁屏仅显示事件类型，不暴露项目名和对话内容"
                  multilineSubtitle
                  accessory={
                    <IOSSwitch
                      label="锁屏显示内容详情"
                      checked={pushPrefs.showDetailsOnLockScreen}
                      disabled={!activeOnline || savingPushPrefs}
                      onChange={(v) => void savePushPref({ showDetailsOnLockScreen: v })}
                    />
                  }
                />
                <ActionRow disabled={!activeOnline || testingPush} onClick={() => void testPush()}>
                  {testingPush ? "正在发送…" : "发送测试通知"}
                </ActionRow>
              </>
            )}
          </ListSection>
        )}

        {/* ------------ Push notifications ------------ */}
        {activeDevice && notifier && (
          <>
            <ListSection
              header="提醒与机器人推送"
              footer="三类事件的开关同时作用于系统通知和机器人推送。机器人由电脑端直接发送，国内网络可用。"
            >
              <ListRow
                icon={<Bell className={iconCls} strokeWidth={2} />}
                iconBg="bg-[var(--ios-red)]"
                title="启用机器人推送"
                accessory={
                  <IOSSwitch
                    label="启用机器人推送"
                    checked={notifier.enabled}
                    onChange={(v) => setNotifier({ ...notifier, enabled: v })}
                  />
                }
              />
              <ListRow
                title="任务完成"
                accessory={
                  <IOSSwitch
                    label="任务完成时推送"
                    checked={notifier.notifyOnDone}
                    onChange={(v) => setNotifier({ ...notifier, notifyOnDone: v })}
                  />
                }
              />
              <ListRow
                title="等待审批"
                accessory={
                  <IOSSwitch
                    label="等待审批时推送"
                    checked={notifier.notifyOnPermission}
                    onChange={(v) => setNotifier({ ...notifier, notifyOnPermission: v })}
                  />
                }
              />
              <ListRow
                title="执行报错"
                accessory={
                  <IOSSwitch
                    label="执行报错时推送"
                    checked={notifier.notifyOnError}
                    onChange={(v) => setNotifier({ ...notifier, notifyOnError: v })}
                  />
                }
              />
            </ListSection>

            <ListSection
              header="推送渠道"
              footer="至少填写一个机器人地址。配置经端到端加密保存到电脑端。"
            >
              <FieldRow
                label="飞书"
                value={notifier.feishuWebhook}
                onChange={(v) => setNotifier({ ...notifier, feishuWebhook: v })}
                placeholder="open.feishu.cn 机器人地址"
              />
              <FieldRow
                label="企业微信"
                value={notifier.wecomWebhook}
                onChange={(v) => setNotifier({ ...notifier, wecomWebhook: v })}
                placeholder="qyapi.weixin.qq.com 地址"
              />
              <FieldRow
                label="Bark"
                value={notifier.barkUrl}
                onChange={(v) => setNotifier({ ...notifier, barkUrl: v })}
                placeholder="api.day.app/<key>"
              />
              <FieldRow
                label="通用"
                value={notifier.customWebhook}
                onChange={(v) => setNotifier({ ...notifier, customWebhook: v })}
                placeholder="JSON Webhook 地址"
              />
            </ListSection>

            <ListSection>
              <ActionRow
                disabled={!activeOnline || savingNotifier}
                onClick={() => void saveNotifier()}
              >
                {savingNotifier ? "正在保存…" : "保存推送配置"}
              </ActionRow>
              <ActionRow
                disabled={!activeOnline || testingNotifier}
                onClick={() => void testNotifier()}
              >
                {testingNotifier ? "正在发送…" : "发送测试"}
              </ActionRow>
            </ListSection>
          </>
        )}

        {/* ------------ Appearance ------------ */}
        <ListSection header="外观">
          <div className="ios-list-row px-4 py-3 flex items-center gap-3">
            <span className="w-[29px] h-[29px] rounded-[7px] flex items-center justify-center shrink-0 text-white bg-[#5856D6]">
              <Moon className={iconCls} strokeWidth={2} />
            </span>
            <SegmentedControl<ThemeMode>
              className="flex-1"
              value={theme}
              onChange={onChangeTheme}
              options={[
                { value: "system", label: "跟随系统" },
                { value: "light", label: "浅色" },
                { value: "dark", label: "深色" }
              ]}
            />
          </div>
        </ListSection>

        {/* ------------ Security ------------ */}
        {nativeIOS ? (
          <ListSection
            header="安全（灵动岛原生直刷）"
            footer="当前运行于 iOS 原生外壳模式：直接调用系统灵动岛面容核验，完全跳过网页通行密钥底部抽屉；面容不可用时自动支持手机系统锁屏密码兜底。"
          >
            <ListRow
              icon={<ScanFace className={iconCls} strokeWidth={2} />}
              iconBg="bg-[var(--ios-green)]"
              title="灵动岛无感面容锁"
              subtitle="打开或后台超时切回时直接顶栏扫脸秒进"
              detail={enrollingBiometric ? "核验中…" : undefined}
              accessory={
                <IOSSwitch
                  label="开启灵动岛无感面容锁"
                  checked={biometricEnabled}
                  disabled={enrollingBiometric || nativeBioState?.biometricSupported === false}
                  onChange={(v) => void toggleNativeBiometric(v)}
                />
              }
            />
            {biometricEnabled && (
              <div className="ios-list-row px-4 py-3 flex items-center gap-3">
                <span className="text-[14.5px] text-[var(--label)] shrink-0">解锁有效期</span>
                <SegmentedControl<"0" | "60" | "1440" | "10080">
                  className="flex-1"
                  value={
                    (nativeBioState?.relockMinutes ?? 10080) <= 0
                      ? "0"
                      : (nativeBioState?.relockMinutes ?? 10080) >= 10080
                        ? "10080"
                        : (nativeBioState?.relockMinutes ?? 10080) >= 1440
                          ? "1440"
                          : "60"
                  }
                  onChange={(v) => void updateNativeRelock(Number(v))}
                  options={[
                    { value: "0", label: "每次" },
                    { value: "60", label: "1 小时" },
                    { value: "1440", label: "1 天" },
                    { value: "10080", label: "7 天" }
                  ]}
                />
              </div>
            )}
            {biometricEnabled && (
              <ActionRow onClick={() => lockNativeAppNow()}>
                立即锁屏并测试灵动岛直刷
              </ActionRow>
            )}
          </ListSection>
        ) : (
        <ListSection
          header="安全"
          footer={
            biometricEnabled
              ? pinEnabled
                ? "默认每 7 天验证一次面容 ID，有效期内重新打开或切回应用直接进入、无需重复刷脸；面容 ID 不可用时可改用备用 PIN。要清除 PIN，请先关闭面容 ID 锁屏。凭证仅保存在本机。"
                : "尚未设置备用 PIN：如果面容 ID 的通行密钥被删除或无法使用，将无法解锁，只能清除网站数据后重新配对。建议现在设置。"
              : "开启后默认每 7 天验证一次，有效期内免重复刷脸，同时防止手机外借时误触。开启面容 ID 前需要先设置备用 PIN。凭证仅保存在本机。"
          }
        >
          {biometricEnabled ? (
            <ListRow
              icon={<ScanFace className={iconCls} strokeWidth={2} />}
              iconBg="bg-[var(--ios-green)]"
              title="面容 ID 锁屏"
              detail="已开启"
            />
          ) : (
            <ListRow
              icon={<ScanFace className={iconCls} strokeWidth={2} />}
              iconBg="bg-[var(--ios-green)]"
              title="面容 ID 锁屏"
              detail={enrollingBiometric ? "正在验证…" : undefined}
              accessory={
                <IOSSwitch
                  label="开启面容 ID 锁屏"
                  checked={false}
                  disabled={enrollingBiometric}
                  onChange={(v) => {
                    if (v) void enableBiometric();
                  }}
                />
              }
            />
          )}

          {pinEnabled ? (
            <ListRow
              icon={<Lock className={iconCls} strokeWidth={2} />}
              iconBg="bg-[var(--ios-gray)]"
              title={biometricEnabled ? "锁屏 PIN（备用）" : "锁屏 PIN"}
              detail="已开启"
            />
          ) : (
            <>
              <ListRow
                icon={<Lock className={iconCls} strokeWidth={2} />}
                iconBg="bg-[var(--ios-gray)]"
                title="锁屏 PIN（备用）"
                accessory={
                  <IOSSwitch
                    label="开启锁屏 PIN"
                    checked={pinSetupOpen}
                    onChange={(v) => {
                      setPinSetupOpen(v);
                      if (!v) setPinInput("");
                    }}
                  />
                }
              />
              {pinSetupOpen && (
                <div className="ios-list-row flex items-center pl-4 min-h-[44px] ios-anim-fade">
                  <span className="ios-list-row-body flex-1 min-w-0 flex items-center gap-2 pr-2 self-stretch">
                    <input
                      type="password"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      autoComplete="off"
                      maxLength={6}
                      autoFocus
                      value={pinInput}
                      onChange={(e) =>
                        setPinInput(e.target.value.replace(/\D/g, "").slice(0, 6))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void enablePin();
                      }}
                      placeholder="输入 4~6 位数字"
                      className="flex-1 min-w-0 h-[44px] bg-transparent text-[17px] tracking-[0.2em] text-[var(--label)] placeholder:tracking-normal placeholder:text-[var(--label-3)] outline-none tabular-nums"
                    />
                    <SheetTextButton
                      bold
                      disabled={!/^\d{4,6}$/.test(pinInput)}
                      onClick={() => void enablePin()}
                    >
                      启用
                    </SheetTextButton>
                  </span>
                </div>
              )}
            </>
          )}

          {(biometricEnabled || pinEnabled) && (
            <div className="ios-list-row px-4 py-3 flex items-center gap-3">
              <span className="text-[14.5px] text-[var(--label)] shrink-0">解锁有效期</span>
              <SegmentedControl<"0" | "60" | "1440" | "10080">
                className="flex-1"
                value={
                  webRelockMinutes <= 0
                    ? "0"
                    : webRelockMinutes >= 10080
                      ? "10080"
                      : webRelockMinutes >= 1440
                        ? "1440"
                        : "60"
                }
                onChange={(v) => updateWebRelock(Number(v))}
                options={[
                  { value: "0", label: "每次" },
                  { value: "60", label: "1 小时" },
                  { value: "1440", label: "1 天" },
                  { value: "10080", label: "7 天" }
                ]}
              />
            </div>
          )}

          {(biometricEnabled || pinEnabled) && onLockNow && (
            <ActionRow onClick={onLockNow}>立即锁定</ActionRow>
          )}

          {biometricEnabled && (
            <ActionRow
              destructive
              onClick={() => confirm.trigger("biometric", disableBiometric)}
            >
              {confirm.isArmed("biometric") ? "再次点击确认关闭面容 ID" : "关闭面容 ID 锁屏"}
            </ActionRow>
          )}
          {/* While Face ID is on, the PIN is the only other way in, so it cannot be removed. */}
          {pinEnabled && !biometricEnabled && (
            <ActionRow destructive onClick={() => confirm.trigger("pin", clearPin)}>
              {confirm.isArmed("pin") ? "再次点击确认清除 PIN" : "清除 PIN"}
            </ActionRow>
          )}
        </ListSection>
        )}

        {/* ------------ Native Server / Add to Home Screen ------------ */}
        {nativeIOS ? (
          <ListSection
            header="原生客户端连接"
            footer="如需切换中继服务器地址或重新扫码直连，可在此打开原生连接面板。"
          >
            <ListRow
              icon={<Smartphone className={iconCls} strokeWidth={2} />}
              iconBg="bg-[var(--ios-blue)]"
              title="服务器连接地址"
              subtitle={typeof window !== "undefined" ? window.location.origin + window.location.pathname : ""}
              detail="更换"
              chevron
              onClick={() => openNativeServerSettings()}
            />
          </ListSection>
        ) : (
        <ListSection
          header="安装到手机"
          footer="安装 iOS 原生外壳后可开启顶部灵动岛零弹窗无感刷脸；也可直接通过浏览器添加到主屏幕。"
        >
          <ListRow
            icon={<ScanFace className={iconCls} strokeWidth={2} />}
            iconBg="bg-[var(--ios-indigo)]"
            title="在 iOS 原生应用中打开并同步连接"
            subtitle="装好原生安装包后点此行：自动唤起原生端并带入当前连接地址（同时复制到剪贴板）"
            multilineSubtitle
            chevron
            onClick={() => {
              const url = `${window.location.origin}${window.location.pathname}`;
              if (navigator.clipboard?.writeText) {
                void navigator.clipboard.writeText(url).catch(() => undefined);
              }
              window.location.href = `agylink://connect?url=${encodeURIComponent(url)}`;
            }}
          />
          <ListRow
            icon={<Smartphone className={iconCls} strokeWidth={2} />}
            iconBg="bg-[var(--ios-blue)]"
            title="iPhone Safari 主屏幕"
            subtitle="点底部分享按钮 →「添加到主屏幕」"
            multilineSubtitle
          />
          <ListRow
            icon={<Smartphone className={iconCls} strokeWidth={2} />}
            iconBg="bg-[var(--ios-green)]"
            title="Android 浏览器"
            subtitle="Chrome / Edge / 小米浏览器：右上角菜单 →「安装应用 / 添加到桌面」"
            multilineSubtitle
          />
        </ListSection>
        )}

        {/* ------------ App Version, Diagnostics & Update ------------ */}
        {nativeIOS && (
          <ListSection
            header="原生通知快捷操作"
            footer="授权后，在通知栏即可直接「允许一次」「拒绝」或输入替代指令回复。"
          >
            <ListRow
              icon={<BellRing className={iconCls} strokeWidth={2} />}
              iconBg="bg-[var(--ios-orange)]"
              title="开启通知栏直批与角标"
              detail="授权"
              chevron
              onClick={() => {
                void requestNativeNotificationPermission().then((granted) => {
                  onToast(
                    granted
                      ? "已开启 iOS 原生交互通知"
                      : "未获得通知权限，请在系统设置中开启"
                  );
                });
              }}
            />
          </ListSection>
        )}
        {activeDevice && activeOnline && (
          <ListSection
            header="电脑端扩展"
            footer="停用或启用插件前会二次确认，仅修改启停状态，不暴露任何密钥。"
          >
            <ListRow
              icon={<ShieldCheck className={iconCls} strokeWidth={2} />}
              iconBg="bg-[var(--ios-indigo)]"
              title="电脑端插件与技能"
              subtitle="查看已安装插件数量并按需启停"
              chevron
              onClick={() => {
                setPluginsOpen(true);
                void loadPlugins();
              }}
            />
          </ListSection>
        )}
        <ListSection header="应用更新与诊断">
          {pwaUpdate && (onApplyPwaUpdate || onCheckPwaUpdate) && (
            pwaUpdate.available ? (
              <ListRow
                icon={
                  <RefreshCw
                    className={cx(iconCls, pwaUpdate.updating && "animate-spin")}
                    strokeWidth={2}
                  />
                }
                iconBg="bg-[var(--ios-blue)]"
                title="发现新版本"
                titleClassName="text-[var(--ios-blue)] font-semibold"
                subtitle="新版已就绪，点击立即切换并重载"
                detail={pwaUpdate.updating ? "更新中…" : "立即更新"}
                onClick={pwaUpdate.updating ? undefined : onApplyPwaUpdate}
              />
            ) : (
              <ListRow
                icon={
                  <RefreshCw
                    className={cx(iconCls, pwaUpdate.checking && "animate-spin")}
                    strokeWidth={2}
                  />
                }
                iconBg="bg-[var(--ios-gray)]"
                title="检查新版本"
                subtitle={
                  pwaUpdate.checkStatus === "failed"
                    ? "上次检查未连通服务器，点击重试"
                    : undefined
                }
                detail={
                  pwaUpdate.checking
                    ? "检查中…"
                    : pwaUpdate.checkStatus === "up-to-date"
                      ? "已是最新"
                      : pwaUpdate.checkStatus === "failed"
                        ? "检查失败"
                        : "点击检查"
                }
                onClick={pwaUpdate.checking ? undefined : onCheckPwaUpdate}
              />
            )
          )}
          <ListRow
            icon={<Copy className={iconCls} strokeWidth={2} />}
            iconBg="bg-[var(--ios-indigo)]"
            title="复制脱敏诊断信息"
            subtitle="仅含版本、线路延迟、在线状态与系统类型，不含任何密钥或聊天内容"
            multilineSubtitle
            chevron
            onClick={() => {
              const sample = client.routeMeter.read();
              const routeLabel =
                sample?.route === "lan"
                  ? "lan"
                  : sample?.route === "public"
                    ? "public"
                    : "unknown";
              const lines = [
                "AgyLink 脱敏诊断摘要",
                `应用版本: ${pwaUpdate?.currentShellVersion ?? "unknown"}`,
                `构建标识: ${pwaUpdate?.currentBuildId ?? "unknown"}`,
                `中继连接: ${relayConnected ? "connected" : "disconnected"}`,
                `当前线路: ${routeLabel}${sample?.ms != null ? ` (${sample.ms} ms)` : ""}`,
                `当前电脑在线: ${activeOnline ? "yes" : "no"}`,
                `已配对电脑数: ${devices.length}`,
                `电脑端版本: ${deviceInfo?.agyVersion ?? "unknown"}`,
                `运行平台: ${deviceInfo?.platform ? platformLabel(deviceInfo.platform) : "unknown"}`,
                `采集时间: ${new Date().toISOString()}`
              ];
              const text = lines.join("\n");
              if (navigator.clipboard?.writeText) {
                void navigator.clipboard
                  .writeText(text)
                  .then(() => onToast("已复制脱敏诊断信息"))
                  .catch(() => onToast("复制失败，请检查浏览器剪贴板权限"));
              } else {
                onToast("当前环境不支持自动复制");
              }
            }}
          />
        </ListSection>

        <div className="px-8 pb-2 text-center ios-footnote text-[var(--label-3)] space-y-0.5">
          <div>AgyLink · 端到端加密远程控制</div>
          {deviceInfo?.agyVersion && activeDevice && (
            <div className="tabular-nums">
              {activeDevice.deviceName} · Antigravity {deviceInfo.agyVersion}
            </div>
          )}
        </div>
      </div>

      <IOSSheet
        open={pluginsOpen}
        onClose={() => setPluginsOpen(false)}
        title="电脑端插件与技能"
        grouped
        maxHeight="80dvh"
        left={<SheetTextButton onClick={() => setPluginsOpen(false)}>关闭</SheetTextButton>}
      >
        <div className="pt-2 pb-4">
          {loadingPlugins && plugins.length === 0 ? (
            <div className="py-10 text-center ios-footnote text-[var(--label-2)]">
              正在读取电脑端插件…
            </div>
          ) : plugins.length === 0 ? (
            <div className="py-10 text-center ios-footnote text-[var(--label-2)]">
              当前电脑未发现已安装插件
            </div>
          ) : (
            <ListSection
              header={`已安装插件（${plugins.length}）`}
              footer="启停后将在电脑端新会话中生效。"
            >
              {plugins.map((p) => {
                const armed = confirm.isArmed(`plugin:${p.id}`);
                return (
                  <div key={p.id} className="ios-list-row px-4 py-3">
                    <div className="ios-list-row-body flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="ios-callout font-semibold text-[var(--label)] truncate">
                          {p.name}
                          {p.version ? (
                            <span className="ml-1.5 text-[11px] font-normal text-[var(--label-3)]">
                              v{p.version}
                            </span>
                          ) : null}
                        </div>
                        {p.description && (
                          <div className="ios-caption text-[var(--label-2)] line-clamp-2 mt-0.5">
                            {p.description}
                          </div>
                        )}
                        <div className="ios-caption text-[var(--label-3)] mt-0.5 tabular-nums">
                          {p.skillCount} 项技能 · {p.agentCount} 个代理角色
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={togglingPluginId === p.id || !activeOnline}
                        onClick={() =>
                          confirm.trigger(`plugin:${p.id}`, () => {
                            void handleTogglePlugin(p);
                          })
                        }
                        className={cx(
                          "ios-press shrink-0 h-8 px-3 rounded-full text-[12px] font-semibold transition-colors disabled:opacity-45",
                          armed
                            ? "bg-[var(--ios-orange)] text-white"
                            : p.enabled
                              ? "bg-[rgba(52,199,89,0.14)] text-[var(--ios-green)]"
                              : "bg-[var(--fill-3)] text-[var(--label-2)]"
                        )}
                      >
                        {togglingPluginId === p.id
                          ? "处理中"
                          : armed
                            ? p.enabled
                              ? "确认停用"
                              : "确认启用"
                            : p.enabled
                              ? "已启用"
                              : "已停用"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </ListSection>
          )}
        </div>
      </IOSSheet>
    </div>
  );
}
