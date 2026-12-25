import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AuthenticationError,
  HonchoError,
  type Conclusion,
  type Honcho,
  type Message,
  type Peer,
} from "@honcho-ai/sdk";
import { type Env } from "@honcho-ai/harness-plugin-core";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { redactSecrets } from "../chunking.js";
import {
  PLACEHOLDER_API_KEY,
  PLACEHOLDER_BASE_URL,
  dashboardSessionUrl,
  describeAuth,
  getSessionScopesFor,
  hasPlaceholderApiKey,
  hasPlaceholderBaseUrl,
  invalidHonchoName,
  invalidSessionStrategyMessage,
  isHonchoEnabled,
  isInsidePluginRoot,
  loadConfig,
  maskSecret,
  resolveSessionName,
  safeRealpath,
  sanitizeDisplayUrl,
  saveAgyHost,
  scaffoldAgySetup,
  type AgyHostPatch,
} from "../config.js";
import {
  SCOPES_DENIED_NOTICE,
  createHonchoClient,
  defaultSessionPeers,
  ensureWorkspaceAndPeers,
  getHttpStatus,
  makeNoEnsureHandles,
  openSessionWithPeers,
  resetWorkspaceEnsure,
  skipWorkspaceEnsure,
  withTimeout,
} from "../honcho-client.js";
import { sharedSessionName } from "../local-config.js";
import { createLogger } from "../log.js";
import { collectHonchoStatus, pluginRootCwdWarning } from "../status.js";
import { isSessionStrategy, type HonchoAgyConfig } from "../types.js";

export const CHAT_TIMEOUT_MS = 120_000;
export const MAX_CHAT_QUERY_CHARS = 10_000;
export const MAX_SEARCH_CONTENT_CHARS = 500;

export const KEY_LEVEL_NOTICE =
  "`scope` and `workspace` require a workspace-level Honcho key, and this key is limited to a peer or session. Retry without `scope` or `workspace` to query the user's own memory.";

export const DERIVED_ONLY = {
  level: { in: ["deductive", "inductive", "contradiction"] },
} as const;

const CONCLUSION_ID_RE = /^[A-Za-z0-9._-]+$/;

export interface McpToolContextOptions {
  cwd?: string;
  conversationId?: string;
  env?: Env;
}

export interface ResolvedMcpContext {
  cwd: string;
  conversationId: string | undefined;
  env: Env;
}

interface ResolvedToolContext extends ResolvedMcpContext {
  cwdSource: "arg" | "opts" | "env" | "roots" | "process";
  cwdIsPluginRoot: boolean;
}

const CWD_FIELD = z
  .string()
  .optional()
  .describe(
    "Absolute path to the active workspace or project directory for resolving repo-local .honcho/config.json, scopes, and per-repo/per-directory sessions.",
  );

const UNC_PREFIX_RE = /^[\\/]{2}/;

function validateCwdArg(
  raw: string,
): { ok: true; cwd: string } | { ok: false; error: string } {
  if (raw.includes("\0")) {
    return { ok: false, error: "cwd must not contain null bytes" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "cwd must not be empty" };
  }
  if (UNC_PREFIX_RE.test(trimmed)) {
    return { ok: false, error: "cwd must not be a network UNC path" };
  }
  if (!isAbsolute(trimmed)) {
    return { ok: false, error: "cwd must be an absolute directory path" };
  }
  const resolved = resolve(trimmed);
  try {
    if (!statSync(resolved).isDirectory()) {
      return { ok: false, error: `cwd is not a directory: ${resolved}` };
    }
  } catch {
    return { ok: false, error: `cwd does not exist: ${resolved}` };
  }
  return { ok: true, cwd: resolved };
}

async function resolveToolContext(
  server: McpServer,
  opts: McpToolContextOptions,
  argCwd?: string,
): Promise<{ ok: true; ctx: ResolvedToolContext } | { ok: false; error: string }> {
  const base = resolveMcpContext(opts);
  const env = base.env;
  const conversationId = base.conversationId;

  if (argCwd !== undefined) {
    const checked = validateCwdArg(argCwd);
    if (!checked.ok) return checked;
    return {
      ok: true,
      ctx: {
        cwd: checked.cwd,
        cwdSource: "arg",
        cwdIsPluginRoot: isInsidePluginRoot(checked.cwd, env),
        conversationId,
        env,
      },
    };
  }

  const optCwd = nonEmptyStr(opts.cwd);
  if (optCwd) {
    const checked = validateCwdArg(optCwd);
    if (checked.ok) {
      return {
        ok: true,
        ctx: {
          cwd: checked.cwd,
          cwdSource: "opts",
          cwdIsPluginRoot: isInsidePluginRoot(checked.cwd, env),
          conversationId,
          env,
        },
      };
    }
  }

  const envCwd = nonEmptyStr(env.AGY_PROJECT_DIR);
  if (envCwd) {
    const checked = validateCwdArg(envCwd);
    if (checked.ok) {
      return {
        ok: true,
        ctx: {
          cwd: checked.cwd,
          cwdSource: "env",
          cwdIsPluginRoot: isInsidePluginRoot(checked.cwd, env),
          conversationId,
          env,
        },
      };
    }
  }

  const protoVer = server.server.getNegotiatedProtocolVersion();
  if (
    server.server.getClientCapabilities()?.roots &&
    !(protoVer && protoVer >= "2026-07-28")
  ) {
    try {
      const result = await server.server.listRoots(undefined, { timeout: 1000 });
      for (const root of result.roots) {
        let parsed: URL;
        try {
          parsed = new URL(root.uri);
        } catch {
          continue;
        }
        if (parsed.protocol !== "file:") continue;
        if (
          parsed.hostname !== "" &&
          parsed.hostname.toLowerCase() !== "localhost"
        ) {
          continue;
        }
        if (parsed.search || parsed.hash) continue;
        try {
          const rawRootPath = fileURLToPath(parsed);
          if (UNC_PREFIX_RE.test(rawRootPath)) continue;
          const rootPath = resolve(rawRootPath);
          if (
            statSync(rootPath).isDirectory() &&
            !isInsidePluginRoot(rootPath, env)
          ) {
            return {
              ok: true,
              ctx: {
                cwd: rootPath,
                cwdSource: "roots",
                cwdIsPluginRoot: false,
                conversationId,
                env,
              },
            };
          }
        } catch {
          // Skip invalid or inaccessible client root entries.
        }
      }
    } catch {
      // Fall back to process cwd when client roots lookup fails or times out.
    }
  }

  const procCwd = resolve(process.cwd());
  const envPwd = nonEmptyStr(env.PWD);
  const fallbackCwd =
    envPwd &&
    !UNC_PREFIX_RE.test(envPwd) &&
    isAbsolute(envPwd) &&
    safeRealpath(envPwd) === safeRealpath(procCwd)
      ? resolve(envPwd)
      : procCwd;
  return {
    ok: true,
    ctx: {
      cwd: fallbackCwd,
      cwdSource: "process",
      cwdIsPluginRoot: isInsidePluginRoot(fallbackCwd, env),
      conversationId,
      env,
    },
  };
}

function nonEmptyStr(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Resolve working directory and optional conversation ID from options or environment. */
export function resolveMcpContext(
  opts: McpToolContextOptions = {},
): ResolvedMcpContext {
  const env = opts.env ?? process.env;
  const cwd =
    nonEmptyStr(opts.cwd) ??
    nonEmptyStr(env.AGY_PROJECT_DIR) ??
    nonEmptyStr(env.PWD) ??
    process.cwd();
  const conversationId =
    nonEmptyStr(opts.conversationId) ??
    nonEmptyStr(env.AGY_CONVERSATION_ID) ??
    nonEmptyStr(env.CONVERSATION_ID) ??
    nonEmptyStr(env.HONCHO_SESSION_NAME) ??
    nonEmptyStr(env.HONCHO_SESSION_ID);

  return { cwd, conversationId, env };
}

/**
 * Resolve an active Honcho session name only when either a shared strategy
 * (`per-repo`, `per-directory`, repo-local `sessionName`) applies or an explicit
 * `conversationId` is present. Returns `undefined` for `per-chat` with no ID.
 */
export function resolveActiveSessionName(
  conversationId: string | undefined,
  cwd: string,
  config: Pick<HonchoAgyConfig, "sessionStrategy" | "local">,
): string | undefined {
  const shared = sharedSessionName(config.local, cwd, config.sessionStrategy);
  if (shared) return shared;
  if (conversationId && conversationId.trim()) {
    return resolveSessionName(conversationId, cwd, config);
  }
  return undefined;
}

/** Clamp a numeric value to an integer within `[min, max]`, using `fallback` if unset. */
export function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const whole = Math.trunc(value);
  if (whole < min) return min;
  if (whole > max) return max;
  return whole;
}

/** Clamp a numeric value to an integer `>= min`, using `fallback` if unset. */
export function clampMinInt(
  value: number | undefined,
  fallback: number,
  min: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const whole = Math.trunc(value);
  return whole < min ? min : whole;
}

/** Truncate `text` to at most `maxLen` characters. */
export function truncateText(
  text: string,
  maxLen = MAX_SEARCH_CONTENT_CHARS,
): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 3)}...`;
}

function toolText(text: string) {
  return {
    content: [{ type: "text" as const, text }],
  };
}

function toolError(text: string) {
  return {
    content: [{ type: "text" as const, text: redactSecrets(text) }],
    isError: true as const,
  };
}

/**
 * True when Honcho refused a scoped or workspace-wide dialectic call because
 * the API key is limited to a peer or session rather than workspace/admin level.
 */
export function isKeyLevelDenied(err: unknown): boolean {
  const status =
    typeof err === "object" && err !== null && "status" in err
      ? (err as { status?: unknown }).status
      : undefined;
  const message = err instanceof Error ? err.message : "";
  return (
    (status === 401 || status === 403) &&
    /workspace- or admin-level|not permissioned/i.test(message)
  );
}

function formatError(err: unknown): string {
  if (err instanceof HonchoError) {
    // FastAPI validation errors carry an array detail that otherwise stringifies as [object Object].
    const detail = (err.body as { detail?: unknown } | undefined)?.detail;
    if (Array.isArray(detail) && detail.length > 0) {
      const first = detail[0] as { msg?: string; loc?: unknown[] };
      const where = Array.isArray(first.loc)
        ? first.loc.filter((part) => part !== "body").join(".")
        : "";
      if (first.msg) {
        const text = where ? `${where}: ${first.msg}` : first.msg;
        return redactSecrets(`Honcho API error (${err.status}): ${text}`);
      }
    }
    return redactSecrets(`Honcho API error (${err.status}): ${err.message}`);
  }
  if (err instanceof Error) {
    return redactSecrets(err.message);
  }
  return redactSecrets(String(err));
}

function isUnauthorizedError(err: unknown): boolean {
  if (err instanceof AuthenticationError) return true;
  if (err && typeof err === "object" && "status" in err) {
    return (err as { status?: unknown }).status === 401;
  }
  return false;
}

function checkNetworkConfigReady(config: HonchoAgyConfig): string | null {
  if (!isHonchoEnabled(config)) {
    return "Honcho is disabled (enabled: false) for this project or host.";
  }

  const errors = config.problems.filter((p) => p.severity === "error");
  if (errors.length > 0) {
    return `Honcho configuration error: ${errors.map((e) => e.message).join("; ")}`;
  }

  const placeholderProblem = config.problems.find(
    (p) => p.code === "placeholder-api-key",
  );
  if (placeholderProblem) {
    return `${placeholderProblem.message} Run /honcho:status after updating.`;
  }

  if (config.isCloud && config.auth.source === "none") {
    return `Honcho is not configured for cloud endpoint ${config.baseUrl}. Run /honcho:setup, edit ${config.configPath}, or set HONCHO_API_KEY.`;
  }

  return null;
}

async function createReadyClient(
  config: HonchoAgyConfig,
  env: Env,
  opts: { timeout?: number; maxRetries?: number } = {},
) {
  const { honcho, auth } = await createHonchoClient(config, {
    env,
    timeout: opts.timeout,
    maxRetries: opts.maxRetries,
  });
  if (config.isCloud && !auth.token) {
    throw new Error(
      `Honcho cloud credentials are missing. Run /honcho:setup, edit ${config.configPath}, or set HONCHO_API_KEY.`,
    );
  }
  return { honcho, auth };
}

async function withDirectPeerFallback<T>(
  honcho: Honcho,
  peerName: string,
  run: (peer: Peer) => Promise<T>,
  opts: {
    fallbackStatuses?: readonly number[];
    onBeforeFallback?: () => void;
    ensurePeer?: () => Promise<Peer>;
  } = {},
): Promise<T> {
  const { peer: directPeer } = makeNoEnsureHandles(honcho, "", peerName);
  try {
    return await run(directPeer);
  } catch (err) {
    const status = getHttpStatus(err);
    const allowed = opts.fallbackStatuses ?? [404];
    if (status === null || !allowed.includes(status)) {
      throw err;
    }
    opts.onBeforeFallback?.();
    const userPeer = opts.ensurePeer
      ? await opts.ensurePeer()
      : await honcho.peer(peerName);
    return run(userPeer);
  }
}

function normalizeScopeInput(
  rawScope: string | string[] | undefined,
): { scope?: string | string[]; error?: string } {
  if (rawScope === undefined) {
    return {};
  }

  if (typeof rawScope === "string") {
    const trimmed = rawScope.trim();
    const err = invalidHonchoName("scope", trimmed, "scope");
    if (err) return { error: err };
    return { scope: trimmed };
  }

  if (rawScope.length === 0) {
    return { error: "scope array must not be empty" };
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of rawScope) {
    const trimmed = entry.trim();
    const err = invalidHonchoName("scope", trimmed, "scope");
    if (err) return { error: err };
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }

  return { scope: out.length === 1 ? out[0] : out };
}

function formatConclusionLines(items: readonly Conclusion[]): string[] {
  return items.map((c) => {
    const sessionPart = c.sessionId ? ` session=${c.sessionId}` : "";
    const content = truncateText(c.content, MAX_SEARCH_CONTENT_CHARS);
    return `- [${c.id}] (${c.level}${sessionPart}) ${content}`;
  });
}

function formatMessageLines(items: readonly Message[]): string[] {
  return items.map((m) => {
    const content = truncateText(m.content, MAX_SEARCH_CONTENT_CHARS);
    return `- [${m.id}] (session=${m.sessionId} peer=${m.peerId} at=${m.createdAt}) ${content}`;
  });
}

function sanitizeLocalSettings(config: HonchoAgyConfig) {
  const settings = { ...config.local.settings };
  if (settings.apiKey !== undefined) {
    settings.apiKey = maskSecret(settings.apiKey);
  }
  if (settings.baseUrl !== undefined) {
    settings.baseUrl = sanitizeDisplayUrl(settings.baseUrl);
  }
  if (settings.dashboardUrl !== undefined) {
    settings.dashboardUrl = sanitizeDisplayUrl(settings.dashboardUrl);
  }
  return settings;
}

/** Register all 10 `honcho_*` MCP tools on `server`. */
export function registerHonchoTools(
  server: McpServer,
  opts: McpToolContextOptions = {},
): void {
  const baseCtx = resolveMcpContext(opts);
  const logger = createLogger({ env: baseCtx.env });

  // 1. honcho_chat
  server.registerTool(
    "honcho_chat",
    {
      title: "Honcho Chat",
      description:
        "Query Honcho memory with a natural language question using dialectic reasoning. Queries unified cross-agent memory for the user peer by default, or workspace-wide dialectic when workspace=true.",
      inputSchema: z.object({
        query: z
          .string()
          .describe(
            "Natural language question to ask Honcho memory (clamped to 10,000 characters).",
          ),
        scope: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe(
            "Optional scope name or list of scope names to restrict recall.",
          ),
        workspace: z
          .boolean()
          .optional()
          .describe(
            "When true, query workspace-wide dialectic across all peers instead of only the user peer.",
          ),
        reasoning_level: z
          .enum(["minimal", "low", "medium", "high", "max"])
          .optional()
          .describe('Reasoning depth for dialectic (default: "medium").'),
        cwd: CWD_FIELD,
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const resolved = await resolveToolContext(server, opts, args.cwd);
      if (!resolved.ok) return toolError(resolved.error);
      const ctx = resolved.ctx;
      const config = loadConfig({ cwd: ctx.cwd, env: ctx.env });
      const blockReason = checkNetworkConfigReady(config);
      if (blockReason) return toolError(blockReason);

      const trimmedQuery = args.query.trim();
      if (!trimmedQuery) {
        return toolError("query must not be empty");
      }
      const query = trimmedQuery.slice(0, MAX_CHAT_QUERY_CHARS);

      const scopeCheck = normalizeScopeInput(args.scope);
      if (scopeCheck.error) {
        return toolError(scopeCheck.error);
      }

      const reasoningLevel = args.reasoning_level ?? "medium";
      const workspaceMode = args.workspace === true;

      try {
        const { honcho } = await createReadyClient(config, ctx.env, {
          timeout: CHAT_TIMEOUT_MS,
          maxRetries: 0,
        });

        let answer: string | null;
        if (workspaceMode) {
          answer = await withTimeout(
            honcho.chat(query, {
              reasoningLevel,
              ...(scopeCheck.scope !== undefined
                ? { scope: scopeCheck.scope }
                : {}),
            }),
            CHAT_TIMEOUT_MS,
            "honcho_chat",
          );
        } else {
          const chatOpts = {
            reasoningLevel,
            ...(scopeCheck.scope !== undefined
              ? { scope: scopeCheck.scope }
              : {}),
          };
          answer = await withDirectPeerFallback(
            honcho,
            config.peerName,
            (peer) => withTimeout(peer.chat(query, chatOpts), CHAT_TIMEOUT_MS, "honcho_chat"),
            {
              ensurePeer: () =>
                withTimeout(
                  honcho.peer(config.peerName),
                  CHAT_TIMEOUT_MS,
                  "honcho_chat peer",
                ),
            },
          );
        }

        logger.info("MCP honcho_chat completed", {
          workspaceMode,
          reasoningLevel,
          hasScope: scopeCheck.scope !== undefined,
        });

        if (!answer || !answer.trim()) {
          return toolText("No relevant memory found in Honcho for this query.");
        }
        return toolText(answer);
      } catch (err) {
        if (
          (workspaceMode || scopeCheck.scope !== undefined) &&
          isKeyLevelDenied(err)
        ) {
          logger.warn("MCP honcho_chat key-level denied", {
            workspaceMode,
            hasScope: scopeCheck.scope !== undefined,
          });
          return toolError(KEY_LEVEL_NOTICE);
        }
        logger.error("MCP honcho_chat failed", err);
        return toolError(formatError(err));
      }
    },
  );

  // 2. honcho_search
  server.registerTool(
    "honcho_search",
    {
      title: "Honcho Search",
      description:
        "Search stored Honcho messages and derived conclusions by query string within the workspace or active session.",
      inputSchema: z.object({
        query: z.string().describe("Search query string."),
        limit: z
          .number()
          .optional()
          .describe(
            "Maximum results per category, clamped to 1..50 (default: 10).",
          ),
        scope: z
          .enum(["session", "workspace"])
          .optional()
          .describe('Search scope: "workspace" (default) or "session".'),
        cwd: CWD_FIELD,
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const resolved = await resolveToolContext(server, opts, args.cwd);
      if (!resolved.ok) return toolError(resolved.error);
      const ctx = resolved.ctx;
      const config = loadConfig({ cwd: ctx.cwd, env: ctx.env });
      const blockReason = checkNetworkConfigReady(config);
      if (blockReason) return toolError(blockReason);

      const query = args.query.trim();
      if (!query) {
        return toolError("query must not be empty");
      }

      const limit = clampInt(args.limit, 10, 1, 50);
      const scope = args.scope ?? "workspace";
      if (
        scope === "session" &&
        ctx.cwdIsPluginRoot &&
        !config.local.settings.sessionName &&
        config.sessionStrategy !== "per-chat"
      ) {
        return toolError(
          `Cannot resolve active ${config.sessionStrategy} session because the MCP server is running in the plugin directory (${ctx.cwd}); pass the active project directory as cwd.`,
        );
      }
      const sessionName = resolveActiveSessionName(
        ctx.conversationId,
        ctx.cwd,
        config,
      );

      if (scope === "session" && !sessionName) {
        return toolError(
          'Cannot run session-scoped search: no active session ID is available because sessionStrategy is "per-chat" and no conversation ID was provided in the environment. Use scope="workspace", or configure sessionStrategy ("per-repo" or "per-directory") or repo-local sessionName.',
        );
      }

      try {
        const { honcho } = await createReadyClient(config, ctx.env);
        skipWorkspaceEnsure(honcho);
        let wsEnsureResetDone = false;
        const resetWorkspaceEnsureOnce = () => {
          if (!wsEnsureResetDone) {
            wsEnsureResetDone = true;
            resetWorkspaceEnsure(honcho);
          }
        };
        const { session: directSession } = makeNoEnsureHandles(
          honcho,
          sessionName ?? "",
          config.peerName,
        );

        const messagesPromise = (async () => {
          if (scope === "session" && sessionName) {
            try {
              return await directSession.search(query, { limit });
            } catch (err) {
              if (getHttpStatus(err) === 404) return [];
              throw err;
            }
          }
          try {
            return await honcho.search(query, { limit });
          } catch (err) {
            if (getHttpStatus(err) === 404) return [];
            throw err;
          }
        })();

        const conclusionFilters =
          scope === "session" && sessionName
            ? { ...DERIVED_ONLY, session_id: sessionName }
            : DERIVED_ONLY;

        const conclusionsPromise = (async (): Promise<Conclusion[]> => {
          try {
            return await withDirectPeerFallback(
              honcho,
              config.peerName,
              (peer) =>
                peer
                  .conclusionsOf(config.peerName)
                  .query(query, limit, undefined, conclusionFilters),
              { onBeforeFallback: resetWorkspaceEnsureOnce },
            );
          } catch (err) {
            if (isUnauthorizedError(err)) {
              logger.info(
                "MCP honcho_search skipped conclusions after 401 on scoped key",
              );
              return [];
            }
            throw err;
          }
        })();

        const [messages, conclusions] = await Promise.all([
          messagesPromise,
          conclusionsPromise,
        ]);

        logger.info("MCP honcho_search completed", {
          scope,
          limit,
          messages: messages.length,
          conclusions: conclusions.length,
        });

        const lines: string[] = [
          `Search results (scope=${scope}, limit=${limit})`,
          "",
          `Derived conclusions (${conclusions.length}):`,
          ...(conclusions.length > 0
            ? formatConclusionLines(conclusions)
            : ["(none)"]),
          "",
          `Messages (${messages.length}):`,
          ...(messages.length > 0 ? formatMessageLines(messages) : ["(none)"]),
        ];

        return toolText(lines.join("\n"));
      } catch (err) {
        logger.error("MCP honcho_search failed", err);
        return toolError(formatError(err));
      }
    },
  );

  // 3. honcho_create_conclusion
  server.registerTool(
    "honcho_create_conclusion",
    {
      title: "Create Honcho Conclusion",
      description:
        "Save a durable fact, decision, or preference as an explicit conclusion for the user peer. Secrets are automatically redacted before storage.",
      inputSchema: z.object({
        content: z
          .string()
          .describe("Conclusion content to store (secrets are redacted)."),
        session_scoped: z
          .boolean()
          .optional()
          .describe(
            "When true, link the conclusion to the active Honcho session (default: false).",
          ),
        cwd: CWD_FIELD,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      const resolved = await resolveToolContext(server, opts, args.cwd);
      if (!resolved.ok) return toolError(resolved.error);
      const ctx = resolved.ctx;
      const config = loadConfig({ cwd: ctx.cwd, env: ctx.env });
      const blockReason = checkNetworkConfigReady(config);
      if (blockReason) return toolError(blockReason);

      const safeContent = redactSecrets(args.content).trim();
      if (!safeContent) {
        return toolError("content must not be empty");
      }

      const sessionScoped = args.session_scoped === true;
      if (
        sessionScoped &&
        ctx.cwdIsPluginRoot &&
        !config.local.settings.sessionName &&
        config.sessionStrategy !== "per-chat"
      ) {
        return toolError(
          `Cannot resolve active ${config.sessionStrategy} session because the MCP server is running in the plugin directory (${ctx.cwd}); pass the active project directory as cwd.`,
        );
      }
      const sessionName = resolveActiveSessionName(
        ctx.conversationId,
        ctx.cwd,
        config,
      );
      if (sessionScoped && !sessionName) {
        return toolError(
          'Cannot create a session-scoped conclusion: no active session ID is available because sessionStrategy is "per-chat" and no conversation ID was provided in the environment.',
        );
      }

      try {
        const { honcho } = await createReadyClient(config, ctx.env);
        let created: Conclusion[];

        if (sessionScoped && sessionName) {
          const { userPeer, aiPeer } = await ensureWorkspaceAndPeers(
            honcho,
            config.peerName,
            config.aiPeer,
          );
          const shared =
            sharedSessionName(config.local, ctx.cwd, config.sessionStrategy) !==
            undefined;
          const scopes = ctx.cwdIsPluginRoot
            ? []
            : getSessionScopesFor(ctx.cwd, config);
          const session = await openSessionWithPeers(
            honcho,
            sessionName,
            defaultSessionPeers(userPeer, aiPeer),
            scopes,
            shared,
            {
              onScopesDenied: (err) =>
                logger.warn(SCOPES_DENIED_NOTICE, {
                  sessionName,
                  error: formatError(err),
                }),
            },
          );
          created = await userPeer
            .conclusionsOf(config.peerName)
            .create({
              content: safeContent,
              sessionId: session.id,
            });
        } else {
          created = await withDirectPeerFallback(
            honcho,
            config.peerName,
            (peer) =>
              peer.conclusionsOf(config.peerName).create({ content: safeContent }),
            { fallbackStatuses: [404, 400, 422] },
          );
        }

        logger.info("MCP honcho_create_conclusion saved", {
          count: created.length,
          sessionScoped,
        });

        const first = created[0];
        if (!first) {
          return toolText(`Created conclusion: ${safeContent}`);
        }
        const sessionLabel = first.sessionId
          ? ` (session=${first.sessionId})`
          : "";
        return toolText(
          `Created conclusion [${first.id}]${sessionLabel}: ${first.content}`,
        );
      } catch (err) {
        logger.error("MCP honcho_create_conclusion failed", err);
        return toolError(formatError(err));
      }
    },
  );

  // 4. honcho_list_conclusions
  server.registerTool(
    "honcho_list_conclusions",
    {
      title: "List Honcho Conclusions",
      description:
        "List derived conclusions (deductive, inductive, contradiction) for the configured user peer with pagination.",
      inputSchema: z.object({
        page: z
          .number()
          .optional()
          .describe("1-based page number, clamped to >= 1 (default: 1)."),
        size: z
          .number()
          .optional()
          .describe("Items per page, clamped to 1..50 (default: 20)."),
        cwd: CWD_FIELD,
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const resolved = await resolveToolContext(server, opts, args.cwd);
      if (!resolved.ok) return toolError(resolved.error);
      const ctx = resolved.ctx;
      const config = loadConfig({ cwd: ctx.cwd, env: ctx.env });
      const blockReason = checkNetworkConfigReady(config);
      if (blockReason) return toolError(blockReason);

      const pageNum = clampMinInt(args.page, 1, 1);
      const size = clampInt(args.size, 20, 1, 50);

      try {
        const { honcho } = await createReadyClient(config, ctx.env);
        const page = await withDirectPeerFallback(honcho, config.peerName, (peer) =>
          peer.conclusionsOf(config.peerName).list({
            page: pageNum,
            size,
            filters: DERIVED_ONLY,
          }),
        );

        logger.info("MCP honcho_list_conclusions completed", {
          page: page.page,
          size: page.size,
          count: page.items.length,
        });

        const header = `Derived conclusions (page ${page.page}/${Math.max(1, page.pages)}, total ${page.total}, size ${page.size}):`;
        if (page.items.length === 0) {
          return toolText(`${header}\n(none)`);
        }

        const lines = page.items.map((c) => {
          const sessionPart = c.sessionId ? ` session=${c.sessionId}` : "";
          return `- [${c.id}] (${c.level}${sessionPart} at=${c.createdAt}) ${c.content}`;
        });
        return toolText([header, ...lines].join("\n"));
      } catch (err) {
        logger.error("MCP honcho_list_conclusions failed", err);
        return toolError(formatError(err));
      }
    },
  );

  // 5. honcho_query_conclusions
  server.registerTool(
    "honcho_query_conclusions",
    {
      title: "Query Honcho Conclusions",
      description:
        "Semantic search over derived conclusions (deductive, inductive, contradiction) for the configured user peer.",
      inputSchema: z.object({
        query: z.string().describe("Semantic search query."),
        top_k: z
          .number()
          .optional()
          .describe("Maximum results to return, clamped to 1..50 (default: 10)."),
        cwd: CWD_FIELD,
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const resolved = await resolveToolContext(server, opts, args.cwd);
      if (!resolved.ok) return toolError(resolved.error);
      const ctx = resolved.ctx;
      const config = loadConfig({ cwd: ctx.cwd, env: ctx.env });
      const blockReason = checkNetworkConfigReady(config);
      if (blockReason) return toolError(blockReason);

      const query = args.query.trim();
      if (!query) {
        return toolError("query must not be empty");
      }

      const topK = clampInt(args.top_k, 10, 1, 50);

      try {
        const { honcho } = await createReadyClient(config, ctx.env);
        const items = await withDirectPeerFallback(honcho, config.peerName, (peer) =>
          peer
            .conclusionsOf(config.peerName)
            .query(query, topK, undefined, DERIVED_ONLY),
        );

        logger.info("MCP honcho_query_conclusions completed", {
          topK,
          count: items.length,
        });

        if (items.length === 0) {
          return toolText("No matching derived conclusions found.");
        }

        const lines = [
          `Matching derived conclusions (${items.length}, top_k=${topK}):`,
          ...items.map((c) => {
            const sessionPart = c.sessionId ? ` session=${c.sessionId}` : "";
            return `- [${c.id}] (${c.level}${sessionPart} at=${c.createdAt}) ${c.content}`;
          }),
        ];
        return toolText(lines.join("\n"));
      } catch (err) {
        logger.error("MCP honcho_query_conclusions failed", err);
        return toolError(formatError(err));
      }
    },
  );

  // 6. honcho_delete_conclusion
  server.registerTool(
    "honcho_delete_conclusion",
    {
      title: "Delete Honcho Conclusion",
      description:
        "Delete a Honcho conclusion by ID. Ask the user for confirmation before deleting.",
      inputSchema: z.object({
        id: z.string().describe("Conclusion ID to delete."),
        cwd: CWD_FIELD,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const resolved = await resolveToolContext(server, opts, args.cwd);
      if (!resolved.ok) return toolError(resolved.error);
      const ctx = resolved.ctx;
      const config = loadConfig({ cwd: ctx.cwd, env: ctx.env });
      const blockReason = checkNetworkConfigReady(config);
      if (blockReason) return toolError(blockReason);

      const id = args.id.trim();
      if (!id) {
        return toolError("id must not be empty");
      }
      if (!CONCLUSION_ID_RE.test(id) || id === "." || id.includes("..")) {
        return toolError("Invalid conclusion id");
      }

      try {
        const { honcho } = await createReadyClient(config, ctx.env);
        const { peer: directPeer } = makeNoEnsureHandles(
          honcho,
          "",
          config.peerName,
        );
        await directPeer
          .conclusionsOf(config.peerName)
          .delete(encodeURIComponent(id));

        logger.info("MCP honcho_delete_conclusion completed", { id });
        return toolText(`Deleted conclusion ${id}.`);
      } catch (err) {
        logger.error("MCP honcho_delete_conclusion failed", err);
        return toolError(formatError(err));
      }
    },
  );

  // 7. honcho_get_config
  server.registerTool(
    "honcho_get_config",
    {
      title: "Get Honcho Config",
      description:
        "Inspect effective Honcho configuration, masked auth status, resolved session and scopes, dashboard URL, repo-local overrides, and diagnostic warnings.",
      inputSchema: z.object({
        cwd: CWD_FIELD,
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const resolved = await resolveToolContext(server, opts, args.cwd);
      if (!resolved.ok) return toolError(resolved.error);
      const ctx = resolved.ctx;
      const config = loadConfig({
        cwd: ctx.cwd,
        env: ctx.env,
        forceRoutingCheck: true,
      });
      const diagnostics = ctx.cwdIsPluginRoot
        ? [...config.problems, pluginRootCwdWarning(ctx.cwd)]
        : config.problems;
      const invalidStrategy = diagnostics.some(
        (p) => p.code === "invalid-session-strategy" && p.severity === "error",
      );
      const skipBogusPluginSession =
        ctx.cwdIsPluginRoot &&
        !config.local.settings.sessionName &&
        config.sessionStrategy !== "per-chat";
      const sessionName =
        invalidStrategy || skipBogusPluginSession
          ? undefined
          : resolveActiveSessionName(ctx.conversationId, ctx.cwd, config);
      const scopes = ctx.cwdIsPluginRoot
        ? []
        : getSessionScopesFor(ctx.cwd, config);

      const placeholderApiKey = hasPlaceholderApiKey(config);
      const placeholderBaseUrl = hasPlaceholderBaseUrl(config);
      const invalidBaseUrl = diagnostics.some(
        (p) => p.code === "invalid-base-url",
      );
      const maskedToken =
        config.auth.source === "none"
          ? placeholderApiKey
            ? PLACEHOLDER_API_KEY
            : config.isCloud
              ? "(unset)"
              : "none (self-hosted)"
          : maskSecret(config.auth.token);
      const rawSessionDashboardUrl =
        sessionName && !placeholderBaseUrl && !invalidBaseUrl
          ? dashboardSessionUrl(config, sessionName)
          : "";

      const payload = {
        host: config.host,
        configPath: config.configPath,
        cwd: ctx.cwd,
        enabled: config.enabled,
        saveMessages: config.saveMessages,
        workspace: config.workspace,
        peerName: config.peerName,
        aiPeer: config.aiPeer,
        baseUrl: sanitizeDisplayUrl(config.baseUrl),
        dashboardUrl: sanitizeDisplayUrl(config.dashboardUrl),
        sessionStrategy: config.sessionStrategy,
        isCloud: config.isCloud,
        auth: {
          source: config.auth.source,
          summary: describeAuth(config),
          maskedToken,
          configured:
            !placeholderBaseUrl &&
            !invalidBaseUrl &&
            !placeholderApiKey &&
            (config.auth.source !== "none" || !config.isCloud),
          hasPlaceholder: placeholderApiKey || placeholderBaseUrl,
        },
        resolvedSessionName: sessionName ?? null,
        sessionNote: sessionName
          ? undefined
          : invalidStrategy
            ? "sessionStrategy is invalid; fix the invalid-session-strategy error before resolving a session."
            : ctx.cwdIsPluginRoot && config.sessionStrategy !== "per-chat"
              ? `No active session ID (pass cwd to resolve ${config.sessionStrategy} session instead of plugin directory).`
              : 'No active session ID (sessionStrategy "per-chat" requires an active conversationId).',
        scopes,
        sessionDashboardUrl: rawSessionDashboardUrl
          ? sanitizeDisplayUrl(rawSessionDashboardUrl)
          : null,
        sources: config.sources,
        local: {
          file: config.local.file,
          routingRefusedReason: config.local.routingRefusedReason,
          parseError: config.local.parseError,
          overrides: sanitizeLocalSettings(config),
        },
        warnings: diagnostics
          .filter((p) => p.severity === "warning")
          .map((p) => redactSecrets(p.message)),
        errors: diagnostics
          .filter((p) => p.severity === "error")
          .map((p) => redactSecrets(p.message)),
        problems: diagnostics.map((p) => ({
          ...p,
          message: redactSecrets(p.message),
        })),
      };

      logger.info("MCP honcho_get_config read");
      return toolText(JSON.stringify(payload, null, 2));
    },
  );

  // 8. honcho_set_config
  server.registerTool(
    "honcho_set_config",
    {
      title: "Set Honcho Config",
      description:
        "Update a global hosts.agy field (peerName, aiPeer, workspace, or sessionStrategy) in ~/.honcho/config.json without affecting sibling hosts. Changing workspace requires confirm=true. Fields pinned by a repo-local .honcho/config.json are refused. Change baseUrl using the CLI setup --base-url command instead.",
      inputSchema: z.object({
        field: z
          .enum(["peerName", "aiPeer", "workspace", "sessionStrategy"])
          .describe(
            "Global hosts.agy field to update (use CLI setup --base-url to change the server URL).",
          ),
        value: z.string().describe("New value for the field."),
        confirm: z
          .boolean()
          .optional()
          .describe(
            'Must be true to apply changes to "workspace".',
          ),
        cwd: CWD_FIELD,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const resolved = await resolveToolContext(server, opts, args.cwd);
      if (!resolved.ok) return toolError(resolved.error);
      const ctx = resolved.ctx;
      const current = loadConfig({ cwd: ctx.cwd, env: ctx.env });
      const rawValue = args.value.trim();

      if (ctx.cwdIsPluginRoot) {
        return toolError(
          `Cannot verify repo-local config pins because the MCP server is running in the plugin directory (${ctx.cwd}); pass the active project directory as cwd.`,
        );
      }
      if (current.local.file && current.local.parseError) {
        return toolError(
          `Cannot verify repo-local config pins because ${current.local.file} has a JSON parse error. Fix that file first.`,
        );
      }
      if (
        current.local.file &&
        (current.local.settings[args.field] !== undefined ||
          (args.field === "sessionStrategy" &&
            current.local.invalidSessionStrategy !== undefined &&
            current.local.invalidSessionStrategy !== null))
      ) {
        return toolError(
          `Cannot update ${args.field}: repo-local config ${current.local.file} sets "${args.field}". Edit that file directly; agy-honcho never writes repo-local .honcho/config.json.`,
        );
      }

      switch (args.field) {
        case "peerName": {
          const err = invalidHonchoName("peerName", rawValue, "peer");
          if (err) return toolError(err);
          break;
        }
        case "aiPeer": {
          const err = invalidHonchoName("aiPeer", rawValue, "peer");
          if (err) return toolError(err);
          break;
        }
        case "workspace": {
          const err = invalidHonchoName("workspace", rawValue, "workspace");
          if (err) return toolError(err);
          break;
        }
        case "sessionStrategy": {
          if (!isSessionStrategy(rawValue)) {
            return toolError(
              invalidSessionStrategyMessage(rawValue, "sessionStrategy"),
            );
          }
          break;
        }
      }

      if (args.field === "workspace" && args.confirm !== true) {
        return toolError(
          `Confirmation required before updating workspace: Changing workspace to "${rawValue}" switches your active Honcho workspace and isolates memory from existing peers and sessions. No changes were written. Ask the user for confirmation and re-run with confirm=true.`,
        );
      }

      try {
        await saveAgyHost(
          { [args.field]: rawValue } as Partial<AgyHostPatch>,
          { env: ctx.env },
        );
        const updated = loadConfig({ cwd: ctx.cwd, env: ctx.env });
        const effectiveSource = updated.sources[args.field];
        const notes: string[] = [];
        if (effectiveSource !== "global" && effectiveSource !== "default") {
          notes.push(
            `Note: effective ${args.field} is currently overridden by ${effectiveSource}.`,
          );
        }
        if (args.field === "sessionStrategy") {
          const stratErr = updated.problems.find(
            (p) =>
              p.code === "invalid-session-strategy" && p.severity === "error",
          );
          if (stratErr) {
            notes.push(`Warning: ${redactSecrets(stratErr.message)}.`);
          }
          if (updated.local.settings.sessionName) {
            notes.push(
              `Note: repo-local sessionName "${updated.local.settings.sessionName}" still overrides sessionStrategy for session naming.`,
            );
          }
        }
        const overrideNote = notes.length > 0 ? ` ${notes.join(" ")}` : "";

        logger.info("MCP honcho_set_config updated", {
          field: args.field,
        });

        return toolText(
          `Updated hosts.agy.${args.field} to "${rawValue}" in ${updated.configPath}.${overrideNote}`,
        );
      } catch (err) {
        logger.error("MCP honcho_set_config failed", err);
        return toolError(formatError(err));
      }
    },
  );

  // 9. honcho_setup
  server.registerTool(
    "honcho_setup",
    {
      title: "Setup Honcho Config",
      description:
        "Create or update hosts.agy in ~/.honcho/config.json with safe defaults and placeholder values (<YOUR_HONCHO_API_KEY>, plus <YOUR_HONCHO_BASE_URL> when self_hosted=true) without overwriting existing real credentials, existing Cloud configs, existing identity fields, or sibling hosts. Never accepts raw API keys or arbitrary server URLs.",
      inputSchema: z.object({
        workspace: z
          .string()
          .optional()
          .describe("Optional Honcho workspace identifier."),
        peer_name: z
          .string()
          .optional()
          .describe("Optional human peer identifier."),
        ai_peer: z
          .string()
          .optional()
          .describe("Optional assistant peer identifier."),
        self_hosted: z
          .boolean()
          .optional()
          .describe(
            "When true, write placeholder baseUrl (<YOUR_HONCHO_BASE_URL>) if no real baseUrl is already configured.",
          ),
        cwd: CWD_FIELD,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const resolved = await resolveToolContext(server, opts, args.cwd);
      if (!resolved.ok) return toolError(resolved.error);
      const ctx = resolved.ctx;
      const current = loadConfig({ cwd: ctx.cwd, env: ctx.env });
      const hasIdentityArgs =
        args.workspace !== undefined ||
        args.peer_name !== undefined ||
        args.ai_peer !== undefined;
      if (hasIdentityArgs && ctx.cwdIsPluginRoot) {
        return toolError(
          `Cannot verify repo-local config pins because the MCP server is running in the plugin directory (${ctx.cwd}); pass the active project directory as cwd.`,
        );
      }
      if (hasIdentityArgs && current.local.file && current.local.parseError) {
        return toolError(
          `Cannot verify repo-local config pins because ${current.local.file} has a JSON parse error. Fix that file first.`,
        );
      }
      if (current.local.file) {
        for (const [argName, field] of [
          ["workspace", "workspace"],
          ["peer_name", "peerName"],
          ["ai_peer", "aiPeer"],
        ] as const) {
          if (
            args[argName] !== undefined &&
            current.local.settings[field] !== undefined
          ) {
            return toolError(
              `Cannot set ${field} via honcho_setup: repo-local config ${current.local.file} sets "${field}". Edit that file directly; agy-honcho never writes repo-local .honcho/config.json.`,
            );
          }
        }
      }
      try {
        const result = await scaffoldAgySetup({
          env: ctx.env,
          cwd: ctx.cwd,
          workspace: args.workspace,
          peerName: args.peer_name,
          aiPeer: args.ai_peer,
          selfHosted: args.self_hosted,
          preserveExistingIdentity: true,
        });

        const nextSteps: string[] = [];
        if (ctx.cwdIsPluginRoot) {
          nextSteps.push(pluginRootCwdWarning(ctx.cwd).message);
        }
        if (result.placeholders.length > 0) {
          const fields = result.placeholders
            .map((field) =>
              field === "baseUrl"
                ? `baseUrl (${PLACEHOLDER_BASE_URL})`
                : `apiKey (${PLACEHOLDER_API_KEY})`,
            )
            .join(" and ");
          nextSteps.push(
            `Edit ${result.configPath} and replace ${fields} under hosts.agy.`,
          );
          if (result.placeholders.includes("apiKey")) {
            nextSteps.push(
              "If your self-hosted server does not require authentication, remove the apiKey field.",
            );
          }
        }
        nextSteps.push(
          "Run /honcho:status to validate the config and test communication with Honcho.",
        );

        logger.info("MCP honcho_setup completed", {
          created: result.created,
          selfHosted: result.selfHosted,
          placeholders: result.placeholders,
        });

        return toolText(JSON.stringify({ ...result, nextSteps }, null, 2));
      } catch (err) {
        logger.error("MCP honcho_setup failed", err);
        return toolError(formatError(err));
      }
    },
  );

  // 10. honcho_status
  server.registerTool(
    "honcho_status",
    {
      title: "Check Honcho Status",
      description:
        "Validate effective Honcho configuration (including placeholder detection, schema version, identifiers, and repo-local overlay checks) and test live read-only communication with the Honcho server (latency, queue status, and conclusions count).",
      inputSchema: z.object({
        cwd: CWD_FIELD,
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const resolved = await resolveToolContext(server, opts, args.cwd);
      if (!resolved.ok) return toolError(resolved.error);
      const ctx = resolved.ctx;
      const report = await collectHonchoStatus({
        cwd: ctx.cwd,
        env: ctx.env,
        conversationId: ctx.conversationId,
        cwdIsPluginRoot: ctx.cwdIsPluginRoot,
      });
      logger.info("MCP honcho_status completed", {
        configValid: report.configValid,
        connected: report.connected,
      });
      return toolText(JSON.stringify(report, null, 2));
    },
  );
}
