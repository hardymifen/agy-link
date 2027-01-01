import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ScreenInteractParams, ScreenInteractResult } from "@agy-link/protocol";

const execFileAsync = promisify(execFile);

export interface ScreenCaptureResult {
  mimeType: "image/jpeg";
  dataBase64: string;
  capturedAt: string;
  sizeBytes: number;
}

export async function captureDesktopScreen(): Promise<ScreenCaptureResult> {
  const tmpFile = path.join(
    os.tmpdir(),
    `agy-link-shot-${crypto.randomUUID()}.jpg`
  );

  try {
    if (process.platform === "darwin") {
      await execFileAsync("screencapture", ["-x", "-t", "jpg", tmpFile], {
        timeout: 10_000
      });
      // Resize longest edge to 1600px if sips exists to save mobile bandwidth
      try {
        await execFileAsync("sips", ["-Z", "1600", tmpFile], { timeout: 8000 });
      } catch {
        // non-fatal
      }
    } else if (process.platform === "win32") {
      const escaped = tmpFile.replace(/'/g, "''");
      const psScript = `
        Add-Type -AssemblyName System.Windows.Forms,System.Drawing
        $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
        $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
        $graphics = [System.Drawing.Graphics]::FromImage($bmp)
        $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
        $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
        $encParams = New-Object System.Drawing.Imaging.EncoderParameters 1
        $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, 75)
        $bmp.Save('${escaped}', $codec, $encParams)
        $graphics.Dispose()
        $bmp.Dispose()
      `;
      await execFileAsync(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        { timeout: 12_000 }
      );
    } else {
      try {
        await execFileAsync("scrot", ["-q", "75", tmpFile], { timeout: 10_000 });
      } catch {
        await execFileAsync("import", ["-window", "root", "-quality", "75", tmpFile], {
          timeout: 10_000
        });
      }
    }

    if (!fs.existsSync(tmpFile)) {
      throw new Error("Screenshot failed: output file not created (check OS screen recording permission)");
    }

    const buf = fs.readFileSync(tmpFile);
    return {
      mimeType: "image/jpeg",
      dataBase64: buf.toString("base64"),
      capturedAt: new Date().toISOString(),
      sizeBytes: buf.byteLength
    };
  } finally {
    if (fs.existsSync(tmpFile)) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

async function checkDarwinAccessibilityTrusted(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      "python3",
      [
        "-c",
        "import ctypes; lib=ctypes.cdll.LoadLibrary('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices'); lib.AXIsProcessTrusted.restype=ctypes.c_bool; print('1' if lib.AXIsProcessTrusted() else '0')"
      ],
      { timeout: 3000 }
    );
    return stdout.trim() === "1";
  } catch {
    return false;
  }
}

export async function interactDesktopScreen(
  action: ScreenInteractParams
): Promise<ScreenInteractResult> {
  if (process.platform === "darwin") {
    const trusted = await checkDarwinAccessibilityTrusted();
    if (!trusted) {
      return {
        ok: false,
        permissionRequired: true,
        message:
          "电脑端尚未授予辅助功能权限，暂不能远程点击或输入。请在电脑「系统设置 → 隐私与安全性 → 辅助功能」勾选允许电脑端服务后重试。"
      };
    }

    try {
      if (action.kind === "click") {
        const xRatio = Math.max(0, Math.min(1, Number(action.xRatio ?? 0.5)));
        const yRatio = Math.max(0, Math.min(1, Number(action.yRatio ?? 0.5)));
        const script = [
          "import ctypes, time",
          "cg = ctypes.cdll.LoadLibrary('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')",
          "class CGPoint(ctypes.Structure): _fields_ = [('x', ctypes.c_double), ('y', ctypes.c_double)]",
          "cg.CGMainDisplayID.restype = ctypes.c_uint32",
          "cg.CGDisplayPixelsWide.argtypes = [ctypes.c_uint32]; cg.CGDisplayPixelsWide.restype = ctypes.c_size_t",
          "cg.CGDisplayPixelsHigh.argtypes = [ctypes.c_uint32]; cg.CGDisplayPixelsHigh.restype = ctypes.c_size_t",
          "cg.CGEventCreateMouseEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, CGPoint, ctypes.c_uint32]; cg.CGEventCreateMouseEvent.restype = ctypes.c_void_p",
          "cg.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]",
          "cg.CFRelease.argtypes = [ctypes.c_void_p]",
          "did = cg.CGMainDisplayID()",
          `pt = CGPoint(cg.CGDisplayPixelsWide(did) * ${xRatio}, cg.CGDisplayPixelsHigh(did) * ${yRatio})`,
          "for et in (5, 1, 2): ev = cg.CGEventCreateMouseEvent(None, et, pt, 0); cg.CGEventPost(0, ev); cg.CFRelease(ev); time.sleep(0.02)"
        ].join("\n");
        await execFileAsync("python3", ["-c", script], { timeout: 5000 });
        return { ok: true };
      }

      if (action.kind === "scroll") {
        const delta = Math.max(-20, Math.min(20, Math.round(Number(action.deltaY ?? -5))));
        const script = [
          "import ctypes",
          "cg = ctypes.cdll.LoadLibrary('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')",
          "cg.CGEventCreateScrollWheelEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_int32]",
          "cg.CGEventCreateScrollWheelEvent.restype = ctypes.c_void_p",
          "cg.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]",
          "cg.CFRelease.argtypes = [ctypes.c_void_p]",
          `ev = cg.CGEventCreateScrollWheelEvent(None, 1, 1, ${delta})`,
          "cg.CGEventPost(0, ev); cg.CFRelease(ev)"
        ].join("\n");
        await execFileAsync("python3", ["-c", script], { timeout: 5000 });
        return { ok: true };
      }

      if (action.kind === "type") {
        const text = String(action.text ?? "").slice(0, 500);
        if (!text) return { ok: true };
        const escaped = text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        await execFileAsync(
          "osascript",
          ["-e", `tell application "System Events" to keystroke "${escaped}"`],
          { timeout: 5000 }
        );
        return { ok: true };
      }

      if (action.kind === "key") {
        const map: Record<NonNullable<ScreenInteractParams["key"]>, string> = {
          enter: 'tell application "System Events" to key code 36',
          escape: 'tell application "System Events" to key code 53',
          backspace: 'tell application "System Events" to key code 51',
          back: 'tell application "System Events" to keystroke "[" using command down',
          forward: 'tell application "System Events" to keystroke "]" using command down',
          reload: 'tell application "System Events" to keystroke "r" using command down',
          next_tab:
            'tell application "System Events" to keystroke "]" using {command down, shift down}'
        };
        const cmd = action.key ? map[action.key] : "";
        if (cmd) {
          await execFileAsync("osascript", ["-e", cmd], { timeout: 5000 });
        }
        return { ok: true };
      }
      return { ok: false, message: "不支持的屏幕操作类型" };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : "远程屏幕操作执行失败"
      };
    }
  }

  return {
    ok: false,
    message: "当前电脑操作系统暂不支持远程屏幕点击，仅支持实时观看屏幕画面。"
  };
}
