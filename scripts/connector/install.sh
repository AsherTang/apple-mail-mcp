#!/bin/bash
# Installs (or reinstalls) the Apple Mail remote connector as a per-user
# LaunchAgent and exposes it through Tailscale Funnel.
#
#   scripts/connector/install.sh [https://your-machine.your-tailnet.ts.net:8443]
#
# Safe to re-run after `git pull`: refreshes the Python env, rebuilds the
# gateway and restarts the agent.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
GATEWAY="$REPO/connector"
LABEL="com.ashertang.apple-mail-connector"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/apple-mail-connector.log"
ENV_FILE="$HOME/.config/apple-mail-connector.env"
DEFAULT_PORT=3031
# Funnel serves only 443, 8443 and 10000; 443 belongs to the EventKit connector.
DEFAULT_FUNNEL_PORT=8443

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf '\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }
# XML-escape a value for the plist (paths may contain & < > ").
xml() { python3 -c 'import html,sys; sys.stdout.write(html.escape(sys.argv[1]))' "$1"; }
env_value() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true; }

# 0. Preconditions — checked before anything is changed.
NODE="$(command -v node || true)"
[[ -n "$NODE" ]] || die "node not found on PATH. Install it with: brew install node"
command -v pnpm >/dev/null || die "pnpm not found on PATH. Install it with: brew install pnpm"
UV="$(command -v uv || true)"
[[ -n "$UV" ]] || die "uv not found on PATH. Install it with: brew install uv"
[[ -d /System/Applications/Mail.app || -d /Applications/Mail.app ]] || die "Mail.app not found"

TAILSCALE="${TAILSCALE:-}"
if [[ -z "$TAILSCALE" ]]; then
  if [[ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]]; then
    TAILSCALE=/Applications/Tailscale.app/Contents/MacOS/Tailscale
  else
    TAILSCALE="$(command -v tailscale || true)"
  fi
fi
[[ -n "$TAILSCALE" && -x "$TAILSCALE" ]] ||
  die "Tailscale CLI not found (set TAILSCALE=/path/to/tailscale). Funnel is required for Claude to reach the connector."
TS_STATE="$("$TAILSCALE" status --json 2>/dev/null |
  python3 -c 'import json,sys; print(json.load(sys.stdin).get("BackendState",""))' 2>/dev/null || true)"
[[ "$TS_STATE" == "Running" ]] ||
  die "Tailscale is not connected (state: ${TS_STATE:-unknown}). Open the Tailscale app and log in, then re-run."

# 1. Config file (kept across reinstalls).
if [[ ! -f "$ENV_FILE" ]]; then
  PUBLIC_URL="${1:-}"
  if [[ -z "$PUBLIC_URL" ]]; then
    DNS="$("$TAILSCALE" status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' || true)"
    [[ -n "$DNS" ]] || die "Could not read this machine's Tailscale DNS name; pass the public URL as the first argument"
    PUBLIC_URL="https://$DNS:$DEFAULT_FUNNEL_PORT"
  fi
  mkdir -p "$(dirname "$ENV_FILE")"
  (
    umask 077
    cat > "$ENV_FILE" <<ENV
# Apple Mail Connector configuration (read by the LaunchAgent and admin CLI)
CONNECTOR_PUBLIC_URL=$PUBLIC_URL
CONNECTOR_PORT=$DEFAULT_PORT
ENV
  )
  say "Wrote $ENV_FILE"
else
  say "Using existing $ENV_FILE"
  [[ -z "${1:-}" ]] || say "Ignoring argument $1: edit CONNECTOR_PUBLIC_URL in $ENV_FILE to change the URL"
fi
PORT="$(env_value CONNECTOR_PORT)"
PORT="${PORT:-$DEFAULT_PORT}"
PUBLIC_URL="$(env_value CONNECTOR_PUBLIC_URL)"
[[ -n "$PUBLIC_URL" ]] || die "CONNECTOR_PUBLIC_URL is missing from $ENV_FILE"
# The Funnel port is the public URL's port (443 when it has none).
FUNNEL_PORT="$(python3 -c 'import sys,urllib.parse as u; print(u.urlsplit(sys.argv[1]).port or 443)' "$PUBLIC_URL")"
case "$FUNNEL_PORT" in 443|8443|10000) ;; *) die "Funnel only serves ports 443, 8443 and 10000 (CONNECTOR_PUBLIC_URL uses $FUNNEL_PORT)" ;; esac
# 443 serves the EventKit connector on this Mac; only take it deliberately.
[[ "$FUNNEL_PORT" != 443 || "${ALLOW_FUNNEL_443:-}" == 1 ]] ||
  die "CONNECTOR_PUBLIC_URL has no port, i.e. Funnel 443, which other services may use. Use :8443 (or set ALLOW_FUNNEL_443=1)"

# 2. Python backend: a project venv with pinned dependencies. Mail is only
#    reached through osascript, so the interpreter needs no macOS permission
#    of its own; the Automation grant belongs to the LaunchAgent's node.
say "Preparing Python backend"
cd "$REPO"
[[ -x .venv/bin/python ]] || "$UV" venv --quiet --python 3.12 .venv
"$UV" pip install --quiet --python .venv/bin/python -e . -c connector/python-constraints.txt
PYTHONPATH="$REPO/plugin" .venv/bin/python -c 'import asyncio, apple_mail_mcp; from apple_mail_mcp.connector import build_connector_server; asyncio.run(build_connector_server(apple_mail_mcp.mcp))' ||
  die "Python backend failed its self-check"

# 3. Build the gateway into a fresh directory and swap it in only on
#    success, so a failed build never leaves the running agent without code.
say "Building gateway"
cd "$GATEWAY"
pnpm install --frozen-lockfile >/dev/null
rm -rf dist.new
pnpm exec tsc -p tsconfig.build.json --outDir dist.new
rm -rf dist.old
[[ -d dist ]] && mv dist dist.old
mv dist.new dist
rm -rf dist.old

# 4. LaunchAgent.
say "Installing LaunchAgent $LABEL"
mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$NODE")</string>
    <string>$(xml "$GATEWAY/dist/http/main.js")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$GATEWAY")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>NODE_ENV</key><string>production</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$(xml "$LOG")</string>
  <key>StandardErrorPath</key><string>$(xml "$LOG")</string>
</dict>
</plist>
PLIST
plutil -lint "$PLIST" >/dev/null || die "Generated plist is invalid: $PLIST"

# bootout is asynchronous; bootstrapping before the old job is gone fails
# with "Bootstrap failed: 5: Input/output error". Wait for the old process to
# exit too, so the health check below is answered by the new one.
OLD_PID="$(launchctl print "gui/$UID/$LABEL" 2>/dev/null | awk '/^\tpid = /{print $3}' || true)"
launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
for _ in $(seq 1 50); do
  if ! launchctl print "gui/$UID/$LABEL" >/dev/null 2>&1 &&
    { [[ -z "$OLD_PID" ]] || ! kill -0 "$OLD_PID" 2>/dev/null; }; then
    break
  fi
  sleep 0.2
done
launchctl bootstrap "gui/$UID" "$PLIST"

# Startup includes launching Mail and the Python backend; allow 30 s.
for _ in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null || die "Connector did not start; see $LOG"
say "Connector is up on 127.0.0.1:$PORT"

# 5. Tailscale Funnel (persists across reboots). `tailscale funnel` blocks
#    forever when Funnel is not enabled for the tailnet, so check first.
if ! "$TAILSCALE" status --json | python3 -c 'import json,sys; s=json.load(sys.stdin)["Self"]; sys.exit(0 if any(k == "funnel" or k.endswith("/funnel") for k in (s.get("CapMap") or {})) else 1)'; then
  die "Funnel is not enabled for this tailnet. Run: \"$TAILSCALE\" funnel --https=$FUNNEL_PORT $PORT  and open the link it prints, then re-run this script."
fi
# Who serves <funnel port>? Prints ours / absent / foreign:<target>. Parsed
# from JSON, not grepped: grep -q under pipefail misreports through SIGPIPE.
route_state() {
  { "$TAILSCALE" serve status --json 2>/dev/null || echo '{}'; } | python3 -c '
import json, sys
funnel_port, port = sys.argv[1], sys.argv[2]
try:
    cfg = json.load(sys.stdin)
except ValueError:
    cfg = {}
targets = (f"http://127.0.0.1:{port}", f"http://localhost:{port}")
on = any(k.endswith(f":{funnel_port}") and v for k, v in (cfg.get("AllowFunnel") or {}).items())
sites = [s for k, s in (cfg.get("Web") or {}).items() if k.endswith(f":{funnel_port}")]
handlers = [h for s in sites for h in (s.get("Handlers") or {}).values()]
if str(funnel_port) in (cfg.get("TCP") or {}) and not sites:
    print("foreign:tcp"); sys.exit()
if not handlers:
    print("absent"); sys.exit()
others = [h.get("Proxy") or h.get("Path") or h.get("Text") or "?" for h in handlers if h.get("Proxy") not in targets]
if others:
    print("foreign:" + ",".join(map(str, others)))
else:
    print("ours" if on else "ours-no-funnel")
' "$FUNNEL_PORT" "$PORT"
}
ROUTE="$(route_state)"
if [[ "$ROUTE" == ours ]]; then
  say "Funnel already routes :$FUNNEL_PORT to port $PORT"
elif [[ "$ROUTE" == foreign:* ]]; then
  die "Funnel port $FUNNEL_PORT already serves ${ROUTE#foreign:}; not touching it. Pick another port in CONNECTOR_PUBLIC_URL (443, 8443 or 10000)."
elif ! "$TAILSCALE" funnel --bg --https="$FUNNEL_PORT" "$PORT" >/dev/null 2>&1; then
  # The Mac app only lets admins/operators change serve config.
  printf '\033[33mFunnel not configured yet.\033[0m This account cannot change Tailscale serve settings.\n' >&2
  printf 'From an admin account run once:\n  sudo "%s" funnel --bg --https=%s %s\n' "$TAILSCALE" "$FUNNEL_PORT" "$PORT" >&2
fi

say "Connector URL for Claude: ${PUBLIC_URL%/}/mcp"
say "Status: (cd \"$GATEWAY\" && pnpm connector:status)"
say "Logs: $LOG"
say "First run: macOS asks on this Mac's screen whether \"node\" may control \"Mail\" — click OK."
