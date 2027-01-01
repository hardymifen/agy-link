import { isSafeLocalPreviewUrl, type LocalPreviewFetchResult } from "@agy-link/protocol";

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_INLINE_BUDGET_BYTES = 1_500_000;
const MAX_INLINE_IMAGE_BYTES = 256 * 1024;
const MAX_INLINE_ASSETS = 12;
const FETCH_TIMEOUT_MS = 10_000;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function classifyFetchError(err: unknown): {
  errorCode: NonNullable<LocalPreviewFetchResult["errorCode"]>;
  errorMessage: string;
} {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const causeMsg =
    err && typeof err === "object" && "cause" in err && err.cause instanceof Error
      ? err.cause.message
      : "";
  const combined = `${msg} ${causeMsg}`;
  if (/AbortError|timed?\s*out|ETIMEDOUT/i.test(combined)) {
    return {
      errorCode: "timeout",
      errorMessage: "本地服务响应超时（可能正在首次编译），请稍等几秒后点刷新重试。"
    };
  }
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND/i.test(combined)) {
    return {
      errorCode: "connection_refused",
      errorMessage: "该本地端口当前没有运行中的网页服务，可让代理先启动服务后再点刷新。"
    };
  }
  if (/CERT|TLS|SSL|self[- ]signed|UNABLE_TO_VERIFY/i.test(combined)) {
    return {
      errorCode: "tls_error",
      errorMessage: "目标本地端口使用加密自签证书，暂无法在安全预览内直接加载，建议改用 http 本地端口。"
    };
  }
  return {
    errorCode: "network_error",
    errorMessage: "暂时无法读取该本地预览页面，请确认电脑端本地服务仍在运行后刷新重试。"
  };
}

function resolveSameOriginUrl(ref: string, base: URL): URL | null {
  const trimmed = ref.trim();
  if (!trimmed || /^(?:data:|blob:|mailto:|tel:|javascript:|#)/i.test(trimmed)) return null;
  try {
    const resolved = new URL(trimmed, base);
    if (resolved.origin !== base.origin) return null;
    if (!isSafeLocalPreviewUrl(resolved.href)) return null;
    return resolved;
  } catch {
    return null;
  }
}

async function fetchTextWithTimeout(
  url: string,
  maxBytes: number,
  timeoutMs = 5_000,
  fetchImpl: typeof fetch = fetch
): Promise<{ text: string; contentType: string; bytes: number } | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { redirect: "manual", signal: ctrl.signal });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) return null;
    return {
      text: buf.toString("utf8"),
      contentType: res.headers.get("content-type") ?? "",
      bytes: buf.byteLength
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDataUrlWithTimeout(
  url: string,
  maxBytes: number,
  timeoutMs = 4_000,
  fetchImpl: typeof fetch = fetch
): Promise<{ dataUrl: string; bytes: number } | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { redirect: "manual", signal: ctrl.signal });
    if (!res.ok) return null;
    const ct = (res.headers.get("content-type") ?? "").split(";")[0]?.trim() || "";
    if (!ct.startsWith("image/")) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) return null;
    return {
      dataUrl: `data:${ct};base64,${buf.toString("base64")}`,
      bytes: buf.byteLength
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches a loopback web page running on the paired desktop and bundles its same-origin
 * stylesheets, scripts, and small images so it can render inside the phone's sandboxed iframe
 * without direct network access to the desktop's loopback interface.
 */
export async function fetchLocalPreview(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<LocalPreviewFetchResult> {
  const targetUrl = rawUrl.trim();
  if (!isSafeLocalPreviewUrl(targetUrl)) {
    return {
      ok: false,
      url: targetUrl,
      finalUrl: targetUrl,
      status: 0,
      contentType: "",
      html: "",
      hasHmrOrWs: false,
      errorCode: "invalid_url",
      errorMessage: "出于安全限制，沙盒预览仅支持电脑本机地址（localhost / 127.0.0.1）。"
    };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    let currentUrl = targetUrl;
    let res: Response | null = null;
    for (let hops = 0; hops < 5; hops++) {
      res = await fetchImpl(currentUrl, { redirect: "manual", signal: ctrl.signal });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) break;
        const next = new URL(loc, currentUrl);
        if (!isSafeLocalPreviewUrl(next.href)) {
          return {
            ok: false,
            url: targetUrl,
            finalUrl: next.href,
            status: res.status,
            contentType: "",
            html: "",
            hasHmrOrWs: false,
            errorCode: "cross_origin_redirect",
            errorMessage: "该页面尝试跳转到外部网址，已出于安全原因拦截。"
          };
        }
        currentUrl = next.href;
        continue;
      }
      break;
    }

    if (!res) {
      return {
        ok: false,
        url: targetUrl,
        finalUrl: currentUrl,
        status: 0,
        contentType: "",
        html: "",
        hasHmrOrWs: false,
        errorCode: "network_error",
        errorMessage: "未能收到本地服务的响应。"
      };
    }

    const contentType = res.headers.get("content-type") ?? "text/html";
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > MAX_HTML_BYTES) {
      return {
        ok: false,
        url: targetUrl,
        finalUrl: currentUrl,
        status: res.status,
        contentType,
        html: "",
        hasHmrOrWs: false,
        errorCode: "too_large",
        errorMessage: "页面体积超过 2MB 预览上限，请在电脑端直接打开查看。"
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        url: targetUrl,
        finalUrl: currentUrl,
        status: res.status,
        contentType,
        html: "",
        hasHmrOrWs: false,
        errorCode: "http_error",
        errorMessage: `本地服务返回状态异常（${res.status}），请检查服务运行日志后点刷新重试。`
      };
    }

    const rawText = buf.toString("utf8");
    const isHtml =
      /text\/html|application\/xhtml/i.test(contentType) ||
      /^\s*<!doctype\s+html|^\s*<html/i.test(rawText);
    if (!isHtml) {
      const wrapped = `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;line-height:1.5;padding:16px;margin:0;white-space:pre-wrap;word-break:break-word;background:#fff;color:#111;}</style></head><body>${escapeHtml(rawText)}</body></html>`;
      return {
        ok: true,
        url: targetUrl,
        finalUrl: currentUrl,
        status: res.status,
        contentType,
        html: wrapped,
        hasHmrOrWs: false
      };
    }

    const base = new URL(currentUrl);
    const hasHmrOrWs =
      /@vite\/client|webpack-dev-server|__webpack_hmr|hot-update|new\s+WebSocket\(|new\s+EventSource\(/i.test(
        rawText
      );

    let html = rawText;
    let remainingBudget = MAX_INLINE_BUDGET_BYTES;
    let inlinedCount = 0;

    // Inline same-origin stylesheets
    const cssMatches = Array.from(
      html.matchAll(
        /<link\b[^>]*rel=["'][^"']*stylesheet[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>|<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["'][^"']*stylesheet[^"']*["'][^>]*>/gi
      )
    );
    for (const m of cssMatches) {
      if (inlinedCount >= MAX_INLINE_ASSETS || remainingBudget <= 0) break;
      const href = m[1] || m[2] || "";
      const resolved = resolveSameOriginUrl(href, base);
      if (!resolved) continue;
      const fetched = await fetchTextWithTimeout(resolved.href, remainingBudget, 4_000, fetchImpl);
      if (!fetched) continue;
      remainingBudget -= fetched.bytes;
      inlinedCount++;
      const safeCss = fetched.text.replace(/<\/style/gi, "<\\/style");
      html = html.replace(m[0], `<style data-agy-inline="1">${safeCss}</style>`);
    }

    // Inline same-origin non-HMR scripts
    const scriptMatches = Array.from(
      html.matchAll(/<script\b([^>]*)src=["']([^"']+)["']([^>]*)><\/script>/gi)
    );
    for (const m of scriptMatches) {
      if (inlinedCount >= MAX_INLINE_ASSETS || remainingBudget <= 0) break;
      const attrs = `${m[1] || ""} ${m[3] || ""}`;
      const src = m[2] || "";
      if (/@vite\/client|@react-refresh|webpack-dev-server/i.test(src)) {
        html = html.replace(m[0], "");
        continue;
      }
      const resolved = resolveSameOriginUrl(src, base);
      if (!resolved) continue;
      const fetched = await fetchTextWithTimeout(resolved.href, remainingBudget, 4_000, fetchImpl);
      if (!fetched) continue;
      remainingBudget -= fetched.bytes;
      inlinedCount++;
      const isModule = /\btype=["']module["']/i.test(attrs);
      const safeJs = fetched.text.replace(/<\/script/gi, "<\\/script");
      html = html.replace(
        m[0],
        `<script${isModule ? ' type="module"' : ""} data-agy-inline="1">${safeJs}</script>`
      );
    }

    // Inline small same-origin images
    const imgMatches = Array.from(html.matchAll(/<img\b[^>]*src=["']([^"']+)["'][^>]*>/gi));
    for (const m of imgMatches) {
      if (inlinedCount >= MAX_INLINE_ASSETS || remainingBudget <= 0) break;
      const src = m[1] || "";
      const resolved = resolveSameOriginUrl(src, base);
      if (!resolved) continue;
      const fetched = await fetchDataUrlWithTimeout(
        resolved.href,
        Math.min(MAX_INLINE_IMAGE_BYTES, remainingBudget),
        3_000,
        fetchImpl
      );
      if (!fetched) continue;
      remainingBudget -= fetched.bytes;
      inlinedCount++;
      html = html.replace(src, fetched.dataUrl);
    }

    // Inject lightweight navigation bridge so clicking links navigates inside the preview tab
    const navBridge = `<script>(function(){var base=${JSON.stringify(currentUrl)};document.addEventListener('click',function(e){var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a)return;var href=a.getAttribute('href')||'';if(!href||href.charAt(0)==='#')return;e.preventDefault();try{var next=new URL(href,base).href;window.parent.postMessage({type:'agy-local-preview-nav',url:next},'*');}catch(_){}},true);})();</script>`;
    if (/<\/body>/i.test(html)) {
      html = html.replace(/<\/body>/i, `${navBridge}</body>`);
    } else {
      html = `${html}${navBridge}`;
    }

    return {
      ok: true,
      url: targetUrl,
      finalUrl: currentUrl,
      status: res.status,
      contentType,
      html,
      hasHmrOrWs
    };
  } catch (err) {
    const { errorCode, errorMessage } = classifyFetchError(err);
    return {
      ok: false,
      url: targetUrl,
      finalUrl: targetUrl,
      status: 0,
      contentType: "",
      html: "",
      hasHmrOrWs: false,
      errorCode,
      errorMessage
    };
  } finally {
    clearTimeout(timer);
  }
}
