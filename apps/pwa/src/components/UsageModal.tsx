import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ModelUsageReport } from "@agy-link/protocol";
import { Clock, RefreshCw, Sparkles, WifiOff, AlertTriangle } from "lucide-react";
import { formatModelDisplayName, formatGptSlug } from "../utils/model-display";
import {
  formatCompactTokens,
  formatQuotaPercent,
  formatRelativeFetchedAt,
  formatResetClock,
  formatResetCountdown,
  getQuotaTone,
  localizeBucketLabel,
  localizeQuotaGroupTitle,
  sortQuotaBuckets
} from "../utils/usage-utils";
import {
  IOSSheet,
  ListSection,
  NavIconButton,
  SegmentedControl,
  SheetTextButton,
  cx
} from "./ios";

type UsageWindowTab = "today" | "week" | "month";

interface UsageModalProps {
  open: boolean;
  onClose: () => void;
  deviceName?: string | null;
  deviceOnline: boolean;
  usage: ModelUsageReport | null;
  loading: boolean;
  error?: string | null;
  onRefresh: (force?: boolean) => void;
}

function Notice({
  tone,
  children,
  onRetry
}: {
  tone: "warning" | "offline";
  children: ReactNode;
  onRetry?: () => void;
}) {
  return (
    <div className="mx-4 rounded-[10px] bg-[var(--bg-grouped-2)] px-4 py-3 flex items-start gap-3">
      <span
        className={cx(
          "w-[29px] h-[29px] rounded-[7px] flex items-center justify-center shrink-0 text-white",
          tone === "offline" ? "bg-[var(--ios-gray)]" : "bg-[var(--ios-orange)]"
        )}
      >
        {tone === "offline" ? (
          <WifiOff className="w-[17px] h-[17px]" strokeWidth={2} />
        ) : (
          <AlertTriangle className="w-[17px] h-[17px]" strokeWidth={2} />
        )}
      </span>
      <span className="flex-1 min-w-0 ios-subhead text-[var(--label)] break-words pt-[3px]">
        {children}
      </span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="ios-press shrink-0 h-8 px-3 -my-0.5 rounded-full bg-[var(--fill-3)] text-[var(--ios-blue)] ios-subhead font-semibold"
        >
          重试
        </button>
      )}
    </div>
  );
}

export function UsageModal({
  open,
  onClose,
  deviceName,
  deviceOnline,
  usage,
  loading,
  error,
  onRefresh
}: UsageModalProps) {
  const [windowTab, setWindowTab] = useState<UsageWindowTab>("today");
  const userPickedTabRef = useRef(false);

  useEffect(() => {
    if (!open) {
      userPickedTabRef.current = false;
      return;
    }
  }, [open]);

  useEffect(() => {
    if (!open || !usage || userPickedTabRef.current) return;
    if (usage.windows.today.totalCalls > 0) {
      setWindowTab("today");
    } else if (usage.windows.week.totalCalls > 0) {
      setWindowTab("week");
    } else {
      setWindowTab("month");
    }
  }, [open, usage?.fetchedAt]);

  if (!open) return null;

  const activeWindow = usage?.windows[windowTab] ?? {
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    totalCalls: 0,
    byModel: []
  };

  const maxModelTokens = Math.max(1, activeWindow.byModel[0]?.totalTokens ?? 0);
  const fetchedLabel = formatRelativeFetchedAt(usage?.fetchedAt);

  return (
    <IOSSheet
      open={open}
      onClose={onClose}
      grouped
      maxHeight="92dvh"
      title="模型用量与额度"
      left={
        <NavIconButton
          label="立即刷新配额"
          disabled={!deviceOnline || loading}
          onClick={() => onRefresh(true)}
        >
          <RefreshCw
            className={cx("w-[20px] h-[20px]", loading && "animate-spin")}
            strokeWidth={2}
          />
        </NavIconButton>
      }
      right={
        <SheetTextButton bold onClick={onClose}>
          完成
        </SheetTextButton>
      }
    >
      <div className="pt-1 pb-4 space-y-6">
        {/* Device + freshness subtitle */}
        <div className="px-8 -mt-1 flex flex-col items-center gap-0.5 text-center">
          {deviceName && (
            <span className="inline-flex items-center gap-1.5 ios-subhead text-[var(--label)] max-w-full">
              <span
                className={cx(
                  "w-2 h-2 rounded-full shrink-0",
                  deviceOnline ? "bg-[var(--ios-green)]" : "bg-[var(--ios-gray)]"
                )}
              />
              <span className="truncate">{deviceName}</span>
              <span className="text-[var(--label-2)] shrink-0">
                {deviceOnline ? "在线" : "离线"}
              </span>
            </span>
          )}
          <span className="ios-footnote text-[var(--label-2)]">
            {fetchedLabel
              ? `${fetchedLabel} · 实时配额 + 本机历史统计`
              : "查看各模型配额余量与本机 Token 消耗"}
          </span>
        </div>

        {(!deviceOnline || error) && (
          <div className="space-y-2">
            {!deviceOnline && (
              <Notice tone="offline">
                当前电脑离线，展示的是最近一次缓存数据；设备重新上线后可点左上角刷新。
              </Notice>
            )}
            {error && (
              <Notice tone="warning" onRetry={deviceOnline ? () => onRefresh(true) : undefined}>
                {error}
              </Notice>
            )}
          </div>
        )}

        {/* Section 1: Quota remaining */}
        <section className="space-y-2">
          <div className="mx-4 px-4 flex items-end justify-between gap-2">
            <span className="ios-section-header">账户配额余量</span>
            {loading && usage && (
              <span className="ios-footnote text-[var(--label-2)] flex items-center gap-1">
                <RefreshCw className="w-3 h-3 animate-spin" />
                同步中…
              </span>
            )}
          </div>

          {usage?.quotaError && (
            <Notice tone="warning" onRetry={deviceOnline ? () => onRefresh(true) : undefined}>
              官方配额拉取失败：{usage.quotaError}
            </Notice>
          )}

          {loading && !usage ? (
            <div className="space-y-3">
              {[0, 1].map((i) => (
                <div
                  key={i}
                  className="mx-4 rounded-[12px] bg-[var(--bg-grouped-2)] p-4 space-y-3 animate-pulse"
                >
                  <div className="h-4 w-32 rounded bg-[var(--fill-3)]" />
                  <div className="h-1.5 w-full rounded-full bg-[var(--fill-3)]" />
                  <div className="h-1.5 w-4/5 rounded-full bg-[var(--fill-3)]" />
                </div>
              ))}
            </div>
          ) : !usage || usage.quotaGroups.length === 0 ? (
            <div className="mx-4 rounded-[12px] bg-[var(--bg-grouped-2)] px-4 py-6 ios-subhead text-[var(--label-2)] text-center">
              {deviceOnline ? "暂未获取到官方配额分组" : "电脑离线，暂无缓存的配额数据"}
            </div>
          ) : (
            <div className="space-y-3">
              {usage.quotaGroups.map((group) => {
                const sortedBuckets = sortQuotaBuckets(group.buckets);
                return (
                  <div
                    key={group.id}
                    className="mx-4 rounded-[12px] bg-[var(--bg-grouped-2)] px-4 py-3.5 space-y-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="ios-headline text-[var(--label)]">
                          {localizeQuotaGroupTitle(group)}
                        </span>
                        {group.source === "codex" && (
                          <span className="px-2 h-5 inline-flex items-center rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] text-[11px] font-semibold">
                            本机 CLI
                          </span>
                        )}
                      </div>
                      {group.models.length > 0 && (
                        <div className="ios-footnote text-[var(--label-2)] mt-0.5 line-clamp-2">
                          {Array.from(
                            new Set(
                              group.models
                                .map((m) => formatModelDisplayName({ name: m }))
                                .filter(Boolean)
                            )
                          ).join(" · ")}
                        </div>
                      )}
                    </div>

                    {sortedBuckets.length > 0 ? (
                      <div className="space-y-3">
                        {sortedBuckets.map((bucket) => {
                          const pct = formatQuotaPercent(bucket.remainingFraction);
                          const tone = getQuotaTone(bucket.remainingFraction);
                          const countdown = formatResetCountdown(
                            bucket.resetTime,
                            bucket.remainingFraction
                          );
                          const clock = formatResetClock(bucket.resetTime);
                          return (
                            <div key={bucket.id} className="space-y-1.5">
                              <div className="flex items-baseline justify-between gap-2">
                                <span className="ios-subhead text-[var(--label)]">
                                  {localizeBucketLabel(bucket)}
                                </span>
                                <span
                                  className={cx(
                                    "ios-subhead font-semibold tabular-nums",
                                    tone.text
                                  )}
                                >
                                  剩余 {pct}%
                                </span>
                              </div>
                              <div className="h-1.5 w-full rounded-full bg-[var(--fill-3)] overflow-hidden">
                                <div
                                  className={cx(
                                    "h-full rounded-full transition-[width] duration-300",
                                    tone.bar
                                  )}
                                  style={{ width: `${pct === 0 ? 0 : Math.max(2, pct)}%` }}
                                />
                              </div>
                              {(countdown || clock) && (
                                <div className="flex items-center justify-between gap-2 ios-caption text-[var(--label-2)]">
                                  <span className="inline-flex items-center gap-1 min-w-0">
                                    <Clock className="w-3 h-3 shrink-0" strokeWidth={2.2} />
                                    <span className="truncate">{countdown}</span>
                                  </span>
                                  {clock && <span className="tabular-nums shrink-0">{clock}</span>}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      group.note && (
                        <div className="flex items-start gap-2 ios-footnote text-[var(--label-2)]">
                          <Sparkles
                            className="w-3.5 h-3.5 mt-[1px] text-[var(--ios-blue)] shrink-0"
                            strokeWidth={2.2}
                          />
                          <span>{group.note}</span>
                        </div>
                      )
                    )}
                  </div>
                );
              })}
              <p className="mx-4 px-4 ios-footnote text-[var(--label-2)]">
                同组模型共享 5 小时动态限额与每周配额，按实际 Token 成本比例消耗。
              </p>
            </div>
          )}
        </section>

        {/* Section 2: Local per-model token breakdown */}
        <section className="space-y-2">
          <div className="mx-4 px-4">
            <span className="ios-section-header">各模型消耗明细</span>
          </div>

          <div className="mx-4">
            <SegmentedControl<UsageWindowTab>
              value={windowTab}
              onChange={(k) => {
                userPickedTabRef.current = true;
                setWindowTab(k);
              }}
              options={[
                { value: "today", label: "今日" },
                { value: "week", label: "近 7 天" },
                { value: "month", label: "近 30 天" }
              ]}
            />
          </div>

          {/* KPI tiles */}
          <div className="mx-4 rounded-[10px] bg-[var(--bg-grouped-2)] grid grid-cols-3">
            {[
              { k: "有效消耗", v: formatCompactTokens(activeWindow.totalTokens), accent: false },
              {
                k: "调用次数",
                v: activeWindow.totalCalls.toLocaleString("en-US"),
                accent: false
              },
              { k: "缓存命中", v: formatCompactTokens(activeWindow.cachedReadTokens), accent: true }
            ].map((t, i) => (
              <div
                key={t.k}
                className={cx(
                  "px-3 py-3 text-center",
                  i > 0 && "shadow-[inset_0.5px_0_0_var(--separator)]"
                )}
              >
                <div className="ios-caption text-[var(--label-2)]">{t.k}</div>
                <div
                  className={cx(
                    "text-[20px] leading-[25px] font-semibold tabular-nums mt-0.5",
                    t.accent ? "text-[var(--ios-blue)]" : "text-[var(--label)]"
                  )}
                >
                  {t.v}
                </div>
              </div>
            ))}
          </div>

          {activeWindow.byModel.length === 0 ? (
            <div className="mx-4 rounded-[10px] bg-[var(--bg-grouped-2)] px-4 py-6 text-center ios-subhead text-[var(--label-2)]">
              该时段暂无本机模型调用记录
            </div>
          ) : (
            <ListSection
              footer="统计范围涵盖当前电脑所有 Antigravity 与本机 Codex 会话记录；有效消耗 = 未命中缓存输入 + 模型输出。"
            >
              {activeWindow.byModel.map((stat) => {
                const widthPct = Math.max(
                  3,
                  Math.round((stat.totalTokens / maxModelTokens) * 100)
                );
                const sharePct =
                  activeWindow.totalTokens > 0
                    ? Math.round((stat.totalTokens / activeWindow.totalTokens) * 100)
                    : 0;
                return (
                  <div key={`${stat.source}:${stat.modelId}`} className="ios-list-row pl-4">
                    <div className="ios-list-row-body pr-4 py-[11px] space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="ios-body text-[var(--label)] truncate">
                            {formatModelDisplayName({
                              id: stat.modelId,
                              name:
                                stat.source === "codex"
                                  ? formatGptSlug(stat.modelName)
                                  : stat.modelName
                            })}
                          </span>
                          {stat.source === "codex" && (
                            <span className="px-1.5 h-[18px] inline-flex items-center rounded-full bg-[rgba(88,86,214,0.14)] text-[#5856D6] dark:text-[#7D7AFF] text-[10px] font-semibold shrink-0">
                              本机 CLI
                            </span>
                          )}
                        </div>
                        <div className="flex items-baseline gap-1 shrink-0 tabular-nums">
                          <span className="ios-body font-semibold text-[var(--label)]">
                            {formatCompactTokens(stat.totalTokens)}
                          </span>
                          <span className="ios-footnote text-[var(--label-2)]">{sharePct}%</span>
                        </div>
                      </div>
                      <div className="h-1 w-full rounded-full bg-[var(--fill-3)] overflow-hidden">
                        <div
                          className={cx(
                            "h-full rounded-full",
                            stat.source === "codex"
                              ? "bg-[#5856D6] dark:bg-[#7D7AFF]"
                              : "bg-[var(--ios-blue)]"
                          )}
                          style={{ width: `${widthPct}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between gap-2 ios-caption text-[var(--label-2)] tabular-nums">
                        <span className="truncate">
                          输入 {formatCompactTokens(stat.inputTokens)} · 输出{" "}
                          {formatCompactTokens(stat.outputTokens)} · 缓存{" "}
                          {formatCompactTokens(stat.cachedReadTokens)}
                        </span>
                        <span className="shrink-0">{stat.calls} 次</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </ListSection>
          )}
          {activeWindow.byModel.length === 0 && (
            <p className="mx-4 px-4 ios-footnote text-[var(--label-2)]">
              统计范围涵盖当前电脑所有 Antigravity 与本机 Codex 会话记录；有效消耗 = 未命中缓存输入 + 模型输出。
            </p>
          )}
        </section>
      </div>
    </IOSSheet>
  );
}
