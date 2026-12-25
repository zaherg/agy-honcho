import { existsSync } from "node:fs";
import type { MessageInput, Peer } from "@honcho-ai/sdk";
import { addMessagesBatched, redactSecrets, sha256Hex } from "../chunking.js";
import {
  getSessionScopesFor,
  hasPlaceholderApiKey,
  isHonchoEnabled,
  isMessageSavingEnabled,
  loadConfig,
  resolveHookCwd,
  resolveSessionName,
} from "../config.js";
import { sanitizeSessionPart } from "../git.js";
import {
  SCOPES_DENIED_NOTICE,
  createHonchoClient,
  defaultSessionPeers,
  ensureWorkspaceAndPeers,
  getHttpStatus,
  makeNoEnsureHandles,
  openSessionWithPeers,
  prefetchSessionForScopes,
  withTimeout,
} from "../honcho-client.js";
import { createLogger } from "../log.js";
import { cleanUserPrompt } from "../prompt-filters.js";
import {
  hashTranscriptMessage,
  isMessageSynced,
  readConversationState,
  recordSyncedMessages,
} from "../state.js";
import { parseTranscriptFile } from "../transcript.js";
import type {
  AgyStopInput,
  AgyStopOutput,
  ConversationState,
  HonchoAgyConfig,
  ParsedTranscript,
  TranscriptMessage,
} from "../types.js";

const DEFAULT_TIMEOUT_MS = 10_000;

export interface StopOptions {
  env?: Record<string, string | undefined>;
  stateDir?: string;
  timeoutMs?: number;
  logPath?: string;
}

function resolveTimeoutMs(
  explicit: number | undefined,
  env: Record<string, string | undefined>,
): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  const raw = env.HONCHO_HOOK_TIMEOUT_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_TIMEOUT_MS;
}

function hasConfigErrors(config: HonchoAgyConfig): boolean {
  return config.problems.some((problem) => problem.severity === "error");
}

function resolveStateKey(input: AgyStopInput, cwd: string): string {
  const conv =
    typeof input.conversationId === "string" ? input.conversationId.trim() : "";
  if (conv) return conv;
  const fallbackSeed =
    (typeof input.transcriptPath === "string" && input.transcriptPath.trim()) ||
    cwd;
  return `anon-${sha256Hex(fallbackSeed).slice(0, 16)}`;
}

function matchesLastSyncedUserInput(
  state: ConversationState,
  cleanedText: string,
): boolean {
  if (state.syncedStepIndex < 0) return false;
  const lastSyncedUserMessage: TranscriptMessage = {
    stepIndex: state.syncedStepIndex,
    role: "user",
    text: cleanedText,
  };
  return state.syncedHashes.includes(
    hashTranscriptMessage(lastSyncedUserMessage),
  );
}

function buildLastUserInputFallback(
  input: AgyStopInput,
  state: ConversationState,
): TranscriptMessage | null {
  if (typeof input.lastUserInput !== "string") return null;
  const cleaned = cleanUserPrompt(input.lastUserInput);
  if (!cleaned || matchesLastSyncedUserInput(state, cleaned)) return null;

  const nextStep = state.syncedStepIndex < 0 ? 0 : state.syncedStepIndex + 1;
  return {
    stepIndex: nextStep,
    role: "user",
    text: cleaned,
    source: "lastUserInput",
  };
}

interface PendingMessagesResult {
  messages: TranscriptMessage[];
  transcriptPath?: string;
  endByteOffset?: number;
}

function isMissingRemoteEntityError(err: unknown): boolean {
  const status = getHttpStatus(err);
  return status === 404 || status === 400 || status === 422;
}

function buildOutboundMessages(
  prepared: Array<{ msg: TranscriptMessage; cleanText: string }>,
  userPeer: Peer,
  aiPeer: Peer,
  conversationId: string,
): MessageInput[] {
  return prepared.map(({ msg, cleanText }) => {
    const peer = msg.role === "user" ? userPeer : aiPeer;
    return peer.message(cleanText, {
      ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
      metadata: {
        host: "agy",
        stepIndex: msg.stepIndex,
        ...(conversationId ? { conversationId } : {}),
      },
    });
  });
}

function isTranscriptCaughtUp(
  parsed: Pick<ParsedTranscript, "messages" | "hasAnyMessage">,
): boolean {
  return parsed.messages.length === 0 && Boolean(parsed.hasAnyMessage);
}

function collectPendingMessages(
  input: AgyStopInput,
  state: ConversationState,
): PendingMessagesResult {
  const transcriptPath =
    typeof input.transcriptPath === "string" ? input.transcriptPath.trim() : "";

  if (transcriptPath && existsSync(transcriptPath)) {
    const sameTranscript = Boolean(
      state.transcriptPath &&
        state.transcriptPath === transcriptPath &&
        typeof state.syncedByteOffset === "number",
    );
    const parsed = parseTranscriptFile(transcriptPath, {
      afterStepIndex: state.syncedStepIndex,
      startByteOffset: sameTranscript ? state.syncedByteOffset : undefined,
    });
    if (parsed.messages.length > 0) {
      return {
        messages: parsed.messages.filter((msg) => !isMessageSynced(state, msg)),
        transcriptPath,
        endByteOffset: parsed.endByteOffset,
      };
    }

    if (isTranscriptCaughtUp(parsed)) {
      return { messages: [] };
    }
  }

  const fallback = buildLastUserInputFallback(input, state);
  if (!fallback || isMessageSynced(state, fallback)) {
    return { messages: [] };
  }
  return { messages: [fallback] };
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseStopInput(raw: string): AgyStopInput | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as AgyStopInput;
  } catch {
    return null;
  }
}

/**
 * Execute Stop hook logic: parse new transcript messages, redact secrets,
 * upload to Honcho, and record synced state atomically only after upload
 * succeeds. Always resolves to `{}` and never blocks Stop.
 */
export async function runStop(
  input: AgyStopInput,
  opts: StopOptions = {},
): Promise<AgyStopOutput> {
  const env = opts.env ?? process.env;
  const { cwd, cwdIsPluginRoot } = resolveHookCwd(input, env);
  const config = loadConfig({ cwd, env });
  const logger = createLogger({
    env,
    logPath: opts.logPath,
  });

  if (!isHonchoEnabled(config) || !isMessageSavingEnabled(config)) {
    logger.info("Stop skipped: Honcho or message saving disabled", { cwd });
    return {};
  }

  if (hasConfigErrors(config)) {
    const safeErrors = redactSecrets(
      config.problems
        .filter((p) => p.severity === "error")
        .map((p) => p.message)
        .join("; "),
    );
    logger.error("Stop skipped: invalid config", safeErrors, {
      configPath: config.configPath,
    });
    return {};
  }

  if (hasPlaceholderApiKey(config) || (config.isCloud && config.auth.source === "none")) {
    logger.info("Stop skipped: Honcho unconfigured", { cwd });
    return {};
  }

  const conversationId =
    typeof input.conversationId === "string" ? input.conversationId.trim() : "";
  const sessionName =
    cwdIsPluginRoot && !config.local.settings.sessionName
      ? conversationId
        ? sanitizeSessionPart(conversationId)
        : "default"
      : resolveSessionName(conversationId, cwd, config);
  const shared =
    cwdIsPluginRoot && !config.local.settings.sessionName
      ? false
      : config.sessionStrategy !== "per-chat" ||
        Boolean(config.local.settings.sessionName);

  const stateKey = resolveStateKey(input, cwd);
  const stateOpts = { stateDir: opts.stateDir, env };
  const state = readConversationState(stateKey, stateOpts);
  const targetChanged =
    (state.sessionName !== undefined && state.sessionName !== sessionName) ||
    (state.workspace !== undefined
      ? state.workspace !== config.workspace
      : state.syncedStepIndex >= 0);
  const effectiveState: ConversationState = targetChanged
    ? {
        ...state,
        syncedStepIndex: -1,
        syncedByteOffset: undefined,
        syncedHashes: [],
        sessionReady: false,
      }
    : state;
  const pending = collectPendingMessages(input, effectiveState);
  const candidates = pending.messages;

  if (candidates.length === 0) {
    return {};
  }

  const prepared: Array<{ msg: TranscriptMessage; cleanText: string }> = [];
  for (const msg of candidates) {
    const cleanText = redactSecrets(msg.text).trim();
    if (cleanText) {
      prepared.push({ msg, cleanText });
    }
  }

  const stateMetadata = {
    ...stateOpts,
    currentState: effectiveState,
    sessionName,
    workspace: config.workspace,
    peerName: config.peerName,
    aiPeer: config.aiPeer,
    transcriptPath: pending.transcriptPath,
    syncedByteOffset: pending.endByteOffset,
  };

  if (prepared.length === 0) {
    recordSyncedMessages(stateKey, candidates, stateMetadata);
    return {};
  }

  const timeoutMs = resolveTimeoutMs(opts.timeoutMs, env);
  const reqTimeoutMs =
    timeoutMs >= 2000
      ? Math.max(500, Math.floor((timeoutMs - 700) / 2))
      : Math.max(40, timeoutMs - 20);
  const maxRetries = timeoutMs >= 2000 ? 1 : 0;

  try {
    await withTimeout(
      (async () => {
        const { honcho } = await createHonchoClient(config, {
          env,
          model: input.modelName,
          timeout: reqTimeoutMs,
          maxRetries,
        });

        const canUseFastPath =
          (state.syncedStepIndex >= 0 || state.sessionReady === true) &&
          state.sessionName === sessionName &&
          state.workspace === config.workspace &&
          state.peerName === config.peerName &&
          state.aiPeer === config.aiPeer;

        let sentCount: number | null = null;
        if (canUseFastPath) {
          const { session, peer: fastUserPeer } = makeNoEnsureHandles(
            honcho,
            sessionName,
            config.peerName,
          );
          const fastAiPeer =
            config.aiPeer === config.peerName
              ? fastUserPeer
              : makeNoEnsureHandles(honcho, sessionName, config.aiPeer).peer;
          const fastOutbound = buildOutboundMessages(
            prepared,
            fastUserPeer,
            fastAiPeer,
            conversationId,
          );
          try {
            sentCount = await addMessagesBatched(session, fastOutbound);
          } catch (fastErr) {
            if (!isMissingRemoteEntityError(fastErr)) {
              throw fastErr;
            }
            logger.warn(
              "Stop fast path missed remote entity; falling back to full ensure",
              {
                sessionName,
                status: getHttpStatus(fastErr),
              },
            );
          }
        }

        if (sentCount === null) {
          const scopes = cwdIsPluginRoot ? [] : getSessionScopesFor(cwd, config);
          const hasScopes = scopes.some((s) => s.trim().length > 0);
          const [{ userPeer, aiPeer }, prefetchedLookup] = await Promise.all([
            ensureWorkspaceAndPeers(honcho, config.peerName, config.aiPeer),
            hasScopes
              ? prefetchSessionForScopes(honcho, sessionName, shared)
              : Promise.resolve(undefined),
          ]);
          const session = await openSessionWithPeers(
            honcho,
            sessionName,
            defaultSessionPeers(userPeer, aiPeer),
            scopes,
            shared,
            {
              prefetchedLookup,
              onScopesDenied: (err) =>
                logger.warn(SCOPES_DENIED_NOTICE, {
                  sessionName,
                  error: err instanceof Error ? err.message : String(err),
                }),
            },
          );
          const outbound = buildOutboundMessages(
            prepared,
            userPeer,
            aiPeer,
            conversationId,
          );
          sentCount = await addMessagesBatched(session, outbound);
        }

        recordSyncedMessages(stateKey, candidates, {
          ...stateMetadata,
          sessionReady: true,
        });
        logger.info("Stop synced transcript messages", {
          sessionName,
          messages: candidates.length,
          chunksSent: sentCount,
        });
      })(),
      timeoutMs,
      "stop-sync",
    );
  } catch (err) {
    logger.error("Stop sync failed open", err, {
      sessionName,
      baseUrl: config.baseUrl,
    });
  }

  return {};
}

function writeStdoutLine(line: string): Promise<void> {
  return new Promise((resolve) => {
    process.stdout.write(line, () => resolve());
  });
}

/**
 * Stdin/stdout entrypoint for the AGY `Stop` lifecycle hook.
 * Always writes `{}` and exits `0` so stopping is never blocked.
 */
export async function main(): Promise<void> {
  try {
    const raw = await readStdinText();
    const input = parseStopInput(raw);
    if (input) {
      await runStop(input);
    }
  } catch {}
  await writeStdoutLine("{}\n");
  process.exitCode = 0;
}
