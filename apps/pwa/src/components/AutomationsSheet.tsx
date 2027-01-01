import { useEffect, useState } from "react";
import type {
  AutomationListResult,
  AutomationRunRecord,
  AutomationScheduleKind,
  AutomationTask
} from "@agy-link/protocol";
import {
  Check,
  CheckCheck,
  Clock,
  Loader2,
  Play,
  Plus,
  Trash2
} from "lucide-react";
import type { AgyLinkClient } from "../store/link-client";
import {
  IOSButton,
  IOSSheet,
  IOSSwitch,
  ListSection,
  SegmentedControl,
  SheetTextButton,
  cx,
  useTwoStepConfirm
} from "./ios";

function formatShortDate(ts?: number): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function AutomationsSheet({
  open,
  onClose,
  client,
  activeDeviceId,
  deviceOnline,
  defaultCwd,
  onOpenSession,
  onStartFollowUp,
  onUnreadChange,
  refreshPulse = 0,
  onToast
}: {
  open: boolean;
  onClose: () => void;
  client: AgyLinkClient | null;
  activeDeviceId: string | null;
  deviceOnline: boolean;
  defaultCwd: string;
  onOpenSession?: (sessionId: string) => void;
  onStartFollowUp?: (cwd: string, prompt: string) => void;
  onUnreadChange?: (count: number) => void;
  refreshPulse?: number;
  onToast: (msg: string) => void;
}) {
  const [tab, setTab] = useState<"inbox" | "tasks">("inbox");
  const [tasks, setTasks] = useState<AutomationTask[]>([]);
  const [runs, setRuns] = useState<AutomationRunRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [cwd, setCwd] = useState(defaultCwd);
  const [scheduleKind, setScheduleKind] = useState<AutomationScheduleKind>("daily");
  const [dailyTime, setDailyTime] = useState("09:00");
  const [intervalMinutes, setIntervalMinutes] = useState("60");
  const confirm = useTwoStepConfirm(3200);

  useEffect(() => {
    if (defaultCwd && !cwd) setCwd(defaultCwd);
  }, [defaultCwd]);

  function applyResult(res: AutomationListResult) {
    setTasks(res.tasks ?? []);
    setRuns(res.runs ?? []);
    onUnreadChange?.(res.unreadCount ?? 0);
  }

  async function refresh() {
    if (!client || !activeDeviceId || !deviceOnline) return;
    setLoading(true);
    try {
      const res = await client.call<AutomationListResult>(
        activeDeviceId,
        "automation.list",
        {},
        10_000
      );
      applyResult(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      onToast(
        /unknown rpc method/i.test(msg)
          ? "电脑端版本过旧，请先更新电脑端后再使用自动化巡检"
          : msg || "读取自动化列表失败"
      );
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (open) {
      setCwd((prev) => prev || defaultCwd);
      void refresh();
    }
  }, [open, activeDeviceId, deviceOnline, refreshPulse]);

  async function handleCreate() {
    if (!client || !activeDeviceId || !deviceOnline) return;
    if (!name.trim() || !prompt.trim()) {
      onToast("请填写任务名称和巡检指令");
      return;
    }
    setBusyId("create");
    try {
      const res = await client.call<AutomationListResult>(
        activeDeviceId,
        "automation.save",
        {
          name: name.trim(),
          prompt: prompt.trim(),
          cwd: (cwd || defaultCwd).trim(),
          scheduleKind,
          dailyTime: scheduleKind === "daily" ? dailyTime : undefined,
          intervalMinutes:
            scheduleKind === "interval" ? Number(intervalMinutes) || 60 : undefined,
          enabled: true
        },
        10_000
      );
      applyResult(res);
      setName("");
      setPrompt("");
      setCreating(false);
      onToast("已创建定时巡检任务");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "创建失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggle(task: AutomationTask) {
    if (!client || !activeDeviceId || !deviceOnline) return;
    setBusyId(task.id);
    try {
      const res = await client.call<AutomationListResult>(
        activeDeviceId,
        "automation.toggle",
        { id: task.id, enabled: !task.enabled },
        10_000
      );
      applyResult(res);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "切换失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleRunNow(task: AutomationTask) {
    if (!client || !activeDeviceId || !deviceOnline) return;
    setBusyId(`run:${task.id}`);
    try {
      onToast(`已启动「${task.name}」`);
      const res = await client.call<AutomationListResult>(
        activeDeviceId,
        "automation.runNow",
        { id: task.id },
        120_000
      );
      applyResult(res);
      setTab("inbox");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "执行失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(taskId: string) {
    if (!client || !activeDeviceId || !deviceOnline) return;
    setBusyId(`del:${taskId}`);
    try {
      const res = await client.call<AutomationListResult>(
        activeDeviceId,
        "automation.delete",
        { id: taskId },
        10_000
      );
      applyResult(res);
      onToast("已删除定时巡检任务");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "删除失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleMarkRun(run: AutomationRunRecord, patch: { read?: boolean; accepted?: boolean }) {
    if (!client || !activeDeviceId || !deviceOnline) return;
    try {
      await client.call(activeDeviceId, "automation.markRun", { runId: run.id, ...patch }, 8_000);
      await refresh();
      if (patch.accepted) onToast("已验收该次巡检结果");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "更新失败");
    }
  }

  async function handleMarkAllRead() {
    if (!client || !activeDeviceId || !deviceOnline) return;
    try {
      const res = await client.call<AutomationListResult>(
        activeDeviceId,
        "automation.markAllRead",
        {},
        8_000
      );
      applyResult(res);
      onToast("已全部标为已读");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "操作失败");
    }
  }

  const unreadCount = runs.filter((r) => !r.read).length;

  return (
    <IOSSheet
      open={open}
      onClose={onClose}
      title="自动化巡检"
      grouped
      maxHeight="86dvh"
      left={<SheetTextButton onClick={onClose}>关闭</SheetTextButton>}
      right={
        tab === "inbox" && unreadCount > 0 ? (
          <SheetTextButton onClick={() => void handleMarkAllRead()}>
            <span className="inline-flex items-center gap-1">
              <CheckCheck className="w-4 h-4" />
              全读
            </span>
          </SheetTextButton>
        ) : tab === "tasks" ? (
          <SheetTextButton
            bold
            onClick={() => setCreating((v) => !v)}
          >
            {creating ? "取消" : "新建"}
          </SheetTextButton>
        ) : undefined
      }
    >
      <div className="pt-2 pb-4 space-y-3">
        <div className="px-4">
          <SegmentedControl<"inbox" | "tasks">
            value={tab}
            onChange={setTab}
            options={[
              {
                value: "inbox",
                label: unreadCount > 0 ? `巡检收件箱 (${unreadCount})` : "巡检收件箱"
              },
              { value: "tasks", label: `定时任务 (${tasks.length})` }
            ]}
          />
        </div>

        {!deviceOnline && (
          <div className="px-4 text-center ios-footnote text-[var(--ios-orange)]">
            当前电脑不在线，暂无法同步或运行定时巡检任务。
          </div>
        )}

        {loading && tasks.length === 0 && runs.length === 0 ? (
          <div className="py-12 flex items-center justify-center gap-2 ios-footnote text-[var(--label-2)]">
            <Loader2 className="w-4 h-4 animate-spin text-[var(--ios-blue)]" />
            正在同步自动化状态…
          </div>
        ) : tab === "inbox" ? (
          runs.length === 0 ? (
            <div className="px-8 py-12 text-center ios-footnote text-[var(--label-2)] space-y-2">
              <Clock className="w-7 h-7 mx-auto text-[var(--label-3)]" strokeWidth={1.6} />
              <div>暂无巡检结果</div>
              <div>可切换到「定时任务」创建每日日志巡检或健康检查。</div>
            </div>
          ) : (
            <ListSection header="最近巡检记录">
              {runs.map((run) => {
                const expanded = expandedRunId === run.id;
                const badgeClass =
                  run.status === "success"
                    ? "bg-[rgba(52,199,89,0.14)] text-[var(--ios-green)]"
                    : run.status === "error"
                      ? "bg-[rgba(255,59,48,0.14)] text-[var(--ios-red)]"
                      : "bg-[var(--accent-soft)] text-[var(--ios-blue)]";
                const statusText =
                  run.status === "success"
                    ? run.accepted
                      ? "已验收"
                      : "已完成"
                    : run.status === "error"
                      ? "异常"
                      : "执行中";
                return (
                  <div key={run.id} className="ios-list-row px-4 py-3">
                    <div className="ios-list-row-body space-y-2">
                      <button
                        type="button"
                        onClick={() => {
                          setExpandedRunId(expanded ? null : run.id);
                          if (!run.read) void handleMarkRun(run, { read: true });
                        }}
                        className="w-full text-left flex items-start justify-between gap-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {!run.read && (
                              <span className="w-2 h-2 rounded-full bg-[var(--ios-blue)] shrink-0" />
                            )}
                            <span className="ios-callout font-semibold text-[var(--label)] truncate">
                              {run.automationName}
                            </span>
                          </div>
                          <div className="ios-caption text-[var(--label-2)] mt-0.5 tabular-nums">
                            {formatShortDate(run.startedAt)}
                          </div>
                        </div>
                        <span
                          className={cx(
                            "shrink-0 px-2 h-[22px] rounded-full text-[11px] font-semibold inline-flex items-center",
                            badgeClass
                          )}
                        >
                          {statusText}
                        </span>
                      </button>
                      <div
                        className={cx(
                          "text-[13.5px] leading-[19px] text-[var(--label-2)] whitespace-pre-wrap break-words",
                          !expanded && "line-clamp-3"
                        )}
                      >
                        {run.summary}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        {!run.accepted && run.status === "success" && (
                          <button
                            type="button"
                            onClick={() => void handleMarkRun(run, { accepted: true })}
                            className="ios-press h-7 px-3 rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] text-[12px] font-semibold inline-flex items-center gap-1"
                          >
                            <Check className="w-3.5 h-3.5" />
                            验收通过
                          </button>
                        )}
                        {run.sessionId && onOpenSession && (
                          <button
                            type="button"
                            onClick={() => {
                              onOpenSession(run.sessionId!);
                              onClose();
                            }}
                            className="ios-press h-7 px-3 rounded-full bg-[var(--fill-3)] text-[var(--label)] text-[12px] font-medium"
                          >
                            查看原会话
                          </button>
                        )}
                        {onStartFollowUp && (
                          <button
                            type="button"
                            onClick={() => {
                              try {
                                onStartFollowUp(
                                  run.cwd,
                                  `基于刚刚完成的巡检「${run.automationName}」摘要，帮我继续核查或处理需要跟进的问题：\n\n${run.summary.slice(0, 600)}`
                                );
                                onClose();
                              } catch (err) {
                                onToast(err instanceof Error ? err.message : "转入对话失败");
                              }
                            }}
                            className="ios-press h-7 px-3 rounded-full bg-[var(--fill-3)] text-[var(--label)] text-[12px] font-medium"
                          >
                            转入对话跟进
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </ListSection>
          )
        ) : (
          <>
            {creating && (
              <ListSection header="新建定时巡检">
                <div className="p-3.5 space-y-2.5">
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="任务名称（如：每日错误日志巡检）"
                    className="w-full h-10 px-3 rounded-[10px] bg-[var(--fill-3)] text-[14.5px] text-[var(--label)] outline-none"
                  />
                  <textarea
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="每次执行时要让代理做什么…"
                    rows={3}
                    className="w-full p-3 rounded-[10px] bg-[var(--fill-3)] text-[14px] text-[var(--label)] outline-none resize-none"
                  />
                  <input
                    type="text"
                    value={cwd}
                    onChange={(e) => setCwd(e.target.value)}
                    placeholder="执行项目目录"
                    className="w-full h-10 px-3 rounded-[10px] bg-[var(--fill-3)] font-mono text-[12.5px] text-[var(--label)] outline-none"
                  />
                  <SegmentedControl<AutomationScheduleKind>
                    value={scheduleKind}
                    onChange={setScheduleKind}
                    options={[
                      { value: "daily", label: "每天定时" },
                      { value: "interval", label: "按间隔循环" }
                    ]}
                  />
                  {scheduleKind === "daily" ? (
                    <div className="flex items-center justify-between px-1">
                      <span className="ios-subhead text-[var(--label)]">每天执行时间</span>
                      <input
                        type="time"
                        value={dailyTime}
                        onChange={(e) => setDailyTime(e.target.value)}
                        className="h-9 px-2.5 rounded-[8px] bg-[var(--fill-3)] text-[14px] text-[var(--label)] outline-none tabular-nums"
                      />
                    </div>
                  ) : (
                    <div className="flex items-center justify-between px-1">
                      <span className="ios-subhead text-[var(--label)]">间隔分钟数</span>
                      <input
                        type="number"
                        min={5}
                        max={10080}
                        value={intervalMinutes}
                        onChange={(e) => setIntervalMinutes(e.target.value)}
                        className="w-24 h-9 px-2.5 rounded-[8px] bg-[var(--fill-3)] text-right text-[14px] text-[var(--label)] outline-none tabular-nums"
                      />
                    </div>
                  )}
                  <IOSButton
                    disabled={busyId === "create" || !deviceOnline}
                    onClick={() => void handleCreate()}
                  >
                    {busyId === "create" ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Plus className="w-4 h-4" />
                    )}
                    保存并启用
                  </IOSButton>
                </div>
              </ListSection>
            )}

            {tasks.length === 0 ? (
              <div className="px-8 py-10 text-center ios-footnote text-[var(--label-2)] space-y-3">
                <div>还没有配置后台定时巡检任务</div>
                {!creating && (
                  <IOSButton variant="tinted" onClick={() => setCreating(true)}>
                    <Plus className="w-4 h-4" />
                    创建第一条定时巡检
                  </IOSButton>
                )}
              </div>
            ) : (
              <ListSection header="已配置任务">
                {tasks.map((task) => {
                  const armed = confirm.isArmed(`del-auto:${task.id}`);
                  const scheduleLabel =
                    task.scheduleKind === "daily"
                      ? `每天 ${task.dailyTime || "09:00"}`
                      : `每 ${task.intervalMinutes || 60} 分钟`;
                  return (
                    <div key={task.id} className="ios-list-row px-4 py-3">
                      <div className="ios-list-row-body space-y-2">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="ios-callout font-semibold text-[var(--label)] truncate">
                              {task.name}
                            </div>
                            <div className="ios-caption text-[var(--label-2)] mt-0.5 tabular-nums">
                              {scheduleLabel}
                              {task.nextRunAt && task.enabled
                                ? ` · 下次 ${formatShortDate(task.nextRunAt)}`
                                : ""}
                            </div>
                          </div>
                          <IOSSwitch
                            checked={task.enabled}
                            disabled={busyId === task.id || !deviceOnline}
                            onChange={() => void handleToggle(task)}
                          />
                        </div>
                        <div className="ios-footnote text-[var(--label-2)] line-clamp-2">
                          {task.prompt}
                        </div>
                        <div className="flex items-center gap-2 pt-0.5">
                          <button
                            type="button"
                            disabled={!deviceOnline || busyId === `run:${task.id}` || task.lastStatus === "running"}
                            onClick={() => void handleRunNow(task)}
                            className="ios-press h-7 px-3 rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] text-[12px] font-semibold inline-flex items-center gap-1 disabled:opacity-45"
                          >
                            {busyId === `run:${task.id}` || task.lastStatus === "running" ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Play className="w-3 h-3" fill="currentColor" />
                            )}
                            立即执行
                          </button>
                          <button
                            type="button"
                            disabled={!deviceOnline || busyId === `del:${task.id}`}
                            onClick={() =>
                              confirm.trigger(`del-auto:${task.id}`, () => {
                                void handleDelete(task.id);
                              })
                            }
                            className={cx(
                              "ios-press h-7 px-3 rounded-full text-[12px] font-medium inline-flex items-center gap-1 disabled:opacity-45",
                              armed
                                ? "bg-[var(--ios-red)] text-white"
                                : "bg-[var(--fill-3)] text-[var(--ios-red)]"
                            )}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            {armed ? "确认删除" : "删除"}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </ListSection>
            )}
          </>
        )}
      </div>
    </IOSSheet>
  );
}
