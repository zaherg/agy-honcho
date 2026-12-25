import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { redactSecrets } from "./chunking.js";

export const LOG_MAX_BYTES = 256 * 1024;

const MAX_SANITIZE_DEPTH = 8;

export interface LogOptions {
  logPath?: string;
  enabled?: boolean;
  env?: Record<string, string | undefined>;
}

/** Resolve the activity log path (`HONCHO_LOG_PATH` or `~/.honcho/agy-honcho.log`). */
export function getLogPath(env: Record<string, string | undefined> = process.env): string {
  if (env.HONCHO_LOG_PATH) {
    return env.HONCHO_LOG_PATH;
  }
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(home, ".honcho", "agy-honcho.log");
}

/** Check whether activity logging is enabled based on env and explicit override. */
export function isLoggingEnabled(opts: LogOptions = {}): boolean {
  if (opts.enabled === false) return false;
  const env = opts.env ?? process.env;
  const raw = env.HONCHO_LOG?.trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") {
    return false;
  }
  return true;
}

function sanitizeValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Error) {
    return redactSecrets(value.message);
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      return "[Circular]";
    }
    if (depth >= MAX_SANITIZE_DEPTH) {
      return "[MaxDepth]";
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => sanitizeValue(item, seen, depth + 1));
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v !== undefined) {
          out[k] = sanitizeValue(v, seen, depth + 1);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return redactSecrets(String(value));
}

function sanitizeMeta(meta?: Record<string, unknown>): Record<string, unknown> {
  if (!meta) return {};
  const seen = new WeakSet<object>();
  const sanitized = sanitizeValue(meta, seen, 0);
  if (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)) {
    return sanitized as Record<string, unknown>;
  }
  return {};
}

/** Format a single redacted JSONL log line with ISO timestamp and severity level. */
export function formatLogLine(
  level: "info" | "warn" | "error" | "INFO" | "WARN" | "ERROR",
  message: string,
  meta?: Record<string, unknown>,
): string {
  const at = new Date().toISOString();
  const normLevel = level.toLowerCase() as "info" | "warn" | "error";
  const event = redactSecrets(message).replace(/[\r\n]+/g, " ");
  try {
    const safeMeta = sanitizeMeta(meta);
    return `${JSON.stringify({ ...safeMeta, at, level: normLevel, event })}\n`;
  } catch {
    return `${JSON.stringify({ at, level: normLevel, event })}\n`;
  }
}

function rotateLogIfNeeded(filePath: string): void {
  if (!existsSync(filePath)) return;
  if (statSync(filePath).size >= LOG_MAX_BYTES) {
    renameSync(filePath, `${filePath}.1`);
  }
}

function writeLogEntry(
  level: "info" | "warn" | "error",
  message: string,
  meta: Record<string, unknown> | undefined,
  opts: LogOptions,
): void {
  if (!isLoggingEnabled(opts)) return;
  try {
    const filePath = opts.logPath ?? getLogPath(opts.env);
    const line = formatLogLine(level, message, meta);
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    rotateLogIfNeeded(filePath);
    appendFileSync(filePath, line, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Logging must never crash hooks or MCP tool execution.
  }
}

/** Append an informational JSONL line to the rotating activity log. Never throws. */
export function logActivity(
  message: string,
  meta?: Record<string, unknown>,
  opts: LogOptions = {},
): void {
  writeLogEntry("info", message, meta, opts);
}

/** Append a warning JSONL line to the rotating activity log. Never throws. */
export function logWarn(
  message: string,
  meta?: Record<string, unknown>,
  opts: LogOptions = {},
): void {
  writeLogEntry("warn", message, meta, opts);
}

function safeErrorString(error: unknown): string | undefined {
  if (error === undefined) return undefined;
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return "[unstringifiable error]";
  }
}

/** Append an error JSONL line to the rotating activity log. Never throws. */
export function logError(
  message: string,
  error?: unknown,
  meta?: Record<string, unknown>,
  opts: LogOptions = {},
): void {
  const errText = safeErrorString(error);
  const mergedMeta =
    errText !== undefined ? { ...meta, error: errText } : meta;
  writeLogEntry("error", message, mergedMeta, opts);
}

/** Create a bound logger scoped to fixed options (for hooks, CLI, and tests). */
export function createLogger(opts: LogOptions = {}) {
  return {
    info: (message: string, meta?: Record<string, unknown>) =>
      logActivity(message, meta, opts),
    warn: (message: string, meta?: Record<string, unknown>) =>
      logWarn(message, meta, opts),
    error: (message: string, error?: unknown, meta?: Record<string, unknown>) =>
      logError(message, error, meta, opts),
  };
}
