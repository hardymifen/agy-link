import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UsageCollector, scanLogLines } from "../usage-collector.js";

const tokenLine = (ts: string, input: number, output: number) =>
  JSON.stringify({
    timestamp: ts,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: 0 } }
    }
  });

function newCollector(codexHome: string, brainDir: string, scanWaitMs?: number) {
  return new UsageCollector({
    getAgyBin: () => "agy",
    getBrainDir: () => brainDir,
    getAvailableModels: () => [],
    getCodexStatus: () => ({ installed: true, configuredModel: "gpt-test" }) as never,
    codexHome,
    execUsage: async () => "{}",
    scanWaitMs
  });
}

test("scanLogLines reads in pieces, skips oversized lines and resumes from an offset", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-scan-"));
  try {
    const file = path.join(tmp, "log.jsonl");
    const small = (i: number) => JSON.stringify({ kind: "KEEP", i, pad: "中文".repeat(40) });
    const huge = JSON.stringify({ kind: "KEEP", blob: "x".repeat(9 * 1024 * 1024) });
    // Enough lines to span several read chunks, with a line that straddles chunk boundaries.
    const lines: string[] = [];
    for (let i = 0; i < 6000; i += 1) lines.push(i % 3 === 0 ? small(i) : JSON.stringify({ kind: "DROP", i }));
    lines.splice(3000, 0, huge);
    fs.writeFileSync(file, lines.join("\n") + "\n");

    const seen: number[] = [];
    const end = await scanLogLines(file, 0, ['"KEEP"'], (line) => {
      seen.push((JSON.parse(line) as { i: number }).i);
    });
    assert.equal(end, fs.statSync(file).size);
    assert.equal(seen.length, 2000, "every wanted line, and not the oversized one");
    assert.deepEqual(seen.slice(0, 3), [0, 3, 6]);
    assert.equal(seen[seen.length - 1], 5997);

    // Appended later: a whole line, then one that is still being written.
    fs.appendFileSync(file, small(7000) + "\n" + '{"kind":"KEEP","i":7001,"pad":"half');
    const later: number[] = [];
    const end2 = await scanLogLines(file, end, ['"KEEP"'], (line) => {
      later.push((JSON.parse(line) as { i: number }).i);
    });
    assert.deepEqual(later, [7000]);
    assert.ok(end2 < fs.statSync(file).size, "the unfinished line is left for the next scan");
    fs.appendFileSync(file, '"}');
    const last: number[] = [];
    const end3 = await scanLogLines(file, end2, ['"KEEP"'], (line) => {
      last.push((JSON.parse(line) as { i: number }).i);
    });
    assert.deepEqual(last, [7001], "a complete last line counts even without a newline");
    assert.equal(end3, fs.statSync(file).size);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("usage keeps counting a growing Codex log without reading it again from the start", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-"));
  try {
    const codexHome = path.join(tmp, "codex");
    const brainDir = path.join(tmp, "brain");
    const dir = path.join(codexHome, "sessions", "2026", "12");
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(brainDir, { recursive: true });
    const file = path.join(dir, "rollout-a.jsonl");
    const now = new Date().toISOString();
    // A line far larger than any usage record (an inlined image) sits in the middle.
    const image = JSON.stringify({ type: "response_item", payload: { image: "A".repeat(9 * 1024 * 1024) } });
    fs.writeFileSync(file, [tokenLine(now, 100, 10), image, tokenLine(now, 250, 30)].join("\n") + "\n");

    const collector = newCollector(codexHome, brainDir);
    let report = await collector.getUsage();
    assert.equal(report.localScanPending, undefined);
    assert.equal(report.windows.month.totalCalls, 2);
    assert.equal(report.windows.month.inputTokens, 250, "totals are cumulative in the log");
    assert.equal(report.windows.month.outputTokens, 30);

    // The log grows: only the new part is read, and the running totals carry on from before.
    const priv = collector as unknown as { fileCache: Map<string, { offset: number }> };
    const offsetBefore = priv.fileCache.get(file)!.offset;
    assert.equal(offsetBefore, fs.statSync(file).size);
    fs.appendFileSync(file, tokenLine(now, 400, 45) + "\n");
    fs.utimesSync(file, new Date(), new Date(Date.now() + 2000));
    report = await collector.getUsage();
    assert.equal(report.windows.month.totalCalls, 3);
    assert.equal(report.windows.month.inputTokens, 400);
    assert.equal(report.windows.month.outputTokens, 45);
    assert.equal(priv.fileCache.get(file)!.offset, fs.statSync(file).size);

    // Replaced by a shorter file: counted afresh rather than added on top.
    fs.writeFileSync(file, tokenLine(now, 7, 1) + "\n");
    report = await collector.getUsage();
    assert.equal(report.windows.month.totalCalls, 1);
    assert.equal(report.windows.month.inputTokens, 7);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a slow scan does not hold the answer back: it is flagged as incomplete and completes later", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-"));
  try {
    const codexHome = path.join(tmp, "codex");
    const brainDir = path.join(tmp, "brain");
    const dir = path.join(codexHome, "sessions");
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(brainDir, { recursive: true });
    fs.writeFileSync(path.join(dir, "rollout-b.jsonl"), tokenLine(new Date().toISOString(), 50, 5) + "\n");

    const collector = newCollector(codexHome, brainDir, 20);
    // Stand in for a log that takes a while to read.
    const slow = collector as unknown as { runScan: () => Promise<void> };
    const realScan = slow.runScan.bind(collector);
    slow.runScan = async () => {
      await new Promise((r) => setTimeout(r, 200));
      await realScan();
    };
    const first = await collector.getUsage();
    assert.equal(first.localScanPending, true);
    assert.equal(first.windows.month.totalCalls, 0);
    await collector.whenScanned();
    const second = await collector.getUsage();
    assert.equal(second.windows.month.totalCalls, 1);
    assert.equal(second.windows.month.inputTokens, 50);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
