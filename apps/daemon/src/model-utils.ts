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
    name: "Gemini 4 Neon",
    supportedThoughtLevels: ["low", "medium", "high", "xhigh"]
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    supportedThoughtLevels: ["low", "medium", "high"]
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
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
    id: "gemini-pro-orchestrator-argon",
    name: "Orchestrator (Argon)",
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
  { match: /gemini\s*4\s*neon/i, id: "gemini-4-neon", name: "Gemini 4 Neon" },
  { match: /gemini\s*4\s*carbon/i, id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
  { match: /gemini\s*4\s*hydrogen/i, id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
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
