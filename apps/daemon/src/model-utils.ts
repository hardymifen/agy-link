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

export function isInternalWorkerModel(model?: string | null): boolean {
  const clean = String(model ?? "").trim().toLowerCase();
  return clean === "gemini-flash-worker-agy" || clean.includes("-worker-agy");
}

export const FALLBACK_BASE_MODELS: ModelOption[] = [
  { id: "gemini-4-neon", name: "Gemini 4 Neon" },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { id: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }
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
    baseModels: baseMap.size > 0
      ? Array.from(baseMap.entries()).map(([id, name]) => ({ id, name }))
      : [...FALLBACK_BASE_MODELS],
    fullModelIds
  };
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
  if (
    isCodexModel(clean) ||
    SUFFIX_RE.test(clean) ||
    clean.startsWith("gemini-pro-orchestrator")
  ) {
    return clean;
  }

  const candidates =
    thoughtLevel === "xhigh"
      ? [`${clean}-xhigh`, `${clean}-high`, `${clean}-medium`, `${clean}-low`]
      : [`${clean}-${thoughtLevel}`, `${clean}-high`, `${clean}-medium`, `${clean}-low`];

  if (knownFullIds.length > 0) {
    const knownSet = new Set(knownFullIds);
    for (const c of candidates) {
      if (knownSet.has(c)) return c;
    }
    if (knownSet.has(clean)) return clean;
  }

  if (clean.startsWith("claude-") || clean === "gemini-4-carbon") {
    return thoughtLevel === "xhigh" ? `${clean}-high` : `${clean}-${thoughtLevel}`;
  }
  return `${clean}-${thoughtLevel}`;
}
