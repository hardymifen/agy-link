import { useState } from "react";
import { ArrowDown, ArrowUp, BookOpen, History, MessageSquare } from "lucide-react";
import { GlassMenu } from "./ios";

export type JumpTarget = "question" | "answer" | "bookmark" | "bottom";

export function ReadingMenu({ onJump, onOpen, hasBookmark }: {
  onJump: (target: JumpTarget) => void;
  onOpen: () => void;
  hasBookmark: () => boolean;
}) {
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  return (
    <>
      <button type="button" aria-expanded={Boolean(anchor)} aria-label="定位对话记录"
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          onOpen();
          const rect = event.currentTarget.getBoundingClientRect();
          setAnchor({ x: rect.left + rect.width / 2, y: rect.top });
        }}
        className="ios-press min-h-[44px] shrink-0 flex items-center gap-1 px-2 text-[13px] font-medium text-[var(--ios-blue)]">
        <BookOpen size={15} />定位
      </button>
      <GlassMenu open={Boolean(anchor)} anchor={anchor} align="center" width={214}
        header="对话定位" onClose={() => setAnchor(null)} items={[
          { key: "question", label: "上一个提问", icon: <ArrowUp size={18} />, onSelect: () => onJump("question") },
          { key: "answer", label: "最新回复开头", icon: <MessageSquare size={18} />, onSelect: () => onJump("answer") },
          { key: "bookmark", label: "上次阅读位置", icon: <History size={18} />, onSelect: () => onJump("bookmark"), disabled: !hasBookmark() },
          { key: "bottom", label: "回到底部", icon: <ArrowDown size={18} />, onSelect: () => onJump("bottom") }
        ]} />
    </>
  );
}
