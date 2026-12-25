# Honcho Memory reference

`agy-honcho` installs under the Antigravity plugin identifier `honcho` at version `0.1.0`.

Run this command from the repository root to regenerate the manifest metadata, dependency ranges, locked versions, customization counts, and bundle count documented below:

```sh
bun -e '
	const fs = require("node:fs");
	const plugin = JSON.parse(fs.readFileSync("plugin.json", "utf8"));
	const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
	const lock = fs.readFileSync("bun.lock", "utf8");
	const resolved = Object.fromEntries(
		Object.keys(pkg.dependencies).map((name) => {
			const m = lock.match(new RegExp(`"${name}": \\["${name}@([^"]+)"`));
			return [name, { declared: pkg.dependencies[name], locked: m ? m[1] : null }];
		}),
	);
	const rules = fs.readdirSync("rules").filter((f) => f.endsWith(".md"));
	const skills = fs.readdirSync("skills").filter((d) => fs.existsSync(`skills/${d}/SKILL.md`));
	const dist = [
		"dist/hooks/session-start.js",
		"dist/hooks/stop.js",
		"dist/mcp-server.js",
		"dist/cli.js",
		"dist/package.json",
	].filter((f) => fs.existsSync(f));
	console.log(JSON.stringify({ plugin: plugin.name, version: plugin.version, dependencies: resolved, rules: rules.length, skills: skills.length, distFiles: dist.length }, null, 2));
'
```

## Plugin manifests, customizations, and runtime bundles

### Runtime dependencies

`package.json` declares four runtime dependencies and `bun.lock` pins their resolved versions:

- `@honcho-ai/sdk` is declared as `^2.11.0` and locked at `2.12.0`.
  It provides the Honcho v3 client for peers, sessions, scopes, messages, conclusions, and dialectic queries.
- `@honcho-ai/harness-plugin-core` is declared as `^0.2.0` and locked at `0.2.0`.
  It provides shared `hosts.*` configuration loading, atomic file writes, and telemetry headers.
- `@modelcontextprotocol/server` is declared as `^2.6.0` and locked at `2.6.0`.
  It provides the stdio MCP server transport and tool registration APIs.
- `zod` is declared as `^4.6.7` and locked at `4.6.7`.
  It defines MCP tool input schemas.

### `plugin.json`

`plugin.json` defines eight manifest fields:

- `name` is `"honcho"`.
- `displayName` is `"Honcho Memory"`.
- `version` is `"0.1.0"`.
- `description` summarizes `SessionStart` profile loading, `Stop` turn syncing, and MCP tools.
- `logo` is `"assets/logo.svg"`.
- `suggestedPrompts` is an array of `3` starter prompt strings shown in Antigravity.
- `author` is `{ "name": "agy-honcho contributors" }`.
- `homepage` is `"https://honcho.dev"`.

### `hooks.json`

`hooks.json` registers two command hooks under the `honcho` key, each with a `15`-second timeout:

- `SessionStart` runs `./scripts/run-js.sh ./dist/hooks/session-start.js`.
- `Stop` runs `./scripts/run-js.sh ./dist/hooks/stop.js`.

### `mcp_config.json`

`mcp_config.json` registers one stdio server under `mcpServers.honcho`:

- `command` is `"sh"`.
- `args` is `["-c", "r=$(printenv PLUGIN_ROOT 2>/dev/null || true); [ -n \"$r\" ] || r=.; exec \"$r/scripts/run-js.sh\" \"$r/dist/mcp-server.js\""]`.

### Bundled rule and skills

The plugin ships one rule file and six skills that Antigravity exposes as `/honcho:*` commands:

- `rules/AGENTS.md` defines cross-session recall, duplicate checks before saving conclusions, `cwd` forwarding on `honcho_*` tool calls, and user confirmation gates for `honcho_delete_conclusion` and `workspace` updates.
- `skills/setup/SKILL.md` backs `/honcho:setup` and writes placeholder settings to `hosts.agy` through `honcho_setup`.
- `skills/status/SKILL.md` backs `/honcho:status` and reports configuration validation and live connectivity through `honcho_status`.
- `skills/config/SKILL.md` backs `/honcho:config` and inspects or updates `peerName`, `aiPeer`, `workspace`, and `sessionStrategy` through `honcho_get_config` and `honcho_set_config`.
- `skills/import/SKILL.md` backs `/honcho:import` and previews historical transcript imports with `cli.js import --dry-run --json` before running a live import.
- `skills/insights/SKILL.md` backs `/honcho:insights` and turns recurring patterns from `honcho_chat` and `honcho_list_conclusions` into proposed `AGENTS.md`, rule, and skill diffs.
- `skills/interview/SKILL.md` backs `/honcho:interview` and runs a one-question-at-a-time developer preference interview backed by `honcho_create_conclusion`.

### Build, launcher, and repository lookup

Three local components handle bundling, runtime resolution, and Git scope naming:

- `scripts/build.ts` compiles `hooks/session-start.ts`, `hooks/stop.ts`, `mcp-server.ts`, and `cli.ts` with `minify: true`, `target: "node"`, `format: "esm"`, `splitting: false`, `sourcemap: "none"`, `metafile: true`, and `dedupeZodPlugin`.
  It writes `dist/hooks/session-start.js`, `dist/hooks/stop.js`, `dist/mcp-server.js`, `dist/cli.js`, and `dist/package.json` containing `{ "type": "module" }`, and verifies zero duplicate bundled packages.
- `scripts/run-js.sh` searches for `bun` in `PATH`, `~/.bun/bin/bun`, `~/.local/share/vite-plus/bin/bun`, `/opt/homebrew/bin/bun`, and `/usr/local/bin/bun`.
  When `bun` is absent, it falls back to `node` in `PATH`, `~/.local/share/vite-plus/bin/node`, `~/.volta/bin/node`, `~/.local/share/mise/shims/node`, `~/.asdf/shims/node`, `~/.local/share/fnm/aliases/default/bin/node`, `/opt/homebrew/bin/node`, and `/usr/local/bin/node`.
- `getRepoName` in `src/git.ts` reads repository names directly from standard `.git` directory roots or non-Git directory basenames without spawning `git`.
  It runs `git rev-parse --git-common-dir` only for linked worktrees, submodules, and bare repositories.

## Configuration files

### Resolution order

Global settings under `hosts.agy` use `schemaVersion: 2` with `agyHostOnlyReader` and never inherit top-level keys or sibling host blocks.
Settings resolve from highest to lowest precedence:

1. `HONCHO_*` environment variables: `HONCHO_API_KEY`, `HONCHO_BASE_URL`, `HONCHO_URL`, `HONCHO_WORKSPACE`, `HONCHO_PEER_NAME`, `HONCHO_AI_PEER`, and `HONCHO_SESSION_STRATEGY`.
2. Repo-local `.honcho/config.json`, where `hosts.agy` overrides top-level fields in the same file and routing keys apply only when `routingRefused` returns `null`.
3. Global `~/.honcho/config.json` under `hosts.agy`, saved atomically with `schemaVersion: 2` and file mode `0600`.
4. Built-in defaults.

Credential selection isolates keys across servers whenever an override changes the normalized server URL:

- When `baseUrl` comes from repo-local `.honcho/config.json` and differs from global `hosts.agy.baseUrl`, only repo-local `apiKey` is eligible.
  `HONCHO_API_KEY` and global `hosts.agy.apiKey` are not sent to that server.
- When `baseUrl` comes from `HONCHO_BASE_URL` or `HONCHO_URL`, `HONCHO_API_KEY` takes first precedence.
  Repo-local `apiKey` and global `hosts.agy.apiKey` are eligible only when their respective server URL matches the resolved `baseUrl`.
- When `baseUrl` matches the global server, credentials resolve in order: `HONCHO_API_KEY` with `auth.source = "env"`, trusted repo-local `apiKey` with `auth.source = "apiKey"`, global `hosts.agy.apiKey` with `auth.source = "apiKey"`, and otherwise unauthenticated `auth.source = "none"`.
- A placeholder `apiKey` value resolves to `auth.source = "none"` and emits a `placeholder-api-key` warning.
  Missing authentication against Honcho Cloud emits a `missing-auth` warning.

### Global `hosts.agy` fields

`hosts.agy` in `~/.honcho/config.json` supports seven fields:

- `apiKey` is an optional `string` for Honcho Cloud or an authenticated self-hosted server.
  Setup writes `<YOUR_HONCHO_API_KEY>` when no real key is present.
- `peerName` is a `string` that defaults to the sanitized OS username or `"user"`.
  Values must match `[a-zA-Z0-9_-]` and be at most `512` characters.
- `workspace` is a `string` that defaults to `"agy"`.
  Values must match `[a-zA-Z0-9_-]` and be at most `512` characters.
- `aiPeer` is a `string` that defaults to `"agy"`.
  Values must match `[a-zA-Z0-9_-]` and be at most `512` characters.
- `baseUrl` is a `string` that defaults to `"https://api.honcho.dev"`.
  Saves omit `baseUrl` for Honcho Cloud, and self-hosted placeholder setup writes `<YOUR_HONCHO_BASE_URL>`.
- `sessionStrategy` accepts `"per-chat"`, `"per-repo"`, or `"per-directory"`, and defaults to `"per-chat"`.
  Invalid values emit an `invalid-session-strategy` error when active or a warning when shadowed by a higher-precedence layer.
- `schemaVersion` is a `number` set to `2` automatically when saving `hosts.agy`.

Ten legacy or unsupported keys inside `hosts.agy` are ignored and emit an `ignored-host-key` warning: `enabled`, `sessions`, `saveMessages`, `timeoutMs`, `injection`, `tools`, `oauthClientId`, `logging`, `reasoningLevel`, and `dashboardUrl`.
Global plugin enablement is managed by Antigravity rather than `hosts.agy`.

### Repo-local `.honcho/config.json` fields

`findProjectFile` in `src/local-config.ts` walks upward from `cwd` toward `$HOME`, stops before `$HOME`, and skips `~/.honcho/config.json`.
It requires matching POSIX UID ownership and exact lowercase `.honcho/config.json` path segments on disk.
`readProjectSettings` rejects non-regular files and files larger than `256` KB, or `262,144` bytes, with a `local-parse-error`.
`routingRefused` checks the Git index case-insensitively with `:(icase,literal)` under the canonical repository root to block case-insensitive filesystem bypasses.
`loadLocalContext` runs `routingRefused` when `baseUrl`, `apiKey`, or `dashboardUrl` is present, or when `status`, `doctor`, or `honcho_get_config` passes `forceRoutingCheck: true`.
Fields inside `hosts.agy` override top-level keys in the same local file.

Repo-local `.honcho/config.json` supports eleven fields:

- `enabled` is a `boolean` that defaults to `true` and is not routing-restricted.
  When `false`, hooks and MCP network tools do not contact Honcho for that repository.
- `saveMessages` is a `boolean` that defaults to `true` and is not routing-restricted.
  When `false`, the `Stop` hook skips transcript uploads for that repository.
- `workspace` is an optional `string` that overrides the global workspace ID and is not routing-restricted.
- `peerName` is an optional `string` that overrides the global human peer ID and is not routing-restricted.
- `aiPeer` is an optional `string` that overrides the global assistant peer ID and is not routing-restricted.
- `sessionStrategy` accepts `"per-chat"`, `"per-repo"`, or `"per-directory"` and is not routing-restricted.
- `sessionName` is an optional `string` that sets an explicit sanitized Honcho session ID and is not routing-restricted.
- `splitSubmodules` is a `boolean` that defaults to `true` when effective `sessionStrategy` is `"per-repo"`, and `false` otherwise.
  It is not routing-restricted and gives nested Git repositories inside the project their own repository scope.
- `baseUrl` is an optional `string` that is routing-restricted and stripped whenever `routingRefused` returns a non-null reason.
- `apiKey` is an optional `string` that is routing-restricted and stripped whenever `routingRefused` returns a non-null reason.
- `dashboardUrl` is an optional `string` that is routing-restricted and stripped whenever `routingRefused` returns a non-null reason.
  When accepted, it overrides the dashboard URL and expands `{workspace}` and `{session}` placeholders.

## Environment variables

The plugin reads these environment variables across configuration, hooks, MCP tools, CLI commands, and local installation:

- `HONCHO_API_KEY` overrides `apiKey` for Config, CLI, MCP, and Hooks when the resolved server matches the target origin.
- `HONCHO_BASE_URL` overrides `baseUrl` for Config, CLI, MCP, and Hooks.
- `HONCHO_URL` is a fallback alias for `HONCHO_BASE_URL` when `HONCHO_BASE_URL` is unset.
- `HONCHO_WORKSPACE` overrides `workspace` in Config.
- `HONCHO_PEER_NAME` overrides `peerName` in Config.
- `HONCHO_AI_PEER` overrides `aiPeer` in Config.
- `HONCHO_SESSION_STRATEGY` overrides `sessionStrategy` in Config with `per-chat`, `per-repo`, or `per-directory`.
- `HONCHO_CONFIG_PATH` overrides the `~/.honcho/config.json` file path in Config and CLI.
- `HONCHO_LOG` controls activity log writes and defaults to `true`.
  Setting `0`, `false`, `off`, or `no` disables file logging.
- `HONCHO_LOG_PATH` overrides the `~/.honcho/agy-honcho.log` path for the `256` KB rotating log file.
- `HONCHO_HOOK_TIMEOUT_MS` overrides the hook deadline in milliseconds.
  Default timeouts are `8000` milliseconds for `SessionStart` and `10000` milliseconds for `Stop`.
- `PLUGIN_DATA` sets the persistent state directory provided by Antigravity.
- `PLUGIN_ROOT` sets the installed plugin root directory provided by Antigravity.
- `AGY_PROJECT_DIR` sets the MCP project directory fallback checked after explicit `cwd` and server options, and before MCP client roots, `PWD`, and `process.cwd()`.
- `AGY_CONVERSATION_ID` sets the active conversation ID in MCP tools, checked before fallback variables `CONVERSATION_ID`, `HONCHO_SESSION_NAME`, and `HONCHO_SESSION_ID`.
- `AGY_PLUGINS_DIR` overrides the target plugins directory in `scripts/install-local.sh` and defaults to `~/.gemini/config/plugins`.
- `AGY_CONFIG_DIR` overrides the Antigravity config directory inspected read-only for `hooks.json` in `cli.js doctor` and `scripts/install-local.sh`, defaulting to `~/.gemini/config`.

Setting `HONCHO_ENABLED=false` has no effect and emits a `deprecated-env` warning.

## MCP tools

All ten MCP tool schemas omit JSON Schema bounds keywords `minimum`, `maximum`, `minItems`, and `maxItems`, and clamp numeric and string bounds in TypeScript handler code.
Every tool accepts an optional `cwd` string, which must be an absolute non-UNC path to an existing directory.
When `cwd` is omitted, the server checks explicit server options and `AGY_PROJECT_DIR` first.
It then checks non-plugin `file:` MCP client roots on protocol versions before `2026-07-28`, followed by `PWD` and `process.cwd()`.
When the resolved directory sits inside `PLUGIN_ROOT`, diagnostic tools emit an `mcp-cwd-plugin-root` warning.
Session-scoped and pin-checked operations refuse to infer a project from the plugin directory.

### `honcho_chat`

Queries `userPeer.chat` by default, or workspace-wide `honcho.chat` when `workspace` is `true`, with a `120,000`-millisecond timeout and `maxRetries: 0`.
Annotations set `readOnlyHint: true` and `openWorldHint: true`.
When a scoped key returns HTTP `401` or `403` for `scope` or `workspace: true`, `honcho_chat` returns `KEY_LEVEL_NOTICE`.
That error instructs the caller to retry without `scope` or `workspace`.

Parameters:

- `query` is a required `string` that is trimmed and truncated to `10,000` characters, defined by `MAX_CHAT_QUERY_CHARS`.
- `scope` is an optional `string` or `string[]`.
  Each entry must match `[a-zA-Z0-9_-]`, be at most `506` characters, and not start with `scope.`.
- `workspace` is an optional `boolean` that defaults to `false` and queries across all peers in the workspace when `true`.
- `reasoning_level` is an optional enum accepting `"minimal"`, `"low"`, `"medium"`, `"high"`, or `"max"`, defaulting to `"medium"`.
- `cwd` is an optional `string` specifying the active workspace directory.

### `honcho_search`

Searches messages with `session.search` or `honcho.search` and queries derived conclusions filtered by `DERIVED_ONLY`.
`DERIVED_ONLY` keeps `deductive`, `inductive`, and `contradiction` levels.
Annotations set `readOnlyHint: true` and `openWorldHint: true`.
Each returned message or conclusion is truncated to `500` characters, defined by `MAX_SEARCH_CONTENT_CHARS`.
HTTP `401` or `403` on conclusion queries with scoped keys returns an empty conclusions list without failing message search.

Parameters:

- `query` is a required non-empty `string`.
- `limit` is an optional `number` that defaults to `10` and is clamped to `1..50`.
- `scope` is an optional enum accepting `"session"` or `"workspace"`, defaulting to `"workspace"`.
  `"session"` requires an active resolved session ID.
- `cwd` is an optional `string` specifying the active workspace directory.

### `honcho_create_conclusion`

Redacts secrets with `redactSecrets`, trims whitespace, and saves an explicit conclusion through `userPeer.conclusionsOf(peerName).create`.
Annotations set `readOnlyHint: false`, `destructiveHint: false`, and `openWorldHint: true`.

Parameters:

- `content` is a required `string` and is rejected if empty after secret redaction and trimming.
- `session_scoped` is an optional `boolean` that defaults to `false` and requires an active resolved session ID when `true`.
- `cwd` is an optional `string` specifying the active workspace directory.

### `honcho_list_conclusions`

Lists paginated conclusions from `userPeer.conclusionsOf(peerName).list` filtered by `DERIVED_ONLY`.
Annotations set `readOnlyHint: true` and `openWorldHint: true`.

Parameters:

- `page` is an optional `number` that defaults to `1` and is clamped to an integer greater than or equal to `1`.
- `size` is an optional `number` that defaults to `20` and is clamped to `1..50`.
- `cwd` is an optional `string` specifying the active workspace directory.

### `honcho_query_conclusions`

Runs semantic search through `userPeer.conclusionsOf(peerName).query` filtered by `DERIVED_ONLY`.
Annotations set `readOnlyHint: true` and `openWorldHint: true`.

Parameters:

- `query` is a required non-empty `string`.
- `top_k` is an optional `number` that defaults to `10` and is clamped to `1..50`.
- `cwd` is an optional `string` specifying the active workspace directory.

### `honcho_delete_conclusion`

Validates `id`, URL-encodes it with `encodeURIComponent`, and deletes the conclusion through `userPeer.conclusionsOf(peerName).delete`.
Annotations set `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true`, and `openWorldHint: true`.

Parameters:

- `id` is a required `string` matching `[A-Za-z0-9._-]` that is neither `.` nor contains `..`.
- `cwd` is an optional `string` specifying the active workspace directory.

### `honcho_get_config`

Returns resolved JSON configuration diagnostics even when Honcho Cloud credentials are unset.
Annotations set `readOnlyHint: true` and `openWorldHint: false`.
Output includes `host`, `configPath`, `cwd`, `enabled`, `saveMessages`, `workspace`, `peerName`, `aiPeer`, `baseUrl`, `dashboardUrl`, `sessionStrategy`, `isCloud`, `auth`, `resolvedSessionName`, `sessionNote`, `scopes`, `sessionDashboardUrl`, `sources`, `local`, `warnings`, `errors`, and `problems`.
Secrets in `auth.maskedToken` and `local.overrides.apiKey` are masked with `maskSecret`.
`sanitizeDisplayUrl` scrubs URL userinfo and sensitive query or hash parameters from `baseUrl`, `dashboardUrl`, `sessionDashboardUrl`, `local.overrides.baseUrl`, and `local.overrides.dashboardUrl`.

Parameters:

- `cwd` is an optional `string` specifying the active workspace directory.

### `honcho_set_config`

Updates a single field in `hosts.agy` inside `~/.honcho/config.json` without modifying top-level keys or sibling host blocks.
Annotations set `readOnlyHint: false`, `destructiveHint: false`, and `openWorldHint: false`.
The tool refuses updates when `cwd` is inside `PLUGIN_ROOT`, when repo-local `.honcho/config.json` fails JSON parsing, or when repo-local `.honcho/config.json` pins the target field.
Server URL changes are handled by CLI `setup --base-url` rather than `honcho_set_config`.
See [Set up and migrate Honcho Memory](setup.md) for server-switching commands.

Parameters:

- `field` is a required enum accepting `"peerName"`, `"aiPeer"`, `"workspace"`, or `"sessionStrategy"`.
- `value` is a required `string` validated as `[a-zA-Z0-9_-]` up to `512` characters, or as `"per-chat"`, `"per-repo"`, or `"per-directory"` for `sessionStrategy`.
- `confirm` is an optional `boolean` that defaults to `false` and must be `true` when `field` is `"workspace"`.
- `cwd` is an optional `string` specifying the active workspace directory.

### `honcho_setup`

Creates or updates `hosts.agy` in `~/.honcho/config.json` with default identity fields and placeholder credentials without overwriting existing real credentials, existing identity values, or sibling host blocks.
Annotations set `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: true`, and `openWorldHint: false`.
The tool never accepts raw API keys or arbitrary server URLs.
Passing `workspace`, `peer_name`, or `ai_peer` fails if `hosts.agy` already saves a different value for that field.
It also fails when repo-local `.honcho/config.json` pins that field or fails JSON parsing, or when `cwd` sits inside `PLUGIN_ROOT`.

Parameters:

- `workspace` is an optional `string` validated as a Honcho workspace identifier and defaulting to the existing value or `"agy"`.
- `peer_name` is an optional `string` validated as a Honcho peer identifier and defaulting to the existing value, a suggested sibling host peer, or the OS username.
- `ai_peer` is an optional `string` validated as a Honcho peer identifier and defaulting to the existing value or `"agy"`.
- `self_hosted` is an optional `boolean` that defaults to `false` and writes `<YOUR_HONCHO_BASE_URL>` when no real `baseUrl` is configured.
- `cwd` is an optional `string` specifying the active workspace directory.

### `honcho_status`

Calls `collectHonchoStatus` to validate effective configuration and run a read-only server probe when configuration is valid and enabled.
Annotations set `readOnlyHint: true` and `openWorldHint: true`.
Returns `configValid`, `connected`, `enabled`, `latencyMs`, `configPath`, `cwd`, `workspace`, `endpoint`, `dashboardUrl`, `isCloud`, masked `auth`, `peers`, `session`, `localOverlay`, `queue`, `conclusions`, `problems`, and optional `error`.

Parameters:

- `cwd` is an optional `string` specifying the active workspace directory.

## CLI subcommands and local installer

Run the CLI from the plugin root with `./scripts/run-js.sh ./dist/cli.js <subcommand>`.

### `status`

Accepts `--json`, `--help`, and `-h`.
Validates effective configuration, including placeholder detection, schema version, identifiers, `sessionStrategy`, and repo-local overlay checks.
When configuration is valid and enabled, `probeHoncho` sends `GET /v3/workspaces/<ws>/queue/status`.
A missing workspace returning HTTP `404` falls back to `POST /v3/workspaces/list`.
A scoped key returning HTTP `401` or `403` falls back to `GET /v3/workspaces/<ws>/peers/_probe/card`.
Reports `configValid`, `connected`, latency, endpoint, dashboard URL, workspace, masked auth, peers, resolved session, scopes, repo-local overlay, queue metrics, conclusion count, and diagnostics.

### `setup`

Accepts `--base-url <url>`, `--workspace <id>`, `--peer <name>`, `--ai-peer <name>`, `--session-strategy <per-chat|per-repo|per-directory>`, `--self-hosted`, `--api-key-stdin`, `--no-verify`, `--json`, `--help`, and `-h`.
Rejects `--api-key` on the command line.
Without `--base-url`, `--api-key-stdin`, or `HONCHO_API_KEY`, `setup` writes placeholder values to `hosts.agy` and preserves real credentials.
When `hosts.agy` already uses a real self-hosted `baseUrl`, `setup` also ignores ambient `HONCHO_API_KEY` unless `--base-url` or `--api-key-stdin` is passed.
Otherwise, `setup` reads credentials from `--api-key-stdin` or `HONCHO_API_KEY`, omits `baseUrl` when saving Honcho Cloud, verifies connectivity with `probeHoncho` unless `--no-verify` is set, and saves `hosts.agy` atomically.

### `import`

Accepts `--dry-run`, `--source <dir>`, `--limit <n>`, `--json`, `--help`, and `-h`.
Scans the default Antigravity brain roots or `--source` and rejects symlinks escaping the source root.
Redacts secrets, chunks oversized messages, deduplicates against `import-manifest.json` and conversation state files, and uploads batches of up to `100`.

### `doctor`

Accepts `--json`, `--help`, and `-h`.
Checks `config-file`, `names`, `sibling-hosts` via `checkConfig`, `schema-keys`, `session-strategy`, `endpoint`, `auth`, `local-config`, Node.js or Bun `runtime`, all five `dist-bundles`, and read-only `legacy-hooks` detection in `~/.gemini/config/hooks.json`.

### `scripts/install-local.sh`

Accepts `--dry-run`, `--help`, and `-h`.
Verifies that `plugin.json`, `hooks.json`, `mcp_config.json`, `scripts/run-js.sh`, `dist/hooks/session-start.js`, `dist/hooks/stop.js`, `dist/mcp-server.js`, `dist/cli.js`, and `dist/package.json` exist.
Copies those files plus `README.md`, `LICENSE`, `assets/`, `dist/`, `rules/`, `skills/`, and `docs/` into `${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}/honcho`, and prints a read-only warning if `${AGY_CONFIG_DIR:-$HOME/.gemini/config}/hooks.json` mentions `honcho-memory`.

## State, logs, and default paths

The plugin reads and writes these local paths:

- Global configuration is stored at `~/.honcho/config.json`, or `HONCHO_CONFIG_PATH`, with file mode `0600`.
- Per-conversation sync state is stored at `$PLUGIN_DATA/conv-<safeId>.json`, or `~/.honcho/agy-state/conv-<safeId>.json`, with file mode `0600`.
  Each file stores `syncedStepIndex`, `syncedByteOffset`, `sessionReady`, `transcriptPath`, session and peer metadata, and the latest `64` SHA-256 message hashes.
- Bulk-import state is stored at `$PLUGIN_DATA/import-manifest.json`, or `~/.honcho/agy-state/import-manifest.json`, with file mode `0600`.
- Activity logs are written to `~/.honcho/agy-honcho.log`, or `HONCHO_LOG_PATH`, with file mode `0600` in JSONL format and rotated to `.log.1` at `256` KB.
- Default transcript roots scanned by `import` are `~/.gemini/antigravity-cli/brain`, `~/.gemini/antigravity/brain`, and `~/.gemini/antigravity-ide/brain`, matching `<conversationId>/.system_generated/logs/transcript.jsonl`.
- Installed plugin files live at `~/.gemini/config/plugins/honcho`, or `$AGY_PLUGINS_DIR/honcho` when installed with `scripts/install-local.sh`.

## Exit codes

Each entrypoint returns these process exit codes:

- `dist/hooks/session-start.js` always exits `0` and fails open with `{}`.
- `dist/hooks/stop.js` always exits `0` and fails open with `{}`.
- `dist/mcp-server.js` exits `0` on `SIGINT` or `SIGTERM` shutdown, and `1` on fatal startup error.
- `dist/cli.js status` exits `0` when configuration is valid, enabled, and connected.
  It exits `1` on invalid configuration, placeholders, missing Honcho Cloud auth, disabled repository config, connection failure, or invalid flags.
- `dist/cli.js setup` exits `0` when placeholder settings or verified settings are saved.
  It exits `1` on invalid flags, `--api-key`, missing Honcho Cloud API key, connectivity failure without `--no-verify`, or save error.
- `dist/cli.js import` exits `0` when zero import errors occur, and `1` on invalid flags or any transcript import error.
- `dist/cli.js doctor` exits `0` when no check has `status: "fail"` even if warnings exist, and `1` on invalid flags or any `status: "fail"` check.
- `scripts/install-local.sh` exits `0` when installed or verified with `--dry-run`, `1` when a required build output is missing, and `2` on an unknown option.
- `scripts/run-js.sh` exits with the target script's exit code, `2` when invoked without a script argument, and `127` when neither `bun` nor `node` is found.
- `agy plugin validate . --strict --json` exits `0` when zero errors and zero warnings are found, and non-zero otherwise.
