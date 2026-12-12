/**
 * "Duration: 33s\nCreated At: ...\nA1: foo\nA2: bar; baz" → ["foo", "bar; baz"].
 * Multi-line answers are kept (continuation lines are appended).
 */
export function parseAnswerText(answerText: string | null | undefined): string[] {
  if (!answerText) return [];
  const answers: string[] = [];
  let current = -1;
  for (const rawLine of answerText.replace(/\r/g, "").split("\n")) {
    const line = rawLine.trimEnd();
    if (/^\s*(Duration|Created At)\s*:/i.test(line)) {
      current = -1;
      continue;
    }
    const m = line.match(/^\s*A(\d+)\s*[:：]\s?(.*)$/);
    if (m) {
      const idx = Math.max(0, Number.parseInt(m[1]!, 10) - 1);
      while (answers.length < idx) answers.push("");
      answers[idx] = m[2]!.trim();
      current = idx;
      continue;
    }
    if (current >= 0 && line.trim()) {
      answers[current] = answers[current] ? `${answers[current]}\n${line.trim()}` : line.trim();
    }
  }
  return answers;
}

/**
 * Validates that an answer string parsed into non-empty structured A1..An answers
 * covering the full expected question set.
 */
export function hasValidParsedAnswer(
  answerText: string | null | undefined,
  questionCount?: number
): boolean {
  const parsed = parseAnswerText(answerText);
  const nonEmpty = parsed.filter((a) => Boolean(a && a.trim()));
  if (nonEmpty.length === 0) return false;
  if (typeof questionCount === "number" && questionCount > 0) {
    if (parsed.length !== questionCount) return false;
    for (let i = 0; i < questionCount; i++) {
      if (!parsed[i] || !parsed[i]!.trim()) return false;
    }
    return true;
  }
  return true;
}
