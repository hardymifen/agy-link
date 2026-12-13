import { notifyNativeTopColor } from "./native-bridge";

export type TopOverlayKind = "sheet" | "drawer-full" | "slideover-dim" | "lightbox";
export type BaseTopColor = "#ffffff" | "#f4f6fa" | "#0b0e14";

const OVERLAY_WEIGHT: Record<TopOverlayKind, number> = {
  "drawer-full": 0.3,
  "slideover-dim": 0.3,
  sheet: 0.35,
  lightbox: 1
};

const activeOverlays = new Map<symbol, TopOverlayKind>();
const listeners = new Set<() => void>();

function notifyOverlayListeners(): void {
  for (const fn of listeners) fn();
}

export function acquireTopOverlay(kind: TopOverlayKind): () => void {
  const token = Symbol(kind);
  activeOverlays.set(token, kind);
  notifyOverlayListeners();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (activeOverlays.delete(token)) {
      notifyOverlayListeners();
    }
  };
}

export function subscribeTopOverlays(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function getStrongestOverlayAlpha(): number {
  let maxAlpha = 0;
  for (const kind of activeOverlays.values()) {
    const w = OVERLAY_WEIGHT[kind];
    if (w > maxAlpha) maxAlpha = w;
  }
  return maxAlpha;
}

function dimHexOverBlack(baseHex: BaseTopColor, alpha: number): string {
  if (alpha >= 1) return "#000000";
  if (alpha <= 0) return baseHex;
  const raw = baseHex.slice(1);
  const r = Number.parseInt(raw.slice(0, 2), 16);
  const g = Number.parseInt(raw.slice(2, 4), 16);
  const b = Number.parseInt(raw.slice(4, 6), 16);
  const factor = 1 - alpha;
  const toHex = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v * factor)))
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function computeEffectiveTopColor(baseHex: BaseTopColor): string {
  return dimHexOverBlack(baseHex, getStrongestOverlayAlpha());
}

let lastAppliedMetaHex = "";

export function applyTopSurfaceColors(
  baseHex: BaseTopColor,
  forceReplaceMeta = false
): string {
  const effectiveHex = computeEffectiveTopColor(baseHex);
  const root = document.documentElement;
  root.style.setProperty("--agy-base-top-bg", baseHex);
  root.style.setProperty("--agy-effective-top-bg", effectiveHex);
  if (root.style.backgroundColor !== effectiveHex) {
    root.style.backgroundColor = effectiveHex;
  }
  if (document.body && document.body.style.backgroundColor !== effectiveHex) {
    document.body.style.backgroundColor = effectiveHex;
  }
  notifyNativeTopColor(effectiveHex);

  const existingMetas = Array.from(
    document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')
  );
  const currentPrimary = document.getElementById("agy-theme-color") as HTMLMetaElement | null;
  const needsReplace =
    forceReplaceMeta ||
    effectiveHex !== lastAppliedMetaHex ||
    existingMetas.length !== 1 ||
    !currentPrimary ||
    currentPrimary.getAttribute("content") !== effectiveHex;

  if (needsReplace && document.head) {
    lastAppliedMetaHex = effectiveHex;
    // Remove and re-insert a fresh <meta name="theme-color"> node so iOS WebKit
    // immediately fires its native UIKit status-bar/Dynamic Island color observer
    // instead of ignoring an in-place setAttribute mutation.
    for (const el of existingMetas) {
      el.remove();
    }
    const nextMeta = document.createElement("meta");
    nextMeta.id = "agy-theme-color";
    nextMeta.name = "theme-color";
    nextMeta.content = effectiveHex;
    document.head.appendChild(nextMeta);
  }

  return effectiveHex;
}
