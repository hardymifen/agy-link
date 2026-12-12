import { type RefObject, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { PULL_TRIGGER, PullTracker } from "../utils/pull";

/** Keep the spinner up at least this long, so a quick refresh still reads as one. */
const MIN_SPIN_MS = 500;

/**
 * Pull down at the top of a scrolling list to refresh. Returns the indicator's state; render
 * <PullIndicator> inside a `relative` box around the list. While `enabled` is false the list
 * scrolls as usual (used where pulling at the top already means something else).
 */
export function usePullToRefresh(
  scroller: RefObject<HTMLElement | null>,
  onRefresh: (() => Promise<unknown> | unknown) | undefined,
  enabled = true
): { pull: number; refreshing: boolean } {
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const latest = useRef(onRefresh);
  latest.current = onRefresh;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled && Boolean(onRefresh);
  const busy = useRef(false);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const tracker = new PullTracker();
    const run = async (): Promise<void> => {
      if (busy.current) return;
      busy.current = true;
      setRefreshing(true);
      const started = Date.now();
      try {
        await latest.current?.();
      } catch {
        // the refresh reports its own problems
      } finally {
        const left = MIN_SPIN_MS - (Date.now() - started);
        if (left > 0) await new Promise((r) => setTimeout(r, left));
        busy.current = false;
        setRefreshing(false);
      }
    };
    const onStart = (e: TouchEvent): void => {
      const t = e.touches[0];
      if (e.touches.length !== 1 || !t || busy.current || !enabledRef.current) {
        tracker.end(true);
        setPull(0);
        return;
      }
      tracker.start(t.clientX, t.clientY, el.scrollTop);
    };
    const onMove = (e: TouchEvent): void => {
      const t = e.touches[0];
      if (!t) return;
      const m = tracker.move(t.clientX, t.clientY, el.scrollTop);
      if (m.capture && e.cancelable) e.preventDefault();
      setPull(m.pull);
    };
    const onEnd = (e: TouchEvent): void => {
      if (e.touches.length > 0) return;
      const fire = tracker.end(e.type === "touchcancel");
      setPull(0);
      if (fire) void run();
    };
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd, { passive: true });
    el.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onEnd);
    };
  }, [scroller]);

  return { pull, refreshing };
}

export function PullIndicator({
  pull,
  refreshing,
  top = 0
}: {
  pull: number;
  refreshing: boolean;
  /** Where the top edge of the list is inside the positioned box. */
  top?: number | string;
}) {
  const shown = refreshing ? PULL_TRIGGER * 0.75 : pull;
  if (shown <= 0) return null;
  const ready = refreshing || pull >= PULL_TRIGGER;
  return (
    <div
      className="pointer-events-none absolute inset-x-0 z-20 flex justify-center"
      style={{ top, transform: `translateY(${shown - 36}px)` }}
    >
      <div
        role={refreshing ? "status" : undefined}
        aria-label={refreshing ? "正在刷新" : undefined}
        className={`flex h-9 w-9 items-center justify-center rounded-full bg-[var(--bg-grouped-2)] shadow-[0_2px_10px_rgba(0,0,0,0.16)] ${
          ready ? "text-[var(--ios-blue)]" : "text-[var(--label-2)]"
        }`}
        style={{ opacity: Math.min(1, shown / PULL_TRIGGER) }}
      >
        <span
          className={`flex ${refreshing ? "animate-spin" : ""}`}
          style={refreshing ? undefined : { transform: `rotate(${pull * 4}deg)` }}
        >
          <RefreshCw className="w-[18px] h-[18px]" strokeWidth={2.2} />
        </span>
      </div>
    </div>
  );
}
