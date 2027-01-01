import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { InstalledPluginItem } from "@agy-link/protocol";

export function defaultGeminiConfigRoot(): string {
  return path.join(os.homedir(), ".gemini", "config");
}

function readJsonObject(filePath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function countSkillsAndAgents(pluginDir: string): { skillCount: number; agentCount: number } {
  let skillCount = 0;
  let agentCount = 0;
  const skillsDir = path.join(pluginDir, "skills");
  if (fs.existsSync(skillsDir)) {
    try {
      for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (fs.existsSync(path.join(skillsDir, ent.name, "SKILL.md"))) {
          skillCount += 1;
        }
      }
    } catch {
      // ignore
    }
  }
  const agentsDir = path.join(pluginDir, "agents");
  if (fs.existsSync(agentsDir)) {
    try {
      for (const ent of fs.readdirSync(agentsDir, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.endsWith(".md")) {
          agentCount += 1;
        }
      }
    } catch {
      // ignore
    }
  }
  return { skillCount, agentCount };
}

function isValidPluginId(pluginId: string): boolean {
  return (
    Boolean(pluginId) &&
    pluginId !== "." &&
    pluginId !== ".." &&
    !/[\\/\0]/.test(pluginId) &&
    /^[A-Za-z0-9._-]+$/.test(pluginId)
  );
}

export function listInstalledPlugins(configRoot = defaultGeminiConfigRoot()): InstalledPluginItem[] {
  const pluginsDir = path.join(configRoot, "plugins");
  if (!fs.existsSync(pluginsDir)) return [];

  const configPath = path.join(configRoot, "config.json");
  const configObj = readJsonObject(configPath);
  const pluginStates =
    configObj.plugins && typeof configObj.plugins === "object" && !Array.isArray(configObj.plugins)
      ? (configObj.plugins as Record<string, Record<string, unknown> | undefined>)
      : {};

  const out: InstalledPluginItem[] = [];
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    const id = ent.name;
    const dirPath = path.join(pluginsDir, id);
    const meta = readJsonObject(path.join(dirPath, "plugin.json"));
    const { skillCount, agentCount } = countSkillsAndAgents(dirPath);
    const cfgEntry = pluginStates[id];
    const enabled = cfgEntry?.enabled !== false;
    const name = typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : id;
    const description =
      typeof meta.description === "string" ? meta.description.trim().slice(0, 200) : "";
    const version =
      typeof meta.version === "string" && meta.version.trim() ? meta.version.trim() : undefined;

    out.push({
      id,
      name,
      description,
      source: "gemini",
      enabled,
      canToggle: true,
      skillCount,
      agentCount,
      version
    });
  }

  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function readJsonObjectStrict(filePath: string): {
  data: Record<string, unknown>;
  mode?: number;
} {
  if (!fs.existsSync(filePath)) {
    return { data: {} };
  }
  const stat = fs.statSync(filePath);
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("电脑端插件配置文件格式异常，已拒绝覆盖写入");
  }
  return { data: parsed as Record<string, unknown>, mode: stat.mode & 0o777 };
}

export function toggleInstalledPlugin(
  pluginId: string,
  enabled: boolean,
  configRoot = defaultGeminiConfigRoot()
): InstalledPluginItem {
  const id = pluginId.trim();
  if (!isValidPluginId(id)) {
    throw new Error("插件标识不合法");
  }
  const pluginDir = path.join(configRoot, "plugins", id);
  if (!fs.existsSync(pluginDir) || !fs.statSync(pluginDir).isDirectory()) {
    throw new Error("未找到该已安装插件");
  }

  const configPath = path.join(configRoot, "config.json");
  let loaded: { data: Record<string, unknown>; mode?: number };
  try {
    loaded = readJsonObjectStrict(configPath);
  } catch (err) {
    throw new Error(
      err instanceof Error && /格式异常/.test(err.message)
        ? err.message
        : "读取电脑端配置文件失败，已拒绝覆盖写入"
    );
  }
  const configObj = loaded.data;
  const pluginsObj =
    configObj.plugins && typeof configObj.plugins === "object" && !Array.isArray(configObj.plugins)
      ? { ...(configObj.plugins as Record<string, unknown>) }
      : {};
  const existingEntry =
    pluginsObj[id] && typeof pluginsObj[id] === "object" && !Array.isArray(pluginsObj[id])
      ? { ...(pluginsObj[id] as Record<string, unknown>) }
      : {};
  existingEntry.enabled = Boolean(enabled);
  pluginsObj[id] = existingEntry;
  configObj.plugins = pluginsObj;

  fs.mkdirSync(configRoot, { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(configObj, null, 2), {
    encoding: "utf8",
    mode: loaded.mode ?? 0o600
  });
  fs.renameSync(tmpPath, configPath);

  const updated = listInstalledPlugins(configRoot).find((p) => p.id === id);
  if (!updated) throw new Error("更新插件状态后读取失败");
  return updated;
}
