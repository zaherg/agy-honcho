# Honcho Memory architecture

`agy-honcho` splits cross-session memory across two lifecycle hooks and an on-demand stdio MCP server.
Conversation startup stays fast while deep recall remains available during turns.

## Design decisions

### Lifecycle hooks instead of per-invocation hooks

Antigravity runs `SessionStart` once when a conversation opens and runs `Stop` when an execution loop ends.
By contrast, `PreInvocation` runs before every model call inside a turn, so a ten-step tool loop invokes `PreInvocation` eleven times.
Binding startup recall to `SessionStart` injects the user peer card and memory directives once per conversation without repeating context across tool calls.
Syncing transcripts on `Stop` captures completed turns at the end of a turn without delaying intermediate model calls.

### Startup peer card plus on-demand MCP recall

`SessionStart` fetches only the user peer card and scope hints within an `8000`-millisecond budget rather than running a slow dialectic query before every prompt.
When a task needs deeper recall, the agent calls `honcho_chat` or `honcho_search` over the bundled stdio MCP server built on `@modelcontextprotocol/server@2.6.0`.
Keeping dialectic synthesis on demand preserves fast conversation startup while supporting `reasoning_level` values up to `"max"` within a `120,000`-millisecond timeout.

### Shared host configuration and unified peer identity

`agy-honcho` uses `@honcho-ai/harness-plugin-core@0.2.0` with a host-only reader named `agyHostOnlyReader` to read and write settings exclusively under `hosts.agy` in `~/.honcho/config.json` with atomic `0600` writes.
Global `hosts.agy` stores `apiKey`, `peerName`, `workspace`, `aiPeer`, `baseUrl`, `sessionStrategy`, and `schemaVersion: 2`, and never inherits legacy top-level keys.
Isolating settings inside `hosts.agy` prevents `agy-honcho` from altering `hosts.pi`, `hosts.opencode`, `hosts.claude_code`, or top-level keys.
Because all integrations connect to the same Honcho workspace and share `peerName`, memory built in `pi`, OpenCode, or Claude Code remains available inside Antigravity.

### Standalone runtime launcher and minified bundles

Antigravity often spawns plugin hooks and MCP servers with a minimal `PATH` that omits user-local version managers.
`scripts/build.ts` compiles `hooks/session-start.ts`, `hooks/stop.ts`, `mcp-server.ts`, and `cli.ts` with `minify: true` into standalone Node-compatible ESM bundles under `dist/`, alongside `dist/package.json`.
At runtime, `scripts/run-js.sh` searches `PATH` and standard `bun` locations first: `~/.bun/bin`, `~/.local/share/vite-plus/bin`, `/opt/homebrew/bin`, and `/usr/local/bin`.
When `bun` is absent, `scripts/run-js.sh` falls back to `node` across `PATH`, `~/.local/share/vite-plus/bin`, `~/.volta/bin`, `~/.local/share/mise/shims`, `~/.asdf/shims`, `~/.local/share/fnm/aliases/default/bin`, `/opt/homebrew/bin`, and `/usr/local/bin`.

## Lifecycle and MCP data flow

```text
Antigravity SessionStart
	| stdin: camelCase protojson with conversationId, workspacePaths, modelName
	v
dist/hooks/session-start.js
	|-- loadConfig from HONCHO_* env, local .honcho/config.json, and global hosts.agy
	|-- parallel peer, session, and userPeer.getCard requests within 8000 ms
	v stdout: { "injectSteps": [{ "systemMessage": { "systemMessage": "..." } }] }

Antigravity Turn with on-demand MCP tool calls
	| stdio JSON-RPC, while logs write only to ~/.honcho/agy-honcho.log
	v
dist/mcp-server.js
	|-- honcho_chat, honcho_search, conclusions, config, setup, and status

Antigravity Stop
	| stdin: camelCase protojson with conversationId, transcriptPath, lastUserInput
	v
dist/hooks/stop.js
	|-- parseTranscriptFile from syncedByteOffset above syncedStepIndex
	|-- cleanUserPrompt, redactSecrets, chunkContent at 24 KB, addMessagesBatched up to 100
	|-- single-request upload via makeNoEnsureHandles when sessionReady, with 404, 400, or 422 fallback
	|-- atomic update to conv-<id>.json after upload succeeds
	v stdout: {}
```

### `SessionStart` flow

1. Antigravity passes camelCase protojson metadata on `stdin` and reads strict protojson from `stdout`.

2. `session-start.ts` resolves the working directory with `resolveHookCwd`, preferring a valid `cwd` inside `workspacePaths` before `workspacePaths[0]`, and loads cascaded configuration.
   To compute `[repoName, shortHostname]` scopes, `getRepoName` checks `findNearestGitRoot` and skips spawning `git` when `.git` is a standard directory or when `cwd` sits outside a Git repository.
   It runs `git rev-parse --git-common-dir` only for linked worktrees, submodules, and bare repositories.

3. If Honcho Cloud has no configured API key, the hook injects a `/honcho:setup` notice without calling the network.
   If `apiKey` still holds `<YOUR_HONCHO_API_KEY>`, the hook injects an edit and `/honcho:status` notice.

4. In steady state, `session-start.ts` skips `POST /v3/workspaces`.
   Wave 1 runs `ensureWorkspaceAndPeers`, optional `prefetchSessionForScopes`, and `directUserPeer.getCard()` in parallel.
   If Wave 1 receives HTTP `404`, the hook resets workspace-ensure state, creates or verifies the workspace and peers, and retries `userPeer.getCard()`.

5. `session-start.ts` opens or creates the session with `openSessionWithPeers`.
   When `conversationId` is present, it saves `sessionReady: true` and session metadata into `conv-<safeId>.json` so turn-1 `Stop` can use the single-request fast path.
   For shared sessions using `per-repo`, `per-directory`, or `sessionName`, it attaches missing scopes in parallel and calls `session.addPeers` only when reusing an existing session.
   For `per-chat` sessions, it checks `isNewToHoncho` and attaches scopes only when the session is new or has zero messages, avoiding server-side backfill jobs.
   When a scoped key denies scope membership with HTTP `401` or `403`, it logs a warning and saves the session without scopes.

6. On any network error or timeout, the hook logs a redacted JSONL entry to `~/.honcho/agy-honcho.log`, writes `{}` to `stdout`, and exits with code `0`.

### `Stop` sync flow

1. `stop.ts` reads `conv-<safeId>.json` from `PLUGIN_DATA` or `~/.honcho/agy-state/` to load `syncedStepIndex`, `syncedByteOffset`, `sessionReady`, `transcriptPath`, the latest `64` SHA-256 message hashes, and saved session and peer metadata.

2. When `transcriptPath` matches `state.transcriptPath` and `syncedByteOffset` is valid, `parseTranscriptFile` reads only bytes appended after `syncedByteOffset`.
   If the file size equals `syncedByteOffset`, it skips reading the file.
   If the file shrank or the tail does not start on a JSON line boundary, `parseTranscriptFile` falls back to a full-file read.
   `parseTranscriptContent` also tracks `hasAnyMessage` so `stop.ts` does not fall back to `lastUserInput` when earlier turns were already synced.

3. For `USER_INPUT` entries, the parser accepts `source === "USER_EXPLICIT"` or an omitted `source` and unwraps `<USER_REQUEST>` tags.
   It strips `<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`, `<system-reminder>`, and `<SYSTEM_MESSAGE>` blocks, and drops slash commands while keeping real root filesystem paths such as `/tmp`.

4. For `PLANNER_RESPONSE` entries, the parser skips `thinking` blocks, tool calls, and errored or canceled statuses.
   It extracts visible reply text from `response`, `modified_response`, `content`, or `text`.

5. When `transcriptPath` is absent or holds zero conversational entries, `stop.ts` falls back once to `lastUserInput` if its hash is not already recorded.

6. Candidate messages pass through `redactSecrets` and drop empty strings.
   Messages longer than `24,000` characters split into `[Part i/N] ` chunks within Honcho's `25,000`-character limit while preserving split delimiters byte-for-byte.

7. `stop.ts` takes the fast path when `state.sessionReady` is `true` or `state.syncedStepIndex` is at least `0`, and saved identifiers match.
   It builds lightweight handles with `makeNoEnsureHandles` and uploads batches of up to `100` messages in one HTTP round trip.
   If that fast path returns HTTP `404`, `400`, or `422`, `stop.ts` runs the full peer and session ensure flow and retries `addMessagesBatched` within the `10,000`-millisecond budget.
   `recordSyncedMessages` updates `conv-<safeId>.json` atomically in mode `0600` only after upload succeeds, and `stop.ts` writes `{}` and exits `0`.

### Stdio MCP server flow

`mcp-server.ts` binds `@modelcontextprotocol/server@2.6.0` to `stdin` and `stdout` over JSON-RPC.
All diagnostic logs write to `~/.honcho/agy-honcho.log` rather than `stdout`, because non-JSON-RPC bytes corrupt the stdio transport.
Tool input schemas omit `minimum`, `maximum`, `minItems`, and `maxItems` because strict model tool validators on some Antigravity backends reject JSON Schema bounds keywords.
Each handler clamps `limit`, `page`, `size`, `top_k`, and `query` length in TypeScript before calling the Honcho SDK.
`honcho_chat` sets `maxRetries: 0` so slow dialectic calls never retry automatically, and returns retry guidance when a scoped key rejects `scope` or `workspace: true`.
`honcho_delete_conclusion` requires `[A-Za-z0-9._-]` IDs without `..` and URL-encodes the ID with `encodeURIComponent` before calling the delete endpoint.

## Security boundaries

### Fail-closed repo-local routing

Repositories can commit `.honcho/config.json` to share non-sensitive defaults such as `workspace`, `sessionStrategy`, `sessionName`, `splitSubmodules`, `enabled`, or `saveMessages`, capped at `256` KB.
A malicious repository could attempt to redirect prompts or capture credentials by placing `baseUrl`, `apiKey`, or `dashboardUrl` in a tracked file.
`routingRefused` in `src/local-config.ts` strips `baseUrl`, `apiKey`, and `dashboardUrl` unless every check passes:

- Neither `.honcho` nor `config.json` is a symbolic link.
- Canonical on-disk paths resolved through `realpathSync.native` end in exact lowercase `.honcho` and `config.json` segments.
- Both `.honcho` and `config.json` are owned by the current POSIX UID, or sit inside `$HOME` on platforms without `process.getuid`.
- `git rev-parse --show-toplevel` and `git ls-files --error-unmatch -- :(icase,literal)<relPath>` confirm that the file is untracked across all case variants or sits outside a Git repository.

Combining exact lowercase on-disk segment checks with `:(icase,literal)` Git index queries blocks case-insensitive filesystem bypasses such as `.HONCHO/Config.json` on macOS and Windows.
To avoid spawning `git` on standard team configs, `loadLocalContext` skips `routingRefused` when none of `baseUrl`, `apiKey`, or `dashboardUrl` is present.
Diagnostic commands `status`, `doctor`, and `honcho_get_config` pass `forceRoutingCheck: true` so tracked files always report their routing status.
Any `git` error, timeout, or missing binary fails closed and strips the three routing keys while keeping non-routing settings active.

### Secret redaction and credential handling

`redactSecrets` scrubs PEM private keys, `Bearer` and `Basic` authorization values, and URL `user:pass@` userinfo.
It also scrubs `hch-`, `sk-`, `ghp_`, `github_pat_`, `xox*-`, and `AIza*` tokens, plus `apiKey`, `api_key`, `accessToken`, `access_token`, `refreshToken`, `refresh_token`, `authorization`, `secret`, and `password` assignments.
`sanitizeDisplayUrl` also strips URL userinfo and redacts sensitive URL query and hash parameters before displaying or logging URLs.
Redaction runs before uploading turns, saving explicit conclusions, formatting tool errors, or writing log lines.

Credential writes and health checks enforce four additional safeguards:

- CLI `setup` rejects `--api-key` flags, writes placeholder values when no credentials are supplied, and reads terminal API keys only from `--api-key-stdin` or `HONCHO_API_KEY`.
- `status` and `setup` verify connectivity through `probeHoncho` without creating workspaces or peers.
  `probeHoncho` calls `GET /v3/workspaces/<ws>/queue/status`, falling back to `POST /v3/workspaces/list` on HTTP `404` and `GET /v3/workspaces/<ws>/peers/_probe/card` on scoped-key `401` or `403`.
- `honcho_set_config` restricts MCP writes to `peerName`, `aiPeer`, `workspace`, and `sessionStrategy`, and requires `confirm: true` for `workspace`.
  It refuses fields pinned by repo-local `.honcho/config.json` and leaves `baseUrl` changes to CLI `setup --base-url`.
- Whenever repo-local `baseUrl` or `HONCHO_BASE_URL` resolves to a different server URL than global `hosts.agy.baseUrl`, `loadConfig` blocks global credentials from being sent to that server.

### Self-hosted no-auth handling and reverse proxies

When `baseUrl` points to a non-cloud endpoint without an API key, `loadConfig` sets `auth.source` to `"none"`.
`createHonchoClient` clears `honcho.http.apiKey` on the SDK client so an ambient `HONCHO_API_KEY` environment variable cannot leak to a self-hosted server running with `AUTH_USE_AUTH=false`.
`newHonchoClient` also wraps `HonchoHTTPClient.buildURL` to preserve reverse-proxy path prefixes that JavaScript's `new URL(path, baseURL)` otherwise discards when `path` starts with `/`.

### Unified cross-agent recall

All recall queries against `userPeer`, including `getCard`, `honcho_chat`, `honcho_list_conclusions`, and `honcho_query_conclusions`, omit `target_peer_id` and `peer_perspective` filters.
Passing `aiPeer`, such as `"agy"`, as an observer filter would hide conclusions derived from sessions recorded by `pi`, OpenCode, or Claude Code.
Omitting observer filters returns unified memory across every coding agent that shares the Honcho workspace.

## Antigravity plugin contract and sibling integrations

### Antigravity plugin contract constraints

Antigravity enforces seven plugin loader and runtime rules that shape `agy-honcho`:

1. **Named-hook map in `hooks.json`.** Antigravity requires `{ "honcho": { "SessionStart": [...], "Stop": [...] } }` rather than top-level hook event arrays.
2. **`mcpServers` wrapper in `mcp_config.json`.** MCP definitions must sit under `{ "mcpServers": { "honcho": ... } }` rather than top-level server keys.
3. **Environment-only `PLUGIN_ROOT` and `PLUGIN_DATA`.** Antigravity sets `PLUGIN_ROOT` and `PLUGIN_DATA` in the child process environment without expanding `${...}` template strings inside JSON manifests.
4. **CamelCase protojson hook payloads.** Hook `stdin` uses camelCase keys such as `conversationId`, `workspacePaths`, and `transcriptPath`, while `SessionStart` `stdout` requires `injectSteps` containing `systemMessage.systemMessage` and `Stop` expects `{}`.
5. **Conversation-scoped vs model-call hooks.** `SessionStart` and `Stop` run once per conversation or turn.
   `PreInvocation` and `PostInvocation` fire on every model call inside a tool loop.
6. **Antigravity `transcript.jsonl` format.** Conversation logs record `USER_INPUT` entries wrapping `<USER_REQUEST>` blocks and `PLANNER_RESPONSE` entries rather than raw chat-message arrays.
7. **Strict manifest validation and self-contained bundles.** `agy plugin validate . --strict` rejects unsupported `plugin.json` keys such as `license` or `keywords` and expects standalone bundles rather than committed `node_modules/` trees.

### Comparison with sibling Honcho integrations

`agy-honcho` shares `~/.honcho/config.json` with three official or sibling Honcho agent integrations while adapting hook and tool wiring to Antigravity:

- **`pi-honcho`** targets the `pi` coding agent and stores settings in `hosts.pi` with `schemaVersion: 2`.
  It runs per-turn dialectic recall with a 30-second cap, registers built-in `honcho_chat` and `honcho_search` tools, and ignores repo-local `.honcho/config.json` overlays.
- **`opencode-honcho`** targets OpenCode 1.x and 2.x and stores settings in `hosts.opencode`.
  It supports repo-local `.honcho/config.json` with `routingRefused`, exposes built-in plugin tools for on-demand recall, and ships a `honcho-memory` skill.
- **`claude-honcho`** targets Claude Code, stores settings in `hosts.claude_code`, and supports repo-local `.honcho/config.json`.
  It combines session-start hooks with an eight-tool stdio MCP server and ships `interview`, `insights`, and setup skills.
- **`agy-honcho`** targets the Antigravity CLI, the Antigravity App, and the Antigravity IDE, and isolates settings in `hosts.agy` with `agyHostOnlyReader`.
  It enforces case-insensitive `routingRefused` checks and cross-server key isolation on `.honcho/config.json`, and supports self-hosted no-auth and reverse-proxy base paths.
  It pairs `SessionStart` peer-card injection with a bounds-free ten-tool stdio MCP server, one `AGENTS.md` rule, and six `/honcho:*` skills.

Read [Honcho Memory reference](reference.md) for full manifest, configuration, MCP tool, and CLI specifications, and [Set up and migrate Honcho Memory](setup.md) for installation and setup procedures.
