import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SlashCommandItem } from "@agy-link/protocol";

function parseFrontmatter(content: string): { name?: string; description?: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const yaml = match[1];
  const nameMatch = yaml.match(/^name:\s*(.+)$/m);
  const descMatch = yaml.match(/^description:\s*(.+)$/m);
  return {
    name: nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, "") : undefined,
    description: descMatch
      ? descMatch[1].trim().replace(/^["']|["']$/g, "")
      : undefined
  };
}

function isDirEntry(parentDir: string, ent: fs.Dirent): boolean {
  if (ent.isDirectory()) return true;
  if (!ent.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(parentDir, ent.name)).isDirectory();
  } catch {
    return false;
  }
}

function isFileEntry(parentDir: string, ent: fs.Dirent): boolean {
  if (ent.isFile()) return true;
  if (!ent.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(parentDir, ent.name)).isFile();
  } catch {
    return false;
  }
}

function scanSkillDir(
  dir: string,
  source: "skill" | "plugin",
  out: Map<string, SlashCommandItem>
): void {
  if (!fs.existsSync(dir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (!isDirEntry(dir, ent)) continue;
    const skillMd = path.join(dir, ent.name, "SKILL.md");
    if (!fs.existsSync(skillMd)) continue;
    try {
      const content = fs.readFileSync(skillMd, "utf8").slice(0, 2048);
      const fm = parseFrontmatter(content);
      const name = fm.name || ent.name;
      if (!out.has(name)) {
        out.set(name, {
          name,
          description: fm.description || `${source} command`,
          source
        });
      }
    } catch {
      // ignore unreadable skill
    }
  }
}

export const BUILTIN_SLASH_COMMANDS: SlashCommandItem[] = [
  {
    name: "grill-me",
    description: "交互式深度访谈，逐一追问澄清需求与设计决策",
    source: "builtin"
  },
  {
    name: "btw",
    description: "旁路快问：不打断当前运行任务，立即并行开启分支快问快答",
    source: "builtin"
  },
  {
    name: "plan",
    description: "复杂任务先制定分步计划，确认后再执行",
    source: "builtin"
  },
  {
    name: "goal",
    description: "长程深度执行模式，持续推进直至目标完全达成",
    source: "builtin"
  },
  {
    name: "boost",
    description: "深度思考、战略规划、多视角分析与严格验证",
    source: "builtin"
  },
  {
    name: "compact",
    description: "压缩并摘要当前对话上下文，释放上下文窗口",
    source: "builtin"
  },
  {
    name: "browser",
    description: "调用内置浏览器执行网页浏览与交互任务",
    source: "builtin"
  },
  {
    name: "schedule",
    description: "设置定时或周期性自动执行任务",
    source: "builtin"
  },
  {
    name: "teamwork",
    description: "组织多代理团队协作完成大型项目",
    source: "builtin"
  },
  {
    name: "learn",
    description: "将本次纠正或经验沉淀持久化到后续任务",
    source: "builtin"
  },
  {
    name: "swarm",
    description: "启动多 Agent 协作蜂群看板",
    source: "builtin"
  }
];

function scanMarkdownCommandsDir(
  dir: string,
  source: "skill" | "plugin",
  out: Map<string, SlashCommandItem>
): void {
  if (!fs.existsSync(dir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (!isFileEntry(dir, ent) || !ent.name.endsWith(".md")) continue;
    const baseName = ent.name.slice(0, -3).trim();
    if (!baseName) continue;
    try {
      const content = fs.readFileSync(path.join(dir, ent.name), "utf8").slice(0, 2048);
      const fm = parseFrontmatter(content);
      const name = fm.name || baseName;
      if (!out.has(name)) {
        out.set(name, {
          name,
          description: fm.description || `${source} workflow`,
          source
        });
      }
    } catch {
      // ignore unreadable command file
    }
  }
}

export function scanInstalledSkills(
  geminiDir = path.join(os.homedir(), ".gemini"),
  cwd?: string
): SlashCommandItem[] {
  const map = new Map<string, SlashCommandItem>();

  for (const cmd of BUILTIN_SLASH_COMMANDS) {
    map.set(cmd.name, cmd);
  }

  // Project-scoped skills & workflows take precedence over global skills when names collide
  const cleanCwd = typeof cwd === "string" ? cwd.trim() : "";
  if (cleanCwd && fs.existsSync(cleanCwd)) {
    scanSkillDir(path.join(cleanCwd, ".gemini", "skills"), "skill", map);
    scanSkillDir(path.join(cleanCwd, ".agent", "skills"), "skill", map);
    scanSkillDir(path.join(cleanCwd, ".agents", "skills"), "skill", map);
    scanMarkdownCommandsDir(path.join(cleanCwd, ".gemini", "commands"), "skill", map);
    scanMarkdownCommandsDir(path.join(cleanCwd, ".gemini", "workflows"), "skill", map);
    scanMarkdownCommandsDir(path.join(cleanCwd, ".agent", "workflows"), "skill", map);
  }

  scanSkillDir(path.join(geminiDir, "config", "skills"), "skill", map);
  scanSkillDir(path.join(geminiDir, "skills"), "skill", map);
  scanSkillDir(path.join(geminiDir, "antigravity", "builtin", "skills"), "skill", map);
  scanSkillDir(path.join(geminiDir, "antigravity", "builtin", "contrib", "skills"), "skill", map);
  scanMarkdownCommandsDir(path.join(geminiDir, "antigravity", "global_workflows"), "skill", map);
  scanMarkdownCommandsDir(path.join(geminiDir, "config", "commands"), "skill", map);

  const pluginsDir = path.join(geminiDir, "config", "plugins");
  if (fs.existsSync(pluginsDir)) {
    try {
      for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (isDirEntry(pluginsDir, ent)) {
          scanSkillDir(path.join(pluginsDir, ent.name, "skills"), "plugin", map);
          scanMarkdownCommandsDir(path.join(pluginsDir, ent.name, "commands"), "plugin", map);
        }
      }
    } catch {
      // ignore
    }
  }

  const builtins = BUILTIN_SLASH_COMMANDS.map((c) => map.get(c.name)!);
  const builtinSet = new Set(BUILTIN_SLASH_COMMANDS.map((c) => c.name));
  const others = Array.from(map.values())
    .filter((c) => !builtinSet.has(c.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  return [...builtins, ...others];
}
