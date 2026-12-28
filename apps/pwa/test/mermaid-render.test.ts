import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { splitStableMarkdown } from "../src/utils/markdown-segments.ts";
import {
  formatMermaidTypeLabel,
  getCachedMermaidSvg,
  renderMermaidSvg
} from "../src/utils/mermaid-render.ts";

const BANK_FLOWCHART = `flowchart TD
  A[银行经营目标] --> B[AI量化增长系统]
  B --> C[渠道预算分配]
  B --> D[投放目标与出价管理]
  B --> E[广告及素材策略]
  C --> F[Google广告算法]
  D --> F
  E --> F
  C --> G[Meta广告算法]
  D --> G
  E --> G
  C --> H[其他合规渠道算法]
  D --> H
  E --> H
  F --> I[客户进入银行]
  G --> I
  H --> I`;

test("renderMermaidSvg renders Chinese flowchart in both light and dark themes and caches output", async () => {
  const light = await renderMermaidSvg(BANK_FLOWCHART, { isDark: false, sanitize: false });
  assert.equal(light.label, "流程图");
  assert.ok(light.width > 0 && light.height > 0);
  assert.match(light.svg, /<svg\b/);
  assert.match(light.svg, /银行经营目标/);
  assert.match(light.svg, /AI量化增长系统/);
  assert.match(light.svg, /客户进入银行/);

  const cachedLight = getCachedMermaidSvg(BANK_FLOWCHART, false);
  assert.equal(cachedLight?.svg, light.svg);

  const dark = await renderMermaidSvg(BANK_FLOWCHART, { isDark: true, sanitize: false });
  assert.equal(dark.label, "流程图");
  assert.match(dark.svg, /银行经营目标/);
  assert.notEqual(dark.svg, light.svg);
});

test("renderMermaidSvg supports sequence diagrams and Chinese type labels", async () => {
  const seq = `sequenceDiagram
  用户->>手机PWA: 打开流程图
  手机PWA->>渲染引擎: 解析 Mermaid
  渲染引擎-->>手机PWA: 返回交互矢量图`;
  const rendered = await renderMermaidSvg(seq, { isDark: false, sanitize: false });
  assert.equal(rendered.label, "时序图");
  assert.match(rendered.svg, /手机PWA/);
  assert.equal(formatMermaidTypeLabel("stateDiagram"), "状态图");
  assert.equal(formatMermaidTypeLabel("erDiagram"), "ER 关系图");
  assert.equal(formatMermaidTypeLabel("unknown"), "可视化图表");
});

test("splitStableMarkdown never splits inside a multiline mermaid fence", () => {
  const md = [
    "下面是整体结构说明，这段先铺垫到足够长度以便触发稳定分段逻辑。" + "说明内容".repeat(50),
    "```mermaid\n" + BANK_FLOWCHART + "\n```",
    "图表之后继续总结银行经营决策系统的落地步骤。" + "总结内容".repeat(50)
  ].join("\n\n");

  const pieces = splitStableMarkdown(md);
  assert.equal(pieces.join(""), md);
  const mermaidPiece = pieces.find((p) => p.includes("```mermaid"));
  assert.ok(mermaidPiece, "mermaid fence should exist in one intact piece");
  assert.equal(mermaidPiece.includes("H --> I"), true);
  assert.equal(mermaidPiece.includes("```"), true);
});

test("MarkdownView source supports mermaid diagram cards, zoom lightbox, and sw.js bumps to v81+", () => {
  const mvSource = fs.readFileSync(
    fileURLToPath(new URL("../src/components/MarkdownView.tsx", import.meta.url)),
    "utf8"
  );
  assert.match(mvSource, /data-mermaid-block/);
  assert.match(mvSource, /data-mermaid-zoom/);
  assert.match(mvSource, /data-mermaid-toggle/);
  assert.match(mvSource, /acquireTopOverlay\("lightbox"\)/);

  const swSource = fs.readFileSync(
    fileURLToPath(new URL("../public/sw.js", import.meta.url)),
    "utf8"
  );
  const swMatch = swSource.match(/const CACHE_NAME = "agy-link-shell-v(\d+)";/);
  assert.ok(swMatch && Number(swMatch[1]) >= 81);
});
