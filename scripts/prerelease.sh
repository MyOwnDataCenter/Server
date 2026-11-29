#!/usr/bin/env bash
# My Own Data Center pre-release: puts this server on the pre-release channel, or takes it off.
# Run it in a terminal on the server, as the user My Own Data Center runs as (not root):
#
#   Join (or update now):
#     curl -fsSL https://raw.githubusercontent.com/MyOwnDataCenter/server/prerelease/scripts/prerelease.sh | bash
#
#   Leave (back to the stable release):
#     curl -fsSL https://raw.githubusercontent.com/MyOwnDataCenter/server/prerelease/scripts/prerelease.sh | bash -s -- --leave
#
# Pre-release builds are for testing. They get fixes first, and they can have problems the stable
# release doesn't. On the channel, Settings → Updates says "Pre-release" and offers new pre-release
# builds like normal updates.
#
# What joining does:
#   1. Writes ~/.local/share/omarchy-server/omarchyd/update-channel ("prerelease"), so updates come
#      from the pre-release branch, and removes any development-build update hold.
#   2. Installs the pre-release build with the normal installer (it asks for your sudo password).
#   3. Waits a moment, then prints a short report to paste into a bug report (no passwords or keys).
set -euo pipefail
REPO_RAW=https://raw.githubusercontent.com/MyOwnDataCenter/server
BASE=${OMARCHY_SERVER_BASE:-${XDG_DATA_HOME:-$HOME/.local/share}/omarchy-server}
DATA="$BASE/omarchyd"
say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

[ "$(id -u)" -ne 0 ] || { echo "Run this as your normal user, not root (it uses sudo itself when needed)."; exit 1; }

if [ "${1:-}" = "--leave" ]; then
	say "Leaving the pre-release channel"
	rm -f "$DATA/update-channel" "$DATA/update-hold"
	say "Installing the stable release"
	curl -fsSL "$REPO_RAW/main/install.sh" | bash
	say "Done: this server is back on the stable release and updates normally."
	exit 0
fi
[ -z "${1:-}" ] || { echo "Unknown option: $1 (use --leave to go back to the stable release)"; exit 1; }

cat <<'EOF'

  My Own Data Center · Pre-release
  ---------------------------------
  This is a test build. It can have problems the stable release doesn't.
  Keep a backup of anything important, and report what you find.

EOF

say "1/3 Switching this server to the pre-release channel"
mkdir -p "$DATA"
printf 'prerelease\n' > "$DATA/update-channel"
rm -f "$DATA/update-hold"
echo "update channel: prerelease"

say "2/3 Installing the pre-release build"
curl -fsSL "$REPO_RAW/prerelease/install.sh" | OMARCHY_SERVER_BRANCH=prerelease bash

say "3/3 Report (paste this into a bug report if something is wrong)"
sleep 20
APP="$BASE/app"
version=$(node -p "require('$APP/package.json').version" 2>/dev/null || echo unknown)
commit=$(git -C "$APP" rev-parse --short HEAD 2>/dev/null || echo unknown)
echo "version: $version ($commit) · channel: $(cat "$DATA/update-channel" 2>/dev/null || echo stable)"
for unit in omarchyd omarchy-server-web modc-cloudflared; do
	if systemctl --user cat "$unit.service" >/dev/null 2>&1; then
		echo "$unit: $(systemctl --user is-active "$unit.service" 2>/dev/null || true)"
	fi
done
journalctl --user -u omarchyd --since "-2 min" --no-pager 2>/dev/null | grep -E '\[connect\]' | tail -8 || true
cat <<'EOF'

You're on the pre-release. Next: on myowndatacenter.com, open Data centers and pair this server.
To leave later: run this script again with --leave.
EOF
