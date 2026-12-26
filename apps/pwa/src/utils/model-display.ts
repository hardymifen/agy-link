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
  isRetrying?: boolean;
}

export function formatSystemNoticeForDisplay(
  raw: string,
  prevRole?: string,
  options?: { isRunning?: boolean; isLast?: boolean }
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

  const brainInterruptMatch = trimmed.match(/^模型回复中断[：:]\s*([\s\S]*)$/);
  if (brainInterruptMatch) {
    const body = (brainInterruptMatch[1] ?? "").trim();
    const attemptMatch =
      body.match(/\battempt\s+(\d+)\b/i) ?? body.match(/已自动重试\s*(\d+)\s*次/);
    const attempts = attemptMatch ? Number.parseInt(attemptMatch[1], 10) : 0;

    if (options?.isRunning && options?.isLast) {
      return {
        hidden: false,
        displayText:
          attempts > 0
            ? `模型服务连接暂时遇阻，正在自动重试（第 ${attempts} 次）…`
            : "模型服务连接暂时遇阻，正在自动重试…",
        isRecoverableFailure: false,
        isRetrying: true
      };
    }

    const retryNote = attempts > 0 ? `（已自动重试 ${attempts} 次仍未成功）` : "";
    if (/oauth2|loadCodeAssist/i.test(body)) {
      return {
        hidden: false,
        displayText: `模型服务授权连接超时${retryNote}，请检查电脑端网络后点击继续执行或切换模型`,
        isRecoverableFailure: true
      };
    }
    if (/stream idle timeout/i.test(body)) {
      return {
        hidden: false,
        displayText: `模型响应等待超时（流式输出中断）${retryNote}，可点击继续执行或切换模型`,
        isRecoverableFailure: true
      };
    }
    if (
      /dial tcp|read tcp|write tcp|i\/o timeout|connection reset|no route to host|net\/http|\bEOF\b|context deadline exceeded/i.test(
        body
      )
    ) {
      return {
        hidden: false,
        displayText: `模型服务网络连接中断${retryNote}，请检查电脑端网络后点击继续执行或切换模型`,
        isRecoverableFailure: true
      };
    }
    if (/no capacity|unavailable|\b503\b|overloaded/i.test(body)) {
      return {
        hidden: false,
        displayText: `上游模型算力暂时繁忙${retryNote}，可点击继续执行或切换模型`,
        isRecoverableFailure: true
      };
    }
    if (/\b429\b|too many requests|rate limit/i.test(body)) {
      return {
        hidden: false,
        displayText: `模型服务请求密集触发限流${retryNote}，可稍后点击继续执行或切换模型`,
        isRecoverableFailure: true
      };
    }
    if (/\b401\b|\b403\b|unauthorized|forbidden/i.test(body)) {
      return {
        hidden: false,
        displayText: "模型通道授权状态异常，请在电脑端检查登录状态或切换模型",
        isRecoverableFailure: true
      };
    }
    if (/model output error|malformed function call|stream was interrupted/i.test(body)) {
      return {
        hidden: false,
        displayText: `模型输出意外中断${retryNote}，可点击继续执行或切换模型`,
        isRecoverableFailure: true
      };
    }
    const looksTechnical =
      /https?:\/\/|\bAPI error\b|\btcp\b|\bHTTP\s+\d{3}\b|post\s+"|get\s+"/i.test(body);
    return {
      hidden: false,
      displayText:
        !looksTechnical && body
          ? `模型回复中断：${body}`
          : `模型回复中断${retryNote}，可点击继续执行或切换模型`,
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
