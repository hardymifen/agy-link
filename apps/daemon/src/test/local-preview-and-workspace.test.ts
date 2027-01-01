import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fetchLocalPreview } from "../local-preview.js";
import { WorkspaceService } from "../workspace.js";

test("fetchLocalPreview rejects non-loopback URLs", async () => {
  const res = await fetchLocalPreview("https://example.com/");
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, "invalid_url");
  assert.ok(res.errorMessage);
});

test("fetchLocalPreview blocks cross-origin redirect out of loopback", async () => {
  const mockFetch: typeof fetch = async () =>
    new Response(null, {
      status: 302,
      headers: { location: "https://evil.example/login" }
    });
  const res = await fetchLocalPreview("http://127.0.0.1:3000/", mockFetch);
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, "cross_origin_redirect");
});

test("fetchLocalPreview inlines same-origin CSS, strips HMR scripts, and flags hasHmrOrWs", async () => {
  const mockFetch: typeof fetch = async (input) => {
    const u = String(input);
    if (u === "http://127.0.0.1:5173/") {
      return new Response(
        `<!doctype html><html><head><link rel="stylesheet" href="/app.css"><script type="module" src="/@vite/client"></script></head><body><h1>Hello</h1></body></html>`,
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
      );
    }
    if (u === "http://127.0.0.1:5173/app.css") {
      return new Response("body{color:green}", {
        status: 200,
        headers: { "content-type": "text/css" }
      });
    }
    return new Response("not found", { status: 404 });
  };
  const res = await fetchLocalPreview("http://127.0.0.1:5173/", mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.hasHmrOrWs, true);
  assert.match(res.html, /body\{color:green\}/);
  assert.doesNotMatch(res.html, /@vite\/client/);
  assert.match(res.html, /agy-local-preview-nav/);
});

test("fetchLocalPreview classifies ECONNREFUSED and HTTP 500 cleanly", async () => {
  const refusedFetch: typeof fetch = async () => {
    const err = new Error("fetch failed");
    (err as Error & { cause?: Error }).cause = new Error("connect ECONNREFUSED 127.0.0.1:9999");
    throw err;
  };
  const refused = await fetchLocalPreview("http://127.0.0.1:9999/", refusedFetch);
  assert.equal(refused.ok, false);
  assert.equal(refused.errorCode, "connection_refused");

  const errFetch: typeof fetch = async () =>
    new Response("boom", { status: 500, headers: { "content-type": "text/plain" } });
  const httpErr = await fetchLocalPreview("http://127.0.0.1:3000/", errFetch);
  assert.equal(httpErr.ok, false);
  assert.equal(httpErr.errorCode, "http_error");
  assert.equal(httpErr.status, 500);
});

test("WorkspaceService previews PDF and video files as base64 with correct kinds", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ws-media-"));
  try {
    const pdfPath = path.join(tmp, "sample.pdf");
    const mp4Path = path.join(tmp, "clip.mp4");
    fs.writeFileSync(pdfPath, Buffer.from("%PDF-1.4\n%fake\n"));
    fs.writeFileSync(mp4Path, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));

    const ws = new WorkspaceService(() => [tmp]);
    const pdfPreview = ws.previewFile(pdfPath);
    assert.equal(pdfPreview.kind, "pdf");
    assert.equal(pdfPreview.mimeType, "application/pdf");
    assert.equal(pdfPreview.isBase64, true);
    assert.ok(pdfPreview.content.length > 0);

    const videoPreview = ws.previewFile(mp4Path);
    assert.equal(videoPreview.kind, "video");
    assert.equal(videoPreview.mimeType, "video/mp4");
    assert.equal(videoPreview.isBase64, true);
    assert.ok(videoPreview.content.length > 0);

    const bigPdfPath = path.join(tmp, "big.pdf");
    fs.writeFileSync(bigPdfPath, Buffer.alloc(8 * 1024 * 1024 + 16));
    assert.throws(() => ws.previewFile(bigPdfPath), /8MB/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WorkspaceService discovers rules, browses dirs, creates worktree, and switches branch", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ws-git-"));
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(repoDir, "AGENTS.md"), "# Test rules\n");
    fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

    const ws = new WorkspaceService(() => [tmp]);

    const rules = ws.listRules(repoDir);
    assert.ok(rules.some((r) => r.name === "AGENTS.md" && r.scope === "project"));

    const browse = await ws.browseDirectories(repoDir, { showHidden: false });
    assert.equal(browse.isGitRepo, true);
    assert.equal(browse.currentBranch, "main");
    assert.ok(browse.branches.includes("main"));

    // Create an isolated worktree on a new branch
    const wt = await ws.gitCreateWorktree(repoDir, "main", "feat/mobile-test");
    assert.equal(wt.branch, "feat/mobile-test");
    assert.ok(fs.existsSync(wt.path));
    // Clean up worktree dir before removing tmp
    execFileSync("git", ["worktree", "remove", "--force", wt.path], { cwd: repoDir });

    // Switching to an existing branch works; uncommitted change blocks checkout cleanly
    execFileSync("git", ["checkout", "-b", "other"], { cwd: repoDir });
    const switched = await ws.gitCheckoutBranch(repoDir, "main");
    assert.equal(switched.branch, "main");

    fs.writeFileSync(path.join(repoDir, "README.md"), "dirty\n");
    execFileSync("git", ["checkout", "-b", "dirty-target"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "README.md"), "dirty2\n");
    const dirtyFile = path.join(repoDir, "conflict.txt");
    fs.writeFileSync(dirtyFile, "v1\n");
    execFileSync("git", ["add", "conflict.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "add conflict"], { cwd: repoDir });
    fs.writeFileSync(dirtyFile, "modified\n");
    await assert.rejects(
      () => ws.gitCheckoutBranch(repoDir, "main"),
      /未提交|修改|请先/
    );

    // When only repoDir itself is allowed, worktree falls back cleanly to repoDir/.worktrees/
    const repoOnlyWs = new WorkspaceService(() => [repoDir]);
    const nestedWt = await repoOnlyWs.gitCreateWorktree(repoDir, "main", "feat/nested-wt");
    assert.ok(nestedWt.path.includes(".worktrees"));
    assert.ok(fs.existsSync(nestedWt.path));
    execFileSync("git", ["worktree", "remove", "--force", nestedWt.path], { cwd: repoDir });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
