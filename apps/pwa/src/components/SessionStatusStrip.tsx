import {
  AlertCircle,
  CheckCircle2,
  CircleDot,
  Laptop,
  Loader2,
  RefreshCw,
  ShieldAlert,
  WifiOff
} from "lucide-react";
import { deriveSessionStatus, type SessionStatusInput } from "../store/session-status";
import { IOSButton, cx } from "./ios";

interface SessionStatusStripProps extends SessionStatusInput {
  deviceName?: string | null;
  queuedCount?: number;
  onRetry?: () => void;
}

const TONE_CLASSES = {
  blue: {
    shell: "bg-[rgba(37,99,235,0.06)] dark:bg-[rgba(59,130,246,0.14)] ring-[rgba(37,99,235,0.18)]",
    icon: "text-[var(--ios-blue)]",
    dot: "bg-[var(--ios-blue)]"
  },
  gray: {
    shell: "bg-[var(--fill-4)] ring-[var(--border-subtle)]",
    icon: "text-[var(--label-2)]",
    dot: "bg-[var(--ios-gray)]"
  },
  green: {
    shell: "bg-[rgba(22,163,74,0.06)] dark:bg-[rgba(34,197,94,0.12)] ring-[rgba(22,163,74,0.18)]",
    icon: "text-[var(--ios-green)]",
    dot: "bg-[var(--ios-green)]"
  },
  orange: {
    shell: "bg-[rgba(234,88,12,0.07)] dark:bg-[rgba(245,158,11,0.12)] ring-[rgba(234,88,12,0.22)]",
    icon: "text-[var(--ios-orange)]",
    dot: "bg-[var(--ios-orange)]"
  },
  red: {
    shell: "bg-[rgba(220,38,38,0.06)] dark:bg-[rgba(248,113,113,0.12)] ring-[rgba(220,38,38,0.2)]",
    icon: "text-[var(--ios-red)]",
    dot: "bg-[var(--ios-red)]"
  }
} as const;

function StatusIcon({ kind, busy }: { kind: ReturnType<typeof deriveSessionStatus>["kind"]; busy: boolean }) {
  const className = "w-4 h-4 shrink-0";
  if (busy) return <Loader2 className={cx(className, "animate-spin")} strokeWidth={2.4} />;
  if (kind === "error") return <AlertCircle className={className} strokeWidth={2.3} />;
  if (kind === "offline") return <WifiOff className={className} strokeWidth={2.2} />;
  if (kind === "waiting") return <ShieldAlert className={className} strokeWidth={2.2} />;
  if (kind === "ready") return <CheckCircle2 className={className} strokeWidth={2.2} />;
  if (kind === "running") return <CircleDot className={className} strokeWidth={2.2} />;
  return <Laptop className={className} strokeWidth={2.2} />;
}

export function SessionStatusStrip({
  deviceName,
  queuedCount = 0,
  onRetry,
  ...input
}: SessionStatusStripProps) {
  const status = deriveSessionStatus(input);
  const colors = TONE_CLASSES[status.tone];
  const deviceLabel = deviceName ? ` · ${deviceName}` : "";

  return (
    <div
      data-testid="session-status-strip"
      data-status-kind={status.kind}
      aria-live="polite"
      className={cx(
        "mx-3.5 mt-2 mb-1 rounded-[13px] px-3 py-2 ring-1 ring-inset flex items-center gap-2.5 min-w-0",
        colors.shell
      )}
    >
      <span className={cx("relative flex items-center justify-center w-5 h-5 shrink-0", colors.icon)}>
        <StatusIcon kind={status.kind} busy={status.busy} />
        {status.busy && (
          <span className={cx("absolute -right-0.5 -bottom-0.5 w-1.5 h-1.5 rounded-full ring-2 ring-[var(--bg-app)]", colors.dot)} />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold text-[var(--label)]">
          {status.label}{deviceLabel}
        </span>
        <span className="block truncate mt-0.5 text-[11.5px] leading-4 text-[var(--label-2)]">
          {status.detail}
        </span>
      </span>
      <span className="shrink-0 flex items-center gap-1.5">
        {queuedCount > 0 && (
          <span className="inline-flex items-center rounded-full px-2 py-0.5 bg-[var(--fill-3)] text-[11px] font-semibold text-[var(--label-2)]">
            队列 {queuedCount}
          </span>
        )}
        {status.canRetry && onRetry && (
          <IOSButton
            variant="tinted"
            size="sm"
            className="min-h-[44px] px-2.5 text-[12px] whitespace-nowrap"
            onClick={onRetry}
          >
            <RefreshCw className="w-3.5 h-3.5 mr-1" strokeWidth={2.2} />
            重试
          </IOSButton>
        )}
      </span>
    </div>
  );
}
