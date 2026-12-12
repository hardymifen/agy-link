import test from "node:test";
import assert from "node:assert/strict";
import { Marked } from "marked";
import { splitStableMarkdown } from "../src/utils/markdown-segments.ts";

const md = new Marked({ breaks: true, gfm: true });
const render = (text: string): string => md.parse(text) as string;

const para = (n: number, seed: string) =>
  Array.from({ length: n }, (_, i) => `${seed} 第 ${i + 1} 句，用来把段落撑到足够长。`).join("");

const SAMPLES: Record<string, string> = {
  prose: [para(16, "开头"), para(18, "中间"), "## 小结\n" + para(15, "结尾"), para(14, "补充")].join("\n\n"),
  code: [
    para(14, "说明"),
    "```ts\nconst a = 1;\n\nfunction f() {\n  return a;\n}\n\n// 空行在代码块里\n" +
      "const long = `" + "x".repeat(260) + "`;\n```",
    para(14, "代码之后"),
    "````md\n```js\ninner fence\n```\n\nstill inside the outer fence " + "y".repeat(240) + "\n````",
    para(14, "收尾")
  ].join("\n\n"),
  lists: [
    para(8, "列表之前"),
    "1. 第一项 " + para(3, "甲") + "\n\n2. 第二项 " + para(3, "乙") + "\n\n   续行缩进段落 " + para(3, "丙") + "\n\n3. 第三项",
    "- 无序 " + para(3, "丁") + "\n\n- 另一项 " + para(3, "戊") + "\n\n    indented code after list?",
    para(8, "列表之后"),
    "> 引用一 " + para(4, "己") + "\n\n> 引用二 " + para(4, "庚"),
    para(8, "最后")
  ].join("\n\n"),
  table: [
    para(8, "表格之前"),
    "| 文件 | 行数 |\n| --- | ---: |\n" +
      Array.from({ length: 12 }, (_, i) => `| src/file-${i}.ts | ${i * 37} |`).join("\n"),
    para(8, "表格之后"),
    "---",
    para(8, "分隔线之后")
  ].join("\n\n"),
  html: [
    para(8, "标签之前"),
    "<details>\n<summary>展开</summary>\n\n" + para(8, "折叠内容") + "\n\n</details>",
    para(8, "标签之后"),
    para(8, "再之后")
  ].join("\n\n"),
  references: [
    para(8, "引用式链接见 [文档][doc]。"),
    para(8, "第二段"),
    para(8, "第三段"),
    "[doc]: https://example.com/doc"
  ].join("\n\n"),
  inlineFenceLookalike: [
    para(8, "前文"),
    "```not a fence` because of the backtick, " + para(6, "所以这是普通段落"),
    para(8, "后文一"),
    para(8, "后文二")
  ].join("\n\n"),
  crlf: [para(8, "回车换行一"), para(8, "回车换行二"), "```\r\ncode\r\n\r\nmore\r\n```", para(8, "回车换行三")].join(
    "\r\n\r\n"
  )
};

test("pieces join back to the text and render exactly like the whole text", () => {
  for (const [name, text] of Object.entries(SAMPLES)) {
    for (let len = 1; len <= text.length; len += len < 40 ? 1 : 5) {
      const prefix = text.slice(0, len);
      const pieces = splitStableMarkdown(prefix);
      assert.equal(pieces.join(""), prefix, `${name}@${len}: join`);
      assert.equal(pieces.map(render).join(""), render(prefix), `${name}@${len}: render`);
    }
    const whole = splitStableMarkdown(text);
    assert.equal(whole.map(render).join(""), render(text), `${name}: full render`);
  }
});

test("a piece never changes once another piece follows it", () => {
  for (const [name, text] of Object.entries(SAMPLES)) {
    if (name === "references") continue; // goes back to one piece when the definition arrives
    let frozen: string[] = [];
    for (let len = 1; len <= text.length; len += 1) {
      const pieces = splitStableMarkdown(text.slice(0, len));
      assert.deepEqual(pieces.slice(0, frozen.length), frozen, `${name}@${len}`);
      frozen = pieces.slice(0, -1);
    }
  }
});

test("long plain replies are actually cut, so only the tail is rendered again", () => {
  const pieces = splitStableMarkdown(SAMPLES.prose!);
  assert.ok(pieces.length >= 3, `got ${pieces.length} pieces`);
  for (const piece of pieces.slice(0, -1)) assert.ok(piece.length >= 240);

  const code = splitStableMarkdown(SAMPLES.code!);
  assert.ok(code.length >= 4);
  // A fenced block is never cut, blank lines inside it or not.
  for (const piece of code) {
    const fences = piece.split("\n").filter((l) => /^(```|````)/.test(l)).length;
    assert.equal(fences % 2, 0, "every piece holds whole fences");
  }
});

test("texts that cannot be cut safely stay in one piece", () => {
  assert.deepEqual(splitStableMarkdown("short"), ["short"]);
  assert.equal(splitStableMarkdown(SAMPLES.references!).length, 1);
  // Nothing is cut after raw HTML started.
  const html = splitStableMarkdown(SAMPLES.html!);
  assert.ok(html.at(-1)!.includes("<details>"));
  assert.ok(html.at(-1)!.endsWith(SAMPLES.html!.slice(-40)));
  // A list with blank lines between its items stays together with what may continue it.
  const lists = splitStableMarkdown(SAMPLES.lists!);
  assert.ok(lists.some((p) => p.includes("1. 第一项") && p.includes("3. 第三项")));
});
