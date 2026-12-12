#!/usr/bin/env bash
set -euo pipefail

# Generic macOS LaunchAgent installer for AgyLink Relay + static PWA hosting.
# Placed under ~/Library/Application Support/agy-link to comply with macOS TCC
# background execution rules (avoid placing LaunchAgent scripts under ~/Desktop).

REPO_DIR="${AGY_LINK_REPO_DIR:-$HOME/Projects/agy-link}"
SUPPORT_DIR="$HOME/Library/Application Support/agy-link"
LOG_DIR="$SUPPORT_DIR/logs"
PLIST_PATH="$HOME/Library/LaunchAgents/com.agylink.relay.plist"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
RELAY_ENTRY="$REPO_DIR/apps/relay/dist/index.js"
PWA_DIST="${PWA_DIST_DIR:-$REPO_DIR/apps/pwa/dist}"

RELAY_HOST="${HOST:-127.0.0.1}"
RELAY_PORT="${PORT:-8796}"
RELAY_BASE_PATH="${BASE_PATH:-}"

if [[ ! -f "$RELAY_ENTRY" ]]; then
  echo "Missing $RELAY_ENTRY — run 'pnpm build' inside $REPO_DIR first." >&2
  exit 1
fi

mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"

cat > "$SUPPORT_DIR/run-relay.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export HOME="$HOME"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export HOST="$RELAY_HOST"
export PORT="$RELAY_PORT"
export BASE_PATH="$RELAY_BASE_PATH"
export PWA_DIST_DIR="$PWA_DIST"
exec "$NODE_BIN" "$RELAY_ENTRY"
EOF
chmod +x "$SUPPORT_DIR/run-relay.sh"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.agylink.relay</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$SUPPORT_DIR/run-relay.sh</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/relay.out.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/relay.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>$HOME</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
</dict>
</plist>
EOF

echo "Generated LaunchAgent: $PLIST_PATH"
echo "Bootstrap & start: launchctl bootstrap gui/\$(id -u) \"$PLIST_PATH\""
echo "Restart later:     launchctl kickstart -k gui/\$(id -u)/com.agylink.relay"
