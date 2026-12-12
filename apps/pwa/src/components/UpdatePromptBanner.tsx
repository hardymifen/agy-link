import { ArrowDownCircle, Loader2, X } from "lucide-react";

interface UpdatePromptBannerProps {
  open: boolean;
  updating: boolean;
  onUpdate: () => void;
  onDismiss: () => void;
}

export function UpdatePromptBanner({
  open,
  updating,
  onUpdate,
  onDismiss
}: UpdatePromptBannerProps) {
  if (!open) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="发现新版本提醒"
      className="fixed left-3 right-3 z-[75] flex justify-center pointer-events-none"
      style={{ top: "calc(env(safe-area-inset-top, 0px) + 52px)" }}
    >
      <div
        className="pointer-events-auto w-full max-w-[420px] rounded-[18px] ios-menu-glass pl-3 pr-2 py-2.5 flex items-center gap-2.5 ios-anim-pop ring-[0.5px] ring-inset ring-[var(--separator)]"
        style={{ boxShadow: "var(--pop-shadow)" }}
      >
        <span className="w-9 h-9 rounded-[11px] bg-[var(--accent-soft)] text-[var(--ios-blue)] flex items-center justify-center shrink-0">
          {updating ? (
            <Loader2 className="w-5 h-5 animate-spin" strokeWidth={2.2} />
          ) : (
            <ArrowDownCircle className="w-5 h-5" strokeWidth={2.2} />
          )}
        </span>

        <div className="min-w-0 flex-1">
          <div className="ios-subhead font-semibold text-[var(--label)] truncate leading-tight">
            {updating ? "正在更新版本…" : "发现新版本"}
          </div>
          <div className="ios-caption text-[var(--label-2)] truncate mt-0.5 leading-tight">
            {updating ? "正在切换至最新界面，请稍候" : "新版已就绪，点击一键更新"}
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            disabled={updating}
            onClick={onUpdate}
            className="ios-press h-8 px-3 rounded-full bg-[var(--ios-blue-fill)] text-white text-[13px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
          >
            {updating ? "更新中" : "立即更新"}
          </button>
          <button
            type="button"
            disabled={updating}
            onClick={onDismiss}
            aria-label="稍后提醒"
            title="稍后提醒"
            className="ios-press w-8 h-8 rounded-full flex items-center justify-center text-[var(--label-2)] active:bg-[var(--fill-2)] disabled:opacity-35"
          >
            <X className="w-4 h-4" strokeWidth={2.2} />
          </button>
        </div>
      </div>
    </div>
  );
}
