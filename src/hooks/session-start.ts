import { redactSecrets } from "../chunking.js";
import {
  getSessionScopesFor,
  isHonchoEnabled,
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
  resetWorkspaceEnsure,
  skipWorkspaceEnsure,
  withTimeout,
} from "../honcho-client.js";
import { renderSessionStart } from "../injection.js";
import { createLogger } from "../log.js";
import { recordSyncedMessages } from "../state.js";
import type {
  AgySessionStartInput,
  AgySessionStartOutput,
  HonchoAgyConfig,
} from "../types.js";

const DEFAULT_TIMEOUT_MS = 8000;

export interface SessionStartOptions {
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

function makeSystemMessageOutput(message: string): AgySessionStartOutput {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
        },
      },
    ],
  };
}

function getConfigErrorMessages(config: HonchoAgyConfig): string[] {
  return config.problems
    .filter((problem) => problem.severity === "error")
    .map((problem) => problem.message);
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseSessionStartInput(raw: string): AgySessionStartInput | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as AgySessionStartInput;
  } catch {
    return null;
  }
}

/**
 * Execute SessionStart logic for a parsed AGY hook payload, failing open with
 * `{}` on invalid/errored network conditions.
 */
export async function runSessionStart(
  input: AgySessionStartInput,
  opts: SessionStartOptions = {},
): Promise<AgySessionStartOutput> {
  const env = opts.env ?? process.env;
  const { cwd, cwdIsPluginRoot } = resolveHookCwd(input, env);
  const config = loadConfig({ cwd, env });
  const logger = createLogger({
    env,
    logPath: opts.logPath,
  });

  if (!isHonchoEnabled(config)) {
    logger.info("SessionStart skipped: Honcho disabled", { cwd });
    return {};
  }

  const errors = getConfigErrorMessages(config);
  if (errors.length > 0) {
    const safeErrors = redactSecrets(errors.join("; "));
    logger.error("SessionStart config invalid", safeErrors, {
      configPath: config.configPath,
    });
    return makeSystemMessageOutput(
      `[honcho] Invalid configuration: ${safeErrors}`,
    );
  }

  const scopes = cwdIsPluginRoot ? [] : getSessionScopesFor(cwd, config);

  const placeholderProblem = config.problems.find(
    (p) => p.code === "placeholder-api-key",
  );
  if (placeholderProblem || (config.isCloud && config.auth.source === "none")) {
    const notice = placeholderProblem
      ? `[honcho] ${redactSecrets(placeholderProblem.message)} Run /honcho:status after updating.`
      : "[honcho] Honcho memory is not configured. Run /honcho:setup to create ~/.honcho/config.json with placeholders, add your API key, and verify with /honcho:status.";
    const rendered = renderSessionStart({
      peerName: config.peerName,
      peerCard: null,
      scopes,
      unconfiguredNotice: notice,
    });
    logger.info("SessionStart unconfigured notice emitted", { cwd });
    return makeSystemMessageOutput(rendered.content);
  }

  const timeoutMs = resolveTimeoutMs(opts.timeoutMs, env);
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

  try {
    const reqTimeoutMs =
      timeoutMs >= 2000
        ? Math.max(500, Math.floor((timeoutMs - 700) / 2))
        : Math.max(40, timeoutMs - 20);
    const maxRetries = timeoutMs >= 2000 ? 1 : 0;
    const result = await withTimeout(
      (async () => {
        const { honcho } = await createHonchoClient(config, {
          env,
          model: input.modelName,
          timeout: reqTimeoutMs,
          maxRetries,
        });

        const hasScopes = scopes.some((s) => s.trim().length > 0);
        skipWorkspaceEnsure(honcho);
        const { peer: directUserPeer } = makeNoEnsureHandles(
          honcho,
          sessionName,
          config.peerName,
        );

        const fetchCard = async (
          peer: Pick<typeof directUserPeer, "getCard">,
        ): Promise<string[] | null> => {
          try {
            return await peer.getCard();
          } catch (cardErr) {
            if (getHttpStatus(cardErr) !== 404) {
              throw cardErr;
            }
            return null;
          }
        };

        let userPeer: typeof directUserPeer;
        let aiPeer: typeof directUserPeer;
        let prefetchedLookup: Awaited<ReturnType<typeof prefetchSessionForScopes>> | undefined;
        let peerCard: string[] | null;

        try {
          [{ userPeer, aiPeer }, prefetchedLookup, peerCard] = await Promise.all([
            ensureWorkspaceAndPeers(honcho, config.peerName, config.aiPeer),
            hasScopes
              ? prefetchSessionForScopes(honcho, sessionName, shared)
              : Promise.resolve(undefined),
            fetchCard(directUserPeer),
          ]);
        } catch (waveErr) {
          if (getHttpStatus(waveErr) !== 404) {
            throw waveErr;
          }
          resetWorkspaceEnsure(honcho);
          [{ userPeer, aiPeer }, prefetchedLookup] = await Promise.all([
            ensureWorkspaceAndPeers(honcho, config.peerName, config.aiPeer),
            hasScopes
              ? prefetchSessionForScopes(honcho, sessionName, shared)
              : Promise.resolve(undefined),
          ]);
          peerCard = await fetchCard(userPeer);
        }

        await openSessionWithPeers(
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

        if (conversationId) {
          try {
            recordSyncedMessages(conversationId, [], {
              stateDir: opts.stateDir,
              env,
              sessionName,
              workspace: config.workspace,
              peerName: config.peerName,
              aiPeer: config.aiPeer,
              sessionReady: true,
            });
          } catch (stateErr) {
            logger.warn("SessionStart failed to persist sessionReady state", {
              sessionName,
              error:
                stateErr instanceof Error ? stateErr.message : String(stateErr),
            });
          }
        }

        const rendered = renderSessionStart({
          peerName: config.peerName,
          peerCard,
          scopes,
        });

        logger.info("SessionStart loaded Honcho memory", {
          sessionName,
          scopes,
          cardItems: rendered.labels.length,
        });

        return makeSystemMessageOutput(rendered.content);
      })(),
      timeoutMs,
      "session-start",
    );

    return result;
  } catch (err) {
    logger.error("SessionStart failed open", err, {
      sessionName,
      baseUrl: config.baseUrl,
    });
    return {};
  }
}

function writeStdoutLine(line: string): Promise<void> {
  return new Promise((resolve) => {
    process.stdout.write(line, () => resolve());
  });
}

/**
 * Stdin/stdout entrypoint for the AGY `SessionStart` lifecycle hook.
 * Always writes valid JSON (`AgySessionStartOutput`) and exits `0`.
 */
export async function main(): Promise<void> {
  try {
    const raw = await readStdinText();
    const input = parseSessionStartInput(raw);
    if (!input) {
      await writeStdoutLine("{}\n");
      process.exitCode = 0;
      return;
    }

    const output = await runSessionStart(input);
    await writeStdoutLine(`${JSON.stringify(output)}\n`);
    process.exitCode = 0;
  } catch {
    await writeStdoutLine("{}\n");
    process.exitCode = 0;
  }
}
