import DOMPurify from "dompurify";
import type { Mermaid } from "mermaid";

export interface MermaidRenderOutput {
  svg: string;
  diagramType: string;
  label: string;
  width: number;
  height: number;
}

const MAX_CACHE_ENTRIES = 64;
const svgCache = new Map<string, MermaidRenderOutput>();
const inFlight = new Map<string, Promise<MermaidRenderOutput>>();
const instancePromises = new Map<"light" | "dark", Promise<Mermaid>>();

let renderSeq = 0;

const DIAGRAM_LABELS: Array<[RegExp, string]> = [
  [/^(?:flowchart|graph)/i, "流程图"],
  [/^sequence/i, "时序图"],
  [/^state/i, "状态图"],
  [/^class/i, "类图"],
  [/^er/i, "ER 关系图"],
  [/^gantt/i, "甘特图"],
  [/^pie/i, "饼图"],
  [/^mindmap/i, "思维导图"],
  [/^git/i, "分支图"],
  [/^xychart/i, "数据图"],
  [/^journey/i, "旅程图"],
  [/^quadrant/i, "象限图"],
  [/^kanban/i, "看板图"],
  [/^timeline/i, "时间线"],
  [/^sankey/i, "桑基图"]
];

export function formatMermaidTypeLabel(diagramType?: string): string {
  const raw = (diagramType || "").trim();
  if (!raw) return "可视化图表";
  for (const [re, label] of DIAGRAM_LABELS) {
    if (re.test(raw)) return label;
  }
  return "可视化图表";
}

function cacheKey(code: string, isDark: boolean): string {
  return `${isDark ? "dark" : "light"}:${code}`;
}

export function getCachedMermaidSvg(
  code: string,
  isDark: boolean
): MermaidRenderOutput | undefined {
  const key = cacheKey(code.trim(), isDark);
  const hit = svgCache.get(key);
  if (hit) {
    svgCache.delete(key);
    svgCache.set(key, hit);
  }
  return hit;
}

function putCachedMermaidSvg(key: string, value: MermaidRenderOutput): void {
  if (svgCache.has(key)) {
    svgCache.delete(key);
  } else if (svgCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) svgCache.delete(oldest);
  }
  svgCache.set(key, value);
}

async function getMermaidInstance(isDark: boolean): Promise<Mermaid> {
  const mode = isDark ? "dark" : "light";
  const existing = instancePromises.get(mode);
  if (existing) return existing;

  const created = (async () => {
    const mod = await import("mermaid");
    const api = mod.createMermaid();
    const fontFamily =
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif';
    api.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      fontFamily,
      themeVariables: isDark
        ? {
            darkMode: true,
            background: "#0f172a",
            primaryColor: "#1e3a5f",
            primaryTextColor: "#f1f5f9",
            primaryBorderColor: "#60a5fa",
            lineColor: "#94a3b8",
            secondaryColor: "#1e293b",
            secondaryTextColor: "#e2e8f0",
            secondaryBorderColor: "#475569",
            tertiaryColor: "#0f172a",
            tertiaryTextColor: "#cbd5e1",
            tertiaryBorderColor: "#334155",
            edgeLabelBackground: "#1e293b",
            clusterBkg: "#172033",
            clusterBorder: "#334155",
            fontFamily,
            fontSize: "14px"
          }
        : {
            darkMode: false,
            background: "#ffffff",
            primaryColor: "#eff6ff",
            primaryTextColor: "#0f172a",
            primaryBorderColor: "#3b82f6",
            lineColor: "#64748b",
            secondaryColor: "#f1f5f9",
            secondaryTextColor: "#1e293b",
            secondaryBorderColor: "#cbd5e1",
            tertiaryColor: "#f8fafc",
            tertiaryTextColor: "#334155",
            tertiaryBorderColor: "#cbd5e1",
            edgeLabelBackground: "#ffffff",
            clusterBkg: "#f8fafc",
            clusterBorder: "#cbd5e1",
            fontFamily,
            fontSize: "14px"
          }
    });
    return api;
  })().catch((err) => {
    instancePromises.delete(mode);
    throw err;
  });

  instancePromises.set(mode, created);
  return created;
}

export function sanitizeMermaidSvg(rawSvg: string): string {
  if (typeof window === "undefined") {
    return rawSvg;
  }
  return DOMPurify.sanitize(rawSvg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ["defs", "marker"],
    ADD_ATTR: [
      "viewBox",
      "preserveAspectRatio",
      "markerWidth",
      "markerHeight",
      "refX",
      "refY",
      "orient",
      "markerUnits",
      "stroke-dasharray",
      "data-mermaid-version"
    ]
  });
}

export async function renderMermaidSvg(
  rawCode: string,
  options: { isDark?: boolean; sanitize?: boolean } = {}
): Promise<MermaidRenderOutput> {
  const code = rawCode.trim();
  if (!code) {
    throw new Error("Empty mermaid source");
  }
  const isDark = Boolean(options.isDark);
  const key = cacheKey(code, isDark);
  const cached = getCachedMermaidSvg(code, isDark);
  if (cached) return cached;

  const pending = inFlight.get(key);
  if (pending) return pending;

  const task = (async () => {
    const api = await getMermaidInstance(isDark);
    const id = `agy-mermaid-${++renderSeq}`;
    const res = await api.render(id, code);
    const svg = options.sanitize === false ? res.svg : sanitizeMermaidSvg(res.svg);
    const out: MermaidRenderOutput = {
      svg,
      diagramType: res.diagramType,
      label: formatMermaidTypeLabel(res.diagramType),
      width: res.width,
      height: res.height
    };
    putCachedMermaidSvg(key, out);
    return out;
  })().finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, task);
  return task;
}
