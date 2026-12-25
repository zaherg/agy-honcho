---
name: import
description: "Backfill historical Antigravity transcripts into Honcho after a dry-run preview and confirmation. Use when the user invokes /honcho:import or asks to import past transcripts into Honcho."
---

# Honcho import

Backfill historical Antigravity transcripts into Honcho after previewing changes and confirming with the user.

## Preview with dry-run first

Always run `import --dry-run --json` from the active workspace directory before uploading any transcript:

```sh
"${PLUGIN_ROOT:-$HOME/.gemini/config/plugins/honcho}/scripts/run-js.sh" "${PLUGIN_ROOT:-$HOME/.gemini/config/plugins/honcho}/dist/cli.js" import --dry-run --json
```

Default brain scans keep each conversation isolated by conversation ID rather than collapsing all projects into one `per-repo` or `per-directory` session (unless repo-local `.honcho/config.json` sets `sessionName`).
Pass `--source <dir>` to scan a custom folder instead of the default Antigravity brain directories.
Pass `--limit <n>` to cap how many transcripts are processed.

## Confirm before uploading

Report the dry-run summary to the user, including how many conversations were scanned, how many will be imported, how many will be skipped, and the source paths.
Wait for explicit user confirmation before running the live import.

## Run the import

Execute the import with the exact same `--source` and `--limit` flags used during the dry run:

```sh
"${PLUGIN_ROOT:-$HOME/.gemini/config/plugins/honcho}/scripts/run-js.sh" "${PLUGIN_ROOT:-$HOME/.gemini/config/plugins/honcho}/dist/cli.js" import
```

Present the final count of imported conversations, skipped transcripts, messages uploaded, and any errors.

## Safeguards

Inform the user about the protections built into the importer:

- Default scans cover `~/.gemini/antigravity-cli/brain`, `~/.gemini/antigravity/brain`, and `~/.gemini/antigravity-ide/brain`.
- Symlinks that escape the `--source` root are rejected.
- Every message passes through secret redaction before upload, and messages that become empty are skipped.
- The import manifest (`import-manifest.json`) tracks source identity and content hash so repeated runs skip unchanged transcripts without duplicating messages.
