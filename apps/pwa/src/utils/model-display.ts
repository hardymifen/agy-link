export function formatGptSlug(raw: string): string {
  const clean = raw.trim();
  if (!clean || /^local\s*cli$/i.test(clean) || /^local$/i.test(clean)) {
    return "GPT";
  }
  const m = clean.match(/^gpt-(.+)$/i);
  if (!m) {
    return clean;
  }
  const parts = m[1].split("-").filter(Boolean);
  if (parts.length === 0) return "GPT";
  const formattedHead = `GPT-${parts[0]}`;
  if (parts.length === 1) return formattedHead;
  const formattedRest = parts
    .slice(1)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(" ");
  return `${formattedHead} ${formattedRest}`;
}

export function extractCodexUnderlyingModel(
  id?: string | null,
  name?: string | null
): string | null {
  const rawName = (name ?? "").trim();
  const parenMatch = rawName.match(/^Codex\s*\(([^)]+)\)$/i);
  if (parenMatch?.[1]) {
    const inner = parenMatch[1].trim();
    if (inner && !/^local\s*cli$/i.test(inner) && !/^local$/i.test(inner)) {
      return inner;
    }
  }
  const rawId = (id ?? "").trim();
  if (/^codex:/i.test(rawId)) {
    const inner = rawId.slice(6).trim();
    if (inner && !/^local$/i.test(inner)) {
      return inner;
    }
  }
  return null;
}

export function isCodexEntry(id?: string | null, name?: string | null): boolean {
  const cleanId = (id ?? "").trim().toLowerCase();
  const cleanName = (name ?? "").trim().toLowerCase();
  return (
    cleanId === "codex" ||
    cleanId.startsWith("codex:") ||
    cleanName === "codex" ||
    cleanName.startsWith("codex (")
  );
}

export function pickCodexModelSlugFromGroupModels(models?: readonly string[] | null): string | null {
  for (const raw of models ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const unwrapped = extractCodexUnderlyingModel(undefined, trimmed) ?? trimmed;
    if (!/^local\s*cli$/i.test(unwrapped) && !/^local$/i.test(unwrapped)) {
      return unwrapped;
    }
  }
  return null;
}

export function formatModelDisplayName(
  model: { id?: string | null; name?: string | null },
  fallbackModelSlug?: string | null
): string {
  const rawId = (model.id ?? "").trim();
  const rawName = (model.name ?? "").trim();

  if (isCodexEntry(rawId, rawName)) {
    const inner =
      extractCodexUnderlyingModel(rawId, rawName) ??
      (fallbackModelSlug?.trim() || null);
    if (inner) {
      return formatGptSlug(inner);
    }
    return "GPT (Codex)";
  }

  if (/^gpt-/i.test(rawName)) {
    return formatGptSlug(rawName);
  }
  if (!rawName && /^gpt-/i.test(rawId)) {
    return formatGptSlug(rawId);
  }

  return rawName || rawId || "未知模型";
}
