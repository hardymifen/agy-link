import type { ModelOption, ThoughtLevel } from "@agy-link/protocol";

export interface ParsedModelSelection {
  model: string;
  thoughtLevel?: ThoughtLevel;
}

export const CODEX_MODEL_ID = "codex";

export function isCodexModel(model?: string | null): boolean {
  const clean = String(model ?? "").trim().toLowerCase();
  return clean === CODEX_MODEL_ID || clean.startsWith("codex:");
}

export function extractCodexModelSlug(model?: string | null): string | null {
  const clean = String(model ?? "").trim();
  if (!/^codex:/i.test(clean)) return null;
  const rawSlug = clean
    .slice(6)
    .replace(/\s*\((low|medium|high|extra|xhigh|max)\)\s*$/i, "")
    .trim();
  if (!rawSlug || /^local$/i.test(rawSlug)) return null;
  return rawSlug;
}

export function normalizeCodexModelId(model?: string | null): string {
  const slug = extractCodexModelSlug(model);
  return slug ? `${CODEX_MODEL_ID}:${slug}` : CODEX_MODEL_ID;
}

export function isInternalWorkerModel(model?: string | null): boolean {
  const clean = String(model ?? "").trim().toLowerCase();
  return clean === "gemini-flash-worker-agy" || clean.includes("-worker-agy");
}

export const ALL_THOUGHT_LEVELS: ThoughtLevel[] = ["low", "medium", "high", "xhigh"];

export const THOUGHT_LEVEL_LABELS: Record<ThoughtLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra"
};

export function toThoughtLevelOptions(
  levels: ThoughtLevel[]
): Array<{ id: ThoughtLevel; name: string }> {
  return levels.map((lvl) => ({
    id: lvl,
    name: THOUGHT_LEVEL_LABELS[lvl] ?? lvl
  }));
}

export const FALLBACK_BASE_MODELS: ModelOption[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini Neon",
    supportedThoughtLevels: ["low", "medium", "high", "xhigh"]
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini Carbon",
    supportedThoughtLevels: ["low", "medium", "high"]
  },
  {
    id: "gemini-helium",
    name: "Gemini Helium",
    supportedThoughtLevels: ["low", "medium", "high", "xhigh"]
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini Hydrogen",
    supportedThoughtLevels: ["low", "medium", "high", "xhigh"]
  },
  {
    id: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    supportedThoughtLevels: []
  },
  {
    id: "gemini-pro-orchestrator",
    name: "Orchestrator (Carbon)",
    supportedThoughtLevels: []
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    supportedThoughtLevels: ["low", "medium", "high"]
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    supportedThoughtLevels: ["low", "medium", "high"]
  }
];

const SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

const LABEL_TO_BASE_MODEL: Array<{ match: RegExp; id: string; name: string }> = [
  { match: /\bcodex\b/i, id: CODEX_MODEL_ID, name: "Codex" },
  { match: /gemini\s*(?:4\s*)?neon/i, id: "gemini-4-neon", name: "Gemini Neon" },
  { match: /gemini\s*(?:4\s*)?carbon/i, id: "gemini-4-carbon", name: "Gemini Carbon" },
  { match: /gemini\s*(?:4\s*)?helium/i, id: "gemini-helium", name: "Gemini Helium" },
  { match: /gemini\s*(?:4\s*)?hydrogen/i, id: "gemini-4-hydrogen", name: "Gemini Hydrogen" },
  { match: /orchestrator.*neon/i, id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { match: /orchestrator.*argon/i, id: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
  { match: /orchestrator/i, id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { match: /claude\s*opus\s*5\.5/i, id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { match: /claude\s*sonnet\s*5\.5/i, id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }
];

function normalizeThought(raw?: string): ThoughtLevel | undefined {
  if (!raw) return undefined;
  const low = raw.trim().toLowerCase();
  if (low === "max" || low === "extra" || low === "xhigh") return "xhigh";
  if (low === "high" || low === "medium" || low === "low") return low;
  return undefined;
}

/**
 * Normalizes both raw runtime model strings (e.g. "gemini-4-hydrogen-tiered-high")
 * and human-readable labels (e.g. "Gemini 4 Neon (High)") into base model + ThoughtLevel.
 */
export function parseModelAndThought(raw?: string): ParsedModelSelection | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;

  // Check human-readable label first (from <USER_SETTINGS_CHANGE> or display names)
  const parenMatch = trimmed.match(/\((low|medium|high|extra|xhigh|max)\)\s*$/i);
  const labelThought = normalizeThought(parenMatch?.[1]);
  const strippedLabel = parenMatch
    ? trimmed.slice(0, parenMatch.index).trim()
    : trimmed;
  if (isCodexModel(strippedLabel)) {
    return {
      model: normalizeCodexModelId(strippedLabel),
      thoughtLevel: labelThought
    };
  }
  for (const entry of LABEL_TO_BASE_MODEL) {
    if (entry.match.test(trimmed)) {
      return {
        model: entry.id,
        thoughtLevel: labelThought
      };
    }
  }

  // Raw ID normalization: strip "-tiered" and extract trailing thought level suffix
  const cleanId = trimmed.replace(/-tiered(?=-|$)/i, "");
  const suffixMatch = cleanId.match(SUFFIX_RE);
  if (suffixMatch) {
    const thought = normalizeThought(suffixMatch[1]);
    const base = cleanId.slice(0, suffixMatch.index);
    // Keep orchestrator IDs whole since their suffix (-neon/-argon) is part of the model name
    if (base.startsWith("gemini-pro-orchestrator")) {
      return { model: cleanId };
    }
    return { model: base, thoughtLevel: thought };
  }

  return { model: cleanId };
}

/**
 * Parses `agy models` stdout into deduplicated base ModelOption[] and raw full model IDs.
 */
export function parseAgyModelsOutput(stdout: string): {
  baseModels: ModelOption[];
  fullModelIds: string[];
} {
  const fullModelIds: string[] = [];
  const baseMap = new Map<string, string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    // Strip ANSI control sequences / spinner frames before matching
    const cleanLine = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "").trim();
    const m = cleanLine.match(/^([a-z0-9][a-z0-9._-]+)\s{2,}(.+)$/i);
    if (!m) continue;
    const fullId = m[1].trim();
    const rawLabel = m[2].trim();
    fullModelIds.push(fullId);

    const parsed = parseModelAndThought(fullId);
    const baseId = parsed?.model ?? fullId;
    if (!baseMap.has(baseId)) {
      const displayName = rawLabel.replace(/\s*\((low|medium|high|extra|xhigh|max)\)\s*$/i, "").trim();
      baseMap.set(baseId, displayName || baseId);
    }
  }

  return {
    baseModels:
      baseMap.size > 0
        ? Array.from(baseMap.entries()).map(([id, name]) => ({
            id,
            name,
            supportedThoughtLevels: getSupportedThoughtLevels(id, fullModelIds)
          }))
        : FALLBACK_BASE_MODELS.map((m) => ({
            ...m,
            supportedThoughtLevels: m.supportedThoughtLevels ? [...m.supportedThoughtLevels] : undefined
          })),
    fullModelIds
  };
}

/**
 * Returns the valid ThoughtLevel list for a base or full model ID.
 * Orchestrator models return `[]` (no effort tier); Claude 5.5 & Gemini 4 Carbon
 * return `["low", "medium", "high"]` unless `knownFullIds` explicitly advertises `-xhigh`.
 */
export function getSupportedThoughtLevels(
  modelId: string,
  knownFullIds: string[] = []
): ThoughtLevel[] {
  const raw = String(modelId ?? "").trim();
  if (!raw) return [...ALL_THOUGHT_LEVELS];
  if (isCodexModel(raw)) return [...ALL_THOUGHT_LEVELS];

  const parsed = parseModelAndThought(raw);
  const base = (parsed?.model ?? raw).trim();
  if (!base) return [...ALL_THOUGHT_LEVELS];
  if (base.startsWith("gemini-pro-orchestrator")) {
    return [];
  }

  if (knownFullIds.length > 0) {
    const found = new Set<ThoughtLevel>();
    let matchedExactWithoutTier = false;
    for (const fid of knownFullIds) {
      const p = parseModelAndThought(fid);
      if (p?.model === base) {
        if (p.thoughtLevel) found.add(p.thoughtLevel);
        else if (fid.trim() === base) matchedExactWithoutTier = true;
      }
    }
    if (found.size > 0) {
      return ALL_THOUGHT_LEVELS.filter((lvl) => found.has(lvl));
    }
    if (matchedExactWithoutTier) {
      return [];
    }
  }

  if (base.startsWith("claude-") || base === "gemini-4-carbon") {
    return ["low", "medium", "high"];
  }
  return [...ALL_THOUGHT_LEVELS];
}

/**
 * Clamps a requested ThoughtLevel to one actually supported by `modelId`.
 */
export function clampThoughtLevel(
  modelId: string,
  desired: ThoughtLevel | undefined,
  knownFullIds: string[] = []
): ThoughtLevel {
  const supported = getSupportedThoughtLevels(modelId, knownFullIds);
  if (supported.length === 0) {
    return "high";
  }
  if (desired && supported.includes(desired)) {
    return desired;
  }
  if (desired === "xhigh" && supported.includes("high")) {
    return "high";
  }
  if (supported.includes("high")) {
    return "high";
  }
  return supported[supported.length - 1]!;
}

/**
 * Maps `(baseModel, thoughtLevel)` back to the concrete CLI/agentapi `--model=<id>` identifier.
 */
export function resolveFullModelId(
  model: string,
  thoughtLevel: ThoughtLevel = "high",
  knownFullIds: string[] = []
): string {
  const clean = model.trim();
  if (!clean) return clean;
  if (isCodexModel(clean)) return normalizeCodexModelId(clean);
  if (clean.startsWith("gemini-pro-orchestrator")) {
    return clean;
  }
  if (SUFFIX_RE.test(clean)) {
    if (knownFullIds.length === 0 || knownFullIds.includes(clean)) {
      return clean;
    }
    const parsed = parseModelAndThought(clean);
    if (parsed) {
      return resolveFullModelId(
        parsed.model,
        parsed.thoughtLevel ?? thoughtLevel,
        knownFullIds
      );
    }
    return clean;
  }

  const effectiveThought = clampThoughtLevel(clean, thoughtLevel, knownFullIds);
  const orderedLevels: ThoughtLevel[] = [];
  for (const lvl of [effectiveThought, "high", "medium", "low"] as ThoughtLevel[]) {
    if (!orderedLevels.includes(lvl)) orderedLevels.push(lvl);
  }

  if (knownFullIds.length > 0) {
    const knownSet = new Set(knownFullIds);
    for (const lvl of orderedLevels) {
      const variants =
        lvl === "xhigh"
          ? [
              `${clean}-xhigh`,
              `${clean}-tiered-xhigh`,
              `${clean}-max`,
              `${clean}-tiered-max`
            ]
          : [`${clean}-${lvl}`, `${clean}-tiered-${lvl}`];
      for (const candidate of variants) {
        if (knownSet.has(candidate)) return candidate;
      }
    }
    if (knownSet.has(clean)) return clean;
  }

  if (clean.startsWith("claude-") || clean === "gemini-4-carbon") {
    return effectiveThought === "xhigh" ? `${clean}-high` : `${clean}-${effectiveThought}`;
  }
  return `${clean}-${effectiveThought}`;
}

const UNTITLED_PLACEHOLDER_RE =
  /^(?:untitled(?:\s+conversation)?|未命名(?:对话|会话)?|新对话|new\s+(?:chat|conversation)|codex\s*对话)$/i;

const GENERIC_MEDIA_TITLE_RE = /^(?:图片对话|图片分析对话|文件分析对话)$/;

const GENERIC_SHORT_MEDIA_PROMPT_RE =
  /^(?:看看|看下|看图|看看这张图|帮我看看|分析一下|这是什么|什么问题|怎么回事)$/i;

export function isUntitledConversationTitle(title?: string | null): boolean {
  const t = (title ?? "").trim();
  if (!t) return true;
  return UNTITLED_PLACEHOLDER_RE.test(t);
}

export function isGenericMediaPlaceholderTitle(title?: string | null): boolean {
  const t = (title ?? "").trim();
  if (!t) return true;
  return GENERIC_MEDIA_TITLE_RE.test(t) || isUntitledConversationTitle(t);
}

function truncateWeightedTitle(raw: string, maxUnits = 56): string {
  const s = raw.trim();
  if (!s) return "";
  let units = 0;
  let lastGoodIdx = 0;
  let lastWordBoundaryIdx = 0;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const step = ch.length;
    const isCjk = cp >= 0x2e80;
    const w = isCjk ? 2 : 1;
    if (units + w > maxUnits) {
      if (!isCjk && lastWordBoundaryIdx >= Math.floor(lastGoodIdx * 0.65)) {
        return s.slice(0, lastWordBoundaryIdx).trim();
      }
      return s.slice(0, lastGoodIdx).trim();
    }
    units += w;
    i += step;
    lastGoodIdx = i;
    if (isCjk || /[\s\-_/,，、:：]/.test(ch)) {
      lastWordBoundaryIdx = i;
    }
  }
  return s;
}

function cleanSingleTitleCandidate(raw: string, stripLeadingCommands: boolean): string {
  let text = String(raw ?? "");
  if (!text.trim()) return "";

  text = text
    .replace(/<AGY_LINK_ATTACHED_FILE\b[^>]*>[\s\S]*?<\/AGY_LINK_ATTACHED_FILE[^>]*>/gi, " ")
    .replace(/<AGY_LINK_CHANNEL>[\s\S]*?<\/AGY_LINK_CHANNEL>/gi, " ")
    .replace(/\[已附文件:\s*[^\]]+\]/g, " ")
    .replace(/\[Attached image:\s*[^\]]+\]/gi, " ")
    .replace(/Comments on artifact URI:\s*file:\/\/[^\r\n]+/gi, " ");

  const withoutFences = text.replace(/```[\s\S]*?```/g, " ").trim();
  if (withoutFences) {
    text = withoutFences;
  } else {
    text = text.replace(/```[A-Za-z0-9_-]*\r?\n?/g, " ").replace(/```/g, " ");
  }

  // Convert markdown links [label](url) -> label, then drop bare URLs
  text = text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/`([^`]+)`/g, "$1");

  const lines = text
    .split(/\r?\n/)
    .map((ln) =>
      ln
        .replace(/^\s*(?:#{1,6}\s*|>\s*|\|\s*|(?:[-*+]|\d+[.)、])\s+)+/, "")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/^\*([^*\n]+)\*$/, "$1")
        .replace(/^(?:核心结论|一句话结论|结论|总结|摘要)\s*[：:]\s*/, "")
        .replace(/^(?:核心结论|一句话结论|结论|总结|摘要)\s*[：:]?$/, "")
        .trim()
    )
    .filter(Boolean);

  if (lines.length === 0) return "";
  let line = lines[0]!;

  if (stripLeadingCommands) {
    const strippedCmd = line
      .replace(
        /^(?:\/(?:plan|boost|grill-me|browser|goal|teamwork|compact|learn|schedule|btw)\b\s*)+/i,
        ""
      )
      .trim();
    if (strippedCmd) {
      line = strippedCmd;
    }
  }

  line = line.replace(/\s+/g, " ").trim();

  // Take first complete sentence if >= 6 chars
  const sentenceSplit = line.split(/(?:[。！？；]|[!?;](?=\s|$))/)[0]?.trim() ?? "";
  if (sentenceSplit.length >= 6) {
    line = sentenceSplit;
  }

  const withoutPolitePrefix = line
    .replace(/^(?:请帮我看看|请帮我|帮我看看|帮我|麻烦帮我|麻烦你|请问一下|请问|我想问一下|想问下)\s*/, "")
    .trim();
  if (withoutPolitePrefix.length >= 5) {
    line = withoutPolitePrefix;
  }

  line = line.replace(/[，,。！？!?:：;；、\s]+$/, "").trim();
  if (isUntitledConversationTitle(line)) return "";
  return truncateWeightedTitle(line, 56);
}

/**
 * Generates a concise, human-readable conversation title from user prompt / assistant reply / attachments
 * so Codex / GPT / non-Desktop turns never remain "Untitled conversation" in Antigravity Desktop or PWA.
 */
export function deriveAutoConversationTitle(input: {
  userText?: string;
  assistantText?: string;
  attachmentNames?: string[];
  imageCount?: number;
}): string {
  const fromUser = cleanSingleTitleCandidate(input.userText ?? "", true);
  const fromAssistant = cleanSingleTitleCandidate(input.assistantText ?? "", false);

  if (fromUser && !(GENERIC_SHORT_MEDIA_PROMPT_RE.test(fromUser) && fromAssistant)) {
    return fromUser;
  }
  if (fromAssistant) {
    return fromAssistant;
  }
  if (fromUser) {
    return fromUser;
  }
  const firstAttachment = (input.attachmentNames ?? [])
    .map((n) => String(n ?? "").trim())
    .find(Boolean);
  if (firstAttachment) {
    return truncateWeightedTitle(`文件分析：${firstAttachment}`, 56);
  }
  if ((input.imageCount ?? 0) > 0) {
    return "图片分析对话";
  }
  return "";
}
