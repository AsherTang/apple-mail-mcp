#!/bin/bash
# Stops and removes the Apple Mail connector's LaunchAgent and its Funnel
# route. Keeps passkeys, tokens, the Python venv and
# ~/.config/apple-mail-connector.env. Never touches other Funnel routes
# (the EventKit connector on 443).
set -euo pipefail
LABEL="com.ashertang.apple-mail-connector"
ENV_FILE="$HOME/.config/apple-mail-connector.env"
TAILSCALE="${TAILSCALE:-/Applications/Tailscale.app/Contents/MacOS/Tailscale}"
[[ -x "$TAILSCALE" ]] || TAILSCALE="$(command -v tailscale || true)"

env_value() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
PORT="$(env_value CONNECTOR_PORT)"
PORT="${PORT:-3031}"
PUBLIC_URL="$(env_value CONNECTOR_PUBLIC_URL)"
FUNNEL_PORT="$(python3 -c 'import sys,urllib.parse as u; print(u.urlsplit(sys.argv[1]).port or 443)' "${PUBLIC_URL:-https://x:8443}")"

launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo "Removed LaunchAgent $LABEL."

# Remove the Funnel route only when port $FUNNEL_PORT serves nothing but
# this connector.
if [[ -n "$TAILSCALE" ]]; then
  VERDICT="$("$TAILSCALE" serve status --json 2>/dev/null | python3 -c '
import json, sys
funnel_port, port = sys.argv[1], sys.argv[2]
try:
    cfg = json.load(sys.stdin)
except ValueError:
    print("none"); sys.exit()
web = {k: v for k, v in (cfg.get("Web") or {}).items() if k.endswith(f":{funnel_port}")}
handlers = [h for site in web.values() for h in (site.get("Handlers") or {}).values()]
ours = [h for h in handlers if h.get("Proxy") in (f"http://127.0.0.1:{port}", f"http://localhost:{port}")]
print("none" if not ours else "only" if len(ours) == len(handlers) and len(web) == 1 else "shared")
' "$FUNNEL_PORT" "$PORT")" || VERDICT=none
  case "$VERDICT" in
    none) echo "No Funnel route for this connector." ;;
    only)
      if "$TAILSCALE" funnel --https="$FUNNEL_PORT" off >/dev/null 2>&1; then
        echo "Removed the Funnel route on $FUNNEL_PORT."
      else
        echo "Could not remove the Funnel route (needs an admin account). From an admin account run:" >&2
        echo "  sudo \"$TAILSCALE\" funnel --https=$FUNNEL_PORT off" >&2
      fi
      ;;
    *)
      echo "Port $FUNNEL_PORT also serves other routes; left Funnel untouched. Remove this connector's route by hand:" >&2
      echo "  \"$TAILSCALE\" serve status" >&2
      ;;
  esac
fi
echo "State kept in ~/Library/Application Support/apple-mail-connector."
