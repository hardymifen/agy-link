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

export type ModelBadgeTone = "amber" | "blue" | "indigo" | "green" | "neutral";

export interface ModelTagProfile {
  badge: string;
  tone: ModelBadgeTone;
  traits: string[];
}

export function getModelTagProfile(
  model: { id?: string | null; name?: string | null },
  fallbackModelSlug?: string | null
): ModelTagProfile | null {
  const rawId = (model.id ?? "").trim();
  const rawName = (model.name ?? "").trim();
  const idLower = rawId.toLowerCase();
  const nameLower = rawName.toLowerCase();

  if (isCodexEntry(rawId, rawName) || /^gpt-6/i.test(idLower) || /^gpt-6/i.test(nameLower)) {
    const slug = (
      extractCodexUnderlyingModel(rawId, rawName) ??
      (/^gpt-/i.test(rawId) ? rawId : /^gpt-/i.test(rawName) ? rawName : null) ??
      (fallbackModelSlug?.trim() || null)
    )?.toLowerCase();

    if (slug) {
      if (slug === "gpt-6.2-astra") {
        return { badge: "高阶旗舰", tone: "amber", traits: ["深度推理", "稳健编程"] };
      }
      if (/^gpt-6(?:\.\d+)?-astra$/.test(slug)) {
        return { badge: "最强旗舰", tone: "amber", traits: ["复杂规划", "重度编程"] };
      }
      if (/^gpt-6(?:\.\d+)?-sol$/.test(slug)) {
        return { badge: "均衡主力", tone: "blue", traits: ["日常研发", "高性价比"] };
      }
      if (/^gpt-6(?:\.\d+)?-terra$/.test(slug)) {
        return { badge: "视觉办公", tone: "green", traits: ["看图读表", "界面操作"] };
      }
      if (/^gpt-6(?:\.\d+)?-luna$/.test(slug)) {
        return { badge: "极速轻量", tone: "neutral", traits: ["快速摘要", "极省消耗"] };
      }
      if (slug === "gpt-6") {
        return { badge: "通用基础", tone: "neutral", traits: ["通用对话", "基础任务"] };
      }
    }
    return { badge: "本机模型", tone: "neutral", traits: ["本地推理", "Codex 通道"] };
  }

  if (idLower === "gemini-pro-orchestrator-neon" || /orchestrator.*neon/.test(nameLower)) {
    return { badge: "自动编排", tone: "indigo", traits: ["强规划快执行", "复杂协作"] };
  }
  if (idLower === "gemini-pro-orchestrator-argon" || /orchestrator.*argon/.test(nameLower)) {
    return { badge: "轻量编排", tone: "indigo", traits: ["敏捷规划", "省额度"] };
  }
  if (idLower === "gemini-pro-orchestrator" || /orchestrator/.test(nameLower)) {
    return { badge: "深度编排", tone: "indigo", traits: ["顶配规划", "大型难题"] };
  }
  if (idLower === "gemini-4-neon" || /gemini\s*(?:4\s*)?neon/.test(nameLower)) {
    return { badge: "全能主力", tone: "blue", traits: ["代码重构", "多步执行"] };
  }
  if (idLower === "gemini-4-carbon" || /gemini\s*(?:4\s*)?carbon/.test(nameLower)) {
    return { badge: "深度思考", tone: "indigo", traits: ["复杂架构", "疑难排错"] };
  }
  if (idLower === "gemini-helium" || /gemini\s*(?:4\s*)?helium/.test(nameLower)) {
    return { badge: "极速主力", tone: "green", traits: ["高速执行", "精炼省额"] };
  }
  if (idLower === "gemini-4-hydrogen" || /gemini\s*(?:4\s*)?hydrogen/.test(nameLower)) {
    return { badge: "极速响应", tone: "green", traits: ["日常快问", "省额度"] };
  }
  if (idLower.startsWith("claude-opus") || /claude\s*opus/.test(nameLower)) {
    return { badge: "重度旗舰", tone: "amber", traits: ["长链路判断", "大规模重构"] };
  }
  if (idLower.startsWith("claude-sonnet") || /claude\s*sonnet/.test(nameLower)) {
    return { badge: "日常高效", tone: "blue", traits: ["常规开发", "文档写作"] };
  }

  return null;
}

export interface FormattedSystemNotice {
  hidden: boolean;
  displayText: string;
  isRecoverableFailure: boolean;
}

export function formatSystemNoticeForDisplay(
  raw: string,
  prevRole?: string
): FormattedSystemNotice {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return { hidden: true, displayText: "", isRecoverableFailure: false };
  }

  const codexPrefixMatch = trimmed.match(/^Codex\s*执行失败[：:]\s*([\s\S]*)$/i);
  if (codexPrefixMatch) {
    const body = (codexPrefixMatch[1] ?? "").trim();
    if (/^Reconnecting\.\.\.\s*\d+\/\d+\b/i.test(body) && prevRole === "assistant") {
      return { hidden: true, displayText: "", isRecoverableFailure: false };
    }
    if (/\b429\b|too many requests|exceeded retry limit/i.test(body)) {
      return {
        hidden: false,
        displayText:
          "模型服务请求密集触发限流（自动重试已达上限），当前已就绪时可点击继续执行或切换模型档位",
        isRecoverableFailure: true
      };
    }
    if (
      /servers are currently overloaded|upstream service temporarily unavailable|stream disconnected before completion|\b503\b/i.test(
        body
      )
    ) {
      return {
        hidden: false,
        displayText: "上游模型算力繁忙导致连接中断，可点击继续执行或稍后重试",
        isRecoverableFailure: true
      };
    }
    if (/upstream access forbidden|\b403\b/i.test(body)) {
      return {
        hidden: false,
        displayText: "当前通道暂未开放该模型档位权限，请切换至其他可用模型档位",
        isRecoverableFailure: true
      };
    }
    if (/\b401\b|unauthorized|api[_ -]?key/i.test(body)) {
      return {
        hidden: false,
        displayText: "模型通道授权不可用，请在电脑端检查模型通道状态",
        isRecoverableFailure: true
      };
    }
    return {
      hidden: false,
      displayText: body.startsWith("模型") ? body : `模型回复中断：${body}`,
      isRecoverableFailure: true
    };
  }

  const isFailure = /^(?:模型回复中断|执行失败|发送失败|旁路发送失败)[：:]/.test(trimmed);
  return {
    hidden: false,
    displayText: trimmed,
    isRecoverableFailure: isFailure
  };
}
