#!/usr/bin/env bash
set -euo pipefail

# Generic macOS LaunchAgent installer for AgyLink Daemon.
# Keep runner scripts under ~/Library/Application Support/agy-link (never ~/Desktop)
# so macOS TCC background permissions do not block LaunchAgent execution.

REPO_DIR="${AGY_LINK_REPO_DIR:-$HOME/Projects/agy-link}"
SUPPORT_DIR="$HOME/Library/Application Support/agy-link"
LOG_DIR="$SUPPORT_DIR/logs"
PLIST_PATH="$HOME/Library/LaunchAgents/com.agylink.daemon.plist"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
DAEMON_ENTRY="$REPO_DIR/apps/daemon/dist/index.js"

RELAY_URL="${AGY_LINK_RELAY_URL:-ws://127.0.0.1:8796/ws}"
DEFAULT_NAME="$(scutil --get ComputerName 2>/dev/null || hostname)"
DEVICE_NAME="${AGY_LINK_DEVICE_NAME:-$DEFAULT_NAME}"

if [[ ! -f "$DAEMON_ENTRY" ]]; then
  echo "Missing $DAEMON_ENTRY — run 'pnpm build' inside $REPO_DIR first." >&2
  exit 1
fi

mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"

cat > "$SUPPORT_DIR/run-daemon.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export HOME="$HOME"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export AGY_LINK_RELAY_URL="$RELAY_URL"
export AGY_LINK_DEVICE_NAME="$DEVICE_NAME"
exec "$NODE_BIN" "$DAEMON_ENTRY" start
EOF
chmod +x "$SUPPORT_DIR/run-daemon.sh"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.agylink.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$SUPPORT_DIR/run-daemon.sh</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/daemon.out.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/daemon.err.log</string>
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
echo "Restart later:     launchctl kickstart -k gui/\$(id -u)/com.agylink.daemon"
echo "Generate pair code: $NODE_BIN \"$DAEMON_ENTRY\" pair"
