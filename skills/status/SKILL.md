---
name: status
description: "Validate the effective Honcho configuration and run a read-only connectivity check. Use when the user invokes /honcho:status or asks to check Honcho memory status."
---

# Honcho status

Validate the effective configuration and run a read-only connectivity check against Honcho.

1. Call `honcho_status` via MCP with `cwd` set to the active workspace directory.
2. Report `configValid`, `connected`, `enabled`, `latencyMs`, `configPath`, `cwd`, `endpoint`, `dashboardUrl`, `isCloud`, `workspace`, `peers`, masked `auth`, `session`, `localOverlay`, `queue`, `conclusions`, and every item in `problems` verbatim.
3. Never print or reconstruct raw API keys from any file or command output.
4. When `configValid` is false or `connected` is false, relay `error` verbatim and suggest `/honcho:setup`, editing `configPath`, editing `localOverlay.file`, or fixing `HONCHO_*` environment variables as appropriate.
5. If the user needs deeper local diagnostics (runtimes, `dist/` bundles, sibling host drift, or legacy `hooks.json` entries), direct them to run `~/.gemini/config/plugins/honcho/scripts/run-js.sh ~/.gemini/config/plugins/honcho/dist/cli.js doctor` from the active workspace directory.
