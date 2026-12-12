import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { rememberPairLink, type PairProgress } from "../store/link-client";
import { Camera, Loader2 } from "lucide-react";
import { IOSButton, IOSSheet, SheetTextButton, cx } from "./ios";

interface PairModalProps {
  open: boolean;
  initialCode?: string;
  onClose: () => void;
  onSubmitCode: (code: string, onProgress?: (p: PairProgress) => void) => Promise<void>;
}

const CODE_LEN = 6;

function extractPairCode(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/[?&]pair=(\d{6})/);
  if (match) return match[1];
  return trimmed.replace(/\D/g, "").slice(0, 6);
}

function toSlots(code: string): string[] {
  const clean = extractPairCode(code);
  return Array.from({ length: CODE_LEN }, (_, i) => clean[i] ?? "");
}

export function PairModal({
  open,
  initialCode = "",
  onClose,
  onSubmitCode
}: PairModalProps) {
  const [slots, setSlots] = useState<string[]>(() => toSlots(initialCode));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmInfo, setConfirmInfo] = useState<{ safetyCode: string; deviceName: string } | null>(
    null
  );
  const [shaking, setShaking] = useState(false);
  const [scanning, setScanning] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const openRef = useRef(open);
  openRef.current = open;

  const code = slots.join("");
  const setCode = (val: string) => setSlots(toSlots(val));

  useEffect(() => {
    if (initialCode) setCode(extractPairCode(initialCode));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialCode]);

  useEffect(() => {
    openRef.current = open;
    if (!open) stopScanner();
    return () => {
      openRef.current = false;
      stopScanner();
    };
  }, [open]);

  // Focus the first empty box once the sheet has animated in.
  useEffect(() => {
    if (!open || scanning) return;
    const t = window.setTimeout(() => {
      const idx = Math.min(CODE_LEN - 1, Math.max(0, slots.findIndex((s) => !s)));
      const target = slots.every(Boolean) ? CODE_LEN - 1 : idx;
      inputRefs.current[target]?.focus({ preventScroll: true });
    }, 320);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, scanning]);

  function showError(msg: string) {
    setError(msg);
    setShaking(false);
    requestAnimationFrame(() => setShaking(true));
    try {
      navigator.vibrate?.([12, 40, 12]);
    } catch {
      // ignore
    }
  }

  function stopScanner() {
    setScanning(false);
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  }

  async function startScanner() {
    setError(null);
    const BarcodeDetectorCtor = (
      window as unknown as {
        BarcodeDetector?: new (opts?: { formats?: string[] }) => {
          detect: (src: HTMLVideoElement) => Promise<Array<{ rawValue: string }>>;
        };
      }
    ).BarcodeDetector;

    if (!BarcodeDetectorCtor || !navigator.mediaDevices?.getUserMedia) {
      showError("当前手机浏览器不支持网页直接扫码，请用微信/系统相机扫终端二维码，或直接输入 6 位配对码。");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" }
      });
      if (!openRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      setScanning(true);
      await new Promise((r) => setTimeout(r, 80));
      if (!openRef.current || !streamRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        return;
      }
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }

      const detector = new BarcodeDetectorCtor({ formats: ["qr_code"] });
      const tick = async () => {
        if (!streamRef.current || !videoRef.current) return;
        try {
          const results = await detector.detect(videoRef.current);
          if (results.length > 0) {
            const raw = results[0].rawValue;
            // Keeps the one-time secret from the QR so pairing needs no manual check.
            const extracted = rememberPairLink(raw) ?? raw;
            stopScanner();
            const cleanCode = extractPairCode(extracted);
            setCode(cleanCode);
            await handleSubmit(cleanCode);
            return;
          }
        } catch {
          // continue scanning
        }
        if (streamRef.current) {
          requestAnimationFrame(() => void tick());
        }
      };
      void tick();
    } catch {
      stopScanner();
      showError("无法开启摄像头（请确认使用 HTTPS 并授予相机权限），请直接输入 6 位配对码。");
    }
  }

  async function handleSubmit(overrideCode?: string) {
    const val = extractPairCode(overrideCode ?? code);
    if (!/^\d{6}$/.test(val)) {
      showError("请输入电脑端显示的 6 位数字配对码");
      return;
    }
    setBusy(true);
    setError(null);
    setConfirmInfo(null);
    try {
      await onSubmitCode(val, (p) => {
        if (p.stage === "await-confirm") {
          setConfirmInfo({ safetyCode: p.safetyCode, deviceName: p.deviceName });
        }
      });
      setCode("");
      onClose();
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setConfirmInfo(null);
    }
  }

  function focusBox(i: number) {
    const el = inputRefs.current[Math.max(0, Math.min(CODE_LEN - 1, i))];
    if (el) {
      el.focus({ preventScroll: true });
      el.select();
    }
  }

  /** Fill boxes starting at `from` with the digits found in `raw`. */
  function fillFrom(from: number, raw: string) {
    const digits = extractPairCode(raw);
    if (!digits) return;
    const start = digits.length >= CODE_LEN ? 0 : from;
    setSlots((prev) => {
      const next = [...prev];
      for (let k = 0; k < digits.length && start + k < CODE_LEN; k++) {
        next[start + k] = digits[k];
      }
      return next;
    });
    setError(null);
    focusBox(Math.min(CODE_LEN - 1, start + digits.length));
  }

  function onBoxChange(i: number, value: string) {
    let d: string;
    if (value.length === 2 && slots[i]) {
      // Caret was not selecting the old digit: keep the newly typed one.
      d = value.replace(slots[i], "").replace(/\D/g, "").slice(-1) || slots[i];
    } else if (value.length > 1) {
      // iOS one-time-code autofill / multi-char input lands here.
      fillFrom(i, value);
      return;
    } else {
      d = value.replace(/\D/g, "");
    }
    setSlots((prev) => {
      const next = [...prev];
      next[i] = d;
      return next;
    });
    setError(null);
    if (d && i < CODE_LEN - 1) focusBox(i + 1);
  }

  function onBoxKeyDown(i: number, e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Backspace") {
      if (!slots[i] && i > 0) {
        e.preventDefault();
        setSlots((prev) => {
          const next = [...prev];
          next[i - 1] = "";
          return next;
        });
        focusBox(i - 1);
      }
      return;
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      focusBox(i - 1);
      return;
    }
    if (e.key === "ArrowRight") {
      e.preventDefault();
      focusBox(i + 1);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (!busy) void handleSubmit();
      return;
    }
    // Typing the same digit into a filled box: overwrite and advance.
    if (/^\d$/.test(e.key) && slots[i] === e.key) {
      e.preventDefault();
      if (i < CODE_LEN - 1) focusBox(i + 1);
    }
  }

  function onBoxPaste(i: number, e: ClipboardEvent<HTMLInputElement>) {
    const text = e.clipboardData.getData("text");
    if (!text) return;
    e.preventDefault();
    fillFrom(i, text);
  }

  if (!open) return null;

  const complete = /^\d{6}$/.test(code);

  return (
    <IOSSheet
      open={open}
      onClose={onClose}
      grouped
      title="绑定电脑"
      left={<SheetTextButton onClick={onClose}>取消</SheetTextButton>}
      footer={
        <IOSButton
          variant="filled"
          size="lg"
          disabled={busy || !complete}
          onClick={() => void handleSubmit()}
        >
          {busy && <Loader2 className="w-[18px] h-[18px] animate-spin" />}
          {busy ? (confirmInfo ? "等待电脑端确认…" : "正在建立加密连接…") : "绑定"}
        </IOSButton>
      }
    >
      <div className="px-5 pt-3 pb-4">
        {confirmInfo && (
          <div
            role="status"
            aria-live="polite"
            className="mb-4 rounded-[14px] bg-[var(--fill-3)] px-4 py-3 text-center"
          >
            <p className="ios-subhead text-[var(--label-2)] leading-relaxed">
              请在电脑「{confirmInfo.deviceName}」的终端核对安全码，一致后输入 y 确认
            </p>
            <p className="mt-2 font-[family-name:var(--font-mono)] text-[20px] font-semibold tracking-[0.08em] text-[var(--label)]">
              {confirmInfo.safetyCode}
            </p>
            <p className="mt-1 ios-caption text-[var(--label-3)]">
              扫描二维码配对可跳过这一步
            </p>
          </div>
        )}
        <p className="ios-subhead text-[var(--label-2)] text-center leading-relaxed">
          在电脑终端运行{" "}
          <code className="px-1.5 py-0.5 rounded-[6px] bg-[var(--fill-3)] text-[var(--label)] font-[family-name:var(--font-mono)] text-[13px]">
            agy-link pair
          </code>{" "}
          或{" "}
          <code className="px-1.5 py-0.5 rounded-[6px] bg-[var(--fill-3)] text-[var(--label)] font-[family-name:var(--font-mono)] text-[13px]">
            agy-link start --pair
          </code>
          ，输入屏幕上的 6 位配对码，即可完成端到端密钥交换。
        </p>

        {scanning ? (
          <div className="mt-6 relative rounded-[14px] overflow-hidden bg-black aspect-square max-h-72 mx-auto">
            <video ref={videoRef} className="w-full h-full object-cover" playsInline muted />
            <div className="absolute inset-8 rounded-[18px] border-2 border-white/80 pointer-events-none" />
            <button
              type="button"
              onClick={stopScanner}
              className="ios-press absolute bottom-3 left-1/2 -translate-x-1/2 h-9 px-4 rounded-full bg-black/60 backdrop-blur-md text-white ios-subhead font-semibold"
            >
              取消扫码
            </button>
          </div>
        ) : (
          <>
            <div
              onAnimationEnd={() => setShaking(false)}
              className={cx(
                "mt-7 flex items-center justify-center gap-2",
                shaking && "ios-anim-shake"
              )}
              role="group"
              aria-label="6 位配对码"
            >
              {slots.map((s, i) => (
                <input
                  key={i}
                  ref={(el) => {
                    inputRefs.current[i] = el;
                  }}
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  autoComplete={i === 0 ? "one-time-code" : "off"}
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint={i === CODE_LEN - 1 ? "go" : "next"}
                  aria-label={`第 ${i + 1} 位`}
                  value={s}
                  disabled={busy}
                  onChange={(e) => onBoxChange(i, e.target.value)}
                  onKeyDown={(e) => onBoxKeyDown(i, e)}
                  onPaste={(e) => onBoxPaste(i, e)}
                  onFocus={(e) => e.currentTarget.select()}
                  className={cx(
                    "w-[44px] h-[52px] rounded-[10px] text-center uppercase",
                    "text-[24px] font-semibold tabular-nums font-[family-name:var(--font-mono)]",
                    "bg-[var(--fill-3)] text-[var(--label)] caret-[var(--ios-blue)] outline-none",
                    "transition-shadow duration-150 focus:shadow-[0_0_0_2px_var(--ios-blue)]",
                    error && "shadow-[0_0_0_1.5px_var(--ios-red)]",
                    i === 2 && "mr-2",
                    "disabled:opacity-60"
                  )}
                />
              ))}
            </div>

            <div className="min-h-[40px] pt-3 px-2 text-center">
              {error && (
                <p role="alert" className="ios-footnote text-[var(--ios-red)] leading-snug">
                  {error}
                </p>
              )}
            </div>

            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => void startScanner()}
                className="ios-press h-11 px-4 rounded-full flex items-center gap-1.5 text-[var(--ios-blue)] ios-callout font-medium"
              >
                <Camera className="w-[18px] h-[18px]" strokeWidth={2} />
                扫描终端二维码
              </button>
            </div>
          </>
        )}

        {scanning && error && (
          <p role="alert" className="mt-3 ios-footnote text-[var(--ios-red)] text-center">
            {error}
          </p>
        )}
      </div>
    </IOSSheet>
  );
}
