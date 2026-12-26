# Honcho Memory for Antigravity

> [!IMPORTANT]
> This project is in early development.
> Commands and configuration keys may change between releases.

![Honcho Memory for Antigravity logo](assets/logo.svg)

The `honcho` plugin adds persistent cross-session memory to Antigravity through Honcho.
It loads your Honcho peer card on `SessionStart` and syncs completed turns on `Stop`.
Ten MCP tools, six `/honcho:*` commands, and an `AGENTS.md` rule cover memory recall, conclusions, setup, configuration, and status.

## Requirements

Install an Antigravity client and a JavaScript runtime first:

- The Antigravity CLI, the Antigravity App, or the Antigravity IDE.
- Bun, or Node.js 20 or newer.

## Install

The `main` branch includes prebuilt `dist/` bundles, so you do not need to clone or build this repository.

1. Run the plugin installer from a terminal:

   ```sh
   agy plugin install https://github.com/zaherg/agy-honcho
   ```

   If you are inside an Antigravity CLI session, run `/plugin install https://github.com/zaherg/agy-honcho` instead.
   Antigravity installs the plugin into `~/.gemini/config/plugins/honcho` for the Antigravity CLI, the Antigravity App, and the Antigravity IDE.

2. Restart Antigravity.

3. Verify that `honcho` is active.
   In the Antigravity CLI, run `/mcp`.
   In the Antigravity App or the Antigravity IDE, open **Plugins**.

## Connect to Honcho

Do not paste an API key into an Antigravity chat message, because Antigravity writes chat transcripts to local disk and syncs completed turns to Honcho.

The plugin reads global settings only from `hosts.agy` in `~/.honcho/config.json`.
It ignores top-level keys and sibling host blocks such as `hosts.pi`.
You can override global settings with a repo-local `.honcho/config.json` file or `HONCHO_*` environment variables.

### Configure Honcho in Antigravity

1. Run `/honcho:setup` in Antigravity.
   If you use a self-hosted server, run `/honcho:setup self-hosted` instead.
   The command writes `hosts.agy` in `~/.honcho/config.json` with `<YOUR_HONCHO_API_KEY>`, plus `<YOUR_HONCHO_BASE_URL>` for a self-hosted server.
   Existing real credentials and identity fields stay unchanged.

2. Open `~/.honcho/config.json` in a text editor.

3. Replace `<YOUR_HONCHO_API_KEY>` with your Honcho API key.
   If you use an authenticated self-hosted server, also replace `<YOUR_HONCHO_BASE_URL>` with your server URL.
   If your self-hosted server disables authentication, replace `<YOUR_HONCHO_BASE_URL>` and delete the `apiKey` field.

4. Save `~/.honcho/config.json`.

5. Run `/honcho:status` in Antigravity to validate your configuration and verify the connection to Honcho.

### Configure Honcho from a terminal

Use the bundled CLI for scripted setup or CI workflows.
The CLI reads your API key from `--api-key-stdin` or `HONCHO_API_KEY` and rejects `--api-key`.

1. Change to the installed plugin directory:

   ```sh
   cd ~/.gemini/config/plugins/honcho
   ```

2. Read your API key silently and pipe it to `setup` so the key stays out of shell history and process arguments:

   ```sh
   read -rs HONCHO_API_KEY
   printf '%s\n' "$HONCHO_API_KEY" | ./scripts/run-js.sh ./dist/cli.js setup --api-key-stdin
   unset HONCHO_API_KEY
   ```

   If `HONCHO_API_KEY` is already set in your environment, run `./scripts/run-js.sh ./dist/cli.js setup` directly.

3. Verify the connection:

   ```sh
   ./scripts/run-js.sh ./dist/cli.js status
   ```

For self-hosted server flags and manual hook migration, read [Set up and migrate Honcho Memory](docs/setup.md).

## Configuration keys

Settings resolve from highest to lowest precedence:

1. `HONCHO_*` environment variables: `HONCHO_API_KEY`, `HONCHO_BASE_URL`, `HONCHO_URL`, `HONCHO_WORKSPACE`, `HONCHO_PEER_NAME`, `HONCHO_AI_PEER`, and `HONCHO_SESSION_STRATEGY`.
2. Repo-local `.honcho/config.json`.
3. Global `~/.honcho/config.json`, or the path in `HONCHO_CONFIG_PATH`, under `hosts.agy`.
4. Built-in defaults.

### Global `hosts.agy` keys

Global settings live under `hosts.agy` in `~/.honcho/config.json`.
Unrecognized keys under `hosts.agy` are ignored.

`hosts.agy` supports these keys:

- `apiKey` is an optional `string` that sets the API key for Honcho Cloud or an authenticated self-hosted server.
  Omit `apiKey` when a self-hosted server disables authentication.
- `peerName` is a `string` that defaults to your OS username or `"user"`.
  It sets the human peer ID using `[a-zA-Z0-9_-]`, up to 512 characters.
- `workspace` is a `string` that defaults to `"agy"`.
  It sets the Honcho workspace ID using `[a-zA-Z0-9_-]`, up to 512 characters.
- `aiPeer` is a `string` that defaults to `"agy"`.
  It sets the assistant peer ID using `[a-zA-Z0-9_-]`, up to 512 characters.
- `baseUrl` is a `string` that defaults to `"https://api.honcho.dev"`.
  It sets a self-hosted Honcho API origin URL, and you can omit it for Honcho Cloud.
- `sessionStrategy` is a `string` that defaults to `"per-chat"`.
  Accepted values are `"per-chat"`, `"per-repo"`, and `"per-directory"`.
- `schemaVersion` is a `number` set to `2` automatically when the plugin saves `hosts.agy`.

Example global configuration:

```json
{
	"hosts": {
		"agy": {
			"apiKey": "<YOUR_HONCHO_API_KEY>",
			"peerName": "your-name",
			"workspace": "agy",
			"aiPeer": "agy",
			"schemaVersion": 2
		}
	}
}
```

### Repo-local `.honcho/config.json` keys

Create a `.honcho/config.json` file in a repository to override settings for that project.
Keys inside `hosts.agy` in the local file override top-level keys in the same file.
The plugin strips `baseUrl`, `apiKey`, and `dashboardUrl` when `.honcho/config.json` is tracked in Git, symlinked, or owned by another user.
When an untracked local `baseUrl` points to a different server than your global server, the plugin does not send global credentials to that server.

Repo-local `.honcho/config.json` supports these keys:

- `enabled` is a `boolean` that defaults to `true`.
  Set it to `false` to turn off hooks and MCP network tools for the repository.
- `saveMessages` is a `boolean` that defaults to `true`.
  Set it to `false` to turn off `Stop` turn syncing for the repository.
- `workspace` is an optional `string` that overrides the Honcho workspace ID for the repository.
- `peerName` is an optional `string` that overrides the human peer ID for the repository.
- `aiPeer` is an optional `string` that overrides the assistant peer ID for the repository.
- `sessionStrategy` is an optional `string` that overrides session grouping with `"per-chat"`, `"per-repo"`, or `"per-directory"`.
- `sessionName` is an optional `string` that overrides the Honcho session ID with an explicit sanitized name.
- `splitSubmodules` is a `boolean` that defaults to `true` when `sessionStrategy` is `"per-repo"`, and `false` otherwise.
  It gives nested Git repositories inside the project their own repository scope.
- `baseUrl` is an optional `string` accepted only in an untracked local file.
  It overrides the Honcho API origin URL.
- `apiKey` is an optional `string` accepted only in an untracked local file.
  It overrides the Honcho API key.
- `dashboardUrl` is an optional `string` accepted only in an untracked local file.
  It overrides the dashboard URL and expands `{workspace}` and `{session}` placeholders.

Example tracked repository configuration:

```json
{
	"workspace": "my-team-workspace",
	"sessionStrategy": "per-repo",
	"splitSubmodules": true,
	"saveMessages": true
}
```

### Automatic session scopes

`agy-honcho` automatically attaches the repository (or directory) name and the machine's short hostname as Honcho scopes when opening sessions in a project directory.
This differs from sibling plugins such as `pi-honcho`, which do not automatically attach scopes to their sessions.

- **Querying across agents:** Passing `scope` to `honcho_chat` is optional.
  When you pass `scope`, Honcho restricts recall to sessions inside that scope, which excludes unscoped sessions recorded by plugins such as `pi-honcho`.
  Omit `scope` to query unified memory across all sessions for `peerName`.
- **Configurability:** Automatic scope attachment is not directly configurable.
  No global setting, repo-local key, or environment variable disables scopes, omits the hostname scope, or sets custom scope names.
  Only `splitSubmodules` in repo-local `.honcho/config.json` indirectly affects scope naming by deciding whether nested Git repositories get their own repository scope or inherit the parent project name.
- **When scopes are skipped:** The plugin leaves scopes empty when a restricted API key denies scope membership, when running inside the plugin install directory, or during default cross-project transcript imports.

Read [Honcho Memory reference](docs/reference.md) for all environment variables and validation rules.

## Run Honcho commands

Antigravity exposes the six plugin skills as `/honcho:*` commands:

- `/honcho:setup` writes `hosts.agy` in `~/.honcho/config.json` with placeholders.
- `/honcho:status` validates your configuration and runs a read-only check against Honcho.
- `/honcho:config` reads or updates `peerName`, `aiPeer`, `workspace`, or `sessionStrategy` in `hosts.agy`.
- `/honcho:import` imports past Antigravity transcripts after a dry run.
- `/honcho:insights` turns repeated memory patterns into rule and skill proposals.
- `/honcho:interview` runs a preference interview one question at a time.

If updated commands do not appear in an open session, run `/skills reload` or restart Antigravity.

## Update or uninstall

Run the install command again to update the plugin:

```sh
agy plugin install https://github.com/zaherg/agy-honcho
```

If only skills changed, run `/skills reload` in an open session.
After other updates, restart Antigravity.

Run `uninstall` to remove the plugin:

```sh
agy plugin uninstall honcho
```

## Develop from source

Follow these steps only when you edit plugin source code.
Source builds require the Bun version pinned in `.bun-version`.

1. Install dependencies and build `dist/`:

   ```sh
   bun install
   bun run build
   ```

2. Run the typecheck, tests, and strict plugin validator:

   ```sh
   bun run typecheck
   bun test
   agy plugin validate . --strict --json
   ```

3. Install your local checkout:

   ```sh
   agy plugin install .
   ```

   To copy files directly into `~/.gemini/config/plugins/honcho` without calling `agy`, run `./scripts/install-local.sh` instead.

CI fails when `dist/` does not match the build output.
Commit updated `dist/` files with your source changes.

## Documentation

Read these guides for setup workflows, reference details, and architecture:

- [Set up and migrate Honcho Memory](docs/setup.md) covers self-hosted servers, repo-local `.honcho/config.json` overrides, local builds, transcript imports, and manual hook migration.
- [Honcho Memory reference](docs/reference.md) lists manifests, rules, skills, configuration fields, environment variables, MCP tool schemas, CLI flags, state paths, and exit codes.
- [Honcho Memory architecture](docs/architecture.md) explains lifecycle data flow, security boundaries, Antigravity plugin contract rules, and sibling plugin differences.

## License

This plugin uses the [MIT License](LICENSE).
