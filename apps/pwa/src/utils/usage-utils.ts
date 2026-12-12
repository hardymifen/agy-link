import type {
  ModelQuotaBucket,
  ModelQuotaGroup,
  ModelUsageReport
} from "@agy-link/protocol";
import {
  formatGptSlug,
  pickCodexModelSlugFromGroupModels
} from "./model-display";

export function formatCompactTokens(n?: number | null): string {
  const val = typeof n === "number" && Number.isFinite(n) ? Math.max(0, n) : 0;
  if (val >= 1_000_000_000) {
    return `${(val / 1_000_000_000).toFixed(2).replace(/\.?0+$/, "")}B`;
  }
  if (val >= 1_000_000) {
    return `${(val / 1_000_000).toFixed(val >= 100_000_000 ? 1 : 2).replace(/\.?0+$/, "")}M`;
  }
  if (val >= 1_000) {
    return `${(val / 1_000).toFixed(val >= 100_000 ? 0 : 1).replace(/\.?0+$/, "")}K`;
  }
  return String(Math.round(val));
}

export function formatQuotaPercent(fraction: number): number {
  const safe = Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0;
  return Math.round(safe * 100);
}

export function getQuotaTone(fraction: number): {
  bar: string;
  text: string;
  dot: string;
  badge: string;
} {
  if (fraction < 0.15) {
    return {
      bar: "bg-red-500",
      text: "text-red-500",
      dot: "bg-red-500",
      badge: "bg-red-500/12 text-red-600 dark:text-red-400 border-red-500/25"
    };
  }
  if (fraction < 0.4) {
    return {
      bar: "bg-amber-500",
      text: "text-amber-600 dark:text-amber-400",
      dot: "bg-amber-500",
      badge: "bg-amber-500/12 text-amber-600 dark:text-amber-400 border-amber-500/25"
    };
  }
  return {
    bar: "bg-emerald-500",
    text: "text-emerald-600 dark:text-emerald-400",
    dot: "bg-emerald-500",
    badge: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border-emerald-500/25"
  };
}

export function localizeGroupName(name: string): string {
  const lower = name.trim().toLowerCase();
  if (lower.includes("gemini")) return "Gemini 系列模型";
  if (lower.includes("claude") || lower.includes("gpt")) return "Claude 与 GPT 系列";
  if (lower.includes("codex")) return "GPT 本机模型";
  return name;
}

export function localizeQuotaGroupTitle(group: ModelQuotaGroup): string {
  if (group.source === "codex" || group.name.trim().toLowerCase().includes("codex")) {
    const slug = pickCodexModelSlugFromGroupModels(group.models);
    if (slug) return formatGptSlug(slug);
    return "GPT 本机模型";
  }
  return localizeGroupName(group.name);
}

export function getShortGroupLabel(group: ModelQuotaGroup): string {
  const lower = group.name.toLowerCase();
  if (lower.includes("gemini")) return "Gemini";
  if (lower.includes("claude")) return "Claude";
  if (lower.includes("codex") || group.source === "codex") {
    const slug = pickCodexModelSlugFromGroupModels(group.models);
    return slug ? formatGptSlug(slug) : "GPT";
  }
  return group.name;
}

export function localizeBucketLabel(bucket: ModelQuotaBucket): string {
  if (bucket.window === "5h") return "5 小时额度";
  if (bucket.window === "weekly") return "每周额度";
  if (/five\s*hour/i.test(bucket.name)) return "5 小时额度";
  if (/weekly/i.test(bucket.name)) return "每周额度";
  return bucket.name;
}

export function sortQuotaBuckets(buckets: ModelQuotaBucket[]): ModelQuotaBucket[] {
  const rank = (w: ModelQuotaBucket["window"]) => (w === "5h" ? 0 : w === "weekly" ? 1 : 2);
  return [...buckets].sort((a, b) => rank(a.window) - rank(b.window));
}

export function getPrimaryRemainingFraction(group: ModelQuotaGroup): number | null {
  if (!group.buckets || group.buckets.length === 0) return null;
  let minVal = 1;
  for (const b of group.buckets) {
    if (typeof b.remainingFraction === "number" && Number.isFinite(b.remainingFraction)) {
      minVal = Math.min(minVal, Math.max(0, Math.min(1, b.remainingFraction)));
    }
  }
  return minVal;
}

export function getLowestQuotaFraction(usage?: ModelUsageReport | null): number | null {
  if (!usage?.quotaGroups?.length) return null;
  let lowest: number | null = null;
  for (const g of usage.quotaGroups) {
    const val = getPrimaryRemainingFraction(g);
    if (val !== null) {
      lowest = lowest === null ? val : Math.min(lowest, val);
    }
  }
  return lowest;
}

export function formatResetCountdown(iso?: string, remainingFraction = 1): string {
  if (!iso) {
    return remainingFraction >= 0.995 ? "满额未消耗" : "";
  }
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return iso;
  const diffMs = targetMs - Date.now();
  if (diffMs <= 60_000) return "即将刷新";
  const totalMin = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) {
    return hours > 0 ? `${days}天${hours}小时后重置` : `${days}天后重置`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}小时${mins}分后重置` : `${hours}小时后重置`;
  }
  return `${mins}分钟后重置`;
}

export function formatResetClock(iso?: string): string {
  if (!iso) return "";
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return "";
  const target = new Date(targetMs);
  const now = new Date();
  const hm = target.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  if (sameDay) return `今天 ${hm}`;

  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const isTomorrow =
    target.getFullYear() === tomorrow.getFullYear() &&
    target.getMonth() === tomorrow.getMonth() &&
    target.getDate() === tomorrow.getDate();
  if (isTomorrow) return `明天 ${hm}`;

  const md = `${String(target.getMonth() + 1).padStart(2, "0")}/${String(target.getDate()).padStart(2, "0")}`;
  return `${md} ${hm}`;
}

export function formatRelativeFetchedAt(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return "刚刚更新";
  if (diffSec < 60) return `${diffSec}秒前更新`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前更新`;
  return new Date(ts).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
}

export function findQuotaGroupForModel(
  usage: ModelUsageReport | null | undefined,
  modelId: string,
  modelName: string
): ModelQuotaGroup | null {
  if (!usage?.quotaGroups?.length) return null;
  const idLower = modelId.trim().toLowerCase();
  const nameLower = modelName.trim().toLowerCase();

  if (idLower === "codex" || idLower.startsWith("codex:")) {
    return usage.quotaGroups.find((g) => g.source === "codex") ?? null;
  }

  for (const g of usage.quotaGroups) {
    if (g.source !== "antigravity") continue;
    for (const gm of g.models) {
      const gmLower = gm.trim().toLowerCase();
      if (!gmLower) continue;
      if (nameLower === gmLower || nameLower.includes(gmLower) || gmLower.includes(nameLower)) {
        return g;
      }
    }
  }

  for (const g of usage.quotaGroups) {
    const gLower = g.name.toLowerCase();
    if (
      (idLower.includes("claude") || nameLower.includes("claude")) &&
      gLower.includes("claude")
    ) {
      return g;
    }
    if (
      (idLower.includes("gemini") || idLower.includes("orchestrator") || nameLower.includes("orchestrator")) &&
      gLower.includes("gemini")
    ) {
      return g;
    }
  }

  return null;
}
