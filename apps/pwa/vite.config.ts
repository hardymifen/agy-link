import fs from "node:fs";
import crypto from "node:crypto";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

function readShellVersion(): string {
  try {
    const swPath = new URL("./public/sw.js", import.meta.url);
    const content = fs.readFileSync(swPath, "utf8");
    const match = content.match(/const\s+CACHE_NAME\s*=\s*["']([^"']+)["']/);
    if (match?.[1]) return match[1];
  } catch {
    // fallback if sw.js unreadable
  }
  return "agy-link-shell-dev";
}

function versionManifestPlugin(manifest: {
  shellVersion: string;
  buildId: string;
  builtAt: string;
}): Plugin {
  return {
    name: "agy-pwa-version-manifest",
    apply: "build",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: JSON.stringify(manifest, null, 2) + "\n"
      });
    }
  };
}

export default defineConfig(({ command }) => {
  const shellVersion = readShellVersion();
  const shortHash = crypto.randomBytes(4).toString("hex");
  const buildId = `${shellVersion}-${shortHash}`;
  const builtAt = new Date().toISOString();
  const isDev = command !== "build";

  return {
    base: "./",
    plugins: [
      react(),
      tailwindcss(),
      versionManifestPlugin({ shellVersion, buildId, builtAt })
    ],
    define: {
      __AGY_PWA_VERSION__: JSON.stringify({
        shellVersion,
        buildId,
        builtAt,
        isDev
      })
    },
    server: {
      port: 5173,
      proxy: {
        "/api": "http://127.0.0.1:8796",
        "/manifest.webmanifest": "http://127.0.0.1:8796",
        "/version.json": "http://127.0.0.1:8796",
        "/ws": {
          target: "ws://127.0.0.1:8796",
          ws: true
        }
      }
    },
    build: {
      outDir: "dist",
      sourcemap: false,
      rollupOptions: {
        output: {
          // Libraries change far less often than the app: in their own files they stay
          // cached across app updates instead of being downloaded again with every release.
          manualChunks(id: string) {
            if (!id.includes("node_modules")) return undefined;
            if (/[\\/]node_modules[\\/](\.pnpm[\\/])?(react|react-dom|scheduler)[@\\/]/.test(id)) {
              return "react";
            }
            if (/[\\/]node_modules[\\/](\.pnpm[\\/])?lucide-react[@\\/]/.test(id)) {
              return "icons";
            }
            if (/highlight\.js|[\\/]marked[@\\/]|dompurify/.test(id)) return "markdown";
            return undefined;
          }
        }
      }
    }
  };
});
