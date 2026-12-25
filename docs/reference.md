# Honcho Memory reference

This reference lists the manifests, configuration files, environment variables, MCP tools, CLI commands, file paths, and exit codes for `agy-honcho` (plugin name `honcho`, version `0.1.0`).

## Plugin manifests and runtime dependencies

### Installed core dependencies

| Package | Version | Role |
| :--- | :--- | :--- |
| `@honcho-ai/sdk` | `2.12.0` | Honcho v3 client, peers, sessions, scopes, messages, conclusions, dialectic |
| `@honcho-ai/harness-plugin-core` | `0.2.0` | Shared `hosts.*` config loading, atomic saves, telemetry headers |
| `@modelcontextprotocol/server` | `2.6.0` | Stdio MCP server transport and tool registration |
| `zod` | `4.6.7` | MCP input schema definitions |

### `plugin.json`

| Field | Value | Description |
| :--- | :--- | :--- |
| `name` | `"honcho"` | Unique plugin identifier |
| `displayName` | `"Honcho Memory"` | Human-readable display name |
| `version` | `"0.1.0"` | Plugin version |
| `description` | Summary string | Plugin description shown by Antigravity |
| `logo` | `"assets/logo.svg"` | Relative path to plugin icon |
| `suggestedPrompts` | Array of `3` strings | Starter prompts shown in the Antigravity UI |
| `author` | `{ "name": "agy-honcho contributors" }` | Author metadata object |
| `homepage` | `"https://honcho.dev"` | Project documentation URL |

### `hooks.json`

| Hook key | Event | Command | Timeout |
| :--- | :--- | :--- | :--- |
| `honcho` | `SessionStart` | `./scripts/run-js.sh ./dist/hooks/session-start.js` | `15` seconds |
| `honcho` | `Stop` | `./scripts/run-js.sh ./dist/hooks/stop.js` | `15` seconds |

### `mcp_config.json`

| Server key | Command | Arguments |
| :--- | :--- | :--- |
| `mcpServers.honcho` | `"sh"` | `["-c", "r=$(printenv PLUGIN_ROOT 2>/dev/null \|\| true); [ -n \"$r\" ] \|\| r=.; exec \"$r/scripts/run-js.sh\" \"$r/dist/mcp-server.js\""]` |

### Build, launcher, and repository lookup

| Component | Behavior |
| :--- | :--- |
| `scripts/build.ts` | Compiles `hooks/session-start.ts`, `hooks/stop.ts`, `mcp-server.ts`, and `cli.ts` with `minify: true`, `target: "node"`, `format: "esm"`, `splitting: false`, `sourcemap: "none"`, `metafile: true`, and `dedupeZodPlugin` into standalone bundles under `dist/` |
| `scripts/run-js.sh` | Checks `PATH`, `~/.bun/bin/bun`, `~/.local/share/vite-plus/bin/bun`, `/opt/homebrew/bin/bun`, and `/usr/local/bin/bun` before falling back to `node` in `PATH`, `~/.local/share/vite-plus/bin/node`, `/opt/homebrew/bin/node`, and `/usr/local/bin/node` |
| `getRepoName` in `src/git.ts` | Resolves repository names directly from `.git` directory basenames or non-Git directory basenames without spawning `git`, and falls back to `git rev-parse --git-common-dir` only for linked worktrees, submodules, and bare repositories |

## Configuration files

### Resolution order

Global settings in `hosts.agy` use `schemaVersion: 2` with a host-only reader and read nothing from top-level keys or sibling host blocks.
Configuration values resolve in this order from highest to lowest precedence:

1. Environment variables (the `HONCHO_*` config override variables, including `HONCHO_SESSION_STRATEGY`).
2. Repo-local `.honcho/config.json` (`hosts.agy` overrides top-level fields, and routing keys are kept only when `routingRefused` returns `null`).
3. Global `~/.honcho/config.json` (`hosts.agy` block, written with `schemaVersion: 2` and file mode `0600`).
4. Built-in defaults.

When repo-local `baseUrl` resolves to a different origin than the global server, `agy-honcho` uses only repo-local `apiKey` (or unauthenticated `"none"` if unset) and never sends `HONCHO_API_KEY` or global `hosts.agy.apiKey` to that server.
Otherwise, authentication credentials resolve in this order:

1. `HONCHO_API_KEY` environment variable (`auth.source = "env"`).
2. Repo-local `apiKey` when `routingRefused` returns `null` (`auth.source = "apiKey"`).
3. Global `hosts.agy.apiKey` when present and not a placeholder (`auth.source = "apiKey"`).
4. Otherwise unauthenticated (`auth.source = "none"`), emitting a `placeholder-api-key` warning if a placeholder value is set or `missing-auth` on Honcho Cloud.

### Global `hosts.agy` fields (`~/.honcho/config.json`)

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `apiKey` | `string` | Unset | API key for Honcho Cloud or an authenticated self-hosted server (`<YOUR_HONCHO_API_KEY>` when scaffolded by setup) |
| `peerName` | `string` | OS username or `"user"` | Human peer ID (`[a-zA-Z0-9_-]`, max `512` chars) |
| `workspace` | `string` | `"agy"` | Honcho workspace ID (`[a-zA-Z0-9_-]`, max `512` chars) |
| `aiPeer` | `string` | `"agy"` | Assistant peer ID (`[a-zA-Z0-9_-]`, max `512` chars) |
| `baseUrl` | `string` | `"https://api.honcho.dev"` | Normalized Honcho API origin URL (omitted in file for Honcho Cloud, `<YOUR_HONCHO_BASE_URL>` when scaffolded with `self_hosted=true`) |
| `sessionStrategy` | `"per-chat" \| "per-repo" \| "per-directory"` | `"per-chat"` | Session mapping strategy; invalid values emit an `invalid-session-strategy` error |
| `schemaVersion` | `number` | `2` | Written automatically when saving `hosts.agy` |

Legacy or removed keys (`enabled`, `sessions`, `saveMessages`, `timeoutMs`, `injection`, `tools`, `oauthClientId`, `logging`, `reasoningLevel`, `dashboardUrl`) inside `hosts.agy` are ignored with an `ignored-host-key` warning.
To disable the plugin globally, run `agy plugin disable honcho`.

### Repo-local `.honcho/config.json` fields

`local-config.ts` walks upward from `cwd` to `$HOME`, stops before probing `$HOME`, skips `~/.honcho/config.json`, requires matching POSIX UID, and enforces exact lowercase `.honcho/config.json` on-disk casing on non-symlinked paths.
`routingRefused` also checks the Git index case-insensitively with `:(icase,literal)` under the canonical repository root to block case-insensitive filesystem bypasses.
`loadLocalContext` runs `routingRefused` only when `baseUrl`, `apiKey`, or `dashboardUrl` is present or when diagnostic callers (`status`, `doctor`, and `honcho_get_config`) pass `forceRoutingCheck: true`.
Values inside `hosts.agy` override top-level keys in the same file.

| Field | Type | Routing restricted | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | No | Project-level enable flag (`false` turns off hooks and MCP network tools) |
| `saveMessages` | `boolean` | No | Project-level `Stop` sync toggle |
| `workspace` | `string` | No | Workspace override for the project |
| `peerName` | `string` | No | Human peer override for the project |
| `aiPeer` | `string` | No | Assistant peer override for the project |
| `sessionStrategy` | `"per-chat" \| "per-repo" \| "per-directory"` | No | Overrides global `sessionStrategy` (falling back to global or `"per-chat"`) |
| `sessionName` | `string` | No | Explicit sanitized Honcho session ID override |
| `splitSubmodules` | `boolean` | No | Gives nested Git repositories inside the project their own repo scope |
| `baseUrl` | `string` | Yes | Stripped when `routingRefused` fails |
| `apiKey` | `string` | Yes | Stripped when `routingRefused` fails |
| `dashboardUrl` | `string` | Yes | Stripped when `routingRefused` fails; expands `{workspace}` and `{session}` placeholders when present |

## Environment variables

| Variable | Component | Description |
| :--- | :--- | :--- |
| `HONCHO_API_KEY` | Config, CLI, MCP, Hooks | Highest-precedence API key (not sent when repo-local `baseUrl` changes server origin) |
| `HONCHO_BASE_URL` | Config, CLI, MCP, Hooks | Honcho API base URL override (`HONCHO_URL` accepted as fallback alias) |
| `HONCHO_URL` | Config | Fallback alias when `HONCHO_BASE_URL` is unset |
| `HONCHO_WORKSPACE` | Config | Honcho workspace ID override |
| `HONCHO_PEER_NAME` | Config | Human peer ID override |
| `HONCHO_AI_PEER` | Config | Assistant peer ID override |
| `HONCHO_SESSION_STRATEGY` | Config | Session strategy override (`per-chat`, `per-repo`, or `per-directory`) |
| `HONCHO_CONFIG_PATH` | Config, CLI | Path override for `~/.honcho/config.json` |
| `HONCHO_LOG` | Logging | Boolean override enabling or disabling log writes (default `true`) |
| `HONCHO_LOG_PATH` | Logging | Override path for the capped `256` KB log file |
| `HONCHO_HOOK_TIMEOUT_MS` | Hooks | Millisecond timeout override (`8000` default for `SessionStart`, `10000` for `Stop`) |
| `PLUGIN_DATA` | State | Persistent plugin state directory set by Antigravity |
| `PLUGIN_ROOT` | MCP, Hooks, CLI | Plugin directory set by Antigravity |
| `AGY_PROJECT_DIR` | MCP | Project directory override checked after explicit `cwd` and before MCP client roots, `PWD`, and `process.cwd()` |
| `AGY_CONVERSATION_ID` | MCP | Active conversation ID checked before `CONVERSATION_ID`, `HONCHO_SESSION_NAME`, and `HONCHO_SESSION_ID` |
| `AGY_PLUGINS_DIR` | Installer | Base plugins directory for `install-local.sh` (default `~/.gemini/config/plugins`) |
| `AGY_CONFIG_DIR` | CLI, Installer | Base Antigravity config directory inspected read-only for `hooks.json` (default `~/.gemini/config`) |

Setting `HONCHO_ENABLED=false` has no effect and emits a `deprecated-env` warning.
Disable the plugin with `agy plugin disable honcho` or set `"enabled": false` in repo-local `.honcho/config.json`.

## MCP tools

All ten MCP tool schemas omit JSON Schema bounds keywords (`minimum`, `maximum`, `minItems`, `maxItems`) and clamp bounds in handler code.
Every tool accepts an optional `cwd` string (an absolute path to an existing directory) to resolve repo-local `.honcho/config.json`, scopes, and `per-repo` or `per-directory` session names against the active project.
When explicit `cwd`, `AGY_PROJECT_DIR`, or (when no non-plugin MCP client root applies) the process directory points to `PLUGIN_ROOT` or a subdirectory inside it, diagnostic tools emit an `mcp-cwd-plugin-root` warning and session-scoped actions refuse to guess a session from the plugin directory.

### Tool summary

| Tool | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` | Purpose |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `honcho_chat` | `true` | Unset | Unset | `true` | Ask natural-language dialectic questions |
| `honcho_search` | `true` | Unset | Unset | `true` | Search messages and derived conclusions |
| `honcho_create_conclusion` | `false` | `false` | Unset | `true` | Save a redacted explicit conclusion |
| `honcho_list_conclusions` | `true` | Unset | Unset | `true` | List paginated derived conclusions |
| `honcho_query_conclusions` | `true` | Unset | Unset | `true` | Semantic search over derived conclusions |
| `honcho_delete_conclusion` | `false` | `true` | `true` | `true` | Delete a conclusion by ID |
| `honcho_get_config` | `true` | Unset | Unset | `false` | Read resolved config with masked credentials |
| `honcho_set_config` | `false` | `false` | Unset | `false` | Update a field under `hosts.agy` |
| `honcho_setup` | `false` | `false` | `true` | `false` | Scaffold `hosts.agy` with placeholders without overwriting real credentials |
| `honcho_status` | `true` | Unset | Unset | `true` | Validate config and run a read-only Honcho connectivity check |

### `honcho_chat`

Calls `userPeer.chat` by default or workspace-wide `honcho.chat` when `workspace` is `true`, with a `120,000` millisecond timeout (`CHAT_TIMEOUT_MS`) and `maxRetries: 0`.
When a peer- or session-scoped key returns HTTP `401` or `403` for `scope` or `workspace: true`, `honcho_chat` returns an actionable error instructing the caller to retry without `scope` or `workspace`.

| Parameter | Type | Required | Default | Bounds and notes |
| :--- | :--- | :--- | :--- | :--- |
| `query` | `string` | Yes | None | Trimmed and truncated to `10,000` chars (`MAX_CHAT_QUERY_CHARS`) |
| `scope` | `string \| string[]` | No | Unset | Scope ID or non-empty list, rejecting `scope.` prefix |
| `workspace` | `boolean` | No | `false` | Queries across all peers in workspace when `true` |
| `reasoning_level` | `"minimal" \| "low" \| "medium" \| "high" \| "max"` | No | `"medium"` | Passed directly to Honcho dialectic endpoint |

### `honcho_search`

Searches messages (`session.search` or `honcho.search`) and filters derived conclusions using `DERIVED_ONLY` (`{ level: { in: ["deductive", "inductive", "contradiction"] } }`).
Each returned message or conclusion is truncated to `500` characters (`MAX_SEARCH_CONTENT_CHARS`), and HTTP `401` on scoped keys returns an empty conclusions list.

| Parameter | Type | Required | Default | Bounds and notes |
| :--- | :--- | :--- | :--- | :--- |
| `query` | `string` | Yes | None | Must be non-empty after trimming |
| `limit` | `number` | No | `10` | Clamped in code to `1..50` |
| `scope` | `"session" \| "workspace"` | No | `"workspace"` | Requires active session ID when `"session"` |

### `honcho_create_conclusion`

Redacts secrets with `redactSecrets`, trims whitespace, and saves an explicit conclusion via `userPeer.conclusionsOf(peerName).create`.

| Parameter | Type | Required | Default | Bounds and notes |
| :--- | :--- | :--- | :--- | :--- |
| `content` | `string` | Yes | None | Rejected if empty after secret redaction and trim |
| `session_scoped` | `boolean` | No | `false` | Requires active session ID when `true` |

### `honcho_list_conclusions`

Calls `userPeer.conclusionsOf(peerName).list` filtered by `DERIVED_ONLY`.

| Parameter | Type | Required | Default | Bounds and notes |
| :--- | :--- | :--- | :--- | :--- |
| `page` | `number` | No | `1` | Clamped in code to integer `>= 1` |
| `size` | `number` | No | `20` | Clamped in code to `1..50` |

### `honcho_query_conclusions`

Calls `userPeer.conclusionsOf(peerName).query` filtered by `DERIVED_ONLY`.

| Parameter | Type | Required | Default | Bounds and notes |
| :--- | :--- | :--- | :--- | :--- |
| `query` | `string` | Yes | None | Must be non-empty after trimming |
| `top_k` | `number` | No | `10` | Clamped in code to `1..50` |

### `honcho_delete_conclusion`

Validates `id` against `[A-Za-z0-9._-]` without `..`, URL-encodes it with `encodeURIComponent`, and deletes the conclusion through `userPeer.conclusionsOf(peerName).delete`.

| Parameter | Type | Required | Default | Bounds and notes |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `string` | Yes | None | Non-empty, matching `[A-Za-z0-9._-]` without `..`, and URL-encoded before calling the SDK |

### `honcho_get_config`

Accepts an optional `cwd` parameter and returns JSON diagnostics even when Honcho Cloud credentials are unset.
Output includes `cwd`, masks credentials (`"<YOUR_HONCHO_API_KEY>"`, `"(unset)"`, `"none (self-hosted)"`, or `maskSecret(token)`), masks `local.overrides.apiKey`, sets `auth.hasPlaceholder`, and includes `resolvedSessionName`, `scopes`, `sessionDashboardUrl`, `sources`, `warnings`, `errors`, and `problems`.

### `honcho_set_config`

Updates a single field in `hosts.agy` inside `~/.honcho/config.json` without modifying sibling hosts or top-level keys.
Refuses fields pinned by repo-local `.honcho/config.json`, when `cwd` resolves inside `PLUGIN_ROOT` or a subdirectory inside it, or against an unparseable local config.
Change `baseUrl` with `~/.gemini/config/plugins/honcho/scripts/run-js.sh ~/.gemini/config/plugins/honcho/dist/cli.js setup --base-url <url>` (pass `HONCHO_API_KEY` or `--api-key-stdin` for authenticated targets).

| Parameter | Type | Required | Default | Bounds and notes |
| :--- | :--- | :--- | :--- | :--- |
| `field` | Enum | Yes | None | One of `peerName`, `aiPeer`, `workspace`, or `sessionStrategy` |
| `value` | `string` | Yes | None | Validated as a Honcho identifier (`[a-zA-Z0-9_-]`, max `512` chars) or `sessionStrategy` (`per-chat`, `per-repo`, `per-directory`) |
| `confirm` | `boolean` | No | `false` | Must be `true` to write `workspace`, or returns an impact warning |

### `honcho_setup`

Creates or updates `hosts.agy` in `~/.honcho/config.json` with safe defaults and placeholder values (`<YOUR_HONCHO_API_KEY>`, plus `<YOUR_HONCHO_BASE_URL>` when `self_hosted` is `true`) without overwriting existing real credentials or sibling hosts.
Never accepts raw API keys or arbitrary server URLs.

| Parameter | Type | Required | Default | Bounds and notes |
| :--- | :--- | :--- | :--- | :--- |
| `workspace` | `string` | No | Existing or `"agy"` | Validated as a Honcho workspace identifier |
| `peer_name` | `string` | No | Existing, sibling peer, or OS user | Validated as a Honcho peer identifier |
| `ai_peer` | `string` | No | Existing or `"agy"` | Validated as a Honcho peer identifier |
| `self_hosted` | `boolean` | No | `false` | Writes `<YOUR_HONCHO_BASE_URL>` when no real `baseUrl` is configured |

### `honcho_status`

Accepts an optional `cwd` parameter and calls `collectHonchoStatus` to validate effective configuration (including placeholder detection, schema version, identifiers, and repo-local overlay checks) and run a read-only probe when configuration is valid.
Returns `configValid`, `connected`, `enabled`, `latencyMs`, `configPath`, `cwd`, `workspace`, `endpoint`, `dashboardUrl`, `isCloud`, masked `auth`, `peers`, `session`, `localOverlay`, `queue`, `conclusions`, `problems`, and `error`.

## CLI subcommands and installer

Invoke the CLI from the plugin root with `./scripts/run-js.sh ./dist/cli.js <subcommand>`.

| Command | Flags | Behavior |
| :--- | :--- | :--- |
| `status` | `--json` | Validates config (including placeholder detection) and runs a read-only probe (`GET /queue/status`, falling back to `GET /peers/_probe/card` on scoped-key `401`/`403`) without creating workspaces or peers; reports `configValid`, latency, workspace, endpoint, masked auth, peers, resolved session, repo-local overlay, queue status, and conclusion count |
| `setup` | `--base-url <url>`, `--workspace <id>`, `--peer <name>`, `--ai-peer <name>`, `--session-strategy <strategy>`, `--self-hosted`, `--api-key-stdin`, `--no-verify`, `--json` | Without `--base-url`, `--api-key-stdin`, or `HONCHO_API_KEY`, scaffolds `hosts.agy` with placeholders without overwriting real credentials; otherwise reads API keys only from `HONCHO_API_KEY` or `--api-key-stdin`, rejects `--api-key`, omits `baseUrl` for Honcho Cloud, verifies connectivity unless `--no-verify`, and saves `hosts.agy` atomically |
| `import` | `--dry-run`, `--source <dir>`, `--limit <n>`, `--json` | Scans Antigravity brain transcripts or `--source`, blocks symlinks escaping `--source`, redacts secrets, deduplicates via `import-manifest.json`, and uploads batched chunks |
| `doctor` | `--json` | Verifies config JSON, schema version, identifier validity, `sessionStrategy` validity, endpoint validity, sibling host conflicts (`checkConfig`), Node or Bun runtime, `dist/` bundles, repo-local security, and read-only legacy `honcho-memory` checks in `~/.gemini/config/hooks.json` |
| `install-local.sh` | `--dry-run`, `--help`, `-h` | Copies `plugin.json`, `hooks.json`, `mcp_config.json`, `README.md`, `LICENSE`, `scripts/run-js.sh`, `assets/`, `dist/`, `rules/`, `skills/`, and `docs/` into `${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}/honcho` and warns read-only on legacy `honcho-memory` hooks |

## State, logs, and default paths

| Artifact | Path | Limit and mode |
| :--- | :--- | :--- |
| Global config | `~/.honcho/config.json` or `HONCHO_CONFIG_PATH` | Mode `0600` |
| Conversation state | `$PLUGIN_DATA/conv-<safeId>.json` or `~/.honcho/agy-state/conv-<safeId>.json` | Mode `0600`, retains `syncedStepIndex`, `syncedByteOffset`, `sessionReady`, `transcriptPath`, session metadata, and last `64` SHA-256 hashes |
| Import manifest | `$PLUGIN_DATA/import-manifest.json` or `~/.honcho/agy-state/import-manifest.json` | Mode `0600` |
| Activity log | `~/.honcho/agy-honcho.log` or `HONCHO_LOG_PATH` | Mode `0600`, JSONL rotated to `.log.1` at `256` KB |
| Default transcript roots | `~/.gemini/antigravity-cli/brain`, `~/.gemini/antigravity/brain`, `~/.gemini/antigravity-ide/brain` | Scans `<conversationId>/.system_generated/logs/transcript.jsonl` |
| Installed plugin directory | `~/.gemini/config/plugins/honcho` | Overridden by `AGY_PLUGINS_DIR` |

## Exit codes

| Entrypoint | Code `0` | Non-zero exit |
| :--- | :--- | :--- |
| `SessionStart` hook | Always exits `0` (fails open with `{}`) | Never |
| `Stop` hook | Always exits `0` (fails open with `{}`) | Never |
| `mcp-server.js` | Clean shutdown on `SIGINT` or `SIGTERM` | `1` on fatal startup error |
| `cli.js status` | Config valid and connected | `1` on invalid config, placeholders, missing cloud auth, disabled project, connection error, or invalid option |
| `cli.js setup` | Scaffolded or saved (and verified unless `--no-verify`) | `1` on invalid option, `--api-key`, missing cloud key, verification failure, or save error |
| `cli.js import` | Zero import errors | `1` on invalid option or any import error |
| `cli.js doctor` | Zero checks with `status: "fail"` (warnings exit `0`) | `1` on invalid option or any check with `status: "fail"` |
| `scripts/install-local.sh` | Installed or `--dry-run` verified | `1` on missing `dist/` file, `2` on unknown option |
| `scripts/run-js.sh` | Target process exits `0` | `2` when missing arguments, `127` when neither `bun` nor `node` is found |
| `agy plugin validate . --strict --json` | Zero errors and zero warnings | Non-zero when any error or warning is found |
