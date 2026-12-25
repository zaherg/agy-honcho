# Honcho Memory for Antigravity

![Honcho Memory for Antigravity logo](assets/logo.svg)

The `honcho` plugin adds persistent cross-session memory to Antigravity through Honcho.
It loads your Honcho profile on `SessionStart` and syncs completed turns on `Stop`.
The plugin exposes ten MCP tools and six `/honcho:*` commands for memory recall, conclusions, configuration, setup, and status.

## Requirements

Install the Antigravity CLI, the Antigravity App, or an Antigravity IDE extension.
Install Bun or Node 20 or newer.

## Install

The `main` branch includes prebuilt `dist/` files, so you do not need to clone or build this repository.

1. Run the Antigravity plugin installer from a terminal:

```sh
agy plugin install https://github.com/zaherg/agy-honcho
```

If you are inside an Antigravity CLI session, run `/plugin install https://github.com/zaherg/agy-honcho` instead.
Antigravity installs the plugin into `~/.gemini/config/plugins/honcho`, where the Antigravity CLI, the Antigravity App, and the Antigravity IDE load it.

2. Restart Antigravity.

3. Run `/mcp` in the Antigravity CLI, or open **Plugins** in the Antigravity App, and verify that `honcho` is active.

## Connect to Honcho

The `Stop` hook syncs completed turns to Honcho.
Do not paste an API key into an Antigravity chat message.

The plugin reads global settings only from `hosts.agy` in `~/.honcho/config.json`.
It ignores top-level keys and sibling host blocks such as `hosts.pi`.
You can override those settings with a repo-local `.honcho/config.json` file or `HONCHO_*` environment variables.

### Configure Honcho in Antigravity

1. Run `/honcho:setup` in Antigravity.

If you use a self-hosted server, run `/honcho:setup self-hosted` instead.
The `honcho_setup` tool writes `hosts.agy` in `~/.honcho/config.json` with `<YOUR_HONCHO_API_KEY>`.
For a self-hosted server, it also writes `<YOUR_HONCHO_BASE_URL>`.
Saved real credentials and identity fields stay unchanged.

2. Open `~/.honcho/config.json` in a text editor.

3. Replace `<YOUR_HONCHO_API_KEY>` with your Honcho API key.

If you use a self-hosted server, also replace `<YOUR_HONCHO_BASE_URL>` with your server URL.
If your self-hosted server disables authentication, delete the `apiKey` field.

4. Save `~/.honcho/config.json`.

5. Run `/honcho:status` in Antigravity to validate your configuration and verify live communication with Honcho.

### Configure Honcho from a terminal

Use the CLI for scripted setup or CI workflows.
The CLI reads your API key from `HONCHO_API_KEY` or `--api-key-stdin` and rejects `--api-key`.

1. Export `HONCHO_API_KEY` and run `setup` from the installed plugin directory:

```sh
cd ~/.gemini/config/plugins/honcho
export HONCHO_API_KEY="your-honcho-api-key"
./scripts/run-js.sh ./dist/cli.js setup
```

2. Verify the connection:

```sh
./scripts/run-js.sh ./dist/cli.js status
```

For self-hosted server flags, read the [Honcho setup and migration guide](docs/setup.md).

## Configuration keys

Configuration resolves in this order from highest to lowest precedence:

1. `HONCHO_*` environment variables (`HONCHO_API_KEY`, `HONCHO_BASE_URL`, `HONCHO_URL`, `HONCHO_WORKSPACE`, `HONCHO_PEER_NAME`, `HONCHO_AI_PEER`, and `HONCHO_SESSION_STRATEGY`).
2. Repository-local `.honcho/config.json`.
3. Global `~/.honcho/config.json` (or the path set in `HONCHO_CONFIG_PATH`) under `hosts.agy`.
4. Built-in defaults.

### Global `hosts.agy` keys

Global settings live under `hosts.agy` in `~/.honcho/config.json`.
`agy-honcho` ignores top-level keys and sibling blocks such as `hosts.pi`.
Legacy or removed keys (such as `enabled`, `saveMessages`, and `dashboardUrl`) emit an `ignored-host-key` warning, and other unrecognized keys are ignored.

| Key | Type | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `apiKey` | `string` | Unset | API key for Honcho Cloud or an authenticated self-hosted server. Omit for a self-hosted server with authentication disabled. |
| `peerName` | `string` | OS username or `"user"` | Human peer ID using `[a-zA-Z0-9_-]`, up to 512 characters. |
| `workspace` | `string` | `"agy"` | Honcho workspace ID using `[a-zA-Z0-9_-]`, up to 512 characters. |
| `aiPeer` | `string` | `"agy"` | Assistant peer ID using `[a-zA-Z0-9_-]`, up to 512 characters. |
| `baseUrl` | `string` | `"https://api.honcho.dev"` | Self-hosted Honcho API origin URL. Omit for Honcho Cloud. |
| `sessionStrategy` | `string` | `"per-chat"` | Sets session grouping to `"per-chat"`, `"per-repo"`, or `"per-directory"`. Invalid values report an `invalid-session-strategy` error. |
| `schemaVersion` | `number` | `2` | Written automatically when the plugin saves `hosts.agy`. |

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
When a trusted local `baseUrl` points to a different server than your global server, the plugin never sends `HONCHO_API_KEY` or global `hosts.agy.apiKey` to that server.

| Key | Type | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | Turns hooks and MCP network tools on or off for the repository. |
| `saveMessages` | `boolean` | `true` | Turns `Stop` turn syncing on or off for the repository. |
| `workspace` | `string` | Global value | Overrides the Honcho workspace ID for the repository. |
| `peerName` | `string` | Global value | Overrides the human peer ID for the repository. |
| `aiPeer` | `string` | Global value | Overrides the assistant peer ID for the repository. |
| `sessionStrategy` | `string` | Global value | Sets session grouping to `"per-chat"`, `"per-repo"`, or `"per-directory"`. |
| `sessionName` | `string` | Unset | Overrides the Honcho session ID with an explicit sanitized name. |
| `splitSubmodules` | `boolean` | `true` when `sessionStrategy` is `"per-repo"`, otherwise `false` | Gives nested Git repositories inside the project their own repository scope. |
| `baseUrl` | `string` | Global value | Untracked local file only. Overrides the Honcho API origin URL. |
| `apiKey` | `string` | Global value | Untracked local file only. Overrides the API key. |
| `dashboardUrl` | `string` | Cloud or `baseUrl` | Untracked local file only. Overrides the dashboard URL and expands `{workspace}` and `{session}` placeholders. |

Example tracked repository configuration:

```json
{
	"workspace": "my-team-workspace",
	"sessionStrategy": "per-repo",
	"splitSubmodules": true,
	"saveMessages": true
}
```

Read the [Honcho plugin reference](docs/reference.md) for all environment variables and validation rules.

## Run Honcho commands

Antigravity exposes the six plugin skills as `/honcho:*` commands:

- `/honcho:setup` writes `hosts.agy` in `~/.honcho/config.json` with placeholders.
- `/honcho:status` validates your configuration and runs a read-only check against Honcho.
- `/honcho:config` reads or updates `peerName`, `aiPeer`, `workspace`, or `sessionStrategy` in `hosts.agy`.
- `/honcho:import` imports past Antigravity transcripts after a dry run.
- `/honcho:insights` turns repeated memory patterns into rule and skill proposals.
- `/honcho:interview` runs a preference interview one question at a time.

If updated commands do not appear in an open Antigravity session, run `/skills reload` or restart Antigravity.

## Remove legacy manual hooks and skills

If `~/.gemini/config/hooks.json` has a manual `honcho-memory` hook, disable or delete that entry before you use this plugin.
If you installed a manual `honcho-memory` skill under `~/.agents/skills/` or `~/.gemini/config/skills/`, disable or remove it too.
If both hooks stay active, Antigravity injects duplicate startup context and uploads duplicate turns.
Read the [Honcho setup and migration guide](docs/setup.md) for migration steps.

## Update or uninstall

Run the install command again to update the plugin:

```sh
agy plugin install https://github.com/zaherg/agy-honcho
```

Restart Antigravity after you update the plugin, or run `/skills reload` when only skills changed.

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

2. Run the typecheck, tests, and plugin validator:

```sh
bun run typecheck
bun test
agy plugin validate . --strict --json
```

3. Install your local checkout:

```sh
agy plugin install .
```

If you want to copy files into `~/.gemini/config/plugins/honcho` without calling the plugin CLI, run `./scripts/install-local.sh` instead.

CI fails if `dist/` does not match the build output.
Commit updated `dist/` files with your source changes.
Read the [Honcho setup and migration guide](docs/setup.md) for dry-run and local install options.

## Documentation

Read these guides for setup workflows, reference tables, and architecture details:

- [Honcho setup and migration guide](docs/setup.md) covers self-hosted servers, repo-local `.honcho/config.json` overrides, transcript import, and hook migration.
- [Honcho plugin reference](docs/reference.md) lists manifests, configuration fields, environment variables, MCP tool schemas, CLI flags, file paths, and exit codes.
- [Honcho architecture explanation](docs/architecture.md) explains lifecycle data flow, security boundaries, and design decisions.

## License

This plugin uses the [MIT License](LICENSE).
