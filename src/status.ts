import { resolve } from "node:path";
import type { Env } from "@honcho-ai/harness-plugin-core";
import { redactSecrets } from "./chunking.js";
import {
  dashboardSessionUrl,
  describeAuth,
  getSessionScopesFor,
  hasPlaceholderBaseUrl,
  loadConfig,
  resolveHomeDir,
  resolveSessionName,
  sanitizeDisplayUrl,
} from "./config.js";
import {
  getHttpStatus,
  makeNoEnsureHandles,
  probeHoncho,
  withTimeout,
} from "./honcho-client.js";
import type { ConfigProblem, HonchoAgyConfig, SessionStrategy } from "./types.js";

export interface StatusReport {
  configValid: boolean;
  connected: boolean;
  enabled: boolean;
  latencyMs: number | null;
  configPath: string;
  cwd: string;
  workspace: string;
  endpoint: string;
  dashboardUrl: string;
  isCloud: boolean;
  auth: string;
  peers: {
    user: string;
    ai: string;
  };
  session: {
    strategy: SessionStrategy;
    resolvedName: string | null;
    scopes: string[];
    dashboardUrl: string | null;
  };
  localOverlay: {
    file: string;
    routingRefusedReason: string | null;
    parseError: string | null;
  } | null;
  queue: {
    available: boolean;
    totalWorkUnits?: number;
    completedWorkUnits?: number;
    inProgressWorkUnits?: number;
    pendingWorkUnits?: number;
    failedWorkUnits?: number;
    reason?: string;
  };
  conclusions: {
    available: boolean;
    count?: number;
    reason?: string;
  };
  problems: HonchoAgyConfig["problems"];
  error?: string;
}

function safeErrorText(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err));
}

/** Build the shared warning emitted when MCP falls back to the plugin install directory. */
export function pluginRootCwdWarning(cwd: string): ConfigProblem {
  return {
    severity: "warning",
    code: "mcp-cwd-plugin-root",
    path: cwd,
    message: `MCP server working directory is the plugin install directory (${cwd}); pass the active project directory as cwd so repo-local .honcho/config.json, scopes, and per-repo/per-directory session names resolve against your workspace.`,
  };
}

/**
 * Validate effective Honcho configuration (including placeholders, schema
 * version, identifiers, and repo-local overlay checks) and run a read-only
 * connectivity probe against the Honcho server when configuration is valid.
 */
export async function collectHonchoStatus(opts: {
  cwd: string;
  env: Env;
  home?: string;
  conversationId?: string;
  cwdIsPluginRoot?: boolean;
}): Promise<StatusReport> {
  const cwd = resolve(opts.cwd);
  const env = opts.env;
  const home = resolveHomeDir(env, opts.home);
  const config = loadConfig({ cwd, env, home, forceRoutingCheck: true });

  const conversationId = opts.conversationId?.trim() ?? "";
  const invalidStrategy = config.problems.some(
    (p) => p.code === "invalid-session-strategy" && p.severity === "error",
  );
  const fixedSession =
    config.local.settings.sessionName || config.sessionStrategy !== "per-chat";
  const skipBogusPluginSession = Boolean(
    opts.cwdIsPluginRoot &&
      !config.local.settings.sessionName &&
      config.sessionStrategy !== "per-chat",
  );
  const resolvedName =
    !invalidStrategy &&
    !skipBogusPluginSession &&
    (fixedSession || conversationId)
      ? resolveSessionName(conversationId, cwd, config)
      : null;
  const scopes = opts.cwdIsPluginRoot ? [] : getSessionScopesFor(cwd, config);
  const invalidBaseUrl = config.problems.some((p) => p.code === "invalid-base-url");
  const rawSessionUrl =
    resolvedName && !hasPlaceholderBaseUrl(config) && !invalidBaseUrl
      ? dashboardSessionUrl(config, resolvedName)
      : "";
  const sessionUrl = rawSessionUrl ? sanitizeDisplayUrl(rawSessionUrl) : null;
  const problems = config.problems.map((p) => ({
    ...p,
    message: redactSecrets(p.message),
  }));
  if (opts.cwdIsPluginRoot) {
    problems.push(pluginRootCwdWarning(cwd));
  }

  const report: StatusReport = {
    configValid: false,
    connected: false,
    enabled: config.enabled,
    latencyMs: null,
    configPath: config.configPath,
    cwd,
    workspace: config.workspace,
    endpoint: sanitizeDisplayUrl(config.baseUrl),
    dashboardUrl: sanitizeDisplayUrl(config.dashboardUrl),
    isCloud: config.isCloud,
    auth: describeAuth(config),
    peers: {
      user: config.peerName,
      ai: config.aiPeer,
    },
    session: {
      strategy: config.sessionStrategy,
      resolvedName,
      scopes,
      dashboardUrl: sessionUrl,
    },
    localOverlay: config.local.file
      ? {
          file: config.local.file,
          routingRefusedReason: config.local.routingRefusedReason,
          parseError: config.local.parseError,
        }
      : null,
    queue: { available: false },
    conclusions: { available: false },
    problems,
  };

  const fatalError = config.problems.find((p) => p.severity === "error");
  if (fatalError) {
    report.error = redactSecrets(fatalError.message);
    return report;
  }

  const placeholderKeyProblem = config.problems.find(
    (p) => p.code === "placeholder-api-key",
  );
  if (placeholderKeyProblem) {
    report.error = redactSecrets(placeholderKeyProblem.message);
    return report;
  }

  if (config.isCloud && config.auth.source === "none") {
    report.error = `Honcho cloud requires an API key; run /honcho:setup, edit ${config.configPath}, or set HONCHO_API_KEY`;
    return report;
  }

  report.configValid = true;

  if (!config.enabled) {
    report.error =
      "Honcho is disabled (enabled: false) in repo-local .honcho/config.json";
    return report;
  }

  try {
    const probe = await withTimeout(
      probeHoncho(config, { env, timeout: 10_000 }),
      10_000,
      "Honcho status check",
    );
    report.latencyMs = probe.latencyMs;
    report.connected = true;

    if (probe.queueStatus !== null) {
      report.queue = {
        available: true,
        ...probe.queueStatus,
      };
    } else if (probe.scopedKey) {
      report.queue = {
        available: false,
        reason: "unavailable (scoped key)",
      };
    } else {
      report.queue = {
        available: false,
        reason: "workspace not created yet",
      };
    }

    try {
      const ws = encodeURIComponent(config.workspace);
      const rawPage = await withTimeout(
        probe.honcho.http.post(`/v3/workspaces/${ws}/conclusions/list`, {
          body: { filters: { observed_id: config.peerName } },
          query: { page: 1, size: 1 },
        }),
        5_000,
        "Honcho conclusions.list",
      );
      const total =
        typeof rawPage === "object" &&
        rawPage !== null &&
        "total" in rawPage &&
        typeof (rawPage as { total?: unknown }).total === "number"
          ? (rawPage as { total: number }).total
          : 0;
      report.conclusions = {
        available: true,
        count: total,
      };
    } catch (err) {
      const status = getHttpStatus(err);
      if (status === 404) {
        report.conclusions = {
          available: true,
          count: 0,
        };
      } else if (status === 401 || status === 403) {
        try {
          const peerHandle = makeNoEnsureHandles(
            probe.honcho,
            "_",
            config.peerName,
          ).peer;
          const page = await withTimeout(
            peerHandle.conclusions.list({ size: 1 }),
            5_000,
            "Honcho peer.conclusions.list",
          );
          report.conclusions = {
            available: true,
            count: page.total,
          };
        } catch (err2) {
          const status2 = getHttpStatus(err2);
          report.conclusions = {
            available: false,
            reason:
              status2 === 401 || status2 === 403
                ? "unavailable (scoped key)"
                : safeErrorText(err2),
          };
        }
      } else {
        report.conclusions = {
          available: false,
          reason: safeErrorText(err),
        };
      }
    }

    return report;
  } catch (err) {
    report.connected = false;
    report.error = safeErrorText(err);
    return report;
  }
}
