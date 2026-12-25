---
name: setup
description: "Create or update hosts.agy in ~/.honcho/config.json with placeholder values for Honcho Cloud or a self-hosted server. Use when the user invokes /honcho:setup or asks to set up Honcho memory."
---

# Honcho setup

Create or update `hosts.agy` in `~/.honcho/config.json` with placeholder values.
Never ask the user to paste a raw API key into chat.
Antigravity records chat transcripts to disk and syncs turns to Honcho.

1. If the user did not specify whether they use Honcho Cloud or a self-hosted server, ask with `ask_question` (or default to Honcho Cloud when already stated).
2. Call `honcho_setup` via MCP with `cwd` set to the active workspace directory, plus any requested `workspace`, `peer_name`, `ai_peer`, and `self_hosted: true` when setting up a self-hosted server.
3. Show the returned `configPath` and list only the fields present in the returned `placeholders` array under `hosts.agy` (`<YOUR_HONCHO_API_KEY>` for `apiKey`, `<YOUR_HONCHO_BASE_URL>` for `baseUrl`).
4. Note that if a self-hosted server has authentication disabled and `apiKey` is in `placeholders`, the user should remove the `apiKey` field from `hosts.agy`.
5. Note that existing real `apiKey`, `baseUrl`, and identity fields are preserved.
Direct the user to `/honcho:config` to change `peerName`, `aiPeer`, `workspace`, or `sessionStrategy`, to repo-local `.honcho/config.json` for pinned project fields, or to `~/.gemini/config/plugins/honcho/scripts/run-js.sh ~/.gemini/config/plugins/honcho/dist/cli.js setup --base-url <url>` (or `~/.honcho/config.json`) to switch between Honcho Cloud and a self-hosted server.
6. If `placeholders` is non-empty, tell the user to edit `configPath` directly and run `/honcho:status` once saved; if `placeholders` is empty, skip the edit step and offer `/honcho:status`.
