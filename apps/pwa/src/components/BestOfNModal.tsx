import { useState } from "react";
import { GitFork, Loader2 } from "lucide-react";
import { IOSButton, IOSSheet, ListSection, SegmentedControl, SheetTextButton } from "./ios";

export function BestOfNModal({
  open,
  onClose,
  projectDir,
  deviceOnline,
  onLaunch,
  onToast
}: {
  open: boolean;
  onClose: () => void;
  projectDir: string;
  deviceOnline: boolean;
  onLaunch: (params: {
    prompt: string;
    count: 2 | 3;
    hints: string[];
    baseBranch: string;
  }) => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [count, setCount] = useState<"2" | "3">("2");
  const [baseBranch, setBaseBranch] = useState("HEAD");
  const [hints, setHints] = useState<string[]>([
    "方案 A：最小改动、稳健优先",
    "方案 B：结构清晰、易维护优先",
    "方案 C：性能与体验极致优化"
  ]);
  const [launching, setLaunching] = useState(false);

  const n = count === "3" ? 3 : 2;

  async function handleStart() {
    if (!prompt.trim()) {
      onToast("请先输入要并行对比的任务描述");
      return;
    }
    if (!deviceOnline) {
      onToast("当前电脑不在线，无法启动多方案并行");
      return;
    }
    setLaunching(true);
    try {
      await onLaunch({
        prompt: prompt.trim(),
        count: n,
        hints: hints.slice(0, n),
        baseBranch: baseBranch.trim() || "HEAD"
      });
      setPrompt("");
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "启动多方案并行失败");
    } finally {
      setLaunching(false);
    }
  }

  return (
    <IOSSheet
      open={open}
      onClose={() => {
        if (!launching) onClose();
      }}
      title="多方案并行对比"
      grouped
      maxHeight="82dvh"
      left={
        <SheetTextButton disabled={launching} onClick={onClose}>
          取消
        </SheetTextButton>
      }
      right={
        <SheetTextButton
          bold
          disabled={launching || !prompt.trim() || !deviceOnline}
          onClick={() => void handleStart()}
        >
          {launching ? "启动中…" : "同时开跑"}
        </SheetTextButton>
      }
    >
      <div className="pt-2 pb-4 space-y-3">
        <ListSection
          header="任务目标"
          footer={`将为每个方案在「${projectDir || "当前项目"}」旁创建独立隔离工作区，互不覆盖。`}
        >
          <div className="p-3.5">
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={4}
              placeholder="描述你要解决的问题，不同方案会并行独立实现供你挑最优解…"
              disabled={launching}
              className="w-full p-3 rounded-[10px] bg-[var(--fill-3)] text-[14.5px] leading-[20px] text-[var(--label)] placeholder:text-[var(--label-3)] outline-none resize-none"
            />
          </div>
        </ListSection>

        <ListSection header="并行数量与基础分支">
          <div className="p-3.5 space-y-3">
            <SegmentedControl<"2" | "3">
              value={count}
              onChange={setCount}
              options={[
                { value: "2", label: "并行 2 个方案" },
                { value: "3", label: "并行 3 个方案" }
              ]}
            />
            <div className="flex items-center justify-between gap-3">
              <span className="ios-subhead text-[var(--label)] shrink-0">基于分支</span>
              <input
                type="text"
                value={baseBranch}
                onChange={(e) => setBaseBranch(e.target.value)}
                disabled={launching}
                placeholder="HEAD"
                className="flex-1 min-w-0 max-w-[180px] h-9 px-3 rounded-[8px] bg-[var(--fill-3)] font-mono text-[13px] text-[var(--label)] outline-none text-right"
              />
            </div>
          </div>
        </ListSection>

        <ListSection header="各方案侧重点（可微调）">
          <div className="p-3.5 space-y-2">
            {Array.from({ length: n }).map((_, idx) => (
              <input
                key={idx}
                type="text"
                value={hints[idx] ?? ""}
                disabled={launching}
                onChange={(e) => {
                  const next = [...hints];
                  next[idx] = e.target.value;
                  setHints(next);
                }}
                className="w-full h-10 px-3 rounded-[10px] bg-[var(--fill-3)] text-[13.5px] text-[var(--label)] outline-none"
              />
            ))}
          </div>
        </ListSection>

        <div className="px-4">
          <IOSButton
            disabled={launching || !prompt.trim() || !deviceOnline}
            onClick={() => void handleStart()}
          >
            {launching ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <GitFork className="w-4 h-4" />
            )}
            创建 {n} 个隔离工作区并并行执行
          </IOSButton>
        </div>
      </div>
    </IOSSheet>
  );
}
