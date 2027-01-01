import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { Marked, Renderer, type Tokens } from "marked";
import DOMPurify from "dompurify";
import { isSafeLocalPreviewUrl } from "@agy-link/protocol";
import { hljs } from "../utils/highlight";
import {
  getCachedMermaidSvg,
  renderMermaidSvg,
  type MermaidRenderOutput
} from "../utils/mermaid-render";
import { acquireTopOverlay } from "../utils/top-surface";

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function splitFragment(raw: string): { pathPart: string; lineRange?: string } {
  const hashIdx = raw.indexOf("#");
  if (hashIdx < 0) return { pathPart: raw };
  const pathPart = raw.slice(0, hashIdx);
  const frag = raw.slice(hashIdx + 1).trim();
  const m = frag.match(/^L?(\d+)(?:-L?(\d+))?$/i);
  if (!m) return { pathPart };
  return {
    pathPart,
    lineRange: m[2] ? `L${m[1]}-L${m[2]}` : `L${m[1]}`
  };
}

function resolveRelativePath(baseFilePath: string, relativeRef: string): string {
  const sep = baseFilePath.includes("\\") ? "\\" : "/";
  const normalizedBase = baseFilePath.replace(/\\/g, "/");
  const lastSlash = normalizedBase.lastIndexOf("/");
  const baseDir = lastSlash >= 0 ? normalizedBase.slice(0, lastSlash) : "";
  const parts = baseDir.split("/");
  const isWinDrive = /^[A-Za-z]:$/.test(parts[0] || "");
  const relParts = relativeRef.replace(/\\/g, "/").split("/");

  for (const part of relParts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (isWinDrive) {
        if (parts.length > 1) parts.pop();
      } else if (parts.length > 1 || (parts.length === 1 && parts[0] !== "")) {
        parts.pop();
      }
    } else {
      parts.push(part);
    }
  }
  let joined = parts.join("/");
  if (isWinDrive && parts.length === 1) {
    joined = `${parts[0]}/`;
  }
  return sep === "\\" ? joined.replace(/\//g, "\\") : joined;
}

export function parseLocalFileHref(
  rawHref: string,
  baseFilePath?: string
): { filePath: string; lineRange?: string } | null {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (/^(https?:|mailto:|tel:|conversation:|javascript:|data:)/i.test(trimmed)) {
    return null;
  }

  const { pathPart, lineRange } = splitFragment(trimmed);
  let target = pathPart;

  if (/^file:\/\//i.test(target)) {
    if (/^file:\/\/localhost\//i.test(target)) {
      target = target.slice("file://localhost".length);
    } else {
      target = target.slice("file://".length);
    }
    try {
      target = decodeURIComponent(target);
    } catch {
      // keep raw
    }
    if (/^\/[A-Za-z]:[\\/]/.test(target)) {
      target = target.slice(1);
    }
    return target ? { filePath: target, lineRange } : null;
  }

  if (
    target.startsWith("/") ||
    target.startsWith("~/") ||
    /^[A-Za-z]:[\\/]/.test(target)
  ) {
    try {
      target = decodeURIComponent(target);
    } catch {
      // keep raw
    }
    return { filePath: target, lineRange };
  }

  // Relative local link inside an opened markdown preview
  if (baseFilePath && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
    try {
      target = decodeURIComponent(target);
    } catch {
      // keep raw
    }
    return {
      filePath: resolveRelativePath(baseFilePath, target),
      lineRange
    };
  }

  return null;
}

function renderMarkdownHtml(content: string, baseFilePath?: string): string {
  const renderer = new Renderer();
  const defaultTable = Renderer.prototype.table;
  const defaultTablecell = Renderer.prototype.tablecell;
  renderer.table = function (token: Tokens.Table) {
    const tableHtml = defaultTable.call(this, token);
    return `<div class="md-table-scroll">${tableHtml}</div>`;
  };
  renderer.tablecell = function (token: Tokens.TableCell) {
    if (token.header) {
      return defaultTablecell.call(this, token);
    }
    const cellHtml = this.parser.parseInline(token.tokens);
    const alignAttr = token.align ? ` align="${escapeAttr(token.align)}"` : "";
    return `<td${alignAttr}><div class="md-cell">${cellHtml}</div></td>\n`;
  };
  renderer.code = function ({ text, lang }: Tokens.Code) {
    const rawLang = (lang || "").trim().split(/\s+/)[0] || "";
    const safeLangToken = rawLang.replace(/[^a-zA-Z0-9_+#.-]/g, "");
    const langLabel = rawLang || "code";
    if (rawLang.toLowerCase() === "mermaid") {
      return `<div class="md-code-wrap md-mermaid-wrap" data-mermaid-block="1"><div class="md-code-header"><span class="md-code-lang" data-mermaid-label="1">流程图</span><div class="md-mermaid-actions"><button type="button" class="ios-press md-mermaid-btn" data-mermaid-zoom="1" hidden>放大</button><button type="button" class="ios-press md-mermaid-btn" data-mermaid-toggle="1">源码</button><button type="button" class="ios-press md-mermaid-btn" data-copy-code="1">复制</button></div></div><div class="md-mermaid-stage" data-mermaid-stage="1"><div class="md-mermaid-status">正在绘制流程图…</div></div><pre class="md-mermaid-source hidden"><code class="language-mermaid">${escapeAttr(
        text
      )}</code></pre></div>\n`;
    }
    const langClass = safeLangToken ? ` class="language-${escapeAttr(safeLangToken)}"` : "";
    return `<div class="md-code-wrap"><div class="md-code-header"><span class="md-code-lang font-mono">${escapeAttr(
      langLabel
    )}</span><button type="button" class="ios-press text-[12px] font-semibold text-[var(--ios-blue)] px-1.5 py-0.5 rounded-[6px]" data-copy-code="1">复制</button></div><pre><code${langClass}>${escapeAttr(
      text
    )}</code></pre></div>\n`;
  };
  renderer.link = function ({ href, title, tokens }: Tokens.Link) {
    const labelHtml = this.parser.parseInline(tokens);
    const local = href ? parseLocalFileHref(href, baseFilePath) : null;
    if (local) {
      const titleAttr = title ? ` title="${escapeAttr(title)}"` : "";
      const lineAttr = local.lineRange
        ? ` data-line-range="${escapeAttr(local.lineRange)}"`
        : "";
      return `<a href="#open-file" class="local-file-link" data-local-file="${escapeAttr(
        local.filePath
      )}"${lineAttr}${titleAttr}>${labelHtml}</a>`;
    }
    if (href && isSafeLocalPreviewUrl(href)) {
      const titleAttr = title ? ` title="${escapeAttr(title)}"` : "";
      return `<a href="${escapeAttr(href)}" class="local-file-link" data-local-preview-url="${escapeAttr(
        href
      )}"${titleAttr}>${labelHtml}</a>`;
    }
    const safeHref = escapeAttr(href || "");
    const titleAttr = title ? ` title="${escapeAttr(title)}"` : "";
    return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer"${titleAttr}>${labelHtml}</a>`;
  };

  const md = new Marked({
    breaks: true,
    gfm: true,
    renderer
  });

  const rawHtml = md.parse(content || "") as string;
  const linkedHistoryHtml = rawHtml.replace(
    /\[历史对话:\s*([^\]()]+?)\s*\(([A-Za-z0-9_-]{6,16})\)\]/g,
    (_m, title: string, idPrefix: string) =>
      `<button type="button" data-history-session="${escapeAttr(idPrefix)}" class="inline-flex items-center gap-1 px-1.5 py-0.5 mx-0.5 rounded-[6px] bg-[var(--accent-soft)] text-[var(--ios-blue)] text-[12.5px] font-medium align-baseline cursor-pointer">💬 ${escapeAttr(title.trim())}</button>`
  );
  return DOMPurify.sanitize(linkedHistoryHtml, {
    ADD_TAGS: ["button"],
    ADD_ATTR: [
      "data-local-file",
      "data-local-preview-url",
      "data-history-session",
      "data-line-range",
      "data-copy-code",
      "data-mermaid-block",
      "data-mermaid-label",
      "data-mermaid-stage",
      "data-mermaid-zoom",
      "data-mermaid-toggle",
      "hidden",
      "target",
      "rel",
      "type"
    ]
  });
}

interface MarkdownViewProps {
  content: string;
  baseFilePath?: string;
  isStreaming?: boolean;
  onOpenFile?: (filePath: string, lineRange?: string) => void;
  onOpenLocalPreview?: (url: string) => void;
  onOpenHistorySession?: (sessionIdPrefix: string) => void;
}

interface MermaidDialogState {
  svg: string;
  title: string;
  width: number;
  height: number;
}

function applyMermaidResult(
  blockEl: HTMLElement,
  out: MermaidRenderOutput,
  renderKey: string
): void {
  const stageEl = blockEl.querySelector<HTMLElement>("[data-mermaid-stage='1']");
  const labelEl = blockEl.querySelector<HTMLElement>("[data-mermaid-label='1']");
  const zoomBtn = blockEl.querySelector<HTMLButtonElement>("[data-mermaid-zoom='1']");
  const toggleBtn = blockEl.querySelector<HTMLButtonElement>("[data-mermaid-toggle='1']");
  const sourceEl = blockEl.querySelector<HTMLElement>(".md-mermaid-source");
  if (!stageEl) return;

  stageEl.innerHTML = out.svg;
  stageEl.dataset.svgWidth = String(out.width || 640);
  stageEl.dataset.svgHeight = String(out.height || 400);
  stageEl.dataset.rendered = "1";
  blockEl.dataset.renderedKey = renderKey;
  if (labelEl) labelEl.textContent = out.label;
  if (zoomBtn) zoomBtn.hidden = false;
  if (toggleBtn) toggleBtn.hidden = false;
  if (toggleBtn?.dataset.mode !== "source") {
    stageEl.classList.remove("hidden");
    sourceEl?.classList.add("hidden");
  }
}

function applyMermaidFallback(blockEl: HTMLElement): void {
  const stageEl = blockEl.querySelector<HTMLElement>("[data-mermaid-stage='1']");
  const zoomBtn = blockEl.querySelector<HTMLButtonElement>("[data-mermaid-zoom='1']");
  const toggleBtn = blockEl.querySelector<HTMLButtonElement>("[data-mermaid-toggle='1']");
  const sourceEl = blockEl.querySelector<HTMLElement>(".md-mermaid-source");
  if (stageEl) {
    stageEl.innerHTML =
      '<div class="md-mermaid-status md-mermaid-error">当前图表语法暂不支持可视化，已切换为源码显示</div>';
    stageEl.dataset.rendered = "";
    stageEl.classList.remove("hidden");
  }
  if (zoomBtn) zoomBtn.hidden = true;
  if (toggleBtn) toggleBtn.hidden = true;
  sourceEl?.classList.remove("hidden");
}

function MermaidLightbox({
  dialog,
  onClose
}: {
  dialog: MermaidDialogState;
  onClose: () => void;
}) {
  const [scale, setScale] = useState<number>(() => {
    if (typeof window === "undefined") return 1;
    const availW = Math.max(280, window.innerWidth - 40);
    const naturalW = dialog.width || 640;
    const fit = availW / naturalW;
    return Math.max(0.75, Math.min(1.6, Number(fit.toFixed(2))));
  });

  useEffect(() => {
    const release = acquireTopOverlay("lightbox");
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      release();
    };
  }, [onClose]);

  const baseW = dialog.width > 0 ? dialog.width : 640;
  const targetWidthPx = Math.max(260, Math.round(baseW * scale));

  return createPortal(
    <div
      className="fixed inset-0 z-[85] flex flex-col bg-[var(--bg-system)] ios-anim-fade"
      role="dialog"
      aria-modal="true"
      aria-label={dialog.title}
    >
      <div
        className="shrink-0 flex items-center justify-between gap-2 px-3 border-b border-[var(--separator)] bg-[var(--glass-bg-strong)] backdrop-blur-md"
        style={{
          paddingTop: "calc(10px + env(safe-area-inset-top, 0px))",
          paddingBottom: "10px"
        }}
      >
        <span className="ios-headline text-[var(--label)] truncate">{dialog.title}</span>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.5, Number((s - 0.25).toFixed(2))))}
            className="ios-press h-8 px-2.5 rounded-[9px] bg-[var(--fill-3)] text-[13px] font-semibold text-[var(--label)]"
            aria-label="缩小"
          >
            －
          </button>
          <button
            type="button"
            onClick={() => setScale(1)}
            className="ios-press h-8 px-2.5 rounded-[9px] bg-[var(--fill-3)] text-[12px] font-semibold text-[var(--label-2)] tabular-nums"
          >
            {Math.round(scale * 100)}%
          </button>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(3, Number((s + 0.25).toFixed(2))))}
            className="ios-press h-8 px-2.5 rounded-[9px] bg-[var(--fill-3)] text-[13px] font-semibold text-[var(--label)]"
            aria-label="放大"
          >
            ＋
          </button>
          <button
            type="button"
            onClick={onClose}
            className="ios-press h-8 px-3 rounded-[9px] bg-[var(--ios-blue)] text-[13px] font-semibold text-white ml-1"
          >
            关闭
          </button>
        </div>
      </div>
      <div
        className="flex-1 overflow-auto p-4 md-mermaid-lightbox-scroll"
        style={{ paddingBottom: "calc(20px + env(safe-area-inset-bottom, 0px))" }}
      >
        <div
          className="md-mermaid-lightbox-canvas mx-auto"
          style={{ width: `${targetWidthPx}px` }}
          dangerouslySetInnerHTML={{ __html: dialog.svg }}
        />
      </div>
    </div>,
    document.body
  );
}

/**
 * Memoised: the parent re-renders on every keystroke and every streamed chunk, and without
 * this every message of a long conversation was rendered again each time. It relies on the
 * app passing a stable `onOpenFile`.
 */
export const MarkdownView = memo(MarkdownViewImpl);

function MarkdownViewImpl({
  content,
  baseFilePath,
  isStreaming = false,
  onOpenFile,
  onOpenLocalPreview,
  onOpenHistorySession
}: MarkdownViewProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [isDark, setIsDark] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.documentElement.classList.contains("dark") : false
  );
  const [zoomDialog, setZoomDialog] = useState<MermaidDialogState | null>(null);

  const html = useMemo(
    () => renderMarkdownHtml(content, baseFilePath),
    [content, baseFilePath]
  );
  const hasMermaid = html.includes('data-mermaid-block="1"');

  useEffect(() => {
    if (!hasMermaid) return;
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const root = document.documentElement;
    const sync = () => setIsDark(root.classList.contains("dark"));
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => obs.disconnect();
  }, [hasMermaid]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;

    el.querySelectorAll("pre code").forEach((block) => {
      const codeEl = block as HTMLElement;
      if (codeEl.classList.contains("language-mermaid") || codeEl.dataset.highlighted) return;
      try {
        hljs.highlightElement(codeEl);
      } catch {
        // ignore unknown language
      }
    });

    const blocks = Array.from(
      el.querySelectorAll<HTMLElement>("[data-mermaid-block='1']")
    );
    if (blocks.length === 0) return;

    let cancelled = false;
    for (const blockEl of blocks) {
      const codeEl = blockEl.querySelector<HTMLElement>(".md-mermaid-source code");
      if (!codeEl) continue;
      const rawCode = (codeEl.textContent || "").trim();
      if (!rawCode) continue;
      const renderKey = `${isDark ? "dark" : "light"}:${rawCode}`;
      if (blockEl.dataset.renderedKey === renderKey) continue;

      const cached = getCachedMermaidSvg(rawCode, isDark);
      if (cached) {
        applyMermaidResult(blockEl, cached, renderKey);
        continue;
      }

      void renderMermaidSvg(rawCode, { isDark })
        .then((out) => {
          if (cancelled || !el.contains(blockEl)) return;
          if ((codeEl.textContent || "").trim() !== rawCode) return;
          applyMermaidResult(blockEl, out, renderKey);
        })
        .catch(() => {
          if (cancelled || !el.contains(blockEl)) return;
          if (!isStreaming) {
            applyMermaidFallback(blockEl);
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [html, isStreaming, isDark]);

  function handleClick(e: MouseEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement | null;
    const toggleBtn = target?.closest("button[data-mermaid-toggle]") as HTMLButtonElement | null;
    if (toggleBtn) {
      e.preventDefault();
      e.stopPropagation();
      const wrap = toggleBtn.closest<HTMLElement>("[data-mermaid-block='1']");
      const stageEl = wrap?.querySelector<HTMLElement>("[data-mermaid-stage='1']");
      const sourceEl = wrap?.querySelector<HTMLElement>(".md-mermaid-source");
      if (stageEl && sourceEl) {
        const showSource = toggleBtn.dataset.mode !== "source";
        toggleBtn.dataset.mode = showSource ? "source" : "diagram";
        toggleBtn.textContent = showSource ? "图表" : "源码";
        stageEl.classList.toggle("hidden", showSource);
        sourceEl.classList.toggle("hidden", !showSource);
      }
      return;
    }

    const zoomBtn = target?.closest("button[data-mermaid-zoom]") as HTMLButtonElement | null;
    const tappedStage = !zoomBtn
      ? (target?.closest("[data-mermaid-stage='1']") as HTMLElement | null)
      : null;
    if (zoomBtn || (tappedStage && tappedStage.dataset.rendered === "1")) {
      e.preventDefault();
      e.stopPropagation();
      const wrap = (zoomBtn ?? tappedStage)?.closest<HTMLElement>("[data-mermaid-block='1']");
      const stageEl = wrap?.querySelector<HTMLElement>("[data-mermaid-stage='1']");
      const labelEl = wrap?.querySelector<HTMLElement>("[data-mermaid-label='1']");
      const svgEl = stageEl?.querySelector("svg");
      if (stageEl && svgEl) {
        setZoomDialog({
          svg: stageEl.innerHTML,
          title: labelEl?.textContent || "流程图",
          width: Number(stageEl.dataset.svgWidth || 640),
          height: Number(stageEl.dataset.svgHeight || 400)
        });
      }
      return;
    }

    const copyBtn = target?.closest("button[data-copy-code]") as HTMLButtonElement | null;
    if (copyBtn) {
      e.preventDefault();
      e.stopPropagation();
      const wrap = copyBtn.closest(".md-code-wrap");
      const text =
        wrap?.querySelector("pre code")?.textContent ??
        wrap?.querySelector("pre")?.textContent ??
        "";
      void (async () => {
        try {
          if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
          await navigator.clipboard.writeText(text);
          copyBtn.textContent = "已复制";
        } catch {
          copyBtn.textContent = "复制失败";
        }
        window.setTimeout(() => {
          copyBtn.textContent = "复制";
        }, 1200);
      })();
      return;
    }
    const historyBtn = target?.closest("button[data-history-session]") as HTMLButtonElement | null;
    if (historyBtn && onOpenHistorySession) {
      e.preventDefault();
      e.stopPropagation();
      const sidPrefix = historyBtn.dataset.historySession;
      if (sidPrefix) onOpenHistorySession(sidPrefix);
      return;
    }
    const previewAnchor = target?.closest("a[data-local-preview-url]") as HTMLAnchorElement | null;
    if (previewAnchor && onOpenLocalPreview) {
      e.preventDefault();
      e.stopPropagation();
      const previewUrl = previewAnchor.dataset.localPreviewUrl;
      if (previewUrl) onOpenLocalPreview(previewUrl);
      return;
    }
    const anchor = target?.closest("a[data-local-file]") as HTMLAnchorElement | null;
    if (!anchor) return;
    e.preventDefault();
    e.stopPropagation();
    const filePath = anchor.dataset.localFile;
    if (!filePath) return;
    const lineRange = anchor.dataset.lineRange || undefined;
    onOpenFile?.(filePath, lineRange);
  }

  return (
    <>
      <div
        ref={ref}
        onClick={handleClick}
        className="md-body"
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {zoomDialog && (
        <MermaidLightbox dialog={zoomDialog} onClose={() => setZoomDialog(null)} />
      )}
    </>
  );
}
