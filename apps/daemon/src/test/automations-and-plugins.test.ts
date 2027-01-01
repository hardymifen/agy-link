import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutomationManager, computeNextRunAt } from "../automations.js";
import { listInstalledPlugins, toggleInstalledPlugin } from "../plugins-manager.js";
import { WorkspaceService } from "../workspace.js";

test("computeNextRunAt handles interval and daily schedules accurately", () => {
  const base = new Date(2027, 0, 1, 8, 30, 0, 0).getTime();
  const intervalNext = computeNextRunAt(
    { enabled: true, scheduleKind: "interval", intervalMinutes: 30 },
    base
  );
  assert.equal(intervalNext, base + 30 * 60_000);

  const dailySameDay = computeNextRunAt(
    { enabled: true, scheduleKind: "daily", dailyTime: "09:15" },
    base
  );
  assert.equal(dailySameDay, new Date(2027, 0, 1, 9, 15, 0, 0).getTime());

  const dailyNextDay = computeNextRunAt(
    { enabled: true, scheduleKind: "daily", dailyTime: "07:00" },
    base
  );
  assert.equal(dailyNextDay, new Date(2027, 0, 2, 7, 0, 0, 0).getTime());

  const disabled = computeNextRunAt(
    { enabled: false, scheduleKind: "interval", intervalMinutes: 30 },
    base
  );
  assert.equal(disabled, undefined);
});

test("AutomationManager persists CRUD, guards concurrent runs, redacts secrets, and tracks unread", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-auto-test-"));
  const filePath = path.join(tmp, "automations.json");
  let releaseExec!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseExec = resolve;
  });

  try {
    const finished: string[] = [];
    const mgr = new AutomationManager({
      filePath,
      executor: async () => {
        await gate;
        return {
          sessionId: "sess-auto-1",
          summary: "巡检正常，发现测试 token ghp_1234567890123456789012345 已处理"
        };
      },
      onRunFinished: (run) => finished.push(run.id)
    });

    const task = mgr.save({
      name: "晨间日志巡检",
      prompt: "检查昨夜异常日志",
      cwd: tmp,
      scheduleKind: "daily",
      dailyTime: "09:00",
      enabled: true
    });
    assert.ok(task.id.startsWith("auto_"));

    const p1 = mgr.runNow(task.id);
    await assert.rejects(() => mgr.runNow(task.id), /正在运行中/);
    releaseExec();
    const run = await p1;
    assert.equal(run.status, "success");
    assert.doesNotMatch(run.summary, /ghp_1234567890/);
    assert.match(run.summary, /\[REDACTED\]/);
    assert.equal(finished.length, 1);

    assert.equal(mgr.list().unreadCount, 1);
    mgr.markRun(run.id, { accepted: true });
    assert.equal(mgr.list().unreadCount, 0);

    // Reload persistence check
    const mgr2 = new AutomationManager({
      filePath,
      executor: async () => ({ summary: "noop" })
    });
    const list2 = mgr2.list();
    assert.equal(list2.tasks.length, 1);
    assert.equal(list2.runs.length, 1);
    assert.equal(list2.runs[0]?.accepted, true);

    mgr2.toggle(task.id, false);
    assert.equal(mgr2.list().tasks[0]?.enabled, false);
    assert.equal(mgr2.remove(task.id), true);
    assert.equal(mgr2.list().tasks.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("plugins-manager lists counts, toggles atomically preserving other keys, and blocks traversal", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-plugins-test-"));
  const pDir = path.join(tmp, "plugins", "demo-plugin");
  fs.mkdirSync(path.join(pDir, "skills", "s1"), { recursive: true });
  fs.mkdirSync(path.join(pDir, "agents"), { recursive: true });
  fs.writeFileSync(path.join(pDir, "skills", "s1", "SKILL.md"), "# skill\n");
  fs.writeFileSync(path.join(pDir, "agents", "a1.md"), "# agent\n");
  fs.writeFileSync(
    path.join(pDir, "plugin.json"),
    JSON.stringify({ name: "Demo Plugin", description: "Helpful plugin", version: "1.2.3" })
  );
  fs.writeFileSync(
    path.join(tmp, "config.json"),
    JSON.stringify({
      userSettings: { keepMe: true },
      plugins: { "demo-plugin": { installedFrom: "local" } }
    })
  );

  try {
    const items = listInstalledPlugins(tmp);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.name, "Demo Plugin");
    assert.equal(items[0]?.enabled, true);
    assert.equal(items[0]?.skillCount, 1);
    assert.equal(items[0]?.agentCount, 1);

    const toggled = toggleInstalledPlugin("demo-plugin", false, tmp);
    assert.equal(toggled.enabled, false);
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, "config.json"), "utf8"));
    assert.equal(saved.userSettings.keepMe, true);
    assert.equal(saved.plugins["demo-plugin"].installedFrom, "local");
    assert.equal(saved.plugins["demo-plugin"].enabled, false);

    assert.throws(() => toggleInstalledPlugin("../evil", false, tmp), /不合法/);

    // Malformed config.json must fail closed and preserve original bytes
    fs.writeFileSync(path.join(tmp, "config.json"), "{not-valid-json");
    assert.throws(() => toggleInstalledPlugin("demo-plugin", true, tmp), /格式异常|读取电脑端配置文件失败/);
    assert.equal(fs.readFileSync(path.join(tmp, "config.json"), "utf8"), "{not-valid-json");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AutomationManager replaces interrupted placeholder summary on recovery", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-auto-recover-"));
  const filePath = path.join(tmp, "automations.json");
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: "auto_1",
          name: "Interrupted",
          prompt: "check",
          cwd: tmp,
          scheduleKind: "daily",
          dailyTime: "09:00",
          enabled: true,
          createdAt: 1,
          updatedAt: 1,
          lastStatus: "running"
        }
      ],
      runs: [
        {
          id: "run_1",
          automationId: "auto_1",
          automationName: "Interrupted",
          cwd: tmp,
          prompt: "check",
          startedAt: 1,
          status: "running",
          summary: "正在后台执行巡检…",
          read: false
        }
      ]
    })
  );
  try {
    const mgr = new AutomationManager({ filePath, executor: async () => ({ summary: "ok" }) });
    const list = mgr.list();
    assert.equal(list.tasks[0]?.lastStatus, "idle");
    assert.equal(list.runs[0]?.status, "error");
    assert.match(list.runs[0]?.summary || "", /中断/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WorkspaceService.gitCloneRepo rejects unsafe URLs and invalid target folder names", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-clone-test-"));
  const ws = new WorkspaceService(() => [tmp]);
  try {
    await assert.rejects(() => ws.gitCloneRepo(tmp, "-u/tmp/evil"), /不合法/);
    await assert.rejects(() => ws.gitCloneRepo(tmp, "file:///etc/passwd"), /HTTPS|SSH/);
    await assert.rejects(
      () => ws.gitCloneRepo(tmp, "https://github.com/org/repo.git", { folderName: "../escape" }),
      /不合法/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
