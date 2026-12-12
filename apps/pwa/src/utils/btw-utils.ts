const BTW_TOKEN_RE =
  /(^|[\s\u3000,，。！？；：、(\[（【]|[^\x00-\x7F])\/btw(?=$|[\s\u3000,，。！？；：、)）】\]])/gi;

/**
 * Recognizes `/btw` anywhere in a draft (start, end, or mid-sentence — including
 * directly after CJK text with or without a space) without false-matching file paths
 * or URLs such as `src/btw/index.ts` or `https://example.com/btw`.
 */
export function parseBtwPrompt(raw: string): { isBtw: boolean; question: string } {
  const re = new RegExp(BTW_TOKEN_RE.source, "gi");
  if (!re.test(raw)) {
    return { isBtw: false, question: "" };
  }
  const stripped = raw
    .replace(new RegExp(BTW_TOKEN_RE.source, "gi"), (_match, prefix: string) => prefix)
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .join("\n")
    .trim();
  return { isBtw: true, question: stripped };
}
