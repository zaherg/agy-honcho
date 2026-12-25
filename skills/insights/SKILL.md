---
name: insights
description: "Distill recurring Honcho patterns and corrections into AGENTS.md, rule, and skill proposals. Use when the user invokes /honcho:insights or asks to review recurring Honcho patterns."
---

# Honcho insights

Turn recurring patterns and user corrections stored in Honcho into concrete diffs for `AGENTS.md`, `.agents/rules/`, and new skill proposals.

## Read existing customizations first

Read existing project files before querying or proposing edits so you do not duplicate or conflict with active rules:

- `AGENTS.md` and `GEMINI.md` in the repository root.
- Rule files under `.agents/rules/`.
- Existing skill names and descriptions under `.agents/skills/` or `~/.gemini/config/skills/` (or `~/.agents/skills/`).

## Query Honcho for deep patterns

Call `honcho_chat` with `reasoning_level: "high"` or `"max"` and `cwd` set to the active workspace directory.
Pass `scope` with the current repository scope when distilling project-specific conventions, omit `scope` (keeping `workspace: false`) for the user's cross-project patterns, or pass `workspace: true` only when querying across all workspace peers.
Call `honcho_list_conclusions` with `cwd` set to the active workspace directory to gather concrete supporting facts when needed.
Focus on repeated user corrections, recurring commands, architecture constraints, and common mistakes.

## Propose concrete diffs and skills

Group findings into actionable changes backed by specific recalled patterns:

- Propose exact line diffs for `AGENTS.md` or `.agents/rules/` files.
- Propose new skills with a hyphenated name, a clear trigger description, and concrete numbered steps.
- Drop trivial one-off facts and ideas that contradict existing repository rules.

## Wait for approval before editing

Show the proposed diffs and skill outlines to the user first.
Wait for explicit approval before creating or modifying any `AGENTS.md`, rule file, or `SKILL.md` file.
