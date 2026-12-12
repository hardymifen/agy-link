/**
 * Splits markdown that is still being written into pieces that render on their own exactly as
 * they would inside the whole text.
 *
 * While a reply streams in, the text grows by a few characters many times a second. Rendering
 * it as one block means parsing, sanitising and syntax-highlighting the entire reply again for
 * every step, so a long reply gets slower the longer it is. With the pieces from this function
 * only the last one changes; the others keep the same string and are not rendered again.
 *
 * A cut is made only where markdown guarantees the two sides do not influence each other:
 * at a blank line outside a code fence, when the next line starts a new top-level block.
 * Where that is not certain the text is simply not cut:
 *  - the next line is indented, or starts a list item or a quote (it may continue the block
 *    before it, or decide whether a list is "loose");
 *  - raw HTML has started (a tag may stay open across blank lines);
 *  - the text defines link references (`[name]: url`), which apply to the whole text.
 *
 * A cut that was made stays where it is when more text arrives, so pieces never change once
 * they are followed by another piece.
 */

/** Shorter texts are cheap to render whole. */
const MIN_TEXT_LENGTH = 400;
/** Pieces are at least this long, so a reply of many short paragraphs is not cut into dust. */
const MIN_PIECE_LENGTH = 240;
/** A line that is still being written can be judged once it has this many characters. */
const DECIDABLE_LINE_LENGTH = 12;

const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/;
const LIST_ITEM_OR_QUOTE_RE = /^(?:[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$)|>)/;
const LINK_REFERENCE_RE = /^ {0,3}\[[^\]]+\]:/;
const HTML_START_RE = /^ {0,3}</;

/**
 * The text cut into pieces: every piece but the last is final, the last one is still growing.
 * Joining the pieces gives the text back unchanged.
 */
export function splitStableMarkdown(text: string): string[] {
  if (text.length < MIN_TEXT_LENGTH) return [text];

  const cuts: number[] = [];
  let lastCut = 0;
  let fence: { char: string; length: number } | null = null;
  let htmlSeen = false;
  /** A blank line was passed since the last content line (outside a fence). */
  let afterBlank = false;
  let pos = 0;

  while (pos < text.length) {
    const newline = text.indexOf("\n", pos);
    const complete = newline !== -1;
    const end = complete ? newline : text.length;
    const line = text.slice(pos, end);

    if (fence) {
      const m = FENCE_RE.exec(line);
      if (
        m &&
        m[1]![0] === fence.char &&
        m[1]!.length >= fence.length &&
        m[2]!.trim() === ""
      ) {
        fence = null;
      }
    } else if (line.trim() === "") {
      afterBlank = true;
    } else {
      if (LINK_REFERENCE_RE.test(line)) return [text];
      if (afterBlank) {
        // Not enough of the line yet to know what it starts: everything from here is the
        // growing piece.
        if (!complete && line.length < DECIDABLE_LINE_LENGTH) break;
        const first = line[0];
        if (
          !htmlSeen &&
          first !== " " &&
          first !== "\t" &&
          !LIST_ITEM_OR_QUOTE_RE.test(line) &&
          pos - lastCut >= MIN_PIECE_LENGTH
        ) {
          cuts.push(pos);
          lastCut = pos;
        }
        afterBlank = false;
      }
      const m = FENCE_RE.exec(line);
      // A backtick fence cannot have a backtick in its info string: that line is inline code.
      if (m && !(m[1]![0] === "`" && m[2]!.includes("`"))) {
        fence = { char: m[1]![0]!, length: m[1]!.length };
      } else if (HTML_START_RE.test(line)) {
        htmlSeen = true;
      }
    }
    pos = end + 1;
  }

  if (cuts.length === 0) return [text];
  const pieces: string[] = [];
  let from = 0;
  for (const cut of cuts) {
    pieces.push(text.slice(from, cut));
    from = cut;
  }
  pieces.push(text.slice(from));
  return pieces;
}
