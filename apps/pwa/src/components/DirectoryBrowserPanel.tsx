import { useEffect, useState } from "react";
import {
  ArrowUp,
  ChevronRight,
  Eye,
  EyeOff,
  Folder,
  FolderPlus,
  GitBranch,
  Loader2
} from "lucide-react";
import type { WorkspaceDirBrowseResult } from "@agy-link/protocol";
import type { AgyLinkClient } from "../store/link-client";
import { IOSButton, ListRow, ListSection } from "./ios";

export function DirectoryBrowserPanel({
  client,
  activeDeviceId,
  deviceOnline,
  initialPath,
  onSelectDirectory,
  onToast
}: {
  client: AgyLinkClient | null;
  activeDeviceId: string | null;
  deviceOnline: boolean;
  initialPath: string;
  onSelectDirectory: (dirPath: string, projectId?: string, projectName?: string) => Promise<void> | void;
  onToast?: (msg: string) => void;
}) {
  const [curPath, setCurPath] = useState(initialPath);
  const [showHidden, setShowHidden] = useState(false);
  const [data, setData] = useState<WorkspaceDirBrowseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [mkdirName, setMkdirName] = useState("");
  const [creatingDir, setCreatingDir] = useState(false);

  const [wtOpen, setWtOpen] = useState(false);
  const [wtBase, setWtBase] = useState("");
  const [wtBranch, setWtBranch] = useState("");
  const [creatingWt, setCreatingWt] = useState(false);
  const [switchingBranch, setSwitchingBranch] = useState(false);

  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloneUrl, setCloneUrl] = useState("");
  const [cloneBranch, setCloneBranch] = useState("");
  const [cloneFolder, setCloneFolder] = useState("");
  const [cloningRepo, setCloningRepo] = useState(false);

  async function loadDir(target: string, hidden = showHidden) {
    if (!client || !activeDeviceId || !deviceOnline) return;
    setLoading(true);
    setError(null);
    try {
      const res = await client.call<WorkspaceDirBrowseResult>(
        activeDeviceId,
        "workspace.browseDirs",
        { path: target, showHidden: hidden },
        10_000
      );
      setData(res);
      setCurPath(res.path);
      if (res.currentBranch && res.currentBranch !== "HEAD") {
        setWtBase(res.currentBranch);
      } else if (res.branches[0]) {
        setWtBase(res.branches[0]);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      setError(
        /unknown rpc method/i.test(msg)
          ? "电脑端版本过旧，请先更新电脑端后再浏览目录"
          : msg || "读取目录失败"
      );
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadDir(curPath, showHidden);
  }, [activeDeviceId, deviceOnline, showHidden]);

  async function handleMkdir() {
    if (!client || !activeDeviceId || !mkdirName.trim() || creatingDir) return;
    setCreatingDir(true);
    setError(null);
    try {
      const res = await client.call<{ path: string }>(
        activeDeviceId,
        "workspace.mkdir",
        { parentDir: curPath, name: mkdirName.trim() },
        10_000
      );
      setMkdirName("");
      setMkdirOpen(false);
      await loadDir(res.path, showHidden);
    } catch (err) {
      setError(err instanceof Error ? err.message : "新建文件夹失败");
    } finally {
      setCreatingDir(false);
    }
  }

  async function handleCheckout(branch: string) {
    if (!client || !activeDeviceId || !branch || switchingBranch || branch === data?.currentBranch) {
      return;
    }
    setSwitchingBranch(true);
    setError(null);
    try {
      await client.call(activeDeviceId, "workspace.gitCheckout", { path: curPath, branch }, 12_000);
      onToast?.(`已切换到分支「${branch}」`);
      await loadDir(curPath, showHidden);
    } catch (err) {
      setError(err instanceof Error ? err.message : "切换分支失败");
    } finally {
      setSwitchingBranch(false);
    }
  }

  async function handleCreateWorktree() {
    if (!client || !activeDeviceId || !wtBranch.trim() || creatingWt) return;
    setCreatingWt(true);
    setError(null);
    try {
      const res = await client.call<{
        path: string;
        branch: string;
        projectId?: string;
        projectName?: string;
      }>(
        activeDeviceId,
        "workspace.gitWorktreeAdd",
        { path: curPath, baseBranch: wtBase || data?.currentBranch || "HEAD", newBranch: wtBranch.trim() },
        25_000
      );
      onToast?.(`已创建隔离工作区（分支：${res.branch}）`);
      setWtOpen(false);
      setWtBranch("");
      await onSelectDirectory(res.path, res.projectId, res.projectName);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建隔离工作区失败");
    } finally {
      setCreatingWt(false);
    }
  }

  async function handleCloneRepo() {
    if (!client || !activeDeviceId || !cloneUrl.trim() || cloningRepo) return;
    setCloningRepo(true);
    setError(null);
    try {
      const res = await client.call<{
        path: string;
        repoName: string;
        branch: string;
        projectId?: string;
        projectName?: string;
      }>(
        activeDeviceId,
        "workspace.gitClone",
        {
          parentDir: curPath,
          repoUrl: cloneUrl.trim(),
          branch: cloneBranch.trim() || undefined,
          folderName: cloneFolder.trim() || undefined
        },
        95_000
      );
      onToast?.(`已克隆仓库：${res.repoName}`);
      setCloneOpen(false);
      setCloneUrl("");
      setCloneBranch("");
      setCloneFolder("");
      await onSelectDirectory(res.path, res.projectId, res.projectName);
    } catch (err) {
      setError(err instanceof Error ? err.message : "克隆仓库失败");
    } finally {
      setCloningRepo(false);
    }
  }

  return (
    <div className="space-y-3 pb-2">
      {/* Path + Quick Actions */}
      <div className="px-4 space-y-2">
        <div className="rounded-[10px] bg-[var(--bg-grouped-2)] px-3 py-2 ring-[0.5px] ring-inset ring-[var(--separator)] font-mono text-[12px] text-[var(--label-2)] break-all">
          {curPath}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <IOSButton
            size="sm"
            variant="gray"
            disabled={!data?.canGoUp || loading}
            onClick={() => data?.parentPath && void loadDir(data.parentPath, showHidden)}
          >
            <ArrowUp className="w-3.5 h-3.5" />
            上级
          </IOSButton>
          <IOSButton
            size="sm"
            variant="gray"
            disabled={loading}
            onClick={() => setShowHidden((v) => !v)}
          >
            {showHidden ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            {showHidden ? "隐藏点目录" : "显示隐藏"}
          </IOSButton>
          <IOSButton
            size="sm"
            variant="gray"
            disabled={loading}
            onClick={() => {
              setMkdirOpen((v) => !v);
              setCloneOpen(false);
            }}
          >
            <FolderPlus className="w-3.5 h-3.5" />
            新建文件夹
          </IOSButton>
          <IOSButton
            size="sm"
            variant="gray"
            disabled={loading}
            onClick={() => {
              setCloneOpen((v) => !v);
              setMkdirOpen(false);
            }}
          >
            <GitBranch className="w-3.5 h-3.5" />
            克隆仓库
          </IOSButton>
        </div>

        {cloneOpen && (
          <div className="rounded-[12px] bg-[var(--bg-grouped-2)] p-3 ring-[0.5px] ring-inset ring-[var(--separator)] space-y-2">
            <input
              value={cloneUrl}
              onChange={(e) => setCloneUrl(e.target.value)}
              placeholder="HTTPS 或 SSH 仓库地址（如 https://github.com/org/repo.git）"
              className="w-full h-9 rounded-[10px] bg-[var(--fill-3)] px-3 text-[13px] text-[var(--label)] outline-none"
            />
            <div className="flex items-center gap-2">
              <input
                value={cloneBranch}
                onChange={(e) => setCloneBranch(e.target.value)}
                placeholder="分支（可选）"
                className="flex-1 min-w-0 h-9 rounded-[10px] bg-[var(--fill-3)] px-3 text-[13px] text-[var(--label)] outline-none"
              />
              <input
                value={cloneFolder}
                onChange={(e) => setCloneFolder(e.target.value)}
                placeholder="文件夹名（可选）"
                className="flex-1 min-w-0 h-9 rounded-[10px] bg-[var(--fill-3)] px-3 text-[13px] text-[var(--label)] outline-none"
              />
            </div>
            <div className="flex justify-end gap-2">
              <IOSButton
                size="sm"
                variant="gray"
                disabled={cloningRepo}
                onClick={() => setCloneOpen(false)}
              >
                取消
              </IOSButton>
              <IOSButton
                size="sm"
                variant="filled"
                disabled={!cloneUrl.trim() || cloningRepo}
                onClick={() => void handleCloneRepo()}
              >
                {cloningRepo ? "克隆中…" : "克隆并打开"}
              </IOSButton>
            </div>
          </div>
        )}

        {mkdirOpen && (
          <div className="flex items-center gap-2">
            <input
              value={mkdirName}
              onChange={(e) => setMkdirName(e.target.value)}
              placeholder="输入新文件夹名称"
              className="flex-1 min-w-0 h-9 rounded-[10px] bg-[var(--bg-grouped-2)] px-3 text-[13px] text-[var(--label)] outline-none ring-[0.5px] ring-inset ring-[var(--separator)]"
            />
            <IOSButton
              size="sm"
              variant="filled"
              disabled={!mkdirName.trim() || creatingDir}
              onClick={() => void handleMkdir()}
            >
              {creatingDir ? "创建中…" : "创建"}
            </IOSButton>
          </div>
        )}

        {error && (
          <div role="status" className="rounded-[10px] bg-[rgba(255,59,48,0.10)] px-3 py-2 ios-caption text-[var(--ios-red)]">
            {error}
          </div>
        )}
      </div>

      {/* Git branch & worktree card */}
      {data?.isGitRepo && (
        <ListSection
          header="代码仓与分支隔离"
          footer="新建隔离工作区会基于所选分支创建独立目录，避免多个并行任务互相覆盖改动。"
        >
          <div className="px-4 py-2.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 ios-footnote font-medium text-[var(--label)] min-w-0">
                <GitBranch className="w-4 h-4 text-[var(--ios-indigo)] shrink-0" />
                <span className="truncate">当前分支：{data.currentBranch}</span>
              </span>
              {data.branches.length > 1 && (
                <select
                  aria-label="切换分支"
                  disabled={switchingBranch}
                  value={data.currentBranch}
                  onChange={(e) => void handleCheckout(e.target.value)}
                  className="h-8 max-w-[48%] rounded-[8px] bg-[var(--fill-3)] px-2 text-[12px] text-[var(--label)] outline-none"
                >
                  {data.branches.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="flex items-center gap-2">
              <IOSButton
                size="sm"
                variant="tinted"
                onClick={() => setWtOpen((v) => !v)}
                className="flex-1"
              >
                <GitBranch className="w-3.5 h-3.5" />
                {wtOpen ? "收起隔离工作区" : "新建隔离工作区"}
              </IOSButton>
            </div>
            {wtOpen && (
              <div className="space-y-2 pt-1">
                <div className="flex items-center gap-2">
                  <span className="ios-caption text-[var(--label-2)] shrink-0">基于</span>
                  <select
                    aria-label="基础分支"
                    value={wtBase}
                    onChange={(e) => setWtBase(e.target.value)}
                    className="flex-1 min-w-0 h-8 rounded-[8px] bg-[var(--fill-3)] px-2 text-[12px] text-[var(--label)] outline-none"
                  >
                    {data.branches.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    value={wtBranch}
                    onChange={(e) => setWtBranch(e.target.value)}
                    placeholder="新任务分支名（如 feat/mobile-ui）"
                    className="flex-1 min-w-0 h-9 rounded-[9px] bg-[var(--fill-4)] px-3 text-[13px] text-[var(--label)] outline-none"
                  />
                  <IOSButton
                    size="sm"
                    variant="filled"
                    disabled={!wtBranch.trim() || creatingWt}
                    onClick={() => void handleCreateWorktree()}
                  >
                    {creatingWt ? "创建中…" : "创建并进入"}
                  </IOSButton>
                </div>
              </div>
            )}
          </div>
        </ListSection>
      )}

      {/* Subdirectory list */}
      <ListSection header={loading ? "正在读取目录…" : `子目录（${data?.entries.length ?? 0}）`}>
        {loading && !data && (
          <div className="px-4 py-6 flex items-center justify-center gap-2 ios-footnote text-[var(--label-2)]">
            <Loader2 className="w-4 h-4 animate-spin text-[var(--ios-blue)]" />
            <span>正在读取电脑目录…</span>
          </div>
        )}
        {!loading && (data?.entries.length ?? 0) === 0 && (
          <div className="px-4 py-5 text-center ios-footnote text-[var(--label-2)]">
            此目录下没有子文件夹
          </div>
        )}
        {(data?.entries ?? []).map((ent) => (
          <ListRow
            key={ent.path}
            icon={<Folder className="w-[17px] h-[17px]" strokeWidth={2.1} />}
            iconBg={ent.isGitRepo ? "bg-[var(--ios-indigo)]" : "bg-[var(--ios-blue)]"}
            title={ent.name}
            detail={ent.isGitRepo ? "代码仓" : undefined}
            chevron
            accessory={<ChevronRight className="w-4 h-4 text-[var(--label-3)]" />}
            onClick={() => void loadDir(ent.path, showHidden)}
          />
        ))}
      </ListSection>

      <div className="px-4">
        <IOSButton
          variant="filled"
          disabled={loading}
          onClick={() => void onSelectDirectory(curPath)}
        >
          选定此目录开始对话
        </IOSButton>
      </div>
    </div>
  );
}
