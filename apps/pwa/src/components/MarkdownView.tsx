import { memo, useEffect, useMemo, useRef, type MouseEvent } from "react";
import { Marked, Renderer, type Tokens } from "marked";
import DOMPurify from "dompurify";
import { hljs } from "../utils/highlight";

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
  return DOMPurify.sanitize(rawHtml, {
    ADD_TAGS: ["button"],
    ADD_ATTR: ["data-local-file", "data-line-range", "data-copy-code", "target", "rel", "type"]
  });
}

interface MarkdownViewProps {
  content: string;
  baseFilePath?: string;
  onOpenFile?: (filePath: string, lineRange?: string) => void;
}

/**
 * Memoised: the parent re-renders on every keystroke and every streamed chunk, and without
 * this every message of a long conversation was rendered again each time. It relies on the
 * app passing a stable `onOpenFile`.
 */
export const MarkdownView = memo(MarkdownViewImpl);

function MarkdownViewImpl({ content, baseFilePath, onOpenFile }: MarkdownViewProps) {
  const ref = useRef<HTMLDivElement>(null);

  const html = useMemo(
    () => renderMarkdownHtml(content, baseFilePath),
    [content, baseFilePath]
  );

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.querySelectorAll("pre code").forEach((block) => {
      const codeEl = block as HTMLElement;
      if (codeEl.dataset.highlighted) return;
      try {
        hljs.highlightElement(codeEl);
      } catch {
        // ignore unknown language
      }
    });
  }, [html]);

  function handleClick(e: MouseEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement | null;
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
    <div
      ref={ref}
      onClick={handleClick}
      className="md-body"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
