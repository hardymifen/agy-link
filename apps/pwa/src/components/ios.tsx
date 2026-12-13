import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode
} from "react";
import { createPortal } from "react-dom";
import { ChevronRight } from "lucide-react";
import { acquireTopOverlay } from "../utils/top-surface";

/* ============================================================
 * iOS-native UI primitives shared across all AgyLink screens.
 * Follows Apple HIG: 44pt hit targets, glass materials, hairlines,
 * inset grouped lists, spring sheets, segmented controls.
 * ============================================================ */

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

/* ---------------- Thinking dots ---------------- */
export function ThinkingDots({ className = "", size = 6 }: { className?: string; size?: number }) {
  return (
    <span className={cx("inline-flex items-center gap-[3px]", className)} aria-hidden>
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="ios-dot rounded-full bg-current"
          style={{ width: size, height: size, animationDelay: `${i * 0.16}s` }}
        />
      ))}
    </span>
  );
}

/* ---------------- Navigation bar ---------------- */
export function IOSNavBar({
  left,
  title,
  subtitle,
  right,
  onTitleClick,
  className = "",
  grouped = false,
  bottom
}: {
  left?: ReactNode;
  title?: ReactNode;
  subtitle?: ReactNode;
  right?: ReactNode;
  onTitleClick?: () => void;
  className?: string;
  grouped?: boolean;
  bottom?: ReactNode;
}) {
  return (
    <header
      className={cx(
        grouped ? "bg-[var(--bg-grouped)]" : "bg-[var(--bg-system)]",
        "ios-hairline-b relative z-20 shrink-0",
        className
      )}
      style={{ paddingTop: "env(safe-area-inset-top, 0px)" }}
    >
      <div className="h-11 px-2 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1">
        <div className="flex items-center min-w-0 justify-start">{left}</div>
        <button
          type="button"
          onClick={onTitleClick}
          disabled={!onTitleClick}
          className={cx(
            "min-w-0 max-w-[58vw] lg:max-w-[520px] flex flex-col items-center justify-center px-1",
            onTitleClick && "ios-press"
          )}
        >
          {title && (
            <span className="ios-headline truncate max-w-full text-[var(--label)]">{title}</span>
          )}
          {subtitle && (
            <span className="text-[11px] leading-[13px] text-[var(--label-2)] truncate max-w-full flex items-center gap-1">
              {subtitle}
            </span>
          )}
        </button>
        <div className="flex items-center min-w-0 justify-end gap-0.5">{right}</div>
      </div>
      {bottom}
    </header>
  );
}

export function NavIconButton({
  children,
  onClick,
  label,
  disabled,
  active,
  badge
}: {
  children: ReactNode;
  onClick?: () => void;
  label: string;
  disabled?: boolean;
  active?: boolean;
  badge?: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={cx(
        "ios-press relative w-11 h-11 rounded-full flex items-center justify-center disabled:opacity-35",
        active ? "text-[var(--ios-blue)]" : "text-[var(--ios-blue)]"
      )}
    >
      {children}
      {badge}
    </button>
  );
}

export function NavBackButton({
  label = "对话",
  onClick,
  dot
}: {
  label?: string;
  onClick: () => void;
  dot?: "running" | "unread" | null;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`返回${label}`}
      className="ios-press relative h-11 pl-1 pr-2 flex items-center gap-0.5 text-[var(--ios-blue)] min-w-0"
    >
      <svg width="13" height="21" viewBox="0 0 13 21" fill="none" aria-hidden className="shrink-0">
        <path
          d="M11 2L3 10.5L11 19"
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <span className="ios-body truncate">{label}</span>
      {dot && (
        <span
          className={cx(
            "absolute top-2 left-4 w-2 h-2 rounded-full ring-2 ring-[var(--glass-bg-strong)]",
            dot === "running" ? "bg-[var(--ios-green)] animate-pulse" : "bg-[var(--ios-blue)]"
          )}
        />
      )}
    </button>
  );
}

/* ---------------- Segmented control ---------------- */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  className = "",
  size = "md"
}: {
  options: Array<{
    value: T;
    label: ReactNode;
    badge?: number;
    disabled?: boolean;
    title?: string;
  }>;
  value: T;
  onChange: (v: T) => void;
  className?: string;
  size?: "sm" | "md";
}) {
  const idx = Math.max(
    0,
    options.findIndex((o) => o.value === value)
  );
  return (
    <div
      role="tablist"
      className={cx(
        "relative grid rounded-[9px] bg-[var(--fill-3)] p-[2px] select-none",
        className
      )}
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      <span
        aria-hidden
        className="absolute top-[2px] bottom-[2px] rounded-[7px] bg-[var(--bg-grouped-2)] dark:bg-[var(--bg-grouped-3)] shadow-[0_3px_8px_rgba(15,23,42,0.10),0_1px_2px_rgba(15,23,42,0.05)] transition-transform duration-300"
        style={{
          left: 2,
          width: `calc((100% - 4px) / ${options.length})`,
          transform: `translateX(${idx * 100}%)`,
          transitionTimingFunction: "var(--ease-ios)"
        }}
      />
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            aria-selected={active}
            aria-disabled={o.disabled || undefined}
            disabled={o.disabled}
            title={o.title}
            onClick={() => {
              if (!o.disabled) onChange(o.value);
            }}
            className={cx(
              "relative z-10 flex items-center justify-center gap-1 rounded-[7px] whitespace-nowrap",
              size === "sm" ? "h-7 text-[13px]" : "h-8 text-[13px]",
              active ? "font-semibold text-[var(--label)]" : "font-medium text-[var(--label)]",
              o.disabled && "opacity-40 cursor-not-allowed"
            )}
          >
            <span className="truncate">{o.label}</span>
            {typeof o.badge === "number" && o.badge > 0 && (
              <span className="min-w-[16px] h-4 px-1 rounded-full bg-[var(--ios-blue)] text-white text-[10px] font-semibold flex items-center justify-center tabular-nums">
                {o.badge > 99 ? "99+" : o.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/* ---------------- Inset grouped list ---------------- */
export function ListSection({
  header,
  footer,
  children,
  className = "",
  headerRight
}: {
  header?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
  headerRight?: ReactNode;
}) {
  return (
    <section className={cx("mx-4", className)}>
      {(header || headerRight) && (
        <div className="px-4 pb-1.5 pt-1 flex items-end justify-between gap-2">
          {header ? <div className="ios-section-header truncate">{header}</div> : <span />}
          {headerRight}
        </div>
      )}
      <div className="rounded-[10px] bg-[var(--bg-grouped-2)] overflow-hidden ios-list-group">
        {children}
      </div>
      {footer && (
        <div className="px-4 pt-1.5 ios-footnote text-[var(--label-2)]">{footer}</div>
      )}
    </section>
  );
}

export function ListRow({
  icon,
  iconBg,
  title,
  subtitle,
  detail,
  chevron,
  onClick,
  destructive,
  accessory,
  disabled,
  className = "",
  titleClassName = "",
  multilineSubtitle
}: {
  icon?: ReactNode;
  iconBg?: string;
  title: ReactNode;
  subtitle?: ReactNode;
  detail?: ReactNode;
  chevron?: boolean;
  onClick?: () => void;
  destructive?: boolean;
  accessory?: ReactNode;
  disabled?: boolean;
  className?: string;
  titleClassName?: string;
  multilineSubtitle?: boolean;
}) {
  const Comp = onClick ? "button" : "div";
  return (
    <Comp
      type={onClick ? "button" : undefined}
      onClick={onClick}
      disabled={onClick ? disabled : undefined}
      className={cx(
        "ios-list-row w-full text-left flex items-center gap-3 pl-4 min-h-[44px] disabled:opacity-40",
        onClick && "ios-row-press transition-colors",
        className
      )}
    >
      {icon && (
        <span
          className={cx(
            "w-[29px] h-[29px] rounded-[7px] flex items-center justify-center shrink-0 text-white",
            iconBg
          )}
          style={iconBg && iconBg.startsWith("#") ? { background: iconBg } : undefined}
        >
          {icon}
        </span>
      )}
      <span className="ios-list-row-body flex-1 min-w-0 flex items-center gap-2 pr-4 py-[11px] self-stretch">
        <span className="flex-1 min-w-0">
          <span
            className={cx(
              "block ios-body truncate",
              destructive ? "text-[var(--ios-red)]" : "text-[var(--label)]",
              titleClassName
            )}
          >
            {title}
          </span>
          {subtitle && (
            <span
              className={cx(
                "block ios-footnote text-[var(--label-2)] mt-0.5",
                multilineSubtitle ? "line-clamp-2" : "truncate"
              )}
            >
              {subtitle}
            </span>
          )}
        </span>
        {detail && (
          <span className="ios-body text-[var(--label-2)] shrink-0 truncate max-w-[45%] tabular-nums">
            {detail}
          </span>
        )}
        {accessory}
        {chevron && <ChevronRight className="w-[18px] h-[18px] text-[var(--label-3)] shrink-0 -mr-1" strokeWidth={2.4} />}
      </span>
    </Comp>
  );
}

/* ---------------- Switch ---------------- */
export function IOSSwitch({
  checked,
  onChange,
  disabled,
  label
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        "relative w-[51px] h-[31px] rounded-full shrink-0 transition-colors duration-200 disabled:opacity-40",
        checked ? "bg-[var(--ios-green)]" : "bg-[var(--fill)]"
      )}
    >
      <span
        className="absolute top-[2px] left-[2px] w-[27px] h-[27px] rounded-full bg-white shadow-[0_3px_8px_rgba(0,0,0,0.15),0_3px_1px_rgba(0,0,0,0.06)] transition-transform duration-300"
        style={{
          transform: checked ? "translateX(20px)" : "translateX(0)",
          transitionTimingFunction: "var(--ease-spring)"
        }}
      />
    </button>
  );
}

/* ---------------- Bottom sheet ---------------- */
export function IOSSheet({
  open,
  onClose,
  title,
  left,
  right,
  children,
  maxHeight = "92dvh",
  className = "",
  bodyClassName = "",
  footer,
  grouped = false
}: {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  left?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  maxHeight?: string;
  className?: string;
  bodyClassName?: string;
  footer?: ReactNode;
  grouped?: boolean;
}) {
  const [dragY, setDragY] = useState(0);
  const [entered, setEntered] = useState(false);
  const startRef = useRef<{ y: number; t: number; captured: boolean } | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    return acquireTopOverlay("sheet");
  }, [open]);

  useEffect(() => {
    if (!open) {
      setDragY(0);
      setEntered(false);
      return;
    }
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const frame = requestAnimationFrame(() => {
      const dlg = dialogRef.current;
      if (!dlg) return;
      if (!dlg.contains(document.activeElement)) {
        const focusable = dlg.querySelector<HTMLElement>(
          'input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
        );
        (focusable ?? dlg).focus({ preventScroll: true });
      }
    });

    // Clear entrance animation as fallback if reduced-motion suppresses animationend
    const enterTimer = window.setTimeout(() => setEntered(true), 460);

    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(enterTimer);
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus({ preventScroll: true });
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === "Tab" && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) {
          e.preventDefault();
          dialogRef.current.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || active === first || !dialogRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (!active || active === last || !dialogRef.current.contains(active)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const onPointerDown = (e: React.PointerEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input, select, textarea, [data-no-drag]")) return;
    setEntered(true);
    startRef.current = { y: e.clientY, t: Date.now(), captured: false };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const st = startRef.current;
    if (!st) return;
    const dy = e.clientY - st.y;
    if (!st.captured && Math.abs(dy) > 4) {
      st.captured = true;
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    }
    if (st.captured) {
      setDragY(dy > 0 ? dy : dy * 0.15);
    }
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const st = startRef.current;
    if (!st) return;
    const dy = e.clientY - st.y;
    const dt = Math.max(1, Date.now() - st.t);
    const wasCaptured = st.captured;
    startRef.current = null;
    if (wasCaptured && (dy > 120 || dy / dt > 0.6)) {
      onClose();
    }
    setDragY(0);
  };

  return createPortal(
    <div
      data-no-edge-back="true"
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center"
    >
      <div
        className="absolute inset-0 bg-black/35 ios-anim-fade"
        onClick={onClose}
        aria-hidden
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        tabIndex={-1}
        onAnimationEnd={(e) => {
          if (e.target === e.currentTarget) setEntered(true);
        }}
        className={cx(
          "relative w-full sm:max-w-[520px] rounded-t-[14px] sm:rounded-[14px] flex flex-col overflow-hidden outline-none",
          !entered && "ios-anim-sheet",
          grouped ? "bg-[var(--bg-grouped)] dark:bg-[#1c1c1e]" : "bg-[var(--bg-grouped-2)]",
          className
        )}
        style={{
          maxHeight,
          transform: dragY ? `translateY(${dragY}px)` : undefined,
          transition: startRef.current ? "none" : "transform 380ms var(--ease-ios)",
          boxShadow: "var(--sheet-shadow)"
        }}
      >
        <div
          className="shrink-0 touch-none cursor-grab"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        >
          <div className="pt-[6px] pb-1 flex justify-center">
            <span className="w-9 h-[5px] rounded-full bg-[var(--label-3)]" />
          </div>
          {(title || left || right) && (
            <div className="h-11 px-2 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center">
              <div className="flex justify-start min-w-0">{left}</div>
              <div
                id={title ? titleId : undefined}
                className="ios-headline truncate text-center px-2 max-w-[60vw]"
              >
                {title}
              </div>
              <div className="flex justify-end min-w-0">{right}</div>
            </div>
          )}
        </div>
        <div
          className={cx("flex-1 min-h-0 overflow-y-auto overscroll-contain", bodyClassName)}
          style={{ paddingBottom: footer ? undefined : "max(env(safe-area-inset-bottom, 0px), 16px)" }}
        >
          {children}
        </div>
        {footer && (
          <div
            className="shrink-0 px-4 pt-2"
            style={{ paddingBottom: "max(env(safe-area-inset-bottom, 0px), 12px)" }}
          >
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}

export function SheetTextButton({
  children,
  onClick,
  bold,
  disabled,
  destructive
}: {
  children: ReactNode;
  onClick?: () => void;
  bold?: boolean;
  disabled?: boolean;
  destructive?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cx(
        "ios-press h-11 px-3 ios-body disabled:opacity-35",
        destructive ? "text-[var(--ios-red)]" : "text-[var(--ios-blue)]",
        bold && "font-semibold"
      )}
    >
      {children}
    </button>
  );
}

/* ---------------- Primary buttons ---------------- */
export function IOSButton({
  children,
  onClick,
  variant = "filled",
  disabled,
  className = "",
  size = "lg",
  type = "button"
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: "filled" | "tinted" | "gray" | "destructive" | "plain";
  disabled?: boolean;
  className?: string;
  size?: "sm" | "md" | "lg";
  type?: "button" | "submit";
}) {
  const sizes = {
    sm: "h-8 px-3 text-[15px] rounded-full",
    md: "h-11 px-4 text-[17px] rounded-[12px]",
    lg: "h-[50px] px-5 text-[17px] rounded-[14px] w-full"
  } as const;
  const variants = {
    filled: "bg-[var(--ios-blue-fill)] text-white font-semibold",
    tinted: "bg-[var(--accent-soft)] text-[var(--ios-blue)] font-semibold",
    gray: "bg-[var(--fill-3)] text-[var(--ios-blue)] font-semibold",
    destructive: "bg-[rgba(255,59,48,0.12)] text-[var(--ios-red)] font-semibold",
    plain: "bg-transparent text-[var(--ios-blue)]"
  } as const;
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className={cx(
        "ios-press inline-flex items-center justify-center gap-1.5 disabled:opacity-40",
        sizes[size],
        variants[variant],
        className
      )}
    >
      {children}
    </button>
  );
}

/* ---------------- Glass popover menu ---------------- */
export interface GlassMenuItem {
  key: string;
  label: ReactNode;
  icon?: ReactNode;
  onSelect: () => void;
  destructive?: boolean;
  disabled?: boolean;
  checked?: boolean;
  detail?: ReactNode;
  dividerBefore?: boolean;
}

export function GlassMenu({
  open,
  onClose,
  anchor,
  items,
  header,
  width = 250,
  align = "right"
}: {
  open: boolean;
  onClose: () => void;
  anchor: { x: number; y: number; bottom?: number } | null;
  items: GlassMenuItem[];
  header?: ReactNode;
  width?: number;
  align?: "left" | "right" | "center";
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!open || !anchor) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const effectiveWidth = Math.min(width, Math.max(160, vw - 16));
    const minTop = 12 + (window.visualViewport?.offsetTop ?? 0);
    const maxMenuHeight = Math.max(180, vh - minTop - 12);
    const h = Math.min(menuRef.current?.offsetHeight ?? 300, maxMenuHeight);
    let left =
      align === "right"
        ? anchor.x - effectiveWidth
        : align === "center"
          ? anchor.x - effectiveWidth / 2
          : anchor.x;
    left = Math.max(8, Math.min(vw - effectiveWidth - 8, left));
    let top = anchor.bottom ?? anchor.y;
    if (top + h > vh - 12) {
      const flippedTop = anchor.y - h - 6;
      top = flippedTop >= minTop ? flippedTop : Math.max(minTop, vh - h - 12);
    }
    setPos({ left, top });
  }, [open, anchor, width, align, items.length]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open || !anchor) return null;

  return createPortal(
    <div className="fixed inset-0 z-[70]">
      <div className="absolute inset-0" onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
      <div
        ref={menuRef}
        role="menu"
        className="absolute ios-menu-glass rounded-[13px] overflow-hidden flex flex-col ios-anim-pop"
        style={{
          width: `min(${width}px, calc(100vw - 16px))`,
          maxHeight: "min(74dvh, calc(100dvh - 24px))",
          left: pos?.left ?? -9999,
          top: pos?.top ?? -9999,
          transformOrigin: align === "right" ? "top right" : align === "center" ? "top center" : "top left"
        }}
      >
        {header && (
          <div className="px-4 py-2.5 ios-footnote text-[var(--label-2)] border-b-[0.5px] border-[var(--separator)] shrink-0">
            {header}
          </div>
        )}
        <div className="overflow-y-auto overscroll-contain min-h-0">
          {items.map((it, i) => (
            <div key={it.key}>
              {it.dividerBefore && i > 0 && <div className="h-[7px] bg-[var(--fill-4)]" />}
              {!it.dividerBefore && i > 0 && <div className="ios-sep ml-0" />}
              <button
                type="button"
                role="menuitem"
                disabled={it.disabled}
                onClick={() => {
                  onClose();
                  it.onSelect();
                }}
                className={cx(
                  "w-full min-h-[44px] px-4 flex items-center justify-between gap-3 text-left ios-body active:bg-[var(--fill-2)] disabled:opacity-35",
                  it.destructive ? "text-[var(--ios-red)]" : "text-[var(--label)]"
                )}
              >
                <span className="flex items-center gap-2 min-w-0">
                  {it.checked !== undefined && (
                    <span className="w-4 text-[var(--label)] shrink-0">{it.checked ? "✓" : ""}</span>
                  )}
                  <span className="truncate">{it.label}</span>
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  {it.detail && <span className="ios-footnote text-[var(--label-2)]">{it.detail}</span>}
                  {it.icon && <span className="w-5 h-5 flex items-center justify-center">{it.icon}</span>}
                </span>
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>,
    document.body
  );
}

/* ---------------- Long press hook ---------------- */
export function useLongPress(
  onLongPress: (pos: { x: number; y: number }) => void,
  ms = 480
) {
  const timerRef = useRef<number | null>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const firedRef = useRef(false);

  const clear = useCallback(() => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  return {
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      firedRef.current = false;
      startRef.current = { x: e.clientX, y: e.clientY };
      clear();
      timerRef.current = window.setTimeout(() => {
        firedRef.current = true;
        try {
          navigator.vibrate?.(8);
        } catch {
          // ignore
        }
        onLongPress(startRef.current ?? { x: e.clientX, y: e.clientY });
      }, ms);
    },
    onPointerMove: (e: React.PointerEvent) => {
      const s = startRef.current;
      if (!s) return;
      if (Math.abs(e.clientX - s.x) > 8 || Math.abs(e.clientY - s.y) > 8) clear();
    },
    onPointerUp: clear,
    onPointerCancel: clear,
    onPointerLeave: clear,
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      if (!firedRef.current) {
        clear();
        firedRef.current = true;
        onLongPress({ x: e.clientX, y: e.clientY });
      }
    },
    /** call inside onClick to swallow click after a long-press fired */
    consumeClick: () => {
      if (firedRef.current) {
        firedRef.current = false;
        return true;
      }
      return false;
    }
  };
}

/* ---------------- Swipeable list row ---------------- */
export interface SwipeAction {
  key: string;
  label: string;
  icon?: ReactNode;
  color: string;
  onAction: () => void;
}

export function SwipeableRow({
  children,
  leadingActions = [],
  trailingActions = [],
  disabled,
  className = ""
}: {
  children: ReactNode;
  leadingActions?: SwipeAction[];
  trailingActions?: SwipeAction[];
  disabled?: boolean;
  className?: string;
}) {
  const ACTION_W = 76;
  const [offset, setOffset] = useState(0);
  const [animating, setAnimating] = useState(false);
  const startRef = useRef<{ x: number; y: number; base: number; locked: "h" | "v" | null } | null>(null);
  const movedRef = useRef(false);
  const maxLeft = leadingActions.length * ACTION_W;
  const maxRight = trailingActions.length * ACTION_W;

  const settle = (val: number) => {
    setAnimating(true);
    setOffset(val);
    window.setTimeout(() => setAnimating(false), 320);
  };

  useEffect(() => {
    if (offset === 0) return;
    const close = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("[data-swipe-open='true']")) return;
      settle(0);
    };
    window.addEventListener("pointerdown", close, true);
    return () => window.removeEventListener("pointerdown", close, true);
  }, [offset]);

  const onTouchStart = (e: React.TouchEvent) => {
    if (disabled) return;
    const t = e.touches[0];
    startRef.current = { x: t.clientX, y: t.clientY, base: offset, locked: null };
    movedRef.current = false;
  };
  const onTouchMove = (e: React.TouchEvent) => {
    const s = startRef.current;
    if (!s) return;
    const t = e.touches[0];
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;
    if (!s.locked) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      s.locked = Math.abs(dx) > Math.abs(dy) ? "h" : "v";
    }
    if (s.locked !== "h") return;
    movedRef.current = true;
    let next = s.base + dx;
    if (next > 0 && maxLeft === 0) next = next * 0.15;
    if (next < 0 && maxRight === 0) next = next * 0.15;
    if (next > maxLeft) next = maxLeft + (next - maxLeft) * 0.25;
    if (next < -maxRight) next = -maxRight + (next + maxRight) * 0.25;
    setOffset(next);
  };
  const onTouchEnd = () => {
    const s = startRef.current;
    startRef.current = null;
    if (!s || s.locked !== "h") return;
    if (offset > maxLeft * 0.45 && maxLeft > 0) settle(maxLeft);
    else if (offset < -maxRight * 0.45 && maxRight > 0) settle(-maxRight);
    else settle(0);
  };

  return (
    <div
      className={cx("relative overflow-hidden", className)}
      data-swipe-open={offset !== 0 ? "true" : undefined}
    >
      {leadingActions.length > 0 && offset > 0 && (
        <div className="absolute inset-y-0 left-0 flex">
          {leadingActions.map((a) => (
            <button
              key={a.key}
              type="button"
              onClick={() => {
                settle(0);
                a.onAction();
              }}
              className="h-full flex flex-col items-center justify-center gap-1 text-white text-[13px] font-medium"
              style={{ width: ACTION_W, background: a.color }}
            >
              {a.icon}
              <span>{a.label}</span>
            </button>
          ))}
        </div>
      )}
      {trailingActions.length > 0 && offset < 0 && (
        <div className="absolute inset-y-0 right-0 flex">
          {trailingActions.map((a) => (
            <button
              key={a.key}
              type="button"
              onClick={() => {
                settle(0);
                a.onAction();
              }}
              className="h-full flex flex-col items-center justify-center gap-1 text-white text-[13px] font-medium"
              style={{ width: ACTION_W, background: a.color }}
            >
              {a.icon}
              <span>{a.label}</span>
            </button>
          ))}
        </div>
      )}
      <div
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        onClickCapture={(e) => {
          if (movedRef.current || offset !== 0) {
            e.stopPropagation();
            e.preventDefault();
            movedRef.current = false;
            if (offset !== 0) settle(0);
          }
        }}
        className="relative bg-[var(--bg-grouped)]"
        style={{
          transform: `translateX(${offset}px)`,
          transition: animating ? "transform 320ms var(--ease-ios)" : "none",
          touchAction: "pan-y"
        }}
      >
        {children}
      </div>
    </div>
  );
}

/* ---------------- Inline two-step confirm ---------------- */
export function useTwoStepConfirm(timeoutMs = 3200) {
  const [armedKey, setArmedKey] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
  }, []);
  return {
    armedKey,
    isArmed: (k: string) => armedKey === k,
    trigger: (k: string, action: () => void) => {
      if (armedKey === k) {
        if (timerRef.current) window.clearTimeout(timerRef.current);
        setArmedKey(null);
        action();
        return;
      }
      setArmedKey(k);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setArmedKey(null), timeoutMs);
    },
    reset: () => setArmedKey(null)
  };
}
