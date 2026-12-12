import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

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
