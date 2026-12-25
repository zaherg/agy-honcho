#!/bin/sh
set -eu

DRY_RUN=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      ;;
    -h|--help)
      cat <<'EOF'
Usage: install-local.sh [--dry-run]

Install built agy-honcho plugin files into:
  ${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}/honcho

Options:
  --dry-run   Verify build outputs and print planned operations without writing files.
  -h, --help  Show this help message.
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"

PLUGINS_DIR="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}"
TARGET_DIR="$PLUGINS_DIR/honcho"
CONFIG_DIR="${AGY_CONFIG_DIR:-$HOME/.gemini/config}"
USER_HOOKS_FILE="$CONFIG_DIR/hooks.json"

for required_file in \
  "plugin.json" \
  "hooks.json" \
  "mcp_config.json" \
  "scripts/run-js.sh" \
  "dist/hooks/session-start.js" \
  "dist/hooks/stop.js" \
  "dist/mcp-server.js" \
  "dist/cli.js" \
  "dist/package.json"
do
  if [ ! -f "$REPO_ROOT/$required_file" ]; then
    echo "Missing required file: $REPO_ROOT/$required_file" >&2
    echo "Run 'bun run build' before installing." >&2
    exit 1
  fi
done

copy_file() {
  src="$1"
  dst="$2"
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] cp "%s" "%s"\n' "$src" "$dst"
  else
    cp "$src" "$dst"
  fi
}

copy_dir() {
  src="$1"
  dst="$2"
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] rm -rf "%s" && cp -R "%s" "%s"\n' "$dst" "$src" "$dst"
  else
    rm -rf "$dst"
    cp -R "$src" "$dst"
  fi
}

if [ "$DRY_RUN" -eq 1 ]; then
  printf '[dry-run] mkdir -p "%s/scripts"\n' "$TARGET_DIR"
else
  mkdir -p "$TARGET_DIR/scripts"
fi

for f in "plugin.json" "hooks.json" "mcp_config.json"; do
  copy_file "$REPO_ROOT/$f" "$TARGET_DIR/$f"
done

if [ -f "$REPO_ROOT/README.md" ]; then
  copy_file "$REPO_ROOT/README.md" "$TARGET_DIR/README.md"
fi

if [ -f "$REPO_ROOT/LICENSE" ]; then
  copy_file "$REPO_ROOT/LICENSE" "$TARGET_DIR/LICENSE"
fi

copy_file "$REPO_ROOT/scripts/run-js.sh" "$TARGET_DIR/scripts/run-js.sh"
if [ "$DRY_RUN" -eq 1 ]; then
  printf '[dry-run] chmod +x "%s/scripts/run-js.sh"\n' "$TARGET_DIR"
else
  chmod +x "$TARGET_DIR/scripts/run-js.sh"
fi

for d in "assets" "dist" "rules" "skills" "docs"; do
  if [ -d "$REPO_ROOT/$d" ]; then
    copy_dir "$REPO_ROOT/$d" "$TARGET_DIR/$d"
  fi
done

if [ -f "$USER_HOOKS_FILE" ] && grep -qi 'honcho-memory' "$USER_HOOKS_FILE" 2>/dev/null; then
  printf 'Warning: Legacy manual "honcho-memory" hook detected in %s.\n' "$USER_HOOKS_FILE" >&2
  printf 'Remove the manual hook entry after installing this plugin to prevent duplicate hook runs.\n' >&2
fi

if [ "$DRY_RUN" -eq 1 ]; then
  printf '[dry-run] No files were modified. Target directory: %s\n' "$TARGET_DIR"
else
  printf 'Installed agy-honcho plugin to %s\n' "$TARGET_DIR"
fi
