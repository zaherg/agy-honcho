import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Env } from "@honcho-ai/harness-plugin-core";
import { sha256Hex } from "./chunking.js";
import type {
  ConversationState,
  ImportManifest,
  TranscriptMessage,
} from "./types.js";

const MAX_SYNCED_HASHES = 64;
const SAFE_CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export interface StateOptions {
  stateDir?: string;
  env?: Env;
}

/** Resolve the persistent state directory (`stateDir` > `PLUGIN_DATA` > `~/.honcho/agy-state`). */
export function resolveStateDir(
  stateDir?: string,
  env: Env = process.env,
): string {
  if (stateDir) return resolve(stateDir);
  if (env.PLUGIN_DATA) return resolve(env.PLUGIN_DATA);
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(home, ".honcho", "agy-state");
}

/**
 * Convert an arbitrary conversation ID into a safe single-segment filename stem
 * immune to path traversal.
 */
export function sanitizeConversationId(conversationId: string): string {
  const trimmed = conversationId.trim();
  if (
    SAFE_CONV_ID_RE.test(trimmed) &&
    !trimmed.includes("..") &&
    trimmed !== "." &&
    trimmed !== ".."
  ) {
    return trimmed;
  }
  return sha256Hex(conversationId || "empty").slice(0, 32);
}

/** Compute the per-conversation state file path under the resolved state directory. */
export function conversationStatePath(
  conversationId: string,
  opts: StateOptions = {},
): string {
  const dir = resolveStateDir(opts.stateDir, opts.env);
  const safeId = sanitizeConversationId(conversationId);
  return join(dir, `conv-${safeId}.json`);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(
    dir,
    `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Ignore cleanup failures after write/rename error.
    }
    throw err;
  }
}

function validByteOffset(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value === 0 ? 0 : value;
  }
  return undefined;
}

function emptyConversationState(conversationId: string): ConversationState {
  return {
    version: 1,
    conversationId,
    syncedStepIndex: -1,
    syncedHashes: [],
    updatedAt: new Date(0).toISOString(),
  };
}

/** Read state for `conversationId`, returning a clean initial state if missing or corrupt. */
export function readConversationState(
  conversationId: string,
  opts: StateOptions = {},
): ConversationState {
  const path = conversationStatePath(conversationId, opts);
  if (!existsSync(path)) {
    return emptyConversationState(conversationId);
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ConversationState>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      typeof parsed.syncedStepIndex !== "number" ||
      !Array.isArray(parsed.syncedHashes)
    ) {
      return emptyConversationState(conversationId);
    }
    return {
      version: 1,
      conversationId:
        typeof parsed.conversationId === "string"
          ? parsed.conversationId
          : conversationId,
      sessionName:
        typeof parsed.sessionName === "string" ? parsed.sessionName : undefined,
      workspace:
        typeof parsed.workspace === "string" ? parsed.workspace : undefined,
      peerName:
        typeof parsed.peerName === "string" ? parsed.peerName : undefined,
      aiPeer: typeof parsed.aiPeer === "string" ? parsed.aiPeer : undefined,
      transcriptPath:
        typeof parsed.transcriptPath === "string"
          ? parsed.transcriptPath
          : undefined,
      syncedByteOffset: validByteOffset(parsed.syncedByteOffset),
      syncedStepIndex: parsed.syncedStepIndex,
      sessionReady:
        typeof parsed.sessionReady === "boolean"
          ? parsed.sessionReady
          : undefined,
      syncedHashes: parsed.syncedHashes
        .filter((h): h is string => typeof h === "string")
        .slice(-MAX_SYNCED_HASHES),
      updatedAt:
        typeof parsed.updatedAt === "string"
          ? parsed.updatedAt
          : new Date(0).toISOString(),
    };
  } catch {
    return emptyConversationState(conversationId);
  }
}

/** Atomically write `state` with mode `0600`. */
export function writeConversationState(
  state: ConversationState,
  opts: StateOptions = {},
): void {
  const path = conversationStatePath(state.conversationId, opts);
  writeJsonAtomic(path, {
    ...state,
    version: 1,
    syncedHashes: state.syncedHashes.slice(-MAX_SYNCED_HASHES),
  });
}

/** Compute the deduplication SHA-256 digest for a transcript message. */
export function hashTranscriptMessage(
  msg: Pick<TranscriptMessage, "stepIndex" | "role" | "text">,
): string {
  return sha256Hex(`${msg.stepIndex}:${msg.role}:${msg.text}`);
}

/** Check whether a transcript message has already been synced. */
export function isMessageSynced(
  state: ConversationState,
  msg: Pick<TranscriptMessage, "stepIndex" | "role" | "text">,
): boolean {
  if (msg.stepIndex <= state.syncedStepIndex) {
    return true;
  }
  return state.syncedHashes.includes(hashTranscriptMessage(msg));
}

/**
 * Record newly synced messages for `conversationId`, advancing `syncedStepIndex`
 * monotonically and retaining the most recent 64 SHA-256 message hashes.
 */
export function recordSyncedMessages(
  conversationId: string,
  messages: Array<Pick<TranscriptMessage, "stepIndex" | "role" | "text">>,
  opts: StateOptions & {
    sessionName?: string;
    workspace?: string;
    peerName?: string;
    aiPeer?: string;
    transcriptPath?: string;
    syncedByteOffset?: number;
    sessionReady?: boolean;
    currentState?: ConversationState;
  } = {},
): ConversationState {
  const current = opts.currentState ?? readConversationState(conversationId, opts);
  const targetChanged =
    (opts.sessionName !== undefined &&
      current.sessionName !== undefined &&
      opts.sessionName !== current.sessionName) ||
    (opts.workspace !== undefined &&
      (current.workspace !== undefined
        ? opts.workspace !== current.workspace
        : current.syncedStepIndex >= 0));
  let maxStep = targetChanged ? -1 : current.syncedStepIndex;
  const hashSet = targetChanged ? new Set<string>() : new Set(current.syncedHashes);
  const hashes = targetChanged ? [] : [...current.syncedHashes];

  for (const msg of messages) {
    if (msg.stepIndex > maxStep) {
      maxStep = msg.stepIndex;
    }
    const h = hashTranscriptMessage(msg);
    if (!hashSet.has(h)) {
      hashSet.add(h);
      hashes.push(h);
    }
  }

  const nextTranscriptPath = opts.transcriptPath ?? current.transcriptPath;
  const offsetFromOpts = validByteOffset(opts.syncedByteOffset);
  const nextSyncedByteOffset =
    offsetFromOpts !== undefined
      ? offsetFromOpts
      : targetChanged ||
          (opts.transcriptPath !== undefined &&
            opts.transcriptPath !== current.transcriptPath)
        ? undefined
        : current.syncedByteOffset;

  const next: ConversationState = {
    version: 1,
    conversationId,
    sessionName: opts.sessionName ?? current.sessionName,
    workspace: opts.workspace ?? current.workspace,
    peerName: opts.peerName ?? current.peerName,
    aiPeer: opts.aiPeer ?? current.aiPeer,
    transcriptPath: nextTranscriptPath,
    syncedByteOffset: nextSyncedByteOffset,
    syncedStepIndex: maxStep,
    sessionReady:
      opts.sessionReady ?? (targetChanged ? undefined : current.sessionReady),
    syncedHashes: hashes.slice(-MAX_SYNCED_HASHES),
    updatedAt: new Date().toISOString(),
  };

  writeConversationState(next, opts);
  return next;
}

/** Return the path to the bulk-import deduplication manifest. */
export function importManifestPath(opts: StateOptions = {}): string {
  return join(resolveStateDir(opts.stateDir, opts.env), "import-manifest.json");
}

/** Read the import manifest, returning an empty manifest when missing or corrupt. */
export function readImportManifest(opts: StateOptions = {}): ImportManifest {
  const path = importManifestPath(opts);
  const empty: ImportManifest = {
    version: 1,
    entries: {},
    updatedAt: new Date(0).toISOString(),
  };
  if (!existsSync(path)) return empty;

  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ImportManifest>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      !parsed.entries ||
      typeof parsed.entries !== "object" ||
      Array.isArray(parsed.entries)
    ) {
      return empty;
    }
    return {
      version: 1,
      entries: parsed.entries,
      updatedAt:
        typeof parsed.updatedAt === "string"
          ? parsed.updatedAt
          : new Date(0).toISOString(),
    };
  } catch {
    return empty;
  }
}

/** Atomically write the import manifest with mode `0600`. */
export function writeImportManifest(
  manifest: ImportManifest,
  opts: StateOptions = {},
): void {
  writeJsonAtomic(importManifestPath(opts), {
    ...manifest,
    version: 1,
    updatedAt: new Date().toISOString(),
  });
}
