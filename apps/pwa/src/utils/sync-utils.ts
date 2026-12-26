import type { TranscriptItem } from "@agy-link/protocol";

function incomingContainsUserTail(
  incoming: TranscriptItem[],
  userText: string
): boolean {
  const target = userText.trim();
  const tail = incoming.slice(-3);
  return tail.some((item) => {
    if (item.role !== "user") return false;
    if (!target) return Boolean(item.images?.length);
    const cand = item.content.trim();
    return (
      cand === target ||
      cand.startsWith(target) ||
      target.startsWith(cand)
    );
  });
}

function isLiveStreamingId(id: string): boolean {
  return (
    id.startsWith("live-") ||
    id.startsWith("turn-") ||
    id.startsWith("opt-turn-") ||
    id.startsWith("msg-")
  );
}

function isBrainErrorNotice(item: TranscriptItem | undefined): boolean {
  return Boolean(item && item.role === "system" && item.id.includes("brain-err-"));
}

function isEmptyOptTurn(item: TranscriptItem | undefined): boolean {
  return Boolean(
    item &&
      item.role === "assistant" &&
      item.id.startsWith("opt-turn-") &&
      !item.content &&
      !item.thinking &&
      (!item.toolCalls || item.toolCalls.length === 0)
  );
}

/**
 * Preserves user-loaded older history turns above the server's sliding recent window
 * across full resyncs or transcript resets, using message ID anchors so unrelated
 * sessions are never stitched together.
 */
export function preserveLoadedHistoryPrefix(
  prev: TranscriptItem[],
  incoming: TranscriptItem[]
): TranscriptItem[] {
  if (prev.length === 0 || incoming.length === 0) return incoming;
  const incomingIds = new Set(incoming.map((m) => m.id));
  let anchorPrevIdx = -1;
  for (const inc of incoming) {
    const idx = prev.findIndex((p) => p.id === inc.id);
    if (idx > 0) {
      anchorPrevIdx = idx;
      break;
    }
    if (idx === 0) {
      return incoming;
    }
  }
  if (anchorPrevIdx <= 0) return incoming;
  const olderPrefix = prev
    .slice(0, anchorPrevIdx)
    .filter((p) => !incomingIds.has(p.id));
  if (olderPrefix.length === 0) return incoming;
  return [...olderPrefix, ...incoming];
}

/**
 * Idempotently upserts live disk-watcher chunks into an existing session transcript.
 * Updates existing step IDs in-place (for running -> completed/failed tools or
 * multi-step assistant turns) and cleanly replaces ephemeral `live-*`/`turn-*`
 * placeholders without duplicating content.
 */
export function upsertBrainTranscriptItems(
  prev: TranscriptItem[],
  incoming: TranscriptItem[],
  opts: { reset?: boolean } = {}
): TranscriptItem[] {
  if (opts.reset) {
    return preserveLoadedHistoryPrefix(prev, incoming);
  }
  if (incoming.length === 0) {
    return prev;
  }

  const next = [...prev];
  for (const item of incoming) {
    const existingIdx = next.findIndex((m) => m.id === item.id);
    if (existingIdx >= 0) {
      const prevEntry = next[existingIdx];
      next[existingIdx] = {
        ...item,
        images:
          item.images && item.images.length > 0
            ? item.images
            : prevEntry.images,
        createdAt: prevEntry.createdAt || item.createdAt
      };
      // If an assistant turn resumed after a mid-turn retry notice, clear the superseded error card.
      if (item.role === "assistant" && isBrainErrorNotice(next[existingIdx + 1])) {
        next.splice(existingIdx + 1, 1);
      }
      continue;
    }

    if (item.role === "user") {
      const incomingTrim = item.content.trim();
      let matchedIdx = -1;
      for (let idx = next.length - 1; idx >= Math.max(0, next.length - 4); idx--) {
        const candidate = next[idx];
        if (
          candidate.role === "user" &&
          (candidate.id.startsWith("user-") ||
            candidate.id.startsWith("sync-user-") ||
            candidate.id.startsWith("live-u-"))
        ) {
          const candTrim = candidate.content.trim();
          const exactMatch = candTrim === incomingTrim;
          const imageAttachedMatch =
            Boolean(candTrim) &&
            incomingTrim.startsWith(candTrim) &&
            incomingTrim.includes("[Attached image:");
          const imageOnlyMatch =
            !candTrim &&
            Boolean(candidate.images?.length) &&
            (incomingTrim.includes("[Attached image:") ||
              (!incomingTrim && Boolean(item.images?.length)));
          if (exactMatch || imageAttachedMatch || imageOnlyMatch) {
            matchedIdx = idx;
            break;
          }
        }
      }
      if (matchedIdx >= 0) {
        next[matchedIdx] = {
          ...next[matchedIdx],
          ...item,
          images:
            item.images && item.images.length > 0
              ? item.images
              : next[matchedIdx].images,
          createdAt: next[matchedIdx].createdAt || item.createdAt
        };
        continue;
      }
      const tailOpt = next[next.length - 1];
      if (
        tailOpt &&
        tailOpt.role === "assistant" &&
        tailOpt.id.startsWith("opt-turn-") &&
        !tailOpt.content &&
        !tailOpt.thinking &&
        (!tailOpt.toolCalls || tailOpt.toolCalls.length === 0)
      ) {
        next.pop();
      }
      next.push(item);
      continue;
    }

    const last = next[next.length - 1];
    if (isBrainErrorNotice(item) && isEmptyOptTurn(last)) {
      next[next.length - 1] = item;
      continue;
    }
    if (
      item.role === "assistant" &&
      last &&
      ((last.role === "assistant" && isLiveStreamingId(last.id)) ||
        isBrainErrorNotice(last))
    ) {
      next[next.length - 1] = {
        ...item,
        createdAt: item.createdAt || last.createdAt
      };
      continue;
    }

    next.push(item);
  }
  return next;
}

export function mergeResyncedMessages(
  current: TranscriptItem[],
  incoming: TranscriptItem[],
  serverRunning: boolean,
  lastPromptSentAt?: number
): { messages: TranscriptItem[]; needsFollowUp: boolean } {
  const now = Date.now();
  const promptAgeMs =
    typeof lastPromptSentAt === "number" ? now - lastPromptSentAt : Number.POSITIVE_INFINITY;
  const currentLast = current[current.length - 1];
  const currentPrev = current.length >= 2 ? current[current.length - 2] : undefined;

  if (incoming.length === 0) {
    if (
      promptAgeMs < 10_000 &&
      currentLast &&
      currentLast.role === "user" &&
      currentLast.id.startsWith("user-")
    ) {
      return { messages: [currentLast], needsFollowUp: true };
    }
    if (
      promptAgeMs < 10_000 &&
      currentPrev &&
      currentPrev.role === "user" &&
      currentPrev.id.startsWith("user-") &&
      currentLast &&
      currentLast.role === "assistant" &&
      isLiveStreamingId(currentLast.id)
    ) {
      return { messages: [currentPrev, currentLast], needsFollowUp: true };
    }
    return { messages: [], needsFollowUp: false };
  }

  const baseIncoming = preserveLoadedHistoryPrefix(current, incoming);
  const incomingLast = baseIncoming[baseIncoming.length - 1];
  if (
    promptAgeMs < 10_000 &&
    currentLast &&
    currentLast.role === "user" &&
    currentLast.id.startsWith("user-") &&
    !incomingContainsUserTail(baseIncoming, currentLast.content)
  ) {
    return {
      messages: [...baseIncoming, currentLast],
      needsFollowUp: true
    };
  }

  if (
    promptAgeMs < 10_000 &&
    currentPrev &&
    currentPrev.role === "user" &&
    currentPrev.id.startsWith("user-") &&
    currentLast &&
    currentLast.role === "assistant" &&
    isLiveStreamingId(currentLast.id) &&
    !incomingContainsUserTail(baseIncoming, currentPrev.content)
  ) {
    return {
      messages: [...baseIncoming, currentPrev, currentLast],
      needsFollowUp: true
    };
  }

  if (
    serverRunning &&
    incomingLast?.role === "user" &&
    currentLast?.role === "assistant" &&
    isLiveStreamingId(currentLast.id) &&
    current.length >= 2 &&
    incomingContainsUserTail(baseIncoming, current[current.length - 2]?.content ?? "")
  ) {
    return { messages: [...baseIncoming, currentLast], needsFollowUp: true };
  }

  return { messages: baseIncoming, needsFollowUp: false };
}

export function detectNewAssistantContent(
  prev: TranscriptItem[],
  next: TranscriptItem[]
): { messageId: string; fromLen: number } | null {
  if (next.length === 0 || prev.length === 0) return null;
  const prevLast = prev[prev.length - 1];
  const nextLast = next[next.length - 1];
  if (!nextLast || nextLast.role !== "assistant" || !nextLast.content) {
    return null;
  }

  if (next.length > prev.length && nextLast.id !== prevLast?.id) {
    if (
      prevLast &&
      prevLast.role === "assistant" &&
      isLiveStreamingId(prevLast.id) &&
      prevLast.content &&
      nextLast.content.startsWith(prevLast.content)
    ) {
      const addedLen = nextLast.content.length - prevLast.content.length;
      if (addedLen > 0 && addedLen <= 1200) {
        return { messageId: nextLast.id, fromLen: prevLast.content.length };
      }
      return null;
    }
    if (nextLast.content.length <= 1200) {
      return { messageId: nextLast.id, fromLen: 0 };
    }
    return null;
  }

  if (
    prevLast &&
    prevLast.role === "assistant" &&
    nextLast.content.length > prevLast.content.length
  ) {
    const addedLen = nextLast.content.length - prevLast.content.length;
    if (addedLen > 1200) return null;
    if (
      nextLast.id === prevLast.id ||
      nextLast.content.startsWith(prevLast.content)
    ) {
      return { messageId: nextLast.id, fromLen: prevLast.content.length };
    }
    return { messageId: nextLast.id, fromLen: 0 };
  }

  if (
    nextLast.id !== prevLast?.id &&
    nextLast.content.length > 0 &&
    nextLast.content.length <= 1200 &&
    prev.length === next.length
  ) {
    return { messageId: nextLast.id, fromLen: 0 };
  }

  return null;
}
