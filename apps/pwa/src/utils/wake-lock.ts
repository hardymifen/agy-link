import { useEffect } from "react";

interface WakeLockSentinelLike {
  released?: boolean;
  release: () => Promise<void>;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request: (type: "screen") => Promise<WakeLockSentinelLike>;
  };
}

/**
 * Keeps the phone screen awake while a live conversation turn is generating
 * in the foreground, releasing automatically once the turn completes or the app
 * moves to the background.
 */
export function useScreenWakeLock(active: boolean): void {
  useEffect(() => {
    if (!active || typeof window === "undefined" || typeof navigator === "undefined") {
      return;
    }
    const nav = navigator as Navigator & NavigatorWithWakeLock;
    if (!nav.wakeLock || typeof nav.wakeLock.request !== "function") {
      return;
    }

    let cancelled = false;
    let sentinel: WakeLockSentinelLike | null = null;

    const release = async () => {
      const cur = sentinel;
      sentinel = null;
      if (cur && !cur.released) {
        try {
          await cur.release();
        } catch {
          // ignore release errors
        }
      }
    };

    const requestLock = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      if (sentinel && !sentinel.released) return;
      try {
        const lock = await nav.wakeLock!.request("screen");
        if (cancelled || document.visibilityState !== "visible") {
          await lock.release().catch(() => undefined);
          return;
        }
        sentinel = lock;
      } catch {
        // Ignore OS low-power-mode or unsupported browser rejection
      }
    };

    void requestLock();

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void requestLock();
      } else {
        void release();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      void release();
    };
  }, [active]);
}
