import { memo, useMemo, useState } from "react";
import { ChevronRight, FileDiff } from "lucide-react";
import type { TranscriptItem, TurnFileChange } from "@agy-link/protocol";
import { checkSummary, type TimelineEntry } from "../store/turn-workspace";
import { getFileBadge } from "../utils/diff-utils";
import { computeTurnArtifactResolutionMap, extractActionableArtifacts } from "../utils/artifact-utils";
import { ArtifactLinks, ArtifactReviewCards, collectArtifactChips } from "./TurnProcess";
import { IOSButton } from "./ios";

interface TurnResultsProps {
  entries: TimelineEntry[];
  messages: TranscriptItem[];
  index: number;
  projectDir: string;
  turnChanges: TurnFileChange[];
  turnLabel: string;
  disabled: boolean;
  onOpenFile?: (path: string, lineRange?: string) => void;
  onOpenTurnReview?: (messageId: string, label: string, files: TurnFileChange[]) => void;
  onApprove: (path: string) => Promise<void>;
  onComment: (path: string, comment: string) => Promise<void>;
}

export const TurnResults = memo(function TurnResults({
  entries, messages, index, projectDir, turnChanges, turnLabel, disabled,
  onOpenFile, onOpenTurnReview, onApprove, onComment
}: TurnResultsProps) {
  const [filesExpanded, setFilesExpanded] = useState(false);
  const message = messages[index];
  const toolCalls = message.toolCalls ?? [];
  const checks = useMemo(() => checkSummary(entries), [entries]);
  const actionable = useMemo(
    () => new Set(extractActionableArtifacts(toolCalls, projectDir).map(a => a.path)),
    [toolCalls, projectDir]
  );
  const links = useMemo(
    () => collectArtifactChips(toolCalls, projectDir, actionable),
    [toolCalls, projectDir, actionable]
  );
  const resolvedStates = useMemo(
    () =>
      actionable.size > 0
        ? computeTurnArtifactResolutionMap(messages, index, projectDir)
        : undefined,
    [actionable.size, messages, index, projectDir]
  );
  const turnStats = useMemo(
    () =>
      turnChanges.reduce(
        (acc, f) => ({ added: acc.added + f.added, removed: acc.removed + f.removed }),
        { added: 0, removed: 0 }
      ),
    [turnChanges]
  );
  if (!checks.length && !links.length && !actionable.size && !(turnChanges.length && onOpenTurnReview)) return null;
  return (
    <section aria-label="本轮成果" className="rounded-[16px] p-3 ring-1 ring-inset ring-[var(--border-subtle)] space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[14px] font-semibold text-[var(--label)]">本轮成果</h3>
        {links.length + actionable.size > 0 && (
          <span className="ios-caption text-[var(--label-2)]">文档 {links.length + actionable.size}</span>
        )}
      </div>
      {checks.length > 0 && (
        <div className="space-y-1">
          {checks.map(row => (
            <div key={row.phase} className="flex items-center flex-wrap gap-x-2 text-[13px] tabular-nums">
              <span className="text-[var(--label)]">{row.phase}</span>
              {row.completed > 0 && <span className="text-[var(--ios-green)]">完成 {row.completed}</span>}
              {row.failed > 0 && <span className="text-[var(--ios-red)]">失败 {row.failed}</span>}
              {row.other > 0 && <span className="text-[var(--label-2)]">待确认 {row.other}</span>}
            </div>
          ))}
          <p className="text-[11.5px] text-[var(--label-2)]">按已加载的命令统计，不代表全部用例通过</p>
        </div>
      )}
      {actionable.size > 0 && resolvedStates && (
        <ArtifactReviewCards
          toolCalls={toolCalls}
          baseCwd={projectDir}
          resolvedStates={resolvedStates}
          disabled={disabled}
          onOpenFile={onOpenFile}
          onApprove={onApprove}
          onComment={onComment}
        />
      )}
      <ArtifactLinks artifacts={links} onOpenFile={onOpenFile} />
      {/* Per-turn files changed card */}
      {turnChanges.length > 0 && onOpenTurnReview && (
        <div className="rounded-[14px] bg-[var(--fill-4)] overflow-hidden">
          <div className="pl-4 pr-2 min-h-[48px] flex items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={filesExpanded}
              onClick={() => setFilesExpanded(open => !open)}
              className="flex items-center gap-1.5 min-w-0 flex-1 text-left py-2 min-h-[44px]"
            >
              <FileDiff className="w-[18px] h-[18px] text-[var(--label-2)] shrink-0" />
              <span className="ios-subhead font-medium text-[var(--label)] truncate">
                {turnChanges.length} 个文件变更
              </span>
              <span className="ios-subhead font-medium tabular-nums text-[var(--ios-green)] shrink-0">
                +{turnStats.added}
              </span>
              <span className="ios-subhead font-medium tabular-nums text-[var(--ios-red)] shrink-0">
                −{turnStats.removed}
              </span>
              <ChevronRight
                className={`w-4 h-4 text-[var(--label-3)] shrink-0 transition-transform duration-200 ${
                  filesExpanded ? "rotate-90" : ""
                }`}
                strokeWidth={2.4}
              />
            </button>
            <IOSButton
              variant="tinted"
              size="sm"
              onClick={() => onOpenTurnReview(message.id, turnLabel, turnChanges)}
              className="shrink-0 min-h-[44px]"
            >
              看差异
            </IOSButton>
          </div>

          {filesExpanded && (
            <div className="pb-1">
              {turnChanges.map((fc) => {
                const badge = getFileBadge(fc.name);
                return (
                  <div key={`${fc.section ?? ""}:${fc.path}`}>
                    <div className="ios-sep ml-4" />
                    <button
                      type="button"
                      onClick={() =>
                        onOpenFile?.(
                          fc.path,
                          fc.hunks[0] ? `L${fc.hunks[0].newStart}` : undefined
                        )
                      }
                      className="ios-row-press w-full pl-4 pr-4 min-h-[44px] flex items-center justify-between gap-2 text-left"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <span
                          className={`font-mono font-bold text-[10px] shrink-0 ${badge.colorClass}`}
                        >
                          {badge.label}
                        </span>
                        <span className="truncate ios-subhead text-[var(--label)]">
                          {fc.name}
                        </span>
                      </span>
                      <span className="ios-footnote tabular-nums shrink-0">
                        <span className="text-[var(--ios-green)]">+{fc.added}</span>{" "}
                        <span className="text-[var(--ios-red)]">−{fc.removed}</span>
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
});
