import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { Env } from "@honcho-ai/harness-plugin-core";
import type { Honcho, Peer, Session } from "@honcho-ai/sdk";
import {
  addMessagesBatchedStopOnError,
  chunkContent,
  redactSecrets,
  sha256Hex,
} from "./chunking.js";
import {
  getSessionScopesFor,
  hasPlaceholderApiKey,
  isHonchoEnabled,
  isInsidePluginRoot,
  loadConfig,
  resolveHomeDir,
  resolveSessionName,
} from "./config.js";
import { sanitizeSessionPart } from "./git.js";
import {
  SCOPES_DENIED_NOTICE,
  createHonchoClient,
  defaultSessionPeers,
  openSession,
} from "./honcho-client.js";
import { createLogger } from "./log.js";
import {
  isMessageSynced,
  readConversationState,
  readImportManifest,
  recordSyncedMessages,
  writeImportManifest,
} from "./state.js";
import { parseTranscriptContent } from "./transcript.js";
import type { HonchoAgyConfig, TranscriptMessage } from "./types.js";

export type ImportEntryStatus = "imported" | "dry-run" | "skipped" | "error";

export interface ImportEntryResult {
  conversationId: string;
  transcriptPath: string;
  sessionName: string;
  status: ImportEntryStatus;
  reason?: string;
  messageCount: number;
  messagesUploaded: number;
}

export interface ImportSummary {
  scanned: number;
  imported: number;
  skipped: number;
  messagesUploaded: number;
  errors: string[];
  dryRun: boolean;
  entries: ImportEntryResult[];
}

export interface ImportOptions {
  dryRun?: boolean;
  source?: string;
  limit?: number;
  stateDir?: string;
  cwd?: string;
  config?: HonchoAgyConfig;
  env?: Env;
  home?: string;
}

interface DiscoveredTranscript {
  conversationId: string;
  transcriptPath: string;
  realTranscriptPath: string;
}

interface DiscoveryResult {
  transcripts: DiscoveredTranscript[];
  refused: Array<{
    conversationId: string;
    transcriptPath: string;
    reason: string;
  }>;
}

/** Return the default AGY brain directories scanned when `--source` is omitted. */
export function defaultBrainRoots(home = homedir()): string[] {
  return [
    join(home, ".gemini", "antigravity-cli", "brain"),
    join(home, ".gemini", "antigravity", "brain"),
    join(home, ".gemini", "antigravity-ide", "brain"),
  ];
}

function isWithinDir(targetPath: string, baseDir: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function checkPathInsideRoot(
  targetPath: string,
  realRoot: string,
): { ok: true; realPath: string } | { ok: false; reason: string } {
  let lstat;
  try {
    lstat = lstatSync(targetPath);
  } catch {
    return { ok: false, reason: `Path does not exist: ${targetPath}` };
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(targetPath);
  } catch {
    return {
      ok: false,
      reason: `Refusing dangling or unreadable symlink outside source root: ${targetPath}`,
    };
  }

  if (!isWithinDir(realTarget, realRoot)) {
    return {
      ok: false,
      reason: `Refusing symlink traversal outside source root: ${targetPath}`,
    };
  }

  if (lstat.isSymbolicLink() && !isWithinDir(realTarget, realRoot)) {
    return {
      ok: false,
      reason: `Refusing symlink traversal outside source root: ${targetPath}`,
    };
  }

  return { ok: true, realPath: realTarget };
}

function verifyTranscriptChain(
  convDir: string,
  realRoot: string,
  conversationId: string,
): { found: false } | { found: true; transcript: DiscoveredTranscript } | { found: true; refusedReason: string; transcriptPath: string } {
  const sysGenDir = join(convDir, ".system_generated");
  const logsDir = join(sysGenDir, "logs");
  const transcriptPath = join(logsDir, "transcript.jsonl");

  for (const segment of [sysGenDir, logsDir]) {
    if (!existsSyncOrSymlink(segment)) {
      return { found: false };
    }
    const check = checkPathInsideRoot(segment, realRoot);
    if (!check.ok) {
      return {
        found: true,
        refusedReason: check.reason,
        transcriptPath,
      };
    }
  }

  if (!existsSyncOrSymlink(transcriptPath)) {
    return { found: false };
  }

  const fileCheck = checkPathInsideRoot(transcriptPath, realRoot);
  if (!fileCheck.ok) {
    return {
      found: true,
      refusedReason: fileCheck.reason,
      transcriptPath,
    };
  }

  try {
    if (!statSync(fileCheck.realPath).isFile()) {
      return { found: false };
    }
  } catch {
    return { found: false };
  }

  return {
    found: true,
    transcript: {
      conversationId,
      transcriptPath,
      realTranscriptPath: fileCheck.realPath,
    },
  };
}

function existsSyncOrSymlink(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function deriveConversationIdFromFile(filePath: string): string {
  const logsDir = dirname(filePath);
  const sysGenDir = dirname(logsDir);
  if (basename(logsDir) === "logs" && basename(sysGenDir) === ".system_generated") {
    const convName = basename(dirname(sysGenDir));
    if (convName) return convName;
  }
  const stem = basename(filePath, ".jsonl");
  return stem || "imported-transcript";
}

function discoverInRoot(rootPath: string): DiscoveryResult {
  const absRoot = resolve(rootPath);
  const transcripts: DiscoveredTranscript[] = [];
  const refused: DiscoveryResult["refused"] = [];

  if (!existsSync(absRoot)) {
    return { transcripts, refused };
  }

  const realRoot = realpathSync(absRoot);
  const rootStat = statSync(realRoot);

  if (rootStat.isFile()) {
    transcripts.push({
      conversationId: deriveConversationIdFromFile(realRoot),
      transcriptPath: absRoot,
      realTranscriptPath: realRoot,
    });
    return { transcripts, refused };
  }

  if (!rootStat.isDirectory()) {
    return { transcripts, refused };
  }

  const direct = verifyTranscriptChain(absRoot, realRoot, basename(realRoot) || "default");
  if (direct.found) {
    if ("refusedReason" in direct) {
      refused.push({
        conversationId: basename(realRoot) || "default",
        transcriptPath: direct.transcriptPath,
        reason: direct.refusedReason,
      });
    } else {
      transcripts.push(direct.transcript);
    }
    return { transcripts, refused };
  }

  const entries = readdirSync(absRoot, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const convDir = join(absRoot, entry.name);
    const dirCheck = checkPathInsideRoot(convDir, realRoot);
    if (!dirCheck.ok) {
      refused.push({
        conversationId: entry.name,
        transcriptPath: join(convDir, ".system_generated", "logs", "transcript.jsonl"),
        reason: dirCheck.reason,
      });
      continue;
    }

    let isDir = false;
    try {
      isDir = statSync(dirCheck.realPath).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) continue;

    const result = verifyTranscriptChain(convDir, realRoot, entry.name);
    if (!result.found) continue;
    if ("refusedReason" in result) {
      refused.push({
        conversationId: entry.name,
        transcriptPath: result.transcriptPath,
        reason: result.refusedReason,
      });
      continue;
    }
    transcripts.push(result.transcript);
  }

  return { transcripts, refused };
}

function errorMessage(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err));
}

/**
 * Scan AGY transcript files, redact secrets, chunk oversized content, and
 * upload new messages to Honcho with manifest-based idempotent deduplication.
 */
export async function importTranscripts(
  opts: ImportOptions = {},
): Promise<ImportSummary> {
  const env = opts.env ?? process.env;
  const cwd = resolve(opts.cwd ?? process.cwd());
  const home = resolveHomeDir(env, opts.home);
  const dryRun = Boolean(opts.dryRun);

  if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1)) {
    throw new Error("limit must be a positive integer");
  }

  const config = opts.config ?? loadConfig({ cwd, env, home });
  const logger = createLogger({ env });

  const fatalProblems = config.problems.filter((p) => p.severity === "error");
  if (fatalProblems.length > 0) {
    return {
      scanned: 0,
      imported: 0,
      skipped: 0,
      messagesUploaded: 0,
      errors: fatalProblems.map((p) => redactSecrets(p.message)),
      dryRun,
      entries: [],
    };
  }

  if (!dryRun) {
    if (!isHonchoEnabled(config)) {
      return {
        scanned: 0,
        imported: 0,
        skipped: 0,
        messagesUploaded: 0,
        errors: ["Honcho is disabled in configuration"],
        dryRun,
        entries: [],
      };
    }

    const placeholderProblem = hasPlaceholderApiKey(config)
      ? config.problems.find((p) => p.code === "placeholder-api-key")
      : undefined;
    if (placeholderProblem) {
      return {
        scanned: 0,
        imported: 0,
        skipped: 0,
        messagesUploaded: 0,
        errors: [redactSecrets(placeholderProblem.message)],
        dryRun,
        entries: [],
      };
    }

    if (config.isCloud && config.auth.source === "none") {
      return {
        scanned: 0,
        imported: 0,
        skipped: 0,
        messagesUploaded: 0,
        errors: [
          "Honcho cloud authentication is not configured; run setup first",
        ],
        dryRun,
        entries: [],
      };
    }
  }

  const roots = opts.source
    ? [resolve(opts.source)]
    : defaultBrainRoots(home).filter((r) => existsSync(r));

  if (opts.source && !existsSync(roots[0])) {
    return {
      scanned: 0,
      imported: 0,
      skipped: 0,
      messagesUploaded: 0,
      errors: [`Source path does not exist: ${roots[0]}`],
      dryRun,
      entries: [],
    };
  }

  const discovered: DiscoveredTranscript[] = [];
  const seenRealPaths = new Set<string>();
  const errors: string[] = [];
  const entries: ImportEntryResult[] = [];

  for (const root of roots) {
    const res = discoverInRoot(root);
    for (const item of res.refused) {
      errors.push(item.reason);
      entries.push({
        conversationId: item.conversationId,
        transcriptPath: item.transcriptPath,
        sessionName: "",
        status: "error",
        reason: item.reason,
        messageCount: 0,
        messagesUploaded: 0,
      });
    }
    for (const t of res.transcripts) {
      if (!seenRealPaths.has(t.realTranscriptPath)) {
        seenRealPaths.add(t.realTranscriptPath);
        discovered.push(t);
      }
    }
  }

  const stateOpts = { stateDir: opts.stateDir, env };
  const manifest = readImportManifest(stateOpts);
  let manifestDirty = false;

  const cwdIsPluginRoot = isInsidePluginRoot(cwd, env);
  const isolateByConversation =
    (!opts.source || cwdIsPluginRoot) && !config.local.settings.sessionName;
  const shared = isolateByConversation
    ? false
    : config.sessionStrategy !== "per-chat" ||
      Boolean(config.local.settings.sessionName);
  const scopes =
    isolateByConversation || cwdIsPluginRoot
      ? []
      : getSessionScopesFor(cwd, config);

  let honcho: Honcho | null = null;
  let userPeer: Peer | null = null;
  let aiPeer: Peer | null = null;
  const openedSessions = new Map<string, Session>();

  let scanned = 0;
  let imported = 0;
  let skipped = 0;
  let messagesUploaded = 0;
  let activeCount = 0;

  for (const item of discovered) {
    if (opts.limit !== undefined && activeCount >= opts.limit) {
      break;
    }

    scanned += 1;
    const sessionName = isolateByConversation
      ? sanitizeSessionPart(item.conversationId)
      : resolveSessionName(item.conversationId, cwd, config);

    try {
      const rawContent = readFileSync(item.realTranscriptPath, "utf8");
      const contentHash = sha256Hex(rawContent);
      const manifestKey = item.realTranscriptPath;
      const existing = manifest.entries[manifestKey];

      const sameManifestTarget =
        existing !== undefined &&
        existing.sessionName === sessionName &&
        existing.workspace === config.workspace;

      if (sameManifestTarget && existing.contentHash === contentHash) {
        skipped += 1;
        entries.push({
          conversationId: item.conversationId,
          transcriptPath: item.transcriptPath,
          sessionName,
          status: "skipped",
          reason: "already imported",
          messageCount: existing.messageCount,
          messagesUploaded: 0,
        });
        continue;
      }

      const parsed = parseTranscriptContent(rawContent);
      const convState = readConversationState(item.conversationId, stateOpts);
      const sameSessionState =
        convState.syncedStepIndex >= 0 &&
        convState.sessionName === sessionName &&
        convState.workspace === config.workspace;

      let candidateMessages: TranscriptMessage[];
      if (sameSessionState) {
        candidateMessages = parsed.messages.filter(
          (msg) => !isMessageSynced(convState, msg),
        );
      } else if (
        sameManifestTarget &&
        parsed.messages.length >= existing.messageCount
      ) {
        candidateMessages = parsed.messages.slice(existing.messageCount);
      } else {
        candidateMessages = parsed.messages;
      }

      const prepared: Array<{ msg: TranscriptMessage; text: string }> = [];
      for (const msg of candidateMessages) {
        const safeText = redactSecrets(msg.text).trim();
        if (!safeText) continue;
        prepared.push({ msg, text: safeText });
      }

      if (prepared.length === 0) {
        skipped += 1;
        const reason =
          parsed.messages.length === 0 || candidateMessages.length > 0
            ? "no importable messages"
            : "already synced";
        if (
          !dryRun &&
          parsed.messages.length > 0 &&
          (sameSessionState || sameManifestTarget)
        ) {
          manifest.entries[manifestKey] = {
            sourceId: manifestKey,
            sessionName,
            workspace: config.workspace,
            messageCount: parsed.messages.length,
            contentHash,
            importedAt: new Date().toISOString(),
          };
          manifestDirty = true;
        }
        entries.push({
          conversationId: item.conversationId,
          transcriptPath: item.transcriptPath,
          sessionName,
          status: "skipped",
          reason,
          messageCount: 0,
          messagesUploaded: 0,
        });
        continue;
      }

      activeCount += 1;

      if (dryRun) {
        const plannedParts = prepared.reduce(
          (sum, p) => sum + chunkContent(p.text).length,
          0,
        );
        entries.push({
          conversationId: item.conversationId,
          transcriptPath: item.transcriptPath,
          sessionName,
          status: "dry-run",
          reason: `would upload ${plannedParts} message part(s)`,
          messageCount: prepared.length,
          messagesUploaded: 0,
        });
        continue;
      }

      if (!honcho || !userPeer || !aiPeer) {
        const created = await createHonchoClient(config, { env });
        honcho = created.honcho;
        userPeer = await honcho.peer(config.peerName);
        aiPeer = await honcho.peer(config.aiPeer);
      }

      let session = openedSessions.get(sessionName);
      if (!session) {
        session = await openSession(honcho, sessionName, scopes, shared, {
          onScopesDenied: (err) =>
            logger.warn(SCOPES_DENIED_NOTICE, {
              sessionName,
              error: errorMessage(err),
            }),
        });
        await session.addPeers(defaultSessionPeers(userPeer, aiPeer));
        openedSessions.set(sessionName, session);
      }

      const inputs = prepared.map(({ msg, text }) => {
        const author = msg.role === "user" ? userPeer! : aiPeer!;
        return author.message(text, {
          createdAt: msg.createdAt,
          metadata: {
            source: "agy-import",
            conversationId: item.conversationId,
            stepIndex: msg.stepIndex,
          },
        });
      });

      const upload = await addMessagesBatchedStopOnError(session, inputs);

      if (!upload.ok) {
        messagesUploaded += upload.uploadedParts;
        if (upload.completedMessages > 0) {
          recordSyncedMessages(
            item.conversationId,
            prepared.slice(0, upload.completedMessages).map((p) => p.msg),
            {
              stateDir: opts.stateDir,
              env,
              sessionName,
              workspace: config.workspace,
            },
          );
        }
        const reason = errorMessage(upload.error);
        errors.push(`${item.conversationId}: ${reason}`);
        entries.push({
          conversationId: item.conversationId,
          transcriptPath: item.transcriptPath,
          sessionName,
          status: "error",
          reason,
          messageCount: prepared.length,
          messagesUploaded: upload.uploadedParts,
        });
        continue;
      }

      imported += 1;
      messagesUploaded += upload.uploadedParts;

      manifest.entries[manifestKey] = {
        sourceId: manifestKey,
        sessionName,
        workspace: config.workspace,
        messageCount: parsed.messages.length,
        contentHash,
        importedAt: new Date().toISOString(),
      };
      manifestDirty = true;

      recordSyncedMessages(
        item.conversationId,
        prepared.map((p) => p.msg),
        {
          stateDir: opts.stateDir,
          env,
          sessionName,
          workspace: config.workspace,
        },
      );

      entries.push({
        conversationId: item.conversationId,
        transcriptPath: item.transcriptPath,
        sessionName,
        status: "imported",
        messageCount: prepared.length,
        messagesUploaded: upload.uploadedParts,
      });
    } catch (err) {
      const reason = errorMessage(err);
      errors.push(`${item.conversationId}: ${reason}`);
      entries.push({
        conversationId: item.conversationId,
        transcriptPath: item.transcriptPath,
        sessionName,
        status: "error",
        reason,
        messageCount: 0,
        messagesUploaded: 0,
      });
    }
  }

  if (!dryRun && manifestDirty) {
    writeImportManifest(manifest, stateOpts);
  }

  logger.info("import completed", {
    dryRun,
    scanned,
    imported,
    skipped,
    messagesUploaded,
    errorCount: errors.length,
  });

  return {
    scanned,
    imported,
    skipped,
    messagesUploaded,
    errors,
    dryRun,
    entries,
  };
}
