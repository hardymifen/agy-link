import { uiStore, useStore } from "../store/ui-store";

/**
 * The one transient message at the top of the screen. It reads its text from the UI store, so
 * showing a toast re-renders this element only.
 */
export function ToastHost() {
  const toast = useStore(uiStore, (s) => s.toast);
  if (!toast) return null;
  return (
    <div
      key={toast.id}
      role="status"
      aria-live="polite"
      className="fixed left-1/2 -translate-x-1/2 z-[80] px-4 py-2 rounded-[18px] ios-menu-glass ios-subhead font-medium text-[var(--label)] pointer-events-none max-w-[88vw] text-center break-words line-clamp-3 ios-anim-pop"
      style={{
        top: "calc(env(safe-area-inset-top, 0px) + 8px)",
        boxShadow: "var(--pop-shadow)"
      }}
    >
      {toast.text}
    </div>
  );
}
