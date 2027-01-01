import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  ExternalLink,
  Hand,
  Loader2,
  Monitor,
  Play,
  RefreshCw,
  Send,
  Square
} from "lucide-react";
import {
  isSafeLocalPreviewUrl,
  type LocalPreviewFetchResult,
  type ScreenInteractParams,
  type ScreenInteractResult
} from "@agy-link/protocol";
import type { AgyLinkClient } from "../store/link-client";
import { IOSButton, cx } from "./ios";

const HIT_44 = "relative after:absolute after:content-[''] after:-inset-2";

export function LocalPreviewTabBody({
  initialUrl,
  client,
  activeDeviceId,
  deviceOnline,
  onUrlChange
}: {
  initialUrl: string;
  client: AgyLinkClient | null;
  activeDeviceId: string | null;
  deviceOnline: boolean;
  onUrlChange?: (url: string) => void;
}) {
  const [history, setHistory] = useState<string[]>(() => [initialUrl]);
  const [historyIdx, setHistoryIdx] = useState(0);
  const currentUrl = history[historyIdx] ?? initialUrl;
  const [urlDraft, setUrlDraft] = useState(currentUrl);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<LocalPreviewFetchResult | null>(null);
  const reqSeqRef = useRef(0);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    setHistory([initialUrl]);
    setHistoryIdx(0);
    setUrlDraft(initialUrl);
  }, [initialUrl]);

  useEffect(() => {
    setUrlDraft(currentUrl);
  }, [currentUrl]);

  async function loadUrl(target: string) {
    const clean = target.trim();
    if (!clean) return;
    const seq = ++reqSeqRef.current;
    if (!isSafeLocalPreviewUrl(clean)) {
      setLoading(false);
      setResult({
        ok: false,
        url: clean,
        finalUrl: clean,
        status: 0,
        contentType: "",
        html: "",
        hasHmrOrWs: false,
        errorCode: "invalid_url",
        errorMessage: "出于安全限制，沙盒预览仅支持电脑本机地址（localhost / 127.0.0.1）。"
      });
      return;
    }
    if (!client || !activeDeviceId || !deviceOnline) {
      setLoading(false);
      setResult({
        ok: false,
        url: clean,
        finalUrl: clean,
        status: 0,
        contentType: "",
        html: "",
        hasHmrOrWs: false,
        errorCode: "network_error",
        errorMessage: "电脑当前离线，恢复连接后点击刷新即可预览本地网页。"
      });
      return;
    }
    setLoading(true);
    try {
      const res = await client.call<LocalPreviewFetchResult>(
        activeDeviceId,
        "local.preview.fetch",
        { url: clean },
        15_000
      );
      if (reqSeqRef.current !== seq) return;
      setResult(res);
      onUrlChange?.(res.finalUrl || clean);
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      const msg = err instanceof Error ? err.message : "";
      setResult({
        ok: false,
        url: clean,
        finalUrl: clean,
        status: 0,
        contentType: "",
        html: "",
        hasHmrOrWs: false,
        errorCode: "network_error",
        errorMessage: /unknown rpc method/i.test(msg)
          ? "电脑端版本过旧，请先更新电脑端后再使用本地网页预览。"
          : msg || "读取本地预览失败，请稍后重试。"
      });
    } finally {
      if (reqSeqRef.current === seq) setLoading(false);
    }
  }

  useEffect(() => {
    void loadUrl(currentUrl);
  }, [currentUrl, client, activeDeviceId, deviceOnline]);

  function navigateTo(nextUrl: string) {
    const clean = nextUrl.trim();
    if (!clean) return;
    if (clean === currentUrl) {
      void loadUrl(clean);
      return;
    }
    const sliced = history.slice(0, historyIdx + 1);
    sliced.push(clean);
    setHistory(sliced);
    setHistoryIdx(sliced.length - 1);
  }

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (iframeRef.current && ev.source !== iframeRef.current.contentWindow) return;
      if (!ev.data || ev.data.type !== "agy-local-preview-nav") return;
      const next = typeof ev.data.url === "string" ? ev.data.url : "";
      if (!next) return;
      if (!isSafeLocalPreviewUrl(next)) {
        setResult({
          ok: false,
          url: next,
          finalUrl: next,
          status: 0,
          contentType: "",
          html: "",
          hasHmrOrWs: false,
          errorCode: "cross_origin_redirect",
          errorMessage: "该链接指向外部网站，已出于安全原因拦截。"
        });
        return;
      }
      navigateTo(next);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [history, historyIdx, currentUrl]);

  const canGoBack = historyIdx > 0;
  const canGoForward = historyIdx < history.length - 1;

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[var(--bg-grouped-2)]">
      {/* Toolbar: back / forward / editable URL / refresh */}
      <div className="px-2 py-2 ios-hairline-b flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          disabled={!canGoBack}
          onClick={() => setHistoryIdx((i) => Math.max(0, i - 1))}
          aria-label="后退"
          className="ios-press w-9 h-9 rounded-full flex items-center justify-center text-[var(--label-2)] disabled:opacity-30 shrink-0"
        >
          <ArrowLeft className="w-[17px] h-[17px]" strokeWidth={2.2} />
        </button>
        <button
          type="button"
          disabled={!canGoForward}
          onClick={() => setHistoryIdx((i) => Math.min(history.length - 1, i + 1))}
          aria-label="前进"
          className="ios-press w-9 h-9 rounded-full flex items-center justify-center text-[var(--label-2)] disabled:opacity-30 shrink-0"
        >
          <ArrowRight className="w-[17px] h-[17px]" strokeWidth={2.2} />
        </button>
        <form
          className="flex-1 min-w-0 flex"
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(urlDraft);
          }}
        >
          <input
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="http://localhost:3000"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            className="w-full min-w-0 h-9 px-3 rounded-full bg-[var(--fill-3)] text-[13px] text-[var(--label)] placeholder:text-[var(--label-3)] font-mono outline-none"
          />
        </form>
        <button
          type="button"
          onClick={() => void loadUrl(currentUrl)}
          aria-label="刷新预览"
          className="ios-press w-9 h-9 rounded-full flex items-center justify-center text-[var(--ios-blue)] shrink-0"
        >
          <RefreshCw className={cx("w-[17px] h-[17px]", loading && "animate-spin")} strokeWidth={2.2} />
        </button>
      </div>

      {result?.ok && result.hasHmrOrWs && (
        <div className="px-3.5 py-1.5 bg-[rgba(255,149,0,0.12)] ios-hairline-b ios-caption text-[var(--ios-orange)] shrink-0">
          预览不支持实时热重载或长连接推送，改动后请点击右上角刷新查看最新效果。
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-hidden relative bg-white dark:bg-[#0b0e14]">
        {loading && !result && (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-[var(--label-2)]">
            <Loader2 className="w-6 h-6 animate-spin text-[var(--ios-blue)]" />
            <span className="ios-footnote">正在安全读取电脑端本地网页…</span>
          </div>
        )}

        {result && !result.ok && (
          <div className="h-full flex flex-col items-center justify-center px-6 text-center gap-3 bg-[var(--bg-grouped-2)]">
            <span className="w-12 h-12 rounded-full bg-[rgba(255,149,0,0.14)] text-[var(--ios-orange)] flex items-center justify-center">
              <ExternalLink className="w-6 h-6" strokeWidth={2} />
            </span>
            <div className="ios-headline text-[var(--label)]">无法加载本地预览</div>
            <p className="ios-subhead text-[var(--label-2)] max-w-[340px] leading-relaxed">
              {result.errorMessage || "请确认电脑端本地服务已经启动。"}
            </p>
            <IOSButton
              variant="tinted"
              size="sm"
              disabled={loading}
              onClick={() => void loadUrl(currentUrl)}
            >
              <RefreshCw className="w-3.5 h-3.5" />
              重新加载
            </IOSButton>
          </div>
        )}

        {result?.ok && (
          <iframe
            ref={iframeRef}
            sandbox="allow-scripts allow-forms"
            srcDoc={result.html}
            title={currentUrl}
            className="w-full h-full border-0 bg-white"
          />
        )}
      </div>
    </div>
  );
}

interface ScreenFrame {
  dataBase64: string;
  capturedAt: string;
  mimeType: string;
}

export function ScreenTabBody({
  client,
  activeDeviceId,
  deviceOnline,
  visible,
  screenShot,
  loadingScreenShot,
  onCaptureScreen,
  onZoomScreen,
  onToast
}: {
  client: AgyLinkClient | null;
  activeDeviceId: string | null;
  deviceOnline: boolean;
  visible: boolean;
  screenShot: ScreenFrame | null;
  loadingScreenShot: boolean;
  onCaptureScreen: () => void;
  onZoomScreen: () => void;
  onToast: (msg: string) => void;
}) {
  const [liveWatch, setLiveWatch] = useState(false);
  const [takingControl, setTakingControl] = useState(false);
  const [controlBusy, setControlBusy] = useState(false);
  const [controlHint, setControlHint] = useState<string | null>(null);
  const [typeDraft, setTypeDraft] = useState("");
  const [history, setHistory] = useState<ScreenFrame[]>([]);
  const [selectedHistoryIdx, setSelectedHistoryIdx] = useState<number | null>(null);

  useEffect(() => {
    if (!screenShot) return;
    setHistory((prev) => {
      if (prev[0]?.capturedAt === screenShot.capturedAt) return prev;
      return [screenShot, ...prev].slice(0, 8);
    });
    setSelectedHistoryIdx(null);
  }, [screenShot]);

  useEffect(() => {
    if (!liveWatch || !visible || !deviceOnline) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible" && !loadingScreenShot) {
        onCaptureScreen();
      }
    }, 1500);
    return () => window.clearInterval(id);
  }, [liveWatch, visible, deviceOnline, loadingScreenShot, onCaptureScreen]);

  const shownFrame =
    selectedHistoryIdx !== null ? history[selectedHistoryIdx] ?? screenShot : screenShot;
  const viewingHistory = selectedHistoryIdx !== null && selectedHistoryIdx > 0;

  async function sendScreenAction(action: ScreenInteractParams) {
    if (!client || !activeDeviceId || !deviceOnline || controlBusy) return;
    if (viewingHistory) {
      const msg = "当前正在查看历史回放画面，请先切回最新实时画面后再操作电脑";
      setControlHint(msg);
      onToast(msg);
      return;
    }
    setControlBusy(true);
    try {
      const res = await client.call<ScreenInteractResult>(
        activeDeviceId,
        "screen.interact",
        action as unknown as Record<string, unknown>,
        10_000
      );
      if (!res.ok) {
        const msg = res.message || "远程操作未能执行";
        setControlHint(msg);
        onToast(msg);
        return;
      }
      setControlHint(null);
      window.setTimeout(() => onCaptureScreen(), 350);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "远程操作失败";
      setControlHint(msg);
      onToast(msg);
    } finally {
      setControlBusy(false);
    }
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-4 pt-3 pb-5 space-y-3 bg-[var(--bg-grouped-2)] drawer-scroll-body">
      <div className="flex items-start justify-between gap-2 min-h-[44px]">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="ios-headline text-[var(--label)]">桌面屏幕</span>
            {takingControl && (
              <span className="px-2 py-0.5 rounded-full bg-[rgba(255,149,0,0.16)] text-[var(--ios-orange)] text-[11px] font-semibold">
                {viewingHistory ? "回放只读" : "遥控中"}
              </span>
            )}
            {liveWatch && !takingControl && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[rgba(52,199,89,0.16)] text-[var(--ios-green)] text-[11px] font-semibold">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--ios-green)] animate-pulse" />
                实时观看中
              </span>
            )}
          </div>
          <div className="ios-footnote text-[var(--label-2)]">
            {shownFrame
              ? `拍摄于 ${new Date(shownFrame.capturedAt).toLocaleTimeString("zh-CN")}`
              : "按需截取电脑当前屏幕（端到端加密直传，不落盘中继）"}
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <IOSButton
            size="sm"
            variant={liveWatch ? "gray" : "tinted"}
            disabled={!deviceOnline}
            onClick={() => setLiveWatch((v) => !v)}
          >
            {liveWatch ? <Square className="w-3 h-3" fill="currentColor" /> : <Play className="w-3 h-3" fill="currentColor" />}
            {liveWatch ? "停止" : "实时观看"}
          </IOSButton>
          <IOSButton
            size="sm"
            variant="filled"
            disabled={!deviceOnline || loadingScreenShot}
            onClick={onCaptureScreen}
            className={cx("shrink-0", HIT_44)}
          >
            {loadingScreenShot ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Camera className="w-4 h-4" strokeWidth={2.2} />
            )}
            {screenShot ? "刷新" : "截屏"}
          </IOSButton>
        </div>
      </div>

      {/* Takeover toggle row */}
      <div className="flex items-center justify-between gap-2 rounded-[12px] bg-[var(--fill-4)] px-3 py-2">
        <span className="ios-caption text-[var(--label-2)] min-w-0">
          {takingControl
            ? viewingHistory
              ? "正在查看历史回放帧，操作已锁定；切回最新画面后可继续遥控"
              : "远程键鼠已开启（不自动暂停代理）：点按画面即可点击电脑位置"
            : "需要登录网页、扫码或点验证码时，可开启远程键鼠临时操作电脑屏幕"}
        </span>
        <IOSButton
          size="sm"
          variant={takingControl ? "tinted" : "gray"}
          disabled={!deviceOnline}
          onClick={() => {
            const next = !takingControl;
            setTakingControl(next);
            setControlHint(null);
            if (next) {
              setSelectedHistoryIdx(null);
              setLiveWatch(true);
              onCaptureScreen();
            }
          }}
          className="shrink-0"
        >
          <Hand className="w-3.5 h-3.5" strokeWidth={2.1} />
          {takingControl ? "关闭遥控" : "开启遥控"}
        </IOSButton>
      </div>

      {controlHint && (
        <div
          role="status"
          className="rounded-[12px] bg-[rgba(255,149,0,0.12)] ring-[0.5px] ring-inset ring-[rgba(255,149,0,0.28)] px-3 py-2 ios-caption text-[var(--ios-orange)] leading-relaxed"
        >
          {controlHint}
        </div>
      )}

      {shownFrame ? (
        <div
          onClick={(e) => {
            if (!takingControl || viewingHistory) {
              onZoomScreen();
              return;
            }
            const rect = e.currentTarget.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;
            const xRatio = (e.clientX - rect.left) / rect.width;
            const yRatio = (e.clientY - rect.top) / rect.height;
            void sendScreenAction({ kind: "click", xRatio, yRatio });
          }}
          title={takingControl ? "点击此位置远程单击电脑屏幕" : "点击放大查看桌面截图"}
          className={cx(
            "relative block w-full overflow-hidden rounded-[12px] shadow-[0_0_0_0.5px_var(--separator),0_2px_10px_rgba(0,0,0,0.08)]",
            takingControl ? "cursor-crosshair ring-2 ring-[var(--ios-orange)]" : "cursor-zoom-in"
          )}
        >
          <img
            src={`data:${shownFrame.mimeType};base64,${shownFrame.dataBase64}`}
            alt="Desktop Screenshot"
            className="w-full block select-none"
          />
          {controlBusy && (
            <div className="absolute inset-0 bg-black/20 flex items-center justify-center">
              <Loader2 className="w-6 h-6 text-white animate-spin" />
            </div>
          )}
        </div>
      ) : loadingScreenShot ? (
        <div className="w-full aspect-video rounded-[12px] agy-skeleton" aria-busy="true" />
      ) : (
        <div className="w-full aspect-video rounded-[12px] bg-[var(--fill-4)] flex flex-col items-center justify-center gap-2 px-6 text-center">
          <Monitor className="w-8 h-8 text-[var(--label-3)]" strokeWidth={1.8} />
          <span className="ios-footnote text-[var(--label-2)]">
            点击「截屏」或「实时观看」查看电脑当前屏幕
          </span>
        </div>
      )}

      {takingControl && !viewingHistory && (
        <div className="rounded-[12px] bg-[var(--fill-4)] p-2.5 space-y-2">
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!typeDraft.trim()) return;
              const txt = typeDraft;
              setTypeDraft("");
              void sendScreenAction({ kind: "type", text: txt });
            }}
          >
            <input
              value={typeDraft}
              onChange={(e) => setTypeDraft(e.target.value)}
              placeholder="输入要发送到电脑的文字…"
              className="flex-1 min-w-0 h-9 rounded-[10px] bg-[var(--bg-grouped-2)] px-3 text-[13px] text-[var(--label)] placeholder:text-[var(--label-3)] outline-none"
            />
            <IOSButton
              size="sm"
              variant="filled"
              disabled={!typeDraft.trim() || controlBusy}
              type="submit"
            >
              <Send className="w-3.5 h-3.5" />
              发送
            </IOSButton>
          </form>
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                { label: "回车", action: { kind: "key", key: "enter" } },
                { label: "退格", action: { kind: "key", key: "backspace" } },
                { label: "返回", action: { kind: "key", key: "back" } },
                { label: "前进", action: { kind: "key", key: "forward" } },
                { label: "刷新", action: { kind: "key", key: "reload" } },
                { label: "切标签", action: { kind: "key", key: "next_tab" } },
                { label: "上滚", action: { kind: "scroll", deltaY: 6 } },
                { label: "下滚", action: { kind: "scroll", deltaY: -6 } }
              ] as Array<{ label: string; action: ScreenInteractParams }>
            ).map((btn) => (
              <button
                key={btn.label}
                type="button"
                disabled={controlBusy}
                onClick={() => void sendScreenAction(btn.action)}
                className="ios-press min-h-[34px] px-2.5 rounded-[8px] bg-[var(--bg-grouped-2)] text-[12px] font-medium text-[var(--label)] ring-[0.5px] ring-inset ring-[var(--separator)] disabled:opacity-40"
              >
                {btn.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {history.length > 1 && (
        <div className="space-y-1.5 pt-1">
          <div className="ios-caption text-[var(--label-2)]">最近画面回放（{history.length} 张）</div>
          <div className="flex gap-2 overflow-x-auto pb-1 no-scrollbar">
            {history.map((item, idx) => {
              const active = (selectedHistoryIdx ?? 0) === idx;
              return (
                <button
                  key={item.capturedAt}
                  type="button"
                  onClick={() => setSelectedHistoryIdx(idx === 0 ? null : idx)}
                  className={cx(
                    "shrink-0 w-24 rounded-[8px] overflow-hidden ring-2 transition-all",
                    active ? "ring-[var(--ios-blue)]" : "ring-transparent opacity-75"
                  )}
                >
                  <img
                    src={`data:${item.mimeType};base64,${item.dataBase64}`}
                    alt={`回放 ${idx + 1}`}
                    className="w-full h-14 object-cover block"
                  />
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
