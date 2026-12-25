# Set up and migrate Honcho Memory

## Install the plugin

1. Install the plugin from a terminal:

   ```sh
   agy plugin install https://github.com/zaherg/agy-honcho
   ```

   If you are inside an Antigravity CLI session, run `/plugin install https://github.com/zaherg/agy-honcho` instead.

2. Restart Antigravity.

3. Verify that `honcho` is active.
   In the Antigravity CLI, run `/mcp`.
   In the Antigravity App or the Antigravity IDE, open **Plugins**.

## Configure Honcho Cloud

Configure `~/.honcho/config.json` either with placeholders inside Antigravity or from a terminal.
Do not paste a raw API key into an Antigravity chat message.

### Create placeholder settings inside Antigravity

1. Run `/honcho:setup` in Antigravity.
   If you use a self-hosted server, run `/honcho:setup self-hosted` instead so `honcho_setup` writes `<YOUR_HONCHO_BASE_URL>` as well.
   Existing real `apiKey`, `baseUrl`, `workspace`, `peerName`, `aiPeer`, and `sessionStrategy` values stay unchanged.

2. Open `~/.honcho/config.json` in a text editor and replace `<YOUR_HONCHO_API_KEY>` under `hosts.agy` with your Honcho API key.
   If you use an authenticated self-hosted server, also replace `<YOUR_HONCHO_BASE_URL>` with your server URL.
   If your self-hosted server disables authentication, replace `<YOUR_HONCHO_BASE_URL>` and delete `apiKey`.

3. Save `~/.honcho/config.json`.

4. Run `/honcho:status` in Antigravity to validate the configuration and run a read-only connection check.

### Save an API key from a terminal

1. Change into `~/.gemini/config/plugins/honcho` or your local `agy-honcho` checkout:

   ```sh
   cd ~/.gemini/config/plugins/honcho
   ```

2. Read your API key silently and pipe it over standard input so the key stays out of shell history and process arguments:

   ```sh
   read -rs HONCHO_API_KEY
   printf '%s\n' "$HONCHO_API_KEY" | ./scripts/run-js.sh ./dist/cli.js setup --api-key-stdin --workspace agy --peer your-name
   unset HONCHO_API_KEY
   ```

   If `HONCHO_API_KEY` is already exported in your environment and `hosts.agy` does not point to a self-hosted `baseUrl`, omit `--api-key-stdin` and run `./scripts/run-js.sh ./dist/cli.js setup --workspace agy --peer your-name`.
   If you run `setup` without `--base-url`, `--api-key-stdin`, or `HONCHO_API_KEY`, the CLI writes placeholder values to `hosts.agy` without modifying sibling host blocks.

3. Verify the connection and peer configuration:

   ```sh
   ./scripts/run-js.sh ./dist/cli.js status
   ```

## Configure a self-hosted Honcho server

Point `agy-honcho` at a self-hosted Honcho v3 server with or without API key authentication.

### Self-hosted server with authentication

1. Change into `~/.gemini/config/plugins/honcho` and pass `--base-url` with `--api-key-stdin`:

   ```sh
   cd ~/.gemini/config/plugins/honcho
   read -rs HONCHO_API_KEY
   printf '%s\n' "$HONCHO_API_KEY" | ./scripts/run-js.sh ./dist/cli.js setup --base-url https://honcho.example.com --api-key-stdin --workspace coding --peer your-name
   unset HONCHO_API_KEY
   ```

2. Run `./scripts/run-js.sh ./dist/cli.js status` to verify connectivity and queue status.

### Self-hosted server without authentication

Use these steps when your server runs with `AUTH_USE_AUTH=false`.

1. Omit `HONCHO_API_KEY` and `--api-key-stdin`, and run `setup` with `--base-url`.
   If the server is offline while you write `~/.honcho/config.json`, append `--no-verify` to this command:

   ```sh
   cd ~/.gemini/config/plugins/honcho
   ./scripts/run-js.sh ./dist/cli.js setup --base-url http://localhost:8000 --workspace coding --peer your-name
   ```

2. Once the server is running, verify connectivity:

   ```sh
   ./scripts/run-js.sh ./dist/cli.js status
   ```

## Build, validate, and install from source

Source builds require the Bun version pinned in `.bun-version`.

1. Install dependencies and build the bundles under `dist/`:

   ```sh
   bun install
   bun run build
   ```

2. Run typechecks, unit tests, and strict plugin validation:

   ```sh
   bun run typecheck
   bun test
   agy plugin validate . --strict --json
   ```

3. Install the local checkout with the Antigravity CLI:

   ```sh
   agy plugin install .
   ```

   To preview and copy files directly into `~/.gemini/config/plugins/honcho` without calling `agy`, run `./scripts/install-local.sh --dry-run` and then `./scripts/install-local.sh`.
   Set `AGY_PLUGINS_DIR` to override the target plugins directory.

4. Restart Antigravity.

5. Run `/mcp` in the Antigravity CLI, or open **Plugins** in the Antigravity App or the Antigravity IDE, to confirm that `honcho` is active.

## Configure a repository with `.honcho/config.json`

1. Create `.honcho/config.json` in the repository root to share non-sensitive project settings:

   ```json
   {
   	"workspace": "my-team-workspace",
   	"sessionStrategy": "per-repo",
   	"splitSubmodules": true,
   	"saveMessages": true
   }
   ```

   Keys under `hosts.agy` in `.honcho/config.json` override top-level keys in the same file.

2. Keep `baseUrl`, `apiKey`, and `dashboardUrl` out of Git-tracked or symlinked `.honcho/config.json` files.
   The plugin strips those three keys from tracked files, symlinks, and files owned by another user.
   If an untracked `.honcho/config.json` sets `baseUrl` to a different server, set `apiKey` in that file as well.
   Alternatively, export `HONCHO_BASE_URL` and `HONCHO_API_KEY` in your shell.

Read [Honcho Memory reference](reference.md) for all repo-local fields and [Honcho Memory architecture](architecture.md) for the `routingRefused` security rules.

## Import past Antigravity transcripts

Backfill transcripts from `~/.gemini/antigravity-cli/brain`, `~/.gemini/antigravity/brain`, and `~/.gemini/antigravity-ide/brain`.

1. Run a dry run from your active workspace directory to see how many conversations will be imported or skipped:

   ```sh
   ~/.gemini/config/plugins/honcho/scripts/run-js.sh ~/.gemini/config/plugins/honcho/dist/cli.js import --dry-run
   ```

2. Optionally cap the batch size with `--limit <n>` or scan a single folder with `--source <dir>`.
   Before you pass `--source <dir>`, check your active `sessionStrategy`.
   When `sessionStrategy` is `"per-repo"` or `"per-directory"`, `--source <dir>` maps all transcripts under `<dir>` into the current workspace session.
   Omit `--source` for cross-project imports so each conversation stays isolated by conversation ID unless repo-local `.honcho/config.json` sets `sessionName`.

   ```sh
   ~/.gemini/config/plugins/honcho/scripts/run-js.sh ~/.gemini/config/plugins/honcho/dist/cli.js import --dry-run --limit 10
   ```

3. After you check the preview counts, run the live import with the same `--limit` or `--source` flags:

   ```sh
   ~/.gemini/config/plugins/honcho/scripts/run-js.sh ~/.gemini/config/plugins/honcho/dist/cli.js import
   ```

   Repeated runs check `import-manifest.json` and skip unchanged transcripts.

## Migrate away from a manual `honcho-memory` hook

If `~/.gemini/config/hooks.json` still contains a manual `honcho-memory` hook, remove or disable it so `SessionStart` and `Stop` do not run twice.

1. Run `doctor` from `~/.gemini/config/plugins/honcho` to check for a manual `honcho-memory` hook:

   ```sh
   cd ~/.gemini/config/plugins/honcho
   ./scripts/run-js.sh ./dist/cli.js doctor
   ```

2. Back up `~/.gemini/config/hooks.json` before you edit it:

   ```sh
   cp ~/.gemini/config/hooks.json ~/.gemini/config/hooks.json.bak
   ```

3. Open `~/.gemini/config/hooks.json` and delete the `honcho-memory` entry, or set `"enabled": false` on that entry.

4. Keep your existing `~/.honcho/config.json` file.
   The plugin stores its settings under `hosts.agy` and leaves top-level keys and sibling host blocks untouched.

5. Run `doctor` and `status` again to confirm that the duplicate hook warning is gone and the connection succeeds:

   ```sh
   ./scripts/run-js.sh ./dist/cli.js doctor
   ./scripts/run-js.sh ./dist/cli.js status
   ```
