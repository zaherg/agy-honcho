---
name: config
description: "View or update peerName, aiPeer, workspace, or sessionStrategy in hosts.agy inside ~/.honcho/config.json. Use when the user invokes /honcho:config or asks to change Honcho memory settings."
---

# Honcho config

View or update `peerName`, `aiPeer`, `workspace`, or `sessionStrategy` in `hosts.agy`.

1. Call `honcho_get_config` first with `cwd` set to the active workspace directory and show current values while keeping credentials masked.
2. Use `ask_question` to let the user choose which `hosts.agy` field to update:
   - `peerName` sets the human peer identifier.
   - `aiPeer` sets the assistant peer identifier.
   - `workspace` changes the Honcho workspace identifier.
   - `sessionStrategy` sets session grouping to `"per-chat"`, `"per-repo"`, or `"per-directory"`.
3. Tell the user to run `~/.gemini/config/plugins/honcho/scripts/run-js.sh ~/.gemini/config/plugins/honcho/dist/cli.js setup --base-url <url>` (passing `HONCHO_API_KEY` or `--api-key-stdin` for authenticated targets) or edit `~/.honcho/config.json` directly to change `baseUrl`.
4. Tell the user to edit repo-local `.honcho/config.json` to change `enabled`, `saveMessages`, or `splitSubmodules`, or to override `workspace`, `peerName`, `aiPeer`, `sessionStrategy`, or `sessionName` for one repository.
Note that `baseUrl`, `apiKey`, and `dashboardUrl` are accepted only in an untracked, non-symlinked, user-owned `.honcho/config.json`.
5. Validate that `peerName`, `aiPeer`, and `workspace` are non-empty, up to 512 characters, and contain only letters, numbers, underscores, and hyphens, and that `sessionStrategy` is `"per-chat"`, `"per-repo"`, or `"per-directory"`.
6. Treat `workspace` changes as high impact because they isolate future sessions from the previous workspace.
Ask for explicit confirmation with `ask_question` before calling `honcho_set_config` with `confirm: true`.
7. Call `honcho_set_config` with `{ field, value, cwd }` (setting `cwd` to the active workspace directory, plus `confirm: true` for `workspace`), and note that sibling host blocks remain untouched while fields pinned by repo-local `.honcho/config.json` are refused.
