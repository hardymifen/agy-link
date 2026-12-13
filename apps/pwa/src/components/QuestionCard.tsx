import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, CircleCheck, Loader2 } from "lucide-react";
import { IOSButton, cx } from "./ios";
import { hasValidParsedAnswer, parseAnswerText } from "../utils/question-utils";

export { hasValidParsedAnswer, parseAnswerText };

/* ============================================================
 * QuestionCard — iOS-styled answer card for the agent's
 * `ask_question` tool call (single / multi select + "其他").
 * Parse helpers are pure and exported for the integrator.
 * ============================================================ */

export interface AskQuestionItem {
  question: string;
  options: string[];
  isMultiSelect: boolean;
}

const RECOMMENDED_RE =
  /(^\s*[(（]\s*recommended\s*[)）]\s*|\s*[(（]\s*recommended\s*[)）]\s*$)/i;
const RECOMMENDED_STRIP_RE = new RegExp(RECOMMENDED_RE.source, "gi");

/** Unwraps JSON-encoded string values (e.g. "\"abc\"", "[...]", "{...}"). */
function unwrapJson(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const t = val.trim();
  if (
    (t.startsWith('"') && t.endsWith('"')) ||
    (t.startsWith("[") && t.endsWith("]")) ||
    (t.startsWith("{") && t.endsWith("}"))
  ) {
    try {
      return JSON.parse(t);
    } catch {
      return val;
    }
  }
  return val;
}

export function isRecommendedOption(option: string): boolean {
  return RECOMMENDED_RE.test(option);
}

export function stripRecommended(option: string): string {
  return option.replace(RECOMMENDED_STRIP_RE, "").trim();
}

function optionToString(raw: unknown): string | null {
  const v = unwrapJson(raw);
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const label = o.label ?? o.text ?? o.title ?? o.value;
    if (typeof label === "string" && label.trim()) return label.trim();
  }
  return null;
}

/** Parses an ask_question tool input (args object, JSON string, or array). */
export function parseAskQuestionInput(input: unknown): AskQuestionItem[] {
  let root = unwrapJson(input);
  if (root && typeof root === "object" && !Array.isArray(root)) {
    root = unwrapJson((root as Record<string, unknown>).questions);
  }
  if (!Array.isArray(root)) return [];
  const out: AskQuestionItem[] = [];
  for (const rawItem of root) {
    const item = unwrapJson(rawItem);
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const qRaw = unwrapJson(rec.question ?? rec.text ?? rec.title);
    const question = typeof qRaw === "string" ? qRaw.trim() : "";
    const optsRaw = unwrapJson(rec.options ?? rec.choices);
    const options = Array.isArray(optsRaw)
      ? optsRaw.map(optionToString).filter((s): s is string => !!s)
      : [];
    const multiRaw = unwrapJson(rec.is_multi_select ?? rec.isMultiSelect ?? rec.multiSelect);
    const isMultiSelect = multiRaw === true || multiRaw === "true";
    if (!question && options.length === 0) continue;
    out.push({ question, options, isMultiSelect });
  }
  return out;
}

export interface ConversationalQuestionResult {
  displayContent: string;
  questionSets: Array<{ id: string; questions: AskQuestionItem[] }>;
  streamingPendingQuestion: boolean;
}

const QA_FENCE_RE = /```agy-qa[ \t]*\r?\n([\s\S]*?)```/gi;
const UNCLOSED_QA_TAIL_RE = /\n*```agy-qa[ \t]*\r?\n[\s\S]*$/i;

/**
 * Extracts interactive `agy-qa` JSON code fences from conversational assistant replies
 * (so /grill-me runs interactively on PWA without blocking desktop modals).
 */
export function extractConversationalQuestions(
  markdown: string,
  isStreaming = false
): ConversationalQuestionResult {
  if (!markdown || !markdown.includes("```agy-qa")) {
    return {
      displayContent: markdown,
      questionSets: [],
      streamingPendingQuestion: false
    };
  }

  const questionSets: Array<{ id: string; questions: AskQuestionItem[] }> = [];
  let idx = 0;

  let displayContent = markdown.replace(QA_FENCE_RE, (full, body: string) => {
    const trimmed = String(body || "").trim();
    if (!trimmed) return "";
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const items = parseAskQuestionInput(parsed);
      if (items.length > 0) {
        questionSets.push({ id: `qa-${idx++}`, questions: items });
        return "";
      }
    } catch {
      // Leave unparseable non-JSON block intact so nothing is silently lost
    }
    return full;
  });

  let streamingPendingQuestion = false;
  if (isStreaming && UNCLOSED_QA_TAIL_RE.test(displayContent)) {
    displayContent = displayContent.replace(UNCLOSED_QA_TAIL_RE, "");
    streamingPendingQuestion = true;
  }

  displayContent = displayContent.replace(/\n{3,}/g, "\n\n").trim();

  return {
    displayContent,
    questionSets,
    streamingPendingQuestion
  };
}

/** answers[i] = chosen option texts (or free text) for question i. */
export function formatAnswerMessage(questions: AskQuestionItem[], answers: string[][]): string {
  const count = Math.max(questions.length, answers.length);
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    const parts = (answers[i] || [])
      .map((a) => stripRecommended(a).replace(/\s*\n\s*/g, " ").trim())
      .filter(Boolean);
    lines.push(`A${i + 1}: ${parts.join("; ")}`);
  }
  return lines.join("\n");
}

/* ---------------- Component ---------------- */

interface QState {
  selected: number[];
  otherOpen: boolean;
  otherText: string;
}

const emptyState = (): QState => ({ selected: [], otherOpen: false, otherText: "" });

function isAnswered(s: QState | undefined): boolean {
  if (!s) return false;
  return s.selected.length > 0 || (s.otherOpen && s.otherText.trim().length > 0);
}

function collectAnswer(q: AskQuestionItem, s: QState): string[] {
  const out = s.selected
    .slice()
    .sort((a, b) => a - b)
    .map((i) => q.options[i])
    .filter((o): o is string => typeof o === "string");
  if (s.otherOpen && s.otherText.trim()) out.push(s.otherText.trim());
  return out;
}

function RecommendedBadge() {
  return (
    <span className="shrink-0 inline-flex items-center h-[18px] px-1.5 rounded-full bg-[var(--accent-soft)] text-[var(--ios-blue)] text-[11px] font-semibold leading-none">
      推荐
    </span>
  );
}

function RoundCheckbox({ checked }: { checked: boolean }) {
  return (
    <span
      className={cx(
        "shrink-0 w-[22px] h-[22px] rounded-full flex items-center justify-center transition-colors",
        checked
          ? "bg-[var(--ios-blue)] text-white"
          : "border-[1.5px] border-[var(--label-3)]"
      )}
      aria-hidden
    >
      {checked && <Check className="w-3.5 h-3.5" strokeWidth={3} />}
    </span>
  );
}

function OptionRow({
  label,
  recommended,
  checked,
  multi,
  disabled,
  onToggle,
  showSep
}: {
  label: string;
  recommended: boolean;
  checked: boolean;
  multi: boolean;
  disabled?: boolean;
  onToggle: () => void;
  showSep: boolean;
}) {
  return (
    <button
      type="button"
      role={multi ? "checkbox" : "radio"}
      aria-checked={checked}
      disabled={disabled}
      onClick={onToggle}
      className="ios-row-press w-full min-h-[44px] pl-4 flex items-center gap-3 text-left disabled:opacity-50"
    >
      {multi && <RoundCheckbox checked={checked} />}
      <span
        className={cx(
          "flex-1 min-w-0 py-[11px] pr-4 flex items-center gap-2",
          showSep && "border-t-[0.5px] border-[var(--separator)]"
        )}
      >
        <span className="flex-1 min-w-0 text-[15.5px] leading-[21px] text-[var(--label)] break-words">
          {label}
        </span>
        {recommended && <RecommendedBadge />}
        {!multi && (
          <Check
            className={cx(
              "w-[18px] h-[18px] shrink-0 text-[var(--ios-blue)] transition-opacity",
              checked ? "opacity-100" : "opacity-0"
            )}
            strokeWidth={2.6}
            aria-hidden
          />
        )}
      </span>
    </button>
  );
}

function AnsweredView({
  questions,
  answers
}: {
  questions: AskQuestionItem[];
  answers: string[];
}) {
  const [receiptExpanded, setReceiptExpanded] = useState(false);
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const summaryPreview = useMemo(
    () =>
      answers
        .map((a) => stripRecommended(a || "").replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .join(" · "),
    [answers]
  );

  if (!receiptExpanded) {
    return (
      <button
        type="button"
        onClick={() => setReceiptExpanded(true)}
        aria-expanded={false}
        className="ios-press w-full min-h-[36px] px-3.5 py-2 flex items-center justify-between gap-2 text-left bg-[var(--fill-4)]"
      >
        <span className="flex items-center gap-2 min-w-0">
          <CircleCheck className="w-4 h-4 shrink-0 text-[var(--ios-green)]" strokeWidth={2.3} />
          <span className="text-[13px] font-medium text-[var(--label-2)] shrink-0 tabular-nums">
            已确认 {questions.length} 项选择
          </span>
          {summaryPreview && (
            <span className="text-[13px] font-medium text-[var(--label)] truncate">
              · {summaryPreview}
            </span>
          )}
        </span>
        <span className="shrink-0 inline-flex items-center gap-0.5 text-[12px] font-medium text-[var(--ios-blue)]">
          展开
          <ChevronRight className="w-3.5 h-3.5" strokeWidth={2.3} />
        </span>
      </button>
    );
  }

  return (
    <div className="ios-anim-fade">
      <div className="flex items-center justify-between gap-2 px-4 pt-2.5 pb-1 text-[13px] text-[var(--label-2)]">
        <span className="flex items-center gap-1.5">
          <CircleCheck className="w-4 h-4 text-[var(--ios-green)]" strokeWidth={2.2} />
          <span className="font-medium">已确认选择</span>
          {questions.length > 1 && (
            <span className="tabular-nums text-[var(--label-3)]">· {questions.length} 个问题</span>
          )}
        </span>
        <button
          type="button"
          onClick={() => setReceiptExpanded(false)}
          className="ios-press text-[12px] font-medium text-[var(--ios-blue)]"
        >
          收起
        </button>
      </div>
      {questions.map((q, i) => {
        const answer = (answers[i] || "").trim();
        const chosen = new Set(
          answer
            .split(/\s*;\s*/)
            .map((s) => stripRecommended(s))
            .filter(Boolean)
        );
        const isOpen = !!expanded[i];
        return (
          <div
            key={i}
            className={cx("px-4 py-2", i > 0 && "border-t-[0.5px] border-[var(--separator)]")}
          >
            <button
              type="button"
              onClick={() => setExpanded((p) => ({ ...p, [i]: !p[i] }))}
              aria-expanded={isOpen}
              className="w-full text-left flex items-start gap-2"
            >
              <span className="flex-1 min-w-0">
                <span className="block text-[14px] leading-[19px] text-[var(--label-2)] break-words">
                  {q.question}
                </span>
                <span className="mt-1 flex items-start gap-1.5 text-[15px] leading-[21px] text-[var(--ios-blue)] font-medium break-words">
                  <Check className="w-4 h-4 mt-[2px] shrink-0" strokeWidth={2.6} />
                  <span className="min-w-0 whitespace-pre-wrap">{answer || "（未作答）"}</span>
                </span>
              </span>
              {q.options.length > 0 && (
                <ChevronDown
                  className={cx(
                    "w-4 h-4 mt-1 shrink-0 text-[var(--label-3)] transition-transform",
                    isOpen && "rotate-180"
                  )}
                />
              )}
            </button>
            {isOpen && q.options.length > 0 && (
              <ul className="mt-2 rounded-[10px] bg-[var(--fill-4)] overflow-hidden ios-anim-fade">
                {q.options.map((opt, oi) => {
                  const label = stripRecommended(opt);
                  const hit = chosen.has(label);
                  return (
                    <li
                      key={oi}
                      className={cx(
                        "px-3 py-2 flex items-center gap-2 text-[14px]",
                        oi > 0 && "border-t-[0.5px] border-[var(--separator)]",
                        hit ? "text-[var(--ios-blue)] font-medium" : "text-[var(--label-2)]"
                      )}
                    >
                      <span className="flex-1 min-w-0 break-words">{label}</span>
                      {isRecommendedOption(opt) && <RecommendedBadge />}
                      {hit && <Check className="w-4 h-4 shrink-0" strokeWidth={2.6} />}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
      <div className="h-1.5" />
    </div>
  );
}

export function QuestionCard({
  toolCallId,
  questions,
  answerText,
  disabled,
  submitting,
  onSubmit,
  blockedReason,
  hintText
}: {
  toolCallId: string;
  questions: AskQuestionItem[];
  answerText: string | null;
  disabled?: boolean;
  submitting?: boolean;
  onSubmit: (message: string) => void | Promise<void>;
  /** When set, the card is shown read-only with this explanation instead of a submit button */
  blockedReason?: string;
  /** Subtle secondary note rendered below the enabled submit button */
  hintText?: string;
}): JSX.Element {
  const [states, setStates] = useState<QState[]>(() => questions.map(emptyState));
  const [index, setIndex] = useState(0);
  const [localSubmitting, setLocalSubmitting] = useState(false);
  const [localAnswer, setLocalAnswer] = useState<string | null>(null);
  const otherInputRef = useRef<HTMLTextAreaElement | null>(null);
  const advanceTimer = useRef<number | null>(null);

  // Reset when a different tool call is rendered into the same slot.
  useEffect(() => {
    setStates(questions.map(emptyState));
    setIndex(0);
    setLocalAnswer(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toolCallId]);

  // Keep state array length in sync with questions (streaming input may grow).
  useEffect(() => {
    setStates((prev) =>
      prev.length === questions.length
        ? prev
        : questions.map((_, i) => prev[i] ?? emptyState())
    );
  }, [questions.length]);

  useEffect(
    () => () => {
      if (advanceTimer.current) window.clearTimeout(advanceTimer.current);
    },
    []
  );

  const effectiveAnswer = answerText ?? localAnswer;
  const parsedAnswers = useMemo(() => parseAnswerText(effectiveAnswer), [effectiveAnswer]);
  const hasStructuredAnswer = useMemo(
    () => hasValidParsedAnswer(effectiveAnswer, questions.length),
    [effectiveAnswer, questions.length]
  );

  const total = questions.length;
  const busy = !!submitting || localSubmitting;
  const locked = !!disabled || busy || !!blockedReason;

  const safeIndex = Math.min(index, Math.max(0, total - 1));
  const q = questions[safeIndex];
  const st = states[safeIndex] ?? emptyState();
  const allAnswered = total > 0 && questions.every((_, i) => isAnswered(states[i]));
  const isLast = safeIndex >= total - 1;

  const update = (i: number, fn: (s: QState) => QState) =>
    setStates((prev) => {
      const next = questions.map((_, k) => prev[k] ?? emptyState());
      next[i] = fn(next[i]);
      return next;
    });

  const toggleOption = (oi: number) => {
    if (!q || locked) return;
    if (q.isMultiSelect) {
      update(safeIndex, (s) => ({
        ...s,
        selected: s.selected.includes(oi) ? s.selected.filter((x) => x !== oi) : [...s.selected, oi]
      }));
      return;
    }
    update(safeIndex, (s) => ({ ...s, selected: [oi], otherOpen: false }));
    if (!isLast) {
      if (advanceTimer.current) window.clearTimeout(advanceTimer.current);
      advanceTimer.current = window.setTimeout(() => {
        setIndex((cur) => (cur === safeIndex ? Math.min(cur + 1, total - 1) : cur));
      }, 280);
    }
  };

  const toggleOther = () => {
    if (!q || locked) return;
    if (advanceTimer.current) {
      window.clearTimeout(advanceTimer.current);
      advanceTimer.current = null;
    }
    update(safeIndex, (s) => {
      const open = !s.otherOpen;
      return {
        ...s,
        otherOpen: open,
        selected: open && !q.isMultiSelect ? [] : s.selected
      };
    });
    window.setTimeout(() => otherInputRef.current?.focus(), 60);
  };

  const handleSubmit = async () => {
    if (!allAnswered || locked) return;
    const answers = questions.map((qq, i) => collectAnswer(qq, states[i] ?? emptyState()));
    const message = formatAnswerMessage(questions, answers);
    setLocalSubmitting(true);
    try {
      await onSubmit(message);
      setLocalAnswer(message);
    } catch {
      // keep editable; caller is responsible for surfacing the error
    } finally {
      setLocalSubmitting(false);
    }
  };

  const cardCls =
    "rounded-[14px] bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--separator)] shadow-[0_1px_3px_rgba(0,0,0,0.06),0_4px_16px_rgba(0,0,0,0.04)] overflow-hidden";

  if (effectiveAnswer !== null && effectiveAnswer !== undefined && hasStructuredAnswer) {
    return (
      <div
        className="my-1 rounded-[11px] bg-[var(--bg-grouped-2)] ring-[0.5px] ring-inset ring-[var(--border-subtle)] overflow-hidden"
        data-question-card={toolCallId}
      >
        <AnsweredView questions={questions} answers={parsedAnswers} />
      </div>
    );
  }

  if (!q) {
    return (
      <div className={cx(cardCls, "my-2 px-4 py-3 flex items-center gap-2 text-[15px] text-[var(--label-2)]")}>
        <Loader2 className="w-4 h-4 animate-spin" />
        正在准备问题…
      </div>
    );
  }

  return (
    <div className={cx(cardCls, "my-2")} data-question-card={toolCallId}>
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-4 pt-3">
        <span className="text-[13px] font-semibold text-[var(--ios-blue)]">
          {blockedReason ? "AI 正在等你回答" : "需要你的选择"}
        </span>
        {total > 1 && (
          <span className="flex items-center gap-1.5" aria-label={`第 ${safeIndex + 1} 题，共 ${total} 题`}>
            <span className="flex items-center gap-1" aria-hidden>
              {questions.map((_, i) => (
                <span
                  key={i}
                  className={cx(
                    "w-1.5 h-1.5 rounded-full transition-colors",
                    i === safeIndex
                      ? "bg-[var(--ios-blue)]"
                      : isAnswered(states[i])
                        ? "bg-[var(--ios-blue)] opacity-40"
                        : "bg-[var(--fill)]"
                  )}
                />
              ))}
            </span>
            <span className="text-[13px] tabular-nums text-[var(--label-2)]">
              {safeIndex + 1}/{total}
            </span>
          </span>
        )}
      </div>

      {/* Question */}
      <div key={safeIndex} className="ios-anim-fade">
        <div className="px-4 pt-1.5 pb-1">
          <p className="text-[16px] leading-[22px] font-semibold text-[var(--label)] break-words whitespace-pre-wrap">
            {q.question}
          </p>
          {q.isMultiSelect && (
            <p className="mt-0.5 text-[13px] text-[var(--label-2)]">可多选</p>
          )}
        </div>

        {/* Options (inset grouped list) */}
        <div
          role={q.isMultiSelect ? "group" : "radiogroup"}
          className="mx-3 mt-2 rounded-[10px] bg-[var(--fill-4)] overflow-hidden"
        >
          {q.options.map((opt, oi) => (
            <OptionRow
              key={oi}
              label={stripRecommended(opt)}
              recommended={isRecommendedOption(opt)}
              checked={st.selected.includes(oi)}
              multi={q.isMultiSelect}
              disabled={locked}
              onToggle={() => toggleOption(oi)}
              showSep={oi > 0}
            />
          ))}
          <OptionRow
            label="其他…"
            recommended={false}
            checked={st.otherOpen}
            multi={q.isMultiSelect}
            disabled={locked}
            onToggle={toggleOther}
            showSep={q.options.length > 0}
          />
          {st.otherOpen && (
            <div className="px-4 pb-3 ios-anim-fade">
              <textarea
                ref={otherInputRef}
                value={st.otherText}
                disabled={locked}
                rows={2}
                onChange={(e) => {
                  const v = e.target.value;
                  update(safeIndex, (s) => ({ ...s, otherText: v }));
                }}
                placeholder="输入你的回答"
                className="w-full resize-none rounded-[10px] bg-[var(--bg-grouped-2)] px-3 py-2 text-[17px] leading-[22px] text-[var(--label)] placeholder:text-[var(--label-3)] outline-none focus:ring-2 focus:ring-[var(--accent-soft)]"
              />
            </div>
          )}
        </div>
      </div>

      {/* Footer */}
      <div className="px-3 pt-3 pb-3 space-y-2">
        {total > 1 && (
          <div className="flex items-center justify-between">
            <IOSButton
              variant="plain"
              size="sm"
              disabled={safeIndex === 0 || busy}
              onClick={() => setIndex((i) => Math.max(0, i - 1))}
              className="px-1"
            >
              <ChevronLeft className="w-4 h-4" />
              上一题
            </IOSButton>
            <IOSButton
              variant="plain"
              size="sm"
              disabled={isLast || busy}
              onClick={() => setIndex((i) => Math.min(total - 1, i + 1))}
              className="px-1"
            >
              下一题
              <ChevronRight className="w-4 h-4" />
            </IOSButton>
          </div>
        )}
        {blockedReason ? (
          <div className="flex items-start gap-2 rounded-[10px] bg-[var(--fill-4)] px-3 py-2.5">
            <Loader2 className="w-4 h-4 mt-0.5 shrink-0 animate-spin text-[var(--ios-blue)]" />
            <p className="text-[13px] leading-[18px] text-[var(--label-2)]">{blockedReason}</p>
          </div>
        ) : (
          <IOSButton variant="filled" size="lg" disabled={!allAnswered || locked} onClick={handleSubmit}>
            {busy && <Loader2 className="w-[18px] h-[18px] animate-spin" />}
            {busy ? "正在提交…" : "提交"}
          </IOSButton>
        )}
        {blockedReason ? null : disabled ? (
          <p className="text-center text-[13px] text-[var(--label-2)]">电脑离线，暂时无法作答</p>
        ) : (
          <>
            {total > 1 && !allAnswered && (
              <p className="text-center text-[13px] text-[var(--label-3)] tabular-nums">
                已答 {questions.filter((_, i) => isAnswered(states[i])).length}/{total}，全部作答后可提交
              </p>
            )}
            {hintText && (
              <p className="text-center text-[12px] leading-[16px] text-[var(--label-3)]">
                {hintText}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
