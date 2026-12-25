import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { cleanUserPrompt } from "./prompt-filters.js";
import type { ParsedTranscript, TranscriptMessage } from "./types.js";

const SKIPPED_STATUS_RE = /^(?:ERROR|FAILED|CANCELED|CANCELLED|ABORTED)/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Extract plain text from either a string or an array of `{ type: "text", text }`
 * content blocks, ignoring thinking and tool-call blocks.
 */
function extractTextContent(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return "";
  }

  const parts: string[] = [];
  for (const part of value) {
    if (typeof part === "string") {
      if (part) parts.push(part);
      continue;
    }
    if (!isPlainObject(part)) continue;

    const partType = typeof part.type === "string" ? part.type : undefined;
    if (partType !== undefined && partType !== "text") {
      continue;
    }
    if (typeof part.text === "string" && part.text) {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

function readStepIndex(entry: Record<string, unknown>): number | null {
  const raw = entry.step_index ?? entry.stepIndex;
  if (raw === undefined || raw === null) return 0;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  return null;
}

function readCreatedAt(entry: Record<string, unknown>): string | undefined {
  const raw = entry.created_at ?? entry.createdAt;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function firstNonEmptyText(candidates: unknown[]): string {
  for (const candidate of candidates) {
    const text = extractTextContent(candidate).trim();
    if (text) return text;
  }
  return "";
}

/**
 * Parse one AGY transcript JSONL line into a normalized `TranscriptMessage`,
 * returning `null` for non-conversational entries, errored/aborted responses,
 * harness-injected text, slash commands, or malformed JSON.
 */
export function parseTranscriptLine(line: string): TranscriptMessage | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) return null;

  const entryType = typeof parsed.type === "string" ? parsed.type : "";
  if (entryType !== "USER_INPUT" && entryType !== "PLANNER_RESPONSE") {
    return null;
  }

  const status = typeof parsed.status === "string" ? parsed.status.trim() : "";
  if (status && SKIPPED_STATUS_RE.test(status)) {
    return null;
  }

  const stepIndex = readStepIndex(parsed);
  if (stepIndex === null) return null;

  const createdAt = readCreatedAt(parsed);
  const source = typeof parsed.source === "string" ? parsed.source : undefined;

  if (entryType === "USER_INPUT") {
    if (source !== undefined && source !== "USER_EXPLICIT") {
      return null;
    }
    const rawText = extractTextContent(parsed.content ?? parsed.text);
    const cleaned = cleanUserPrompt(rawText);
    if (cleaned === null) return null;

    return {
      stepIndex,
      role: "user",
      text: cleaned,
      ...(createdAt ? { createdAt } : {}),
      ...(source ? { source } : {}),
      raw: rawText,
    };
  }

  // PLANNER_RESPONSE: omit thinking and tool_calls; extract visible reply text.
  const replyText = firstNonEmptyText([
    parsed.response,
    parsed.modified_response,
    parsed.content,
    parsed.text,
  ]);
  if (!replyText) return null;

  return {
    stepIndex,
    role: "assistant",
    text: replyText,
    ...(createdAt ? { createdAt } : {}),
    ...(source ? { source } : {}),
  };
}

/**
 * Parse raw AGY JSONL transcript text, optionally filtering to messages with
 * `stepIndex > opts.afterStepIndex`, and return a monotonic `maxStepIndex`.
 */
export function parseTranscriptContent(
  rawJsonl: string,
  opts: { afterStepIndex?: number } = {},
): ParsedTranscript {
  const baseline =
    typeof opts.afterStepIndex === "number" && Number.isFinite(opts.afterStepIndex)
      ? opts.afterStepIndex
      : -1;
  let maxStepIndex = baseline;
  let hasAnyMessage = false;
  const messages: TranscriptMessage[] = [];

  if (!rawJsonl) {
    return { messages, maxStepIndex, hasAnyMessage };
  }

  const lines = rawJsonl.split(/\r?\n/);
  for (const line of lines) {
    const msg = parseTranscriptLine(line);
    if (!msg) continue;

    hasAnyMessage = true;

    if (msg.stepIndex > maxStepIndex) {
      maxStepIndex = msg.stepIndex;
    }

    if (opts.afterStepIndex !== undefined && msg.stepIndex <= opts.afterStepIndex) {
      continue;
    }

    messages.push(msg);
  }

  return { messages, maxStepIndex, hasAnyMessage };
}

function readTailBytes(
  transcriptPath: string,
  startByteOffset: number,
  size: number,
): { text: string; bytesRead: number } {
  const bytesToRead = size - startByteOffset;
  const buf = Buffer.allocUnsafe(bytesToRead);
  const fd = openSync(transcriptPath, "r");
  let totalRead = 0;
  try {
    while (totalRead < bytesToRead) {
      const n = readSync(
        fd,
        buf,
        totalRead,
        bytesToRead - totalRead,
        startByteOffset + totalRead,
      );
      if (n === 0) break;
      totalRead += n;
    }
  } finally {
    closeSync(fd);
  }
  return {
    text: buf.subarray(0, totalRead).toString("utf8"),
    bytesRead: totalRead,
  };
}

function startsOnCleanJsonLine(tail: string): boolean {
  const firstNonEmpty = tail
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0);
  if (firstNonEmpty === undefined) {
    return true;
  }
  try {
    JSON.parse(firstNonEmpty.trim());
    return true;
  } catch {
    return false;
  }
}

/**
 * Read and parse an AGY JSONL transcript file, supporting incremental tail
 * reads from `opts.startByteOffset` and failing gracefully when missing or
 * unreadable.
 */
export function parseTranscriptFile(
  transcriptPath: string,
  opts: { afterStepIndex?: number; startByteOffset?: number } = {},
): ParsedTranscript {
  const baseline =
    typeof opts.afterStepIndex === "number" && Number.isFinite(opts.afterStepIndex)
      ? opts.afterStepIndex
      : -1;

  if (!transcriptPath || !existsSync(transcriptPath)) {
    return {
      messages: [],
      maxStepIndex: baseline,
      hasAnyMessage: false,
      endByteOffset: 0,
    };
  }

  try {
    const startByteOffset = opts.startByteOffset;
    if (
      typeof startByteOffset === "number" &&
      Number.isSafeInteger(startByteOffset) &&
      startByteOffset > 0
    ) {
      const size = statSync(transcriptPath).size;
      if (size === startByteOffset) {
        return {
          messages: [],
          maxStepIndex: baseline,
          hasAnyMessage: true,
          endByteOffset: size,
        };
      }
      if (size > startByteOffset) {
        const { text: tail, bytesRead } = readTailBytes(
          transcriptPath,
          startByteOffset,
          size,
        );
        if (startsOnCleanJsonLine(tail)) {
          const parsedTail = parseTranscriptContent(tail, opts);
          return {
            messages: parsedTail.messages,
            maxStepIndex: parsedTail.maxStepIndex,
            hasAnyMessage: true,
            endByteOffset: startByteOffset + bytesRead,
          };
        }
      }
    }

    const rawBuf = readFileSync(transcriptPath);
    const parsed = parseTranscriptContent(rawBuf.toString("utf8"), opts);
    return {
      ...parsed,
      endByteOffset: rawBuf.length,
    };
  } catch {
    return {
      messages: [],
      maxStepIndex: baseline,
      hasAnyMessage: false,
      endByteOffset: 0,
    };
  }
}
