import { existsSync } from "node:fs";

const STRIP_BLOCK_TAGS = [
  "ADDITIONAL_METADATA",
  "USER_SETTINGS_CHANGE",
  "system-reminder",
  "SYSTEM_MESSAGE",
] as const;

const HARNESS_INJECTED_RE =
  /<(?:task-notification|command-name|command-message|local-command-stdout|system-reminder|cross-session-message|agent-message)(?:\s*>|\s[^>]*>)/i;

const SENTINEL_RE = /^\s*<<[^\n<>]+>>/;

const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g;

function isTagNameBoundary(ch: string | undefined): boolean {
  return ch === ">" || ch === " " || ch === "\t" || ch === "\n";
}

function findInnermostOpeningTag(
  text: string,
  openToken: string,
  closeIdx: number,
): number {
  let cursor = text.lastIndexOf(openToken, closeIdx);
  while (cursor !== -1) {
    if (isTagNameBoundary(text[cursor + openToken.length])) {
      const openEnd = text.indexOf(">", cursor + openToken.length);
      if (openEnd !== -1 && openEnd < closeIdx) {
        return cursor;
      }
    }
    if (cursor === 0) break;
    cursor = text.lastIndexOf(openToken, cursor - 1);
  }
  return -1;
}

function stripTagBlocks(input: string, tagName: string): string {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let current = input;

  for (let pass = 0; pass < 32; pass++) {
    let changed = false;
    let searchFrom = 0;

    while (searchFrom < current.length) {
      const closeIdx = current.indexOf(closeToken, searchFrom);
      if (closeIdx === -1) break;

      const openIdx = findInnermostOpeningTag(current, openToken, closeIdx);
      if (openIdx === -1) {
        searchFrom = closeIdx + closeToken.length;
        continue;
      }

      current =
        current.slice(0, openIdx) +
        current.slice(closeIdx + closeToken.length);
      changed = true;
      break;
    }

    if (!changed) break;
  }

  return current;
}

function stripMetadataBlocks(input: string): string {
  let out = input;
  for (const tag of STRIP_BLOCK_TAGS) {
    out = stripTagBlocks(out, tag);
  }
  return out;
}

/**
 * Extract `<USER_REQUEST>...</USER_REQUEST>` content when present and strip
 * AGY/harness metadata blocks (`<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`,
 * `<system-reminder>`, and `<SYSTEM_MESSAGE>`).
 */
export function unwrapUserRequest(raw: string): string {
  if (!raw) return "";

  const withoutOuterBlocks = stripMetadataBlocks(raw);
  const matches: string[] = [];
  USER_REQUEST_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = USER_REQUEST_RE.exec(withoutOuterBlocks)) !== null) {
    const inner = stripMetadataBlocks(match[1] ?? "").trim();
    if (inner) {
      matches.push(inner);
    }
  }

  if (matches.length > 0) {
    return matches.join("\n\n").trim();
  }

  if (/<USER_REQUEST>[\s\S]*?<\/USER_REQUEST>/.test(withoutOuterBlocks)) {
    return "";
  }

  return withoutOuterBlocks.trim();
}

/**
 * Detect empty prompts, harness control XML tags, and `<<...>>` sentinel
 * payloads that should not be recorded as user speech.
 */
export function isHarnessInjected(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (HARNESS_INJECTED_RE.test(trimmed)) return true;
  if (SENTINEL_RE.test(trimmed)) return true;
  return false;
}

/**
 * Detect `/cmd` and `/plugin:cmd` slash commands while preserving real root
 * filesystem paths such as `/tmp is full` or `/Users/me/file.ts`.
 */
export function isSlashCommand(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return false;

  const firstToken = trimmed.split(/\s+/, 1)[0] ?? "";
  if (firstToken.length <= 1) return false;

  if (firstToken.indexOf("/", 1) !== -1) return false;

  const name = firstToken.slice(1);
  if (name.includes(":")) {
    return /^[a-zA-Z][a-zA-Z0-9_-]*:[a-zA-Z][a-zA-Z0-9_:-]*$/.test(name);
  }

  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name)) {
    return false;
  }

  if (existsSync(firstToken)) {
    return false;
  }

  return true;
}

/**
 * Unwrap metadata/XML envelopes and return clean user prompt text, or `null`
 * when the prompt is empty, harness-injected, or a slash command.
 */
export function cleanUserPrompt(raw: string): string | null {
  const unwrapped = unwrapUserRequest(raw).trim();
  if (!unwrapped) return null;
  if (isHarnessInjected(unwrapped)) return null;
  if (isSlashCommand(unwrapped)) return null;
  return unwrapped;
}
