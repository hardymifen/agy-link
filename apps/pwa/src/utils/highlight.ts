import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import python from "highlight.js/lib/languages/python";
import bash from "highlight.js/lib/languages/bash";
import json from "highlight.js/lib/languages/json";
import css from "highlight.js/lib/languages/css";
import xml from "highlight.js/lib/languages/xml";
import sql from "highlight.js/lib/languages/sql";
import diff from "highlight.js/lib/languages/diff";
import yaml from "highlight.js/lib/languages/yaml";
import markdown from "highlight.js/lib/languages/markdown";

hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("js", javascript);
hljs.registerLanguage("jsx", javascript);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("ts", typescript);
hljs.registerLanguage("tsx", typescript);
hljs.registerLanguage("python", python);
hljs.registerLanguage("py", python);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("sh", bash);
hljs.registerLanguage("zsh", bash);
hljs.registerLanguage("json", json);
hljs.registerLanguage("css", css);
hljs.registerLanguage("scss", css);
hljs.registerLanguage("html", xml);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("svg", xml);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("yml", yaml);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("md", markdown);

export { hljs };

const EXT_TO_LANG: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".sh": "bash",
  ".zsh": "bash",
  ".bash": "bash",
  ".json": "json",
  ".css": "css",
  ".scss": "css",
  ".html": "html",
  ".htm": "html",
  ".xml": "xml",
  ".svg": "xml",
  ".sql": "sql",
  ".diff": "diff",
  ".patch": "diff",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".md": "markdown",
  ".markdown": "markdown"
};

export function inferLanguageFromPath(filePath: string): string | undefined {
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return undefined;
  return EXT_TO_LANG[lower.slice(dot)];
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const lineCache = new Map<string, string>();

export function highlightCodeLine(lineText: string, language?: string): string {
  if (!lineText) return " ";
  if (!language || !hljs.getLanguage(language) || lineText.length > 600) {
    return escapeHtml(lineText);
  }
  const cacheKey = `${language}\u0000${lineText}`;
  const cached = lineCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let html: string;
  try {
    const raw = hljs.highlight(lineText, { language, ignoreIllegals: true }).value;
    html = DOMPurify.sanitize(raw, {
      ALLOWED_TAGS: ["span"],
      ALLOWED_ATTR: ["class"]
    });
  } catch {
    html = escapeHtml(lineText);
  }

  if (lineCache.size > 3000) {
    lineCache.clear();
  }
  lineCache.set(cacheKey, html || " ");
  return html || " ";
}
