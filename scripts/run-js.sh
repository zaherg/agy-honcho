#!/bin/sh
set -eu

if [ "$#" -lt 1 ]; then
  echo "Usage: run-js.sh <script.js> [args...]" >&2
  exit 2
fi

find_runtime() {
  if command -v bun >/dev/null 2>&1; then
    command -v bun
    return 0
  fi

  for candidate in \
    "${HOME:+$HOME/.bun/bin/bun}" \
    "${HOME:+$HOME/.local/share/vite-plus/bin/bun}" \
    "/opt/homebrew/bin/bun" \
    "/usr/local/bin/bun"
  do
    if [ -n "$candidate" ] && [ -f "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi

  for candidate in \
    "${HOME:+$HOME/.local/share/vite-plus/bin/node}" \
    "${HOME:+$HOME/.volta/bin/node}" \
    "${HOME:+$HOME/.local/share/mise/shims/node}" \
    "${HOME:+$HOME/.asdf/shims/node}" \
    "${HOME:+$HOME/.local/share/fnm/aliases/default/bin/node}" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node"
  do
    if [ -n "$candidate" ] && [ -f "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  return 1
}

RUNTIME="$(find_runtime || true)"
if [ -z "$RUNTIME" ]; then
  echo "agy-honcho: neither bun nor node runtime was found in PATH or standard directories (~/.bun/bin, ~/.local/share/vite-plus/bin, /opt/homebrew/bin, /usr/local/bin)." >&2
  exit 127
fi

exec "$RUNTIME" "$@"
