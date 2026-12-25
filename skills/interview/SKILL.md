---
name: interview
description: "Run a one-question-at-a-time developer preference interview and save durable Honcho conclusions. Use when the user invokes /honcho:interview or asks to run a Honcho preference interview."
---

# Honcho interview

Learn stable developer preferences one question at a time and store durable conclusions in Honcho.

## Recall existing memory first

Call `honcho_chat` with `reasoning_level: "medium"` and `cwd` set to the active workspace directory to summarize what Honcho already knows about the user's preferences, communication style, languages, tools, and workflows.
Call `honcho_list_conclusions` with `cwd` set to the active workspace directory to inspect recently recorded facts.
Skip any topic that Honcho already covers accurately.

## Focus on cross-project traits

Limit interview questions to durable preferences that apply across repositories:

- Communication style, explanation depth, and formatting rules.
- Coding standards, error-handling expectations, and review priorities.
- Preferred languages, package managers, frameworks, and editors.
- Testing expectations, verification habits, and safety boundaries.
- Machine environment details such as operating system and local tooling.

Do not ask about temporary tasks, single-bug details, or confidential credentials.

## Ask one question at a time

Ask a single targeted question in each turn.
Use `ask_question` when the question has clear discrete choices, or ask directly in plain text when an open answer fits better.
Wait for the user's reply before moving to the next topic.
Stop immediately when the user asks to finish or when no major profile gaps remain.

## Save one conclusion per answer

After each answer, skip anything containing secrets, passwords, API keys, tokens, or sensitive paths.
Call `honcho_query_conclusions` with `cwd` set to the active workspace directory to confirm the fact is not already stored.
Save one concise, self-contained statement with `honcho_create_conclusion`, passing `cwd` set to the active workspace directory, and omit `session_scoped` (or set `session_scoped: false`) so the conclusion applies globally.
Write conclusions as clear facts about the user rather than conversational filler.

## Summarize the session

When the interview finishes, list the conclusions added and confirm that they are available across future Antigravity sessions.
