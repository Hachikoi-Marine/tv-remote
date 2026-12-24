#!/usr/bin/env bash
# Starts the TV remote on Linux (or macOS). Stop it with Ctrl+C.
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo "Node.js 18 or newer and npm are needed. Install them with your package manager." >&2
  exit 1
fi
if [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  echo "Node.js 18 or newer is needed; you have $(node --version)." >&2
  exit 1
fi

[ -d node_modules/ws ] || npm install
if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && command -v xdg-open >/dev/null; then
  (sleep 1; xdg-open http://localhost:8090 >/dev/null 2>&1) &
fi
exec node server.js
