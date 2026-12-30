import { useState } from "react";
import { ChevronDown, ChevronRight, ChevronUp } from "lucide-react";
import type { SessionSummary } from "@agy-link/protocol";
import type { ActivityGroups } from "../store/session-activity";
import { cx } from "./ios";

const tabs = [
  { key: "attention", label: "待处理", color: "text-[var(--ios-orange)]" },
  { key: "running", label: "执行中", color: "text-[var(--ios-blue)]" },
  { key: "completed", label: "最近完成", color: "text-[var(--ios-green)]" }
] as const;
const previewCount = 2;

export function ActivityInbox({ groups, onOpen }: {
  groups: ActivityGroups;
  onOpen: (session: SessionSummary) => void;
}) {
  const [choice, setChoice] = useState<keyof ActivityGroups | null>(null);
  const [expanded, setExpanded] = useState<keyof ActivityGroups | null>(null);
  const current = tabs.find(t => t.key === choice && groups[t.key].length) ??
    tabs.find(t => groups[t.key].length);
  if (!current) return null;
  const rows = groups[current.key];
  const showAll = expanded === current.key;
  return (
    <section aria-label="会话动态" data-testid="activity-inbox"
      className="rounded-[15px] overflow-hidden bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)]">
      <div className="grid grid-cols-3 px-1" role="group" aria-label="按状态查看">
        {tabs.map(({ key, label, color }) => (
          <button key={key} type="button" aria-pressed={current.key === key}
            disabled={!groups[key].length}
            onClick={() => { setChoice(key); setExpanded(null); }}
            className={cx("ios-press relative flex items-center justify-center gap-1 min-h-[44px] text-[12px] font-semibold disabled:opacity-50",
              current.key === key ? color : "text-[var(--label-2)]")}>
            <span>{label}</span>
            <span className="tabular-nums">{groups[key].length}</span>
            {current.key === key && <span className="absolute bottom-0 inset-x-3 h-[2px] rounded-full bg-current" />}
          </button>
        ))}
      </div>
      {current.key === "completed" && (
        <p className="px-3 pt-2 text-[11.5px] text-[var(--label-2)]">仅显示本次打开后确认完成的会话</p>
      )}
      {(showAll ? rows : rows.slice(0, previewCount)).map(({session, summary, action}, i) => (
        <button type="button" key={session.sessionId}
          data-testid={i === 0 && action === "去审批" ? "approval-banner" : undefined}
          onClick={() => onOpen(session)}
          className="ios-row-press w-full min-h-[54px] px-3 py-2 flex items-center gap-2 text-left border-t-[0.5px] border-[var(--separator)]">
          <span className="flex-1 min-w-0">
            <span className="block truncate text-[14px] font-semibold text-[var(--label)]">{session.title || "未命名会话"}</span>
            <span className="block truncate mt-0.5 text-[12px] text-[var(--label-2)]">
              {summary}{session.projectName && ` · ${session.projectName}`}
            </span>
          </span>
          <span className={cx("shrink-0 inline-flex items-center text-[12px] font-semibold", current.color)}>
            {action}<ChevronRight className="w-3.5 h-3.5" />
          </span>
        </button>
      ))}
      {rows.length > previewCount && (
        <button type="button" aria-expanded={showAll} onClick={() => setExpanded(showAll ? null : current.key)}
          className="ios-row-press flex justify-center items-center gap-1 w-full min-h-[44px] text-[13px] text-[var(--ios-blue)] border-t-[0.5px] border-[var(--separator)]">
          {showAll ? <>收起<ChevronUp size={14} /></> : <>展开全部 {rows.length} 条<ChevronDown size={14} /></>}
        </button>
      )}
    </section>
  );
}
