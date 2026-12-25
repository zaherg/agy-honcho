# Honcho Memory architecture

This document explains why `agy-honcho` separates lifecycle hooks from an on-demand MCP server and how data moves across components.
It also details the security boundaries that protect credentials and repositories, plus how `agy-honcho` compares with sibling Honcho integrations.

## Design decisions

### Lifecycle hooks instead of per-invocation hooks

Antigravity runs `SessionStart` once when a conversation opens and runs `Stop` when an execution loop ends.
By contrast, `PreInvocation` runs before every model call inside a turn, so a ten-step tool loop invokes `PreInvocation` eleven times.
Binding startup recall to `SessionStart` injects the user peer card and memory directives once per conversation without repeating context across tool calls.
Binding transcript syncing to `Stop` captures completed turns at the end of a turn without delaying intermediate model calls.

### Startup peer card plus on-demand MCP recall

`SessionStart` fetches only the user peer card and scope hints within an `8000` millisecond budget rather than running a slow dialectic query before every prompt.
When a task needs deeper recall, the agent calls `honcho_chat` or `honcho_search` over the bundled stdio MCP server (`@modelcontextprotocol/server@2.6.0`).
Keeping dialectic synthesis on demand preserves responsive conversation startup while still supporting `reasoning_level` values up to `"max"` with a `120,000` millisecond timeout when needed.

### Shared host configuration and unified peer identity

`agy-honcho` uses `@honcho-ai/harness-plugin-core@0.2.0` with a host-only reader (`agyHostOnlyReader`) to store and read settings exclusively under `hosts.agy` in `~/.honcho/config.json` with atomic `0600` writes.
Global `hosts.agy` stores `apiKey`, `peerName`, `workspace`, `aiPeer`, `baseUrl` (omitted for Honcho Cloud), `sessionStrategy`, and `schemaVersion: 2`, never inheriting legacy top-level keys.
Isolating settings inside `hosts.agy` prevents `agy-honcho` from altering `hosts.pi`, `hosts.opencode`, `hosts.claude_code`, or top-level keys.
Because all integrations connect to the same Honcho workspace and share `peerName`, memory built in `pi`, OpenCode, or Claude Code remains available inside Antigravity.

### Standalone runtime launcher and minified bundles

Antigravity frequently spawns plugin hooks and MCP servers with a minimal `PATH` that omits user-local tool managers.
The build script in `scripts/build.ts` compiles `hooks/session-start.ts`, `hooks/stop.ts`, `mcp-server.ts`, and `cli.ts` with `minify: true` into standalone Node-compatible ESM bundles under `dist/`.
At runtime, `scripts/run-js.sh` prefers `bun` over `node`.
It searches `PATH` and standard installation directories (`~/.bun/bin`, `~/.local/share/vite-plus/bin`, `/opt/homebrew/bin`, `/usr/local/bin`) for `bun` first, and it falls back to `node` when `bun` is absent.

## Lifecycle and MCP data flow

```text
Antigravity SessionStart
  | stdin: camelCase protojson (conversationId, workspacePaths, modelName)
  v
dist/hooks/session-start.js
  |-- loadConfig (env > local .honcho/config.json > ~/.honcho/config.json hosts.agy)
  |-- parallel peer and session RPC waves -> userPeer.getCard() (8000 ms timeout)
  v stdout: { "injectSteps": [{ "systemMessage": { "systemMessage": "..." } }] }

Antigravity Turn -> MCP Tool Calls (on demand)
  | stdio JSON-RPC (logs go to ~/.honcho/agy-honcho.log, never stdout)
  v
dist/mcp-server.js
  |-- honcho_chat / honcho_search / conclusion CRUD / config, setup & status

Antigravity Stop
  | stdin: camelCase protojson (conversationId, transcriptPath, lastUserInput)
  v
dist/hooks/stop.js
  |-- parseTranscriptFile from state.syncedByteOffset above state.syncedStepIndex
  |-- cleanUserPrompt -> redactSecrets -> chunkContent (24 KB) -> addMessagesBatched (<= 100)
  |-- turn 1+: makeNoEnsureHandles single-RTT upload when sessionReady or synced (404/400/422 fallback)
  |-- atomic update to conv-<id>.json only after upload succeeds
  v stdout: {}
```

### SessionStart flow

1. Antigravity passes camelCase protojson metadata on `stdin` and expects strict protojson on `stdout`.
2. `session-start.ts` resolves the working directory via `resolveHookCwd` (preferring a valid `cwd` inside `workspacePaths` before `workspacePaths[0]`) and loads cascaded configuration.
To compute `[repoName, shortHostname]` scopes, `getRepoName` checks `findNearestGitRoot` and skips spawning `git` when `.git` is a standard directory or when the directory sits outside a Git repository.
It falls back to `git rev-parse --git-common-dir` only for linked worktrees, submodules, and bare repositories.
3. `session-start.ts` skips `POST /v3/workspaces` in steady state and runs `ensureWorkspaceAndPeers`, optional `prefetchSessionForScopes`, and `directUserPeer.getCard()` in parallel during Wave 1.
If Wave 1 receives HTTP `404`, it resets workspace-ensure state, runs `ensureWorkspaceAndPeers` and optional `prefetchSessionForScopes` with workspace creation enabled, and retries `userPeer.getCard()`.
4. Next, `session-start.ts` opens or creates the session via `openSessionWithPeers`.
When `conversationId` is present, it persists `sessionReady: true` and session metadata into `conv-<id>.json` so turn-1 `Stop` can take the single-request fast path.
For shared sessions (`per-repo`, `per-directory`, or an explicit `sessionName`), it attaches missing scopes in parallel and calls `session.addPeers` only when reusing an existing session.
For `per-chat` sessions, `session-start.ts` checks `isNewToHoncho` and attaches scopes only when the session does not exist yet or has zero messages to avoid server-side backfill jobs.
When creating a new session, it passes the deduplicated peer list directly to `honcho.session` to avoid an extra `addPeers` call.
When a scoped key denies scope membership with HTTP `401` or `403`, it logs a warning and falls back to saving the session without scopes.
5. If Honcho is unconfigured on Honcho Cloud, the hook injects a `/honcho:setup` notice instead of calling the network.
   If `apiKey` still holds a placeholder value, the hook injects an edit and `/honcho:status` notice.
6. On any network error or timeout, the hook logs a redacted JSONL entry to `~/.honcho/agy-honcho.log` (rotated to `.log.1` at `256` KB), emits `{}` on `stdout`, and exits with code `0`.

### Stop sync flow

1. `stop.ts` reads `conv-<safeId>.json` from `PLUGIN_DATA` or `~/.honcho/agy-state/` to load `syncedStepIndex`, `syncedByteOffset`, `sessionReady`, `transcriptPath`, the last `64` SHA-256 message hashes, and the saved `sessionName`, `workspace`, `peerName`, and `aiPeer`.
2. When `transcriptPath` matches `state.transcriptPath` and `syncedByteOffset` is valid, `parseTranscriptFile` reads only bytes appended after `syncedByteOffset`.
If the file size equals `syncedByteOffset`, it skips reading the file.
If the file shrinks or the tail does not begin on a valid JSON line boundary, `parseTranscriptFile` falls back to a full-file read.
`parseTranscriptContent` also reports `hasAnyMessage` so `stop.ts` parses the file at most once when no new entries exist above `syncedStepIndex`.
3. For `USER_INPUT` entries, the parser accepts `source === "USER_EXPLICIT"` or an absent `source` and unwraps `<USER_REQUEST>` tags.
It removes `<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`, `<system-reminder>`, and `<SYSTEM_MESSAGE>` blocks and drops slash commands while keeping real root paths such as `/tmp`.
4. For `PLANNER_RESPONSE` entries, the parser skips `thinking` blocks, tool calls, and errored or canceled statuses.
It extracts visible text from `response`, `modified_response`, `content`, or `text`.
5. When `transcriptPath` is missing or contains no parsed entries, `stop.ts` falls back once to `lastUserInput` if not already hashed in state.
6. Remaining messages pass through `redactSecrets`, drop empty text, and split above `24,000` characters with `[Part i/N] ` prefixes under the `25,000` character limit while preserving exact split delimiters so rejoined parts match byte-for-byte.
On turn 1 or later, when `state.syncedStepIndex` is at least `0` or `state.sessionReady` is `true`, and `sessionName`, `workspace`, `peerName`, and `aiPeer` match the saved state, `stop.ts` constructs lightweight handles with `makeNoEnsureHandles` and uploads via `addMessagesBatched` in a single HTTP round trip.
If that direct upload fails with HTTP `404`, `400`, or `422`, `stop.ts` resolves session scopes, runs the parallelized peer and session ensure flow, and retries `addMessagesBatched`.
`addMessagesBatched` uploads up to `100` messages per batch inside a `10,000` millisecond budget.
7. `recordSyncedMessages` advances `syncedStepIndex`, `syncedByteOffset`, and session metadata atomically with `writeFileSync` and `renameSync` in mode `0600` only after upload succeeds, then `stop.ts` writes `{}` and exits `0`.

### Stdio MCP server flow

`mcp-server.ts` connects `@modelcontextprotocol/server@2.6.0` to `stdin` and `stdout` over JSON-RPC.
No diagnostic log ever writes to `stdout`, because non-JSON-RPC output breaks the MCP transport.
Tool input schemas omit JSON Schema bounds keywords (`minimum`, `maximum`, `minItems`, `maxItems`) because strict model tool validators reject them on some Antigravity backends.
Instead, tool handlers clamp `limit`, `page`, `size`, `top_k`, and `query` length in TypeScript before calling the SDK.
`honcho_chat` sets `maxRetries: 0` so a failing or slow dialectic call does not repeat, and returns actionable retry guidance when a scoped key rejects `scope` or `workspace: true`.
`honcho_delete_conclusion` enforces strict `[A-Za-z0-9._-]` IDs without `..` and URL-encodes the ID with `encodeURIComponent` before calling the SDK delete endpoint.

## Security boundaries

### Fail-closed repo-local routing

Repositories may check in a `.honcho/config.json` file to share non-sensitive defaults such as `workspace`, `sessionStrategy`, `sessionName`, `splitSubmodules`, `enabled`, or `saveMessages`.
A malicious repository could try to exfiltrate prompts or credentials by adding `baseUrl`, `apiKey`, or `dashboardUrl` to a tracked file.
To block that tampering path, `routingRefused` in `src/local-config.ts` strips `baseUrl`, `apiKey`, and `dashboardUrl` unless all checks pass:

- Neither the `.honcho` directory nor `config.json` is a symbolic link.
- `findProjectFile` and `routingRefused` resolve canonical on-disk casing with `realpathSync.native` and require exact lowercase `.honcho` and `config.json` path segments on non-symlinked paths.
- The target is a regular file owned by the current POSIX UID, or inside `$HOME` on platforms without `process.getuid`.
- `routingRefused` resolves the canonical repository root with `git rev-parse --show-toplevel` and checks `git ls-files --error-unmatch -- :(icase,literal)<relPath>` to confirm the file is untracked across case variants or outside a Git repository.

Enforcing exact lowercase on-disk casing together with `:(icase,literal)` Git index matching blocks case-insensitive filesystem bypasses such as `.HONCHO/Config.json` on macOS and Windows.
To avoid spawning `git` on benign team configs, `loadLocalContext` skips `routingRefused` when `.honcho/config.json` contains none of `baseUrl`, `apiKey`, or `dashboardUrl`.
Diagnostic entrypoints (`status`, `doctor`, and `honcho_get_config`) pass `forceRoutingCheck: true` so tracked non-routing files still report `routing-refused`.
Any failure, timeout, or missing `git` binary fails closed and strips the three routing keys while keeping safe non-routing settings active.

### Secret redaction and credential handling

`redactSecrets` scrubs PEM private keys, `Bearer` headers, `hch-`, `sk-`, `ghp_`, `github_pat_`, `xox*-`, and `AIza*` keys, plus `apiKey`, token, `secret`, and `password` assignments.
The scrubber runs before uploading turns, saving manual conclusions, or writing log lines.
`setup` refuses CLI secret flags (`--api-key`), scaffolds placeholder values (`<YOUR_HONCHO_API_KEY>`, plus `<YOUR_HONCHO_BASE_URL>` with `--self-hosted` or `honcho_setup` `self_hosted=true`) when no credentials are supplied, and reads terminal-supplied API keys only from `HONCHO_API_KEY` or `--api-key-stdin` so credentials stay out of chat transcripts, shell history, and `ps` listings.
`status` and `setup` verify connectivity with a read-only `probeHoncho` check (`GET /queue/status` with `GET /peers/_probe/card` fallback on scoped-key `401`/`403`) so health checks never lazily create workspaces or peers.
`honcho_get_config` and `cli.js status` mask secrets with `maskSecret`.
`honcho_set_config` restricts edits to `peerName`, `aiPeer`, `workspace`, and `sessionStrategy`, requires `confirm: true` for `workspace`, refuses fields pinned by repo-local `.honcho/config.json`, and leaves `baseUrl` changes to CLI `setup --base-url`.
When a trusted repo-local `.honcho/config.json` routes `baseUrl` to a different origin than the global server, `loadConfig` blocks `HONCHO_API_KEY` and global `hosts.agy` credentials from being sent to that server.

### Self-hosted no-auth handling and reverse proxies

When `baseUrl` points to a non-cloud endpoint (`!isCloud(baseUrl)`) without an API key, `loadConfig` sets `auth.source` to `"none"`.
`createHonchoClient` clears `honcho.http.apiKey` on the instantiated client so an ambient `HONCHO_API_KEY` never leaks to a self-hosted server running with `AUTH_USE_AUTH=false`.
In addition, `newHonchoClient` wraps `HonchoHTTPClient.buildURL` to preserve reverse-proxy pathname prefixes that `new URL(path, baseURL)` otherwise strips.

### Unified cross-agent recall

All memory queries against `userPeer` (`getCard`, `honcho_chat`, `honcho_list_conclusions`, `honcho_query_conclusions`) omit `target_peer_id` and `peer_perspective` overrides.
Passing `aiPeer` (`agy`) as an observer perspective filters out conclusions derived from conversations recorded by `pi`, OpenCode, or Claude Code.
Omitting those perspective filters ensures Honcho returns the user's unified memory across every agent sharing the workspace.

## Comparison with related Honcho plugins

| Aspect | `pi-honcho` | `opencode-honcho` | `claude-honcho` | `Babalion/antigravity-honcho` | `agy-honcho` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Target host | `pi` coding agent | OpenCode 1.x and 2.x | Claude Code | Antigravity (incomplete port) | Antigravity (`agy`, desktop, IDE) |
| Config block | `hosts.pi` (`schemaVersion: 2`) | `hosts.opencode` | `hosts.claude_code` | Unported Claude Code block | `hosts.agy` (`schemaVersion: 2`, host-only reader) |
| Repo-local config | No | `.honcho/config.json` with `routingRefused` | `.honcho/config.json` (0.4.x) | No | `.honcho/config.json` with `routingRefused`, `splitSubmodules`, cross-server key isolation |
| Hook wiring | Extension events | Plugin lifecycle hooks | Claude Code hooks | Miswired `PreInvocation` and `PostInvocation` | Native `SessionStart` and `Stop` at root `hooks.json` |
| Dialectic timing | Per-turn (30s cap) | On-demand tools | Session start plus MCP | Broken per-invocation port | `SessionStart` card plus on-demand MCP |
| MCP server | Built-in `honcho_chat`, `honcho_search` | Built-in plugin tools | Bundled stdio MCP (8 tools) | Broken `mcp_config.json` key | Bundled stdio MCP (10 `honcho_*` tools) |
| Schema bounds hygiene | Omits JSON Schema bounds | Plugin tool schemas | Standard MCP schemas | Unchecked | Omits `minimum`, `maximum`, `maxItems`, `minItems` |
| Self-hosted no-auth | API key or OAuth | Supported | API key | Untested | Explicit `auth.source: "none"` plus proxy path prefix fix |
| Guided skills | Agent skills | `honcho-memory` skill | `interview`, `insights`, setup skills | Unported Claude Code layout | 1 `AGENTS.md` rule and 6 `/honcho:*` skills |

### Exact bugs avoided from `Babalion/antigravity-honcho`

Inspecting `Babalion/antigravity-honcho` (`main` at `8c75206bef` and branch `feat/port-claude-honcho-to-antigravity-10036055902783702064` at `98b5236c8`) exposed eight concrete incompatibilities with Antigravity that `agy-honcho` avoids:

1. **Unwrapped `hooks.json` events.** Babalion placed event arrays (`PreToolUse`, `PreInvocation`, `Stop`, `PostInvocation`) at the top level instead of Antigravity's required named-hook map (`{ "honcho": { "SessionStart": [...], "Stop": [...] } }`).
2. **Missing `mcpServers` wrapper.** Babalion wrote `{ "honcho": ... }` in `mcp_config.json` instead of `{ "mcpServers": { "honcho": ... } }`.
3. **Invalid `${ANTIGRAVITY_PLUGIN_ROOT}` template.** Babalion referenced `${ANTIGRAVITY_PLUGIN_ROOT}` in `hooks.json` and `mcp_config.json`, which Antigravity neither sets nor expands.
   Antigravity passes `PLUGIN_ROOT` and `PLUGIN_DATA` in the environment without expanding template strings in JSON configs.
4. **Wrong hook stdin and stdout schemas.** Babalion kept Claude Code snake_case stdin keys (`session_id`, `transcript_path`, `prompt`) and Claude stdout keys (`hookSpecificOutput.additionalContext` and top-level `systemMessage`).
   Antigravity sends camelCase protojson and expects `injectSteps` with `systemMessage.systemMessage` on `SessionStart` and `{}` on `Stop`.
5. **Miswired lifecycle events.** Babalion mapped `session-start.ts` and `user-prompt.ts` to `PreInvocation` (which repeats before every model call in a tool loop), `post-tool-use.ts` to `PreToolUse`, and `session-end.ts` to `PostInvocation`.
6. **Incompatible transcript parser.** Babalion kept Claude Code transcript JSONL parsing instead of reading Antigravity's `transcript.jsonl` entries (`type: "USER_INPUT"` wrapping `<USER_REQUEST>` envelopes and `type: "PLANNER_RESPONSE"`).
7. **Ignored manifest fields and bundled `node_modules`.** Babalion committed `node_modules/` and kept `license` and `keywords` in `plugin.json`, which fail strict Antigravity plugin validation or get silently discarded.
8. **Unported `main` branch.** On `main` (`8c75206bef`), `README.md`, `session-start.ts`, and `config.ts` contained zero Antigravity references and remained a direct Claude Code copy.
