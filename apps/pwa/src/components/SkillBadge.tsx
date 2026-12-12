import type { ReactNode } from "react";
import type { SlashCommandItem } from "@agy-link/protocol";
import {
  Archive,
  ChevronRight,
  Clock,
  GitBranch,
  Globe,
  ListChecks,
  MessageCircleQuestion,
  Sparkles,
  Target,
  Users,
  Wand2,
  X,
  Zap
} from "lucide-react";
import { IOSSheet, SheetTextButton, cx } from "./ios";

export interface ParsedPromptSkills {
  /** Deduplicated list of recognized skills invoked in this text, in order of appearance. */
  invoked: SlashCommandItem[];
  /** Text with leading and trailing standalone `/skill` tokens stripped out. */
  cleanProse: string;
  /** Inline segments for text still containing mid-sentence `/skill` references. */
  segments: Array<
    | { type: "text"; value: string }
    | { type: "skill"; raw: string; command: SlashCommandItem }
  >;
}

const SKILL_TOKEN_RE =
  /(^|[\s\u3000])(\/([A-Za-z][A-Za-z0-9_-]{0,48}))(?=$|[\s\u3000,，。！？；：、)）】\]])/g;

/** Strips redundant leading `[/xxx]` bracket prefixes from plugin skill descriptions. */
export function cleanSkillDescription(desc: string): string {
  return desc.replace(/^\s*\[\/[^\]]+\]\s*/, "").trim();
}

export function skillSourceLabel(source: SlashCommandItem["source"]): string {
  if (source === "builtin") return "核心技能";
  if (source === "plugin") return "插件技能";
  return "扩展技能";
}

export function getSkillIcon(name: string, className = "w-4 h-4"): ReactNode {
  const key = name.trim().toLowerCase();
  switch (key) {
    case "grill-me":
      return <MessageCircleQuestion className={className} strokeWidth={2.1} />;
    case "btw":
      return <GitBranch className={className} strokeWidth={2.1} />;
    case "plan":
      return <ListChecks className={className} strokeWidth={2.1} />;
    case "goal":
      return <Target className={className} strokeWidth={2.1} />;
    case "boost":
      return <Zap className={className} strokeWidth={2.1} />;
    case "browser":
      return <Globe className={className} strokeWidth={2.1} />;
    case "schedule":
      return <Clock className={className} strokeWidth={2.1} />;
    case "teamwork":
    case "swarm":
      return <Users className={className} strokeWidth={2.1} />;
    case "compact":
      return <Archive className={className} strokeWidth={2.1} />;
    case "learn":
      return <Sparkles className={className} strokeWidth={2.1} />;
    default:
      return <Wand2 className={className} strokeWidth={2.1} />;
  }
}

function segmentTextBySkills(
  text: string,
  commandMap: Map<string, SlashCommandItem>
): ParsedPromptSkills["segments"] {
  if (!text) return [];
  const re = new RegExp(SKILL_TOKEN_RE.source, "g");
  const segments: ParsedPromptSkills["segments"] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const prefix = m[1];
    const token = m[2];
    const name = m[3];
    const cmd = commandMap.get(name.toLowerCase());
    if (!cmd) continue;
    const tokenStart = m.index + prefix.length;
    if (tokenStart > cursor) {
      segments.push({ type: "text", value: text.slice(cursor, tokenStart) });
    }
    segments.push({ type: "skill", raw: token, command: cmd });
    cursor = tokenStart + token.length;
  }
  if (cursor < text.length) {
    segments.push({ type: "text", value: text.slice(cursor) });
  }
  return segments;
}

/**
 * Extracts recognized `/skill` invocations from a prompt while ignoring URLs, paths,
 * ratios (24/7, 浅色/深色), or unknown tokens.
 */
export function parsePromptSkills(
  text: string,
  commandMap: Map<string, SlashCommandItem>
): ParsedPromptSkills {
  if (!text || !text.includes("/") || commandMap.size === 0) {
    return {
      invoked: [],
      cleanProse: text,
      segments: text ? [{ type: "text", value: text }] : []
    };
  }

  const re = new RegExp(SKILL_TOKEN_RE.source, "g");
  const invoked: SlashCommandItem[] = [];
  const seen = new Set<string>();
  const matches: Array<{ start: number; end: number }> = [];

  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const prefix = m[1];
    const token = m[2];
    const name = m[3];
    const cmd = commandMap.get(name.toLowerCase());
    if (!cmd) continue;
    const start = m.index + prefix.length;
    const end = start + token.length;
    matches.push({ start, end });
    const k = cmd.name.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      invoked.push(cmd);
    }
  }

  if (invoked.length === 0) {
    return {
      invoked: [],
      cleanProse: text,
      segments: [{ type: "text", value: text }]
    };
  }

  // Strip contiguous leading `/skill` tokens
  let sliceStart = 0;
  for (const seg of matches) {
    if (text.slice(sliceStart, seg.start).trim() === "") {
      sliceStart = seg.end;
    } else {
      break;
    }
  }

  // Strip contiguous trailing `/skill` tokens
  let sliceEnd = text.length;
  for (let i = matches.length - 1; i >= 0; i--) {
    const seg = matches[i];
    if (seg.start < sliceStart) break;
    if (text.slice(seg.end, sliceEnd).trim() === "") {
      sliceEnd = seg.start;
    } else {
      break;
    }
  }

  const cleanProse = text.slice(sliceStart, sliceEnd).trim();
  const segments = segmentTextBySkills(cleanProse, commandMap);

  return { invoked, cleanProse, segments };
}

/** Removes all occurrences of a specific `/skillName` token from draft input text. */
export function removeSkillFromDraft(text: string, skillName: string): string {
  const target = skillName.toLowerCase();
  const re = new RegExp(SKILL_TOKEN_RE.source, "g");
  let out = "";
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const prefix = m[1];
    const token = m[2];
    const name = m[3];
    if (name.toLowerCase() !== target) continue;
    const start = m.index + prefix.length;
    const end = start + token.length;
    out += text.slice(cursor, m.index);
    // Eat trailing horizontal space right after the removed token
    const nextChar = text[end];
    cursor = nextChar === " " ? end + 1 : end;
  }
  out += text.slice(cursor);
  return out.replace(/^[ ]+/, "");
}

/* ---------------- Visual Components ---------------- */

/** Distinct indigo pill card shown for an invoked skill above/instead of user bubble. */
export function SkillInvocationCard({
  command,
  onInspect
}: {
  command: SlashCommandItem;
  onInspect?: (cmd: SlashCommandItem) => void;
}) {
  const desc = cleanSkillDescription(command.description);
  return (
    <button
      type="button"
      onClick={() => onInspect?.(command)}
      aria-label={`查看技能详情 /${command.name}`}
      className={cx(
        "ios-press max-w-[88%] rounded-[14px] px-3 py-2 text-left inline-flex items-center gap-2.5",
        "bg-[rgba(88,86,214,0.11)] dark:bg-[rgba(94,92,230,0.20)]",
        "ring-[0.5px] ring-inset ring-[rgba(88,86,214,0.28)] dark:ring-[rgba(94,92,230,0.42)]"
      )}
    >
      <span className="w-7 h-7 rounded-[8px] bg-[var(--ios-indigo)] text-white flex items-center justify-center shrink-0">
        {getSkillIcon(command.name, "w-[15px] h-[15px]")}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 min-w-0">
          <span className="font-mono text-[14px] font-semibold text-[var(--ios-indigo)] truncate">
            /{command.name}
          </span>
          <span className="px-1.5 rounded-full bg-[rgba(88,86,214,0.14)] dark:bg-[rgba(94,92,230,0.28)] text-[10.5px] leading-[15px] font-medium text-[var(--ios-indigo)] shrink-0">
            {skillSourceLabel(command.source)}
          </span>
        </span>
        {desc && (
          <span className="block text-[12px] leading-[16px] text-[var(--label-2)] truncate mt-0.5">
            {desc}
          </span>
        )}
      </span>
      <ChevronRight className="w-3.5 h-3.5 text-[var(--label-3)] shrink-0" strokeWidth={2.4} />
    </button>
  );
}

/** Compact highlighted inline pill used inside mid-sentence bubbles or queue items. */
export function InlineSkillPill({
  command,
  variant = "on-blue",
  onInspect
}: {
  command: SlashCommandItem;
  variant?: "on-blue" | "neutral";
  onInspect?: (cmd: SlashCommandItem) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onInspect?.(command)}
      className={cx(
        "ios-press inline-flex items-center gap-1 px-1.5 py-[1px] mx-[1px] rounded-[6px] font-mono text-[14px] font-semibold align-baseline",
        variant === "on-blue"
          ? "bg-white/20 text-white"
          : "bg-[rgba(88,86,214,0.14)] dark:bg-[rgba(94,92,230,0.24)] text-[var(--ios-indigo)]"
      )}
    >
      {getSkillIcon(command.name, "w-3 h-3 shrink-0")}
      <span>/{command.name}</span>
    </button>
  );
}

/** Live active-skill strip displayed in the composer when draft text invokes skills. */
export function ComposerSkillChips({
  skills,
  onInspect,
  onRemove
}: {
  skills: SlashCommandItem[];
  onInspect: (cmd: SlashCommandItem) => void;
  onRemove: (name: string) => void;
}) {
  if (skills.length === 0) return null;
  return (
    <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-1.5">
      {skills.map((cmd) => (
        <div
          key={cmd.name}
          className="h-[26px] pl-1.5 pr-1 rounded-full bg-[rgba(88,86,214,0.12)] dark:bg-[rgba(94,92,230,0.24)] ring-[0.5px] ring-inset ring-[rgba(88,86,214,0.28)] inline-flex items-center gap-1 shrink-0 max-w-[220px]"
        >
          <button
            type="button"
            onClick={() => onInspect(cmd)}
            className="ios-press inline-flex items-center gap-1 min-w-0 text-[var(--ios-indigo)]"
            title={cleanSkillDescription(cmd.description)}
          >
            <span className="w-[18px] h-[18px] rounded-full bg-[var(--ios-indigo)] text-white flex items-center justify-center shrink-0">
              {getSkillIcon(cmd.name, "w-[11px] h-[11px]")}
            </span>
            <span className="font-mono text-[12.5px] font-semibold truncate">
              /{cmd.name}
            </span>
          </button>
          <button
            type="button"
            onClick={() => onRemove(cmd.name)}
            aria-label={`移除技能 /${cmd.name}`}
            className="ios-press w-5 h-5 rounded-full flex items-center justify-center text-[var(--ios-indigo)] opacity-70 hover:opacity-100 shrink-0"
          >
            <X className="w-3 h-3" strokeWidth={2.5} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Sheet inspecting a skill's capabilities with one-tap insert into the composer. */
export function SkillDetailSheet({
  skill,
  onClose,
  onInsert
}: {
  skill: SlashCommandItem | null;
  onClose: () => void;
  onInsert?: (skill: SlashCommandItem) => void;
}) {
  if (!skill) return null;
  const desc = cleanSkillDescription(skill.description);
  return (
    <IOSSheet
      open={Boolean(skill)}
      onClose={onClose}
      grouped
      title="技能详情"
      right={
        <SheetTextButton bold onClick={onClose}>
          完成
        </SheetTextButton>
      }
      footer={
        onInsert ? (
          <button
            type="button"
            onClick={() => {
              onInsert(skill);
              onClose();
            }}
            className="ios-press w-full h-[50px] rounded-[14px] bg-[var(--ios-blue-fill)] text-white text-[17px] font-semibold flex items-center justify-center gap-2"
          >
            <span>填入输入框继续调用</span>
          </button>
        ) : undefined
      }
    >
      <div className="px-4 pt-3 pb-4 space-y-4">
        <div className="rounded-[12px] bg-[var(--bg-grouped-2)] p-4 flex items-start gap-3">
          <span className="w-11 h-11 rounded-[11px] bg-[var(--ios-indigo)] text-white flex items-center justify-center shrink-0">
            {getSkillIcon(skill.name, "w-6 h-6")}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-mono text-[18px] font-semibold text-[var(--label)]">
                /{skill.name}
              </span>
              <span className="px-2 py-0.5 rounded-full bg-[rgba(88,86,214,0.14)] dark:bg-[rgba(94,92,230,0.28)] text-[12px] font-medium text-[var(--ios-indigo)]">
                {skillSourceLabel(skill.source)}
              </span>
            </div>
            <p className="mt-2 ios-subhead text-[var(--label-2)] leading-relaxed">
              {desc || "已安装的 Antigravity 技能指令"}
            </p>
          </div>
        </div>
      </div>
    </IOSSheet>
  );
}
