import { createHash } from "node:crypto";
import type { MessageInput } from "@honcho-ai/sdk";

export const MAX_CHUNK = 24_000;
export const HONCHO_MAX_BATCH = 100;

const HARD_PART_LIMIT = 25_000;
const PREFIX_RESERVE = 24;

export interface MessageBatchTarget {
  addMessages(messages: MessageInput | MessageInput[]): Promise<unknown>;
}

function splitsUtf16SurrogatePair(text: string, index: number): boolean {
  const prevCode = text.charCodeAt(index - 1);
  const nextCode = text.charCodeAt(index);
  return (
    prevCode >= 0xd800 &&
    prevCode <= 0xdbff &&
    nextCode >= 0xdc00 &&
    nextCode <= 0xdfff
  );
}

function resolveChunkEnd(
  text: string,
  offset: number,
  cut: number,
  windowEnd: number,
): number {
  const delimiterInclusiveEnd = cut === windowEnd ? cut : cut + 1;
  if (
    delimiterInclusiveEnd < text.length &&
    delimiterInclusiveEnd > offset + 1 &&
    splitsUtf16SurrogatePair(text, delimiterInclusiveEnd)
  ) {
    return delimiterInclusiveEnd - 1;
  }
  return delimiterInclusiveEnd;
}

/**
 * Split oversized text into chunks bounded by `maxSize`, preferring newline
 * then space boundaries and adding `[Part i/N] ` prefixes when split across
 * multiple chunks while keeping every returned part within 25,000 characters.
 */
export function chunkContent(text: string, maxSize = MAX_CHUNK): string[] {
  if (!text) return [];

  const safeLimit = Math.max(1, Math.min(maxSize, HARD_PART_LIMIT));
  if (text.length <= safeLimit) {
    return [text];
  }

  const bodyLimit = Math.max(
    1,
    Math.min(maxSize, HARD_PART_LIMIT - PREFIX_RESERVE),
  );
  const rawParts: string[] = [];
  let offset = 0;

  while (offset < text.length) {
    if (text.length - offset <= bodyLimit) {
      rawParts.push(text.slice(offset));
      break;
    }

    const windowEnd = offset + bodyLimit;
    const minBreak = offset + Math.floor(bodyLimit / 2);

    let cut = text.lastIndexOf("\n", windowEnd);
    if (cut < minBreak) {
      cut = text.lastIndexOf(" ", windowEnd);
    }
    if (cut < minBreak) {
      cut = windowEnd;
    }

    const end = resolveChunkEnd(text, offset, cut, windowEnd);
    rawParts.push(text.slice(offset, end));
    offset = end;
  }

  if (rawParts.length <= 1) {
    return rawParts;
  }

  const total = rawParts.length;
  return rawParts.map((part, index) => `[Part ${index + 1}/${total}] ${part}`);
}

export type BatchUploadResult =
  | { ok: true; uploadedParts: number; completedMessages: number }
  | {
      ok: false;
      uploadedParts: number;
      completedMessages: number;
      failedIndex: number;
      error: unknown;
    };

interface ExpandedMessagePart {
  sourceIndex: number;
  input: MessageInput;
}

function expandMessageParts(messages: MessageInput[]): ExpandedMessagePart[] {
  const expanded: ExpandedMessagePart[] = [];
  for (let sourceIndex = 0; sourceIndex < messages.length; sourceIndex += 1) {
    const msg = messages[sourceIndex]!;
    for (const part of chunkContent(msg.content)) {
      expanded.push({
        sourceIndex,
        input: {
          ...msg,
          content: part,
        },
      });
    }
  }
  return expanded;
}

/**
 * Chunk any oversized message payloads and send messages to Honcho in batches
 * of at most `HONCHO_MAX_BATCH` items, throwing on the first failed batch.
 */
export async function addMessagesBatched(
  session: MessageBatchTarget,
  messages: MessageInput[],
): Promise<number> {
  if (messages.length === 0) return 0;

  const expanded = expandMessageParts(messages);
  let sent = 0;
  for (let i = 0; i < expanded.length; i += HONCHO_MAX_BATCH) {
    const batch = expanded.slice(i, i + HONCHO_MAX_BATCH);
    await session.addMessages(batch.map((entry) => entry.input));
    sent += batch.length;
  }

  return sent;
}

/**
 * Chunk and upload messages in batches of at most `HONCHO_MAX_BATCH` items.
 * On batch failure, retries items in that batch sequentially and stops at the
 * first failed item, reporting the contiguous prefix of completely uploaded
 * source messages.
 */
export async function addMessagesBatchedStopOnError(
  session: MessageBatchTarget,
  messages: MessageInput[],
): Promise<BatchUploadResult> {
  if (messages.length === 0) {
    return { ok: true, uploadedParts: 0, completedMessages: 0 };
  }

  const expanded = expandMessageParts(messages);
  let uploadedParts = 0;
  for (let i = 0; i < expanded.length; i += HONCHO_MAX_BATCH) {
    const batch = expanded.slice(i, i + HONCHO_MAX_BATCH);
    try {
      await session.addMessages(batch.map((entry) => entry.input));
      uploadedParts += batch.length;
    } catch {
      for (const entry of batch) {
        try {
          await session.addMessages([entry.input]);
          uploadedParts += 1;
        } catch (itemErr) {
          return {
            ok: false,
            uploadedParts,
            completedMessages: entry.sourceIndex,
            failedIndex: entry.sourceIndex,
            error: itemErr,
          };
        }
      }
    }
  }

  return { ok: true, uploadedParts, completedMessages: messages.length };
}

/**
 * Redact API keys, Bearer/Basic credentials, URL userinfo, private key blocks,
 * and sensitive header or config assignments from text before storing or logging.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;

  const isAlreadyRedacted = (value: string): boolean =>
    /^(?:\[REDACTED(?:_[A-Z_]+)?\]?|REDACTED)$/.test(value);

  const redactIfRaw = (
    full: string,
    prefix: string,
    value: string,
    suffix = "",
  ): string => {
    if (isAlreadyRedacted(value)) return full;
    return `${prefix}[REDACTED]${suffix}`;
  };

  return text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(
      /\b(Authorization\s*[:=]\s*['"]?Basic\s+)[A-Za-z0-9._~+/=-]{4,}/gi,
      "$1[REDACTED]",
    )
    .replace(
      /\b(Basic\s+)([A-Za-z0-9+/=]{8,})(?![A-Za-z0-9+/=])/g,
      (full, prefix: string, token: string) => {
        if (/[+/=0-9]/.test(token)) {
          return `${prefix}[REDACTED]`;
        }
        if (token.length % 4 !== 1) {
          const decoded = Buffer.from(token, "base64").toString("utf8");
          if (decoded.includes(":") && /^[\x20-\x7e]+$/.test(decoded)) {
            return `${prefix}[REDACTED]`;
          }
        }
        return full;
      },
    )
    .replace(
      /(\b[a-z][a-z0-9+.-]*:\/\/)([^:@\s/?#"'<>]*):([^\s/?#"'<>]+)@/gi,
      "$1$2:[REDACTED]@",
    )
    .replace(/\bhch-[A-Za-z0-9_-]{8,}/g, "[REDACTED_HONCHO_KEY]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, "[REDACTED_API_KEY]")
    .replace(/\bghp_[A-Za-z0-9]{20,}/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED_SLACK_TOKEN]")
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, "[REDACTED_GOOGLE_KEY]")
    .replace(
      /("[A-Za-z0-9_]*(?:apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|authorization|secret|password)"\s*:\s*")((?:\\.|[^"\\\r\n]){8,})("|\\?(?=\r?\n|$))/gi,
      (full, prefix: string, value: string, suffix: string) =>
        redactIfRaw(full, prefix, value, suffix === '"' ? '"' : ""),
    )
    .replace(
      /(?<![A-Za-z0-9_])([A-Za-z0-9_]*(?:apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|authorization|secret|password))(\s*[:=]\s*")((?:\\.|[^"\\\r\n]){8,})("|\\?(?=\r?\n|$))/gi,
      (full, key: string, sep: string, value: string, quote: string) =>
        redactIfRaw(full, `${key}${sep}`, value, quote === '"' ? '"' : ""),
    )
    .replace(
      /(?<![A-Za-z0-9_])([A-Za-z0-9_]*(?:apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|authorization|secret|password))(\s*[:=]\s*')((?:\\.|[^'\\\r\n]){8,})('|\\?(?=\r?\n|$))/gi,
      (full, key: string, sep: string, value: string, quote: string) =>
        redactIfRaw(full, `${key}${sep}`, value, quote === "'" ? "'" : ""),
    )
    .replace(
      /(?<![A-Za-z0-9_])([A-Za-z0-9_]*(?:apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|authorization|secret|password))(\s*[:=]\s*)([^\s"'`,;)}\]&]{8,})/gi,
      (full, key: string, sep: string, value: string) =>
        redactIfRaw(full, `${key}${sep}`, value),
    );
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
