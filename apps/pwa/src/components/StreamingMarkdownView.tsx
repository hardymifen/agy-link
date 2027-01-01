import { useEffect, useMemo, useRef, useState } from "react";
import { splitStableMarkdown } from "../utils/markdown-segments";
import { MarkdownView } from "./MarkdownView";

interface StreamingMarkdownViewProps {
  messageId: string;
  content: string;
  animateFromLen?: number | null;
  isStreaming: boolean;
  onOpenFile?: (filePath: string, lineRange?: string) => void;
  onOpenLocalPreview?: (url: string) => void;
  onOpenHistorySession?: (sessionIdPrefix: string) => void;
  onRevealProgress?: () => void;
}

function alignSurrogateBoundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    return index + 1;
  }
  return index;
}

export function StreamingMarkdownView({
  messageId,
  content,
  animateFromLen = null,
  isStreaming,
  onOpenFile,
  onOpenLocalPreview,
  onOpenHistorySession,
  onRevealProgress
}: StreamingMarkdownViewProps) {
  const shouldAnimate = animateFromLen !== null && animateFromLen !== undefined;
  const [revealedLen, setRevealedLen] = useState<number>(() => {
    if (!shouldAnimate) return content.length;
    return Math.min(content.length, Math.max(0, animateFromLen ?? 0));
  });
  const [skipped, setSkipped] = useState(false);

  const prevMsgIdRef = useRef(messageId);
  const revealedRef = useRef(revealedLen);
  revealedRef.current = revealedLen;
  const onProgressRef = useRef(onRevealProgress);
  onProgressRef.current = onRevealProgress;

  useEffect(() => {
    if (prevMsgIdRef.current !== messageId) {
      prevMsgIdRef.current = messageId;
      setSkipped(false);
      if (animateFromLen === null || animateFromLen === undefined) {
        revealedRef.current = content.length;
        setRevealedLen(content.length);
      } else {
        const initLen = Math.min(content.length, Math.max(0, animateFromLen));
        revealedRef.current = initLen;
        setRevealedLen(initLen);
      }
      return;
    }

    if (animateFromLen === null || animateFromLen === undefined) {
      if (revealedRef.current !== content.length) {
        revealedRef.current = content.length;
        setRevealedLen(content.length);
      }
      return;
    }

    if (content.length < revealedRef.current) {
      revealedRef.current = content.length;
      setRevealedLen(content.length);
    }
  }, [messageId, animateFromLen, content.length]);

  useEffect(() => {
    if (skipped || !shouldAnimate) {
      if (revealedRef.current < content.length) {
        revealedRef.current = content.length;
        setRevealedLen(content.length);
      }
      return;
    }
    if (revealedRef.current >= content.length) return;

    let rafId = 0;
    let lastTickMs = 0;

    const tick = (nowMs: number) => {
      if (nowMs - lastTickMs >= 28) {
        lastTickMs = nowMs;
        const cur = revealedRef.current;
        if (cur >= content.length) return;
        const remaining = content.length - cur;
        const step = Math.max(3, Math.ceil(remaining / 14));
        const nextLen = alignSurrogateBoundary(
          content,
          Math.min(content.length, cur + step)
        );
        revealedRef.current = nextLen;
        setRevealedLen(nextLen);
        onProgressRef.current?.();
        if (nextLen >= content.length) return;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [content, messageId, shouldAnimate, skipped]);

  const effectiveLen = skipped || !shouldAnimate ? content.length : revealedLen;
  const visibleContent =
    effectiveLen >= content.length ? content : content.slice(0, effectiveLen);
  const isAnimating = effectiveLen < content.length;
  // Only the last piece changes from one step to the next; the finished ones keep their text,
  // so the memoised MarkdownView leaves them (and their highlighted code) alone.
  const pieces = useMemo(() => splitStableMarkdown(visibleContent), [visibleContent]);

  return (
    <div className="space-y-1.5">
      {visibleContent && (
        <div className={isStreaming || isAnimating ? "md-split md-streaming" : "md-split"}>
          {pieces.map((piece, i) => (
            <MarkdownView
              key={i}
              content={piece}
              isStreaming={(isStreaming || isAnimating) && i === pieces.length - 1}
              onOpenFile={onOpenFile}
              onOpenLocalPreview={onOpenLocalPreview}
              onOpenHistorySession={onOpenHistorySession}
            />
          ))}
        </div>
      )}
      {/* With text on screen the blinking caret says it is still arriving; words are only
          needed before the first of it shows, and the skip button when a lot is held back. */}
      {(isStreaming || isAnimating) && (!visibleContent || content.length - effectiveLen > 180) && (
        <div
          className="flex items-center justify-between gap-2 text-[13px] text-[var(--label-2)] pt-0.5"
          aria-live="polite"
        >
          <span className="inline-flex items-center gap-1.5">
            {!visibleContent && (
              <>
                <span className="inline-block w-[3px] h-[17px] bg-[var(--ios-blue)] animate-pulse rounded-full" />
                <span>正在生成回复…</span>
              </>
            )}
          </span>
          {isAnimating && content.length - effectiveLen > 180 && (
            <button
              type="button"
              onClick={() => {
                setSkipped(true);
                revealedRef.current = content.length;
                setRevealedLen(content.length);
                onProgressRef.current?.();
              }}
              className="ios-press h-7 px-3 rounded-full bg-[var(--fill-3)] text-[12px] font-medium text-[var(--ios-blue)]"
            >
              直接显示全文
            </button>
          )}
        </div>
      )}
    </div>
  );
}
