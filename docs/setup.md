# How to set up and manage Honcho Memory

Follow these procedures to configure `agy-honcho`, install it for Antigravity, override settings per repository, import past transcripts, and retire manual `honcho-memory` hooks.

## Install the plugin

Install the plugin directly from GitHub without cloning or building the repository.
The `main` branch ships prebuilt `dist/` bundles that Antigravity installs into `~/.gemini/config/plugins/honcho` and syncs across the CLI, Desktop App, and IDE.

1. Install from your shell:

```sh
agy plugin install https://github.com/zaherg/agy-honcho
```

Inside an interactive `agy` session, you can run `/plugin install https://github.com/zaherg/agy-honcho` instead.

2. Restart Antigravity and run `/mcp` in `agy`, or open **Plugins**, to confirm `honcho` is active.

## Configure Honcho Cloud

You can scaffold `~/.honcho/config.json` from inside Antigravity with `/honcho:setup` or configure an API key directly from your terminal.

### Placeholder setup inside Antigravity

1. Run `/honcho:setup` in Antigravity.
   For a self-hosted server, ask for self-hosted setup so `honcho_setup` writes `<YOUR_HONCHO_BASE_URL>` as well.
2. Open `~/.honcho/config.json` and replace `<YOUR_HONCHO_API_KEY>` under `hosts.agy` with your Honcho API key.
   For a self-hosted server, also replace `<YOUR_HONCHO_BASE_URL>` with your server URL, and delete `apiKey` if authentication is disabled.
   Existing real `apiKey` and `baseUrl` values are preserved if present.
3. Run `/honcho:status` in Antigravity to validate the config and verify live connectivity with a read-only probe.

### API key setup from terminal

Export your API key in a terminal instead of pasting it into chat, then run `setup` from the plugin directory.

1. Change into the `agy-honcho` repository or installed plugin directory (`~/.gemini/config/plugins/honcho`).
2. Set `HONCHO_API_KEY` in your shell, or pipe the key directly over standard input so it stays out of process arguments and shell history:

```sh
printf '%s\n' "$HONCHO_API_KEY" | ./scripts/run-js.sh ./dist/cli.js setup --api-key-stdin --workspace agy --peer your-name
```

3. Verify the connection and peer setup with a read-only probe:

```sh
./scripts/run-js.sh ./dist/cli.js status
```

Running `./scripts/run-js.sh ./dist/cli.js setup` without `--base-url`, `--api-key-stdin`, or `HONCHO_API_KEY` writes placeholder values to `~/.honcho/config.json` (pass `--self-hosted` to also include `<YOUR_HONCHO_BASE_URL>`).
The command writes only `hosts.agy` inside `~/.honcho/config.json` and leaves sibling host entries intact.

## Configure a self-hosted Honcho server

You can point `agy-honcho` at a self-hosted Honcho v3 endpoint with or without API key authentication.

### Self-hosted server with authentication

1. Pass `--base-url` together with `HONCHO_API_KEY` or `--api-key-stdin`:

```sh
printf '%s\n' "$HONCHO_API_KEY" | ./scripts/run-js.sh ./dist/cli.js setup --base-url https://honcho.example.com --api-key-stdin --workspace coding --peer your-name
```

2. Run `./scripts/run-js.sh ./dist/cli.js status` to confirm connectivity and queue status.

### Self-hosted server without authentication

When your server runs with authentication disabled (`AUTH_USE_AUTH=false`), omit `HONCHO_API_KEY` and `--api-key-stdin`.

1. Run `setup` with `--base-url`:

```sh
./scripts/run-js.sh ./dist/cli.js setup --base-url http://localhost:8000 --workspace coding --peer your-name
```

2. Add `--no-verify` if the server is offline while you write `~/.honcho/config.json`.
3. Run `./scripts/run-js.sh ./dist/cli.js status` once the server starts.

## Build, validate, and install locally

The `main` branch tracks prebuilt `dist/` bundles verified in CI with the Bun version pinned in `.bun-version`.
Use these steps when building and testing local source changes from a checkout before installing into Antigravity's global plugin directory (`~/.gemini/config/plugins/honcho`).

1. Install dependencies and build the output bundles under `dist/`:

```sh
bun install
bun run build
```

2. Validate the plugin structure with strict checks:

```sh
agy plugin validate . --strict --json
```

3. Preview the files that `./scripts/install-local.sh` will copy:

```sh
./scripts/install-local.sh --dry-run
```

4. Install the plugin into `~/.gemini/config/plugins/honcho` (or override the target directory with `AGY_PLUGINS_DIR`):

```sh
./scripts/install-local.sh
```

5. Restart your Antigravity session and run `/mcp` in `agy` or open the **Plugins** view to confirm the `honcho` plugin and MCP server are active.

## Configure a repository with `.honcho/config.json`

Create a `.honcho/config.json` file in a repository root to share non-sensitive settings such as `workspace`, `sessionStrategy`, `sessionName`, `splitSubmodules`, `enabled`, or `saveMessages`.
Fields inside `hosts.agy` override top-level fields in the same local file.

```json
{
	"workspace": "my-team-workspace",
	"sessionStrategy": "per-repo",
	"splitSubmodules": true,
	"saveMessages": true
}
```

Do not put `baseUrl`, `apiKey`, or `dashboardUrl` inside a Git-tracked or symlinked `.honcho/config.json`.
For security reasons described in the [architecture explanation](architecture.md), `agy-honcho` ignores routing overrides from tracked files, symlinks, and files not owned by your user account.
When a trusted repo-local `.honcho/config.json` switches `baseUrl` to a different server than your global server, `agy-honcho` never sends `HONCHO_API_KEY` or global `hosts.agy` credentials to that server.
Supply a repo-local `apiKey` in that untracked file if the alternate server requires authentication.
Alternatively, export `HONCHO_BASE_URL` and `HONCHO_API_KEY` in your shell environment.

## Import past Antigravity transcripts

Backfill existing transcripts from `~/.gemini/antigravity-cli/brain`, `~/.gemini/antigravity/brain`, and `~/.gemini/antigravity-ide/brain` after previewing the import plan.

1. Run a dry run first from your active workspace directory to see how many conversations will be imported or skipped:

```sh
~/.gemini/config/plugins/honcho/scripts/run-js.sh ~/.gemini/config/plugins/honcho/dist/cli.js import --dry-run
```

2. Cap the cross-project preview batch size with `--limit <n>`, or pass `--source <dir>` to scan a single folder:

```sh
~/.gemini/config/plugins/honcho/scripts/run-js.sh ~/.gemini/config/plugins/honcho/dist/cli.js import --dry-run --limit 10
```

Passing `--source <dir>` from a workspace whose config sets `sessionStrategy` to `"per-repo"` or `"per-directory"` maps all transcripts under `<dir>` into that workspace's session.
Keep the default scan without `--source` for cross-project imports so each conversation stays isolated by conversation ID (unless repo-local `.honcho/config.json` sets `sessionName`).

3. Run the import without `--dry-run` after checking the preview counts:

```sh
~/.gemini/config/plugins/honcho/scripts/run-js.sh ~/.gemini/config/plugins/honcho/dist/cli.js import
```

Repeated runs check `import-manifest.json` and skip unchanged transcripts without duplicating messages.

## Migrate away from a manual `honcho-memory` hook

If you previously wired a manual `honcho-memory` hook into `~/.gemini/config/hooks.json`, disable or remove that hook before relying on `agy-honcho` so `SessionStart` and `Stop` do not run twice.

1. Run `doctor` from `~/.gemini/config/plugins/honcho` to detect whether a manual `honcho-memory` hook is present:

```sh
./scripts/run-js.sh ./dist/cli.js doctor
```

2. Back up your global Antigravity hooks file before editing it:

```sh
cp ~/.gemini/config/hooks.json ~/.gemini/config/hooks.json.bak
```

3. Open `~/.gemini/config/hooks.json` and either delete the `honcho-memory` block or set `"enabled": false` on it.
4. Keep your existing `~/.honcho/config.json` file.
   `agy-honcho` isolates its settings under `hosts.agy` without modifying sibling host blocks or top-level keys, and `setup` only suggests an existing sibling `peerName` when `hosts.agy.peerName` is unset.
5. Run `doctor` and `status` again to verify that no duplicate hook warning remains and that `agy-honcho` connects cleanly:

```sh
./scripts/run-js.sh ./dist/cli.js doctor
./scripts/run-js.sh ./dist/cli.js status
```
