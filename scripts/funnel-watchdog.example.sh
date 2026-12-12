#!/usr/bin/env bash
set -euo pipefail

# Generic Tailscale Funnel watchdog example for AgyLink.
# Periodically checks public health endpoint reachability and rebuilds the
# Funnel mapping automatically if Tailscale resets or restarts.

TAILSCALE_BIN="${TAILSCALE_BIN:-tailscale}"
TAILSCALE_SOCKET="${TAILSCALE_SOCKET:-}"
FUNNEL_PORT="${FUNNEL_PORT:-443}"
FUNNEL_PATH="${FUNNEL_PATH:-/agy}"
RELAY_PORT="${RELAY_PORT:-8796}"
CHECK_URL="${CHECK_URL:-https://your-machine.your-tailnet.ts.net${FUNNEL_PATH}/api/health}"

TS_ARGS=()
if [[ -n "$TAILSCALE_SOCKET" ]]; then
  TS_ARGS+=(--socket="$TAILSCALE_SOCKET")
fi

ensure_funnel() {
  local target="http://127.0.0.1:${RELAY_PORT}"
  if [[ -n "$FUNNEL_PATH" && "$FUNNEL_PATH" != "/" ]]; then
    "$TAILSCALE_BIN" "${TS_ARGS[@]}" funnel --bg --yes "--https=${FUNNEL_PORT}" "--set-path=${FUNNEL_PATH}" "$target"
  else
    "$TAILSCALE_BIN" "${TS_ARGS[@]}" funnel --bg --yes "--https=${FUNNEL_PORT}" "$target"
  fi
}

if ! curl -fsS --max-time 8 "$CHECK_URL" >/dev/null 2>&1; then
  echo "[$(date -Is)] AgyLink Funnel check failed ($CHECK_URL), ensuring route..."
  ensure_funnel
fi
