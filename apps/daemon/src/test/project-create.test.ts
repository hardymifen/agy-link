import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertSafePath, WorkspaceService } from "../workspace.js";
import { BrainWatcher } from "../brain-watcher.js";
import { DaemonRuntime } from "../daemon-runtime.js";

test("assertSafePath resolves non-existent targets via real ancestor and normalizes Windows drive case", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-safe-path-"));
  const rootDir = path.join(tmp, "WorkRoot");
  fs.mkdirSync(rootDir, { recursive: true });
  const realRoot = fs.realpathSync(rootDir);

  try {
    const newChild = path.join(realRoot, "NewProj", "sub.txt");
    const safeNew = assertSafePath(newChild, [realRoot]);
    assert.equal(safeNew, path.join(realRoot, "NewProj", "sub.txt"));

    if (process.platform === "win32") {
      const flippedDrive =
        realRoot[0] === realRoot[0].toUpperCase()
          ? realRoot[0].toLowerCase() + realRoot.slice(1)
          : realRoot[0].toUpperCase() + realRoot.slice(1);
      const safeFlipped = assertSafePath(path.join(flippedDrive, "a.md"), [realRoot]);
      assert.equal(safeFlipped.toLowerCase(), path.join(realRoot, "a.md").toLowerCase());
    }

    assert.throws(
      () => assertSafePath(path.join(realRoot, "..", "outside.txt"), [realRoot]),
      /outside workspaceRoots/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WorkspaceService.createProjectDirectory validates parent roots, folder names, and idempotency", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mkdir-proj-"));
  const parent = path.join(tmp, "Work");
  const outside = path.join(tmp, "Outside");
  fs.mkdirSync(parent, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const realParent = fs.realpathSync(parent);

  try {
    const ws = new WorkspaceService(() => [realParent]);

    const first = ws.createProjectDirectory(realParent, "Alpha 项目");
    assert.equal(first.created, true);
    assert.equal(first.path, path.join(realParent, "Alpha 项目"));
    assert.equal(fs.statSync(first.path).isDirectory(), true);

    const second = ws.createProjectDirectory(realParent, "Alpha 项目");
    assert.equal(second.created, false);
    assert.equal(second.path, first.path);

    const fileConflict = path.join(realParent, "plain-file");
    fs.writeFileSync(fileConflict, "not a dir", "utf8");
    assert.throws(() => ws.createProjectDirectory(realParent, "plain-file"), /file with that name/i);

    for (const bad of ["", "   ", ".", "..", "a/b", "a\\b", "foo..bar", ".ssh", ".env", "CON", "bad."]) {
      assert.throws(() => ws.createProjectDirectory(realParent, bad));
    }

    assert.throws(
      () => ws.createProjectDirectory(outside, "Sneaky"),
      /outside workspaceRoots/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BrainWatcher.registerProjectConfig creates and deduplicates project metadata cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bw-proj-"));
  const brainDir = path.join(tmp, ".gemini", "antigravity", "brain");
  const projectsDir = path.join(tmp, ".gemini", "config", "projects");
  const projDir =
    process.platform === "win32"
      ? path.join(tmp, "Work", "DemoApp")
      : `/Users/example/Work/${path.basename(tmp)}/DemoApp`;
  fs.mkdirSync(brainDir, { recursive: true });
  if (process.platform === "win32") {
    fs.mkdirSync(projDir, { recursive: true });
  }

  try {
    const bw = new BrainWatcher(brainDir, projectsDir);
    const created = bw.registerProjectConfig(projDir, "DemoApp");
    assert.ok(created.projectId);
    assert.equal(created.projectName, "DemoApp");

    const listed = bw.listProjects();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.projectId, created.projectId);

    const second = bw.registerProjectConfig(projDir, "OtherName");
    assert.equal(second.projectId, created.projectId);
    assert.equal(bw.listProjects().length, 1);

    const matched = bw.getProjectForPath(projDir);
    assert.equal(matched?.projectId, created.projectId);

    if (process.platform === "win32") {
      const known = bw.getKnownProjectPaths();
      const realProj = fs.realpathSync(projDir).toLowerCase();
      assert.equal(
        known.some((p) => p.toLowerCase() === realProj),
        true
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DaemonRuntime project.create creates directory, registers project, and exposes projectParentRoots", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-rt-proj-"));
  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  const homeDir = path.join(tmp, "home");
  const geminiBrainDir = path.join(tmp, "gemini", "antigravity", "brain");
  const parentRoot = path.join(tmp, "WorkRoot");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(geminiBrainDir, { recursive: true });
  fs.mkdirSync(parentRoot, { recursive: true });
  const realParent = fs.realpathSync(parentRoot);

  fs.writeFileSync(
    path.join(homeDir, "config.json"),
    JSON.stringify({
      relayUrl: "ws://127.0.0.1:1/ws",
      agyBin: "agy",
      workspaceRoots: [realParent],
      defaultCwd: realParent,
      defaultExecPolicy: "auto"
    }),
    "utf8"
  );

  process.env.AGY_BRAIN_DIR = geminiBrainDir;
  const runtime = new DaemonRuntime(homeDir);
  try {
    await runtime.start({ disableAcp: true });
    const priv = runtime as unknown as {
      dispatchRpc: (m: string, p: Record<string, unknown>) => Promise<unknown>;
    };

    const info = (await priv.dispatchRpc("device.info", {})) as {
      projectParentRoots?: string[];
      workspaceRoots: string[];
    };
    assert.ok(info.projectParentRoots?.includes(realParent));

    const created = (await priv.dispatchRpc("project.create", {
      parentDir: realParent,
      name: "NewProjectOne"
    })) as {
      projectId: string;
      projectName: string;
      projectPath: string;
      workspaceRoots: string[];
      created: boolean;
    };
    assert.equal(created.created, true);
    assert.equal(created.projectName, "NewProjectOne");
    assert.equal(created.projectPath, path.join(realParent, "NewProjectOne"));
    assert.equal(fs.statSync(created.projectPath).isDirectory(), true);
    assert.ok(created.workspaceRoots.some((r) => r === created.projectPath || r === realParent));
  } finally {
    await runtime.stop();
    if (prevBrainDir === undefined) {
      delete process.env.AGY_BRAIN_DIR;
    } else {
      process.env.AGY_BRAIN_DIR = prevBrainDir;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
