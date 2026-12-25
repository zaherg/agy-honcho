import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_SCHEMA_VERSION,
  checkConfig,
  effectiveBlock,
  isCloud,
  normalizeBaseUrl,
  type ConfigFile,
  type Env,
} from "@honcho-ai/harness-plugin-core";
import { redactSecrets } from "./chunking.js";
import {
  AGY_HOST,
  DEFAULT_CLOUD_DASHBOARD_URL,
  PLACEHOLDER_API_KEY,
  PLACEHOLDER_BASE_URL,
  agyHostOnlyReader,
  describeAuth,
  getConfigPath,
  hasPlaceholderApiKey,
  invalidHonchoName,
  invalidSessionStrategyMessage,
  isPlaceholderValue,
  loadConfig,
  maskSecret,
  resolveHomeDir,
  sanitizeDisplayUrl,
  saveAgyHost,
  scaffoldAgySetup,
  validateHttpUrl,
  type AgyHostPatch,
} from "./config.js";
import { probeHoncho, withTimeout } from "./honcho-client.js";
import { importTranscripts } from "./import.js";
import { collectHonchoStatus, type StatusReport } from "./status.js";
import {
  isSessionStrategy,
  type HonchoAgyConfig,
  type HonchoAuthInfo,
  type SessionStrategy,
} from "./types.js";

export type { StatusReport };

const EXPECTED_DIST_BUNDLES = [
  "dist/hooks/session-start.js",
  "dist/hooks/stop.js",
  "dist/mcp-server.js",
  "dist/cli.js",
  "dist/package.json",
] as const;

export interface CliIO {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  stdinText?: () => Promise<string>;
  env?: Env;
  cwd?: string;
  pluginRoot?: string;
}

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  message: string;
  details?: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

const HELP_TEXT = `agy-honcho - Honcho memory CLI for Antigravity

Usage:
  cli <command> [options]

Commands:
  status [--json]
      Validate Honcho config and check connectivity, latency, workspace, auth,
      session, queue, and conclusions.

  setup [options]
      Configure hosts.agy in ~/.honcho/config.json (apiKey, peerName,
      workspace, aiPeer, baseUrl, sessionStrategy, schemaVersion).
      Without --base-url, --api-key-stdin, or HONCHO_API_KEY, creates or
      updates hosts.agy with placeholders without overwriting real credentials.
      Ambient HONCHO_API_KEY is ignored when hosts.agy already uses a real
      self-hosted baseUrl unless --base-url or --api-key-stdin is passed.
      API keys are read only from --api-key-stdin or HONCHO_API_KEY (never --api-key).
      Options:
        --base-url <url>
        --workspace <id>
        --peer <name>
        --ai-peer <name>
        --session-strategy <per-chat|per-repo|per-directory>
        --self-hosted
        --api-key-stdin
        --no-verify
        --json

  import [--dry-run] [--source <dir>] [--limit <n>] [--json]
      Import AGY transcripts into Honcho with secret redaction and deduplication.

  doctor [--json]
      Diagnose config, schema version, sibling host drift, runtimes, dist bundles,
      repo-local security, and legacy ~/.gemini/config/hooks.json hooks.

  --help, -h
      Show this help text.
`;

function defaultPluginRoot(env: Env, explicit?: string): string {
  if (explicit) return resolve(explicit);
  if (env.PLUGIN_ROOT) return resolve(env.PLUGIN_ROOT);
  const here = dirname(fileURLToPath(import.meta.url));
  // Handles both src/cli.ts and bundled dist/cli.js.
  return resolve(here, "..");
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function safeErrorText(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err));
}

interface ParsedArgs {
  flags: Record<string, string | boolean>;
  positionals: string[];
}

function parseFlagArgs(
  args: string[],
  valueFlags: Set<string>,
  boolFlags: Set<string>,
): { ok: true; parsed: ParsedArgs } | { ok: false; error: string } {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }

    if (token === "--api-key" || token.startsWith("--api-key=")) {
      return {
        ok: false,
        error:
          "--api-key is not accepted on the command line to avoid exposing secrets in argv or shell history; use --api-key-stdin or HONCHO_API_KEY",
      };
    }

    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }

    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      const name = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
      const inlineVal = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

      if (boolFlags.has(name)) {
        if (inlineVal !== undefined) {
          return { ok: false, error: `--${name} does not accept a value` };
        }
        flags[name] = true;
        continue;
      }

      if (valueFlags.has(name)) {
        if (inlineVal !== undefined) {
          flags[name] = inlineVal;
        } else {
          const next = args[i + 1];
          if (next === undefined || next.startsWith("-")) {
            return { ok: false, error: `--${name} requires a value` };
          }
          flags[name] = next;
          i += 1;
        }
        continue;
      }

      return { ok: false, error: `Unknown option: --${name}` };
    }

    if (token.startsWith("-")) {
      return { ok: false, error: `Unknown option: ${token}` };
    }

    positionals.push(token);
  }

  return { ok: true, parsed: { flags, positionals } };
}

function readRawGlobalFile(path: string): {
  exists: boolean;
  file: ConfigFile;
  parseError: string | null;
} {
  if (!existsSync(path)) {
    return { exists: false, file: {}, parseError: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        exists: true,
        file: {},
        parseError: `Expected a JSON object in ${path}`,
      };
    }
    return { exists: true, file: parsed as ConfigFile, parseError: null };
  } catch (err) {
    return {
      exists: true,
      file: {},
      parseError: redactSecrets(
        `Invalid JSON in ${path}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutable(name: "node" | "bun", env: Env, home: string): string | null {
  const pathDirs = (env.PATH ?? "").split(":").filter(Boolean);
  const standardDirs =
    name === "node"
      ? [
          join(home, ".local", "share", "vite-plus", "bin"),
          join(home, ".volta", "bin"),
          join(home, ".local", "share", "mise", "shims"),
          join(home, ".asdf", "shims"),
          join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ]
      : [
          join(home, ".bun", "bin"),
          join(home, ".local", "share", "vite-plus", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ];

  for (const dir of [...pathDirs, ...standardDirs]) {
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function handleStatus(
  args: string[],
  io: Required<CliIO>,
): Promise<number> {
  const parsed = parseFlagArgs(args, new Set(), new Set(["json"]));
  if (!parsed.ok) {
    io.stderr(`Error: ${parsed.error}\n`);
    return 1;
  }
  if (parsed.parsed.flags.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  if (parsed.parsed.positionals.length > 0) {
    io.stderr(
      `Error: Unexpected argument: ${parsed.parsed.positionals[0]}\n`,
    );
    return 1;
  }

  const jsonMode = Boolean(parsed.parsed.flags.json);
  const env = io.env;
  const cwd = resolve(io.cwd);
  const home = resolveHomeDir(env);
  const report = await collectHonchoStatus({ cwd, env, home });
  emitStatus(report, jsonMode, io);
  return report.configValid && report.connected ? 0 : 1;
}

function emitStatus(
  report: StatusReport,
  jsonMode: boolean,
  io: Required<CliIO>,
): void {
  if (jsonMode) {
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const lines: string[] = [];
  lines.push(`Config valid: ${report.configValid ? "yes" : "no"}`);
  lines.push(`Config: ${report.configPath}`);
  lines.push(`Cwd: ${report.cwd}`);
  lines.push(
    `Connection: ${
      !report.configValid || !report.enabled
        ? "skipped"
        : report.connected
          ? `connected (${report.latencyMs}ms)`
          : "failed"
    }`,
  );
  if (report.error) {
    lines.push(`Error: ${report.error}`);
  }
  lines.push(`Enabled: ${report.enabled ? "yes" : "no"}`);
  lines.push(`Endpoint: ${report.endpoint}${report.isCloud ? " (cloud)" : " (self-hosted)"}`);
  lines.push(`Dashboard: ${report.dashboardUrl}`);
  lines.push(`Workspace: ${report.workspace}`);
  lines.push(`Auth: ${report.auth}`);
  lines.push(`Peers: user=${report.peers.user}, ai=${report.peers.ai}`);
  const invalidStrategy = report.problems.some(
    (p) => p.code === "invalid-session-strategy" && p.severity === "error",
  );
  lines.push(
    invalidStrategy
      ? "Session: strategy=<invalid>, resolved=<none>"
      : `Session: strategy=${report.session.strategy}, resolved=${
          report.session.resolvedName ??
          (report.session.strategy === "per-chat"
            ? "<per-chat conversationId>"
            : "<none>")
        }`,
  );
  if (report.session.scopes.length > 0) {
    lines.push(`Scopes: ${report.session.scopes.join(", ")}`);
  }
  if (report.localOverlay) {
    lines.push(`Repo-local config: ${report.localOverlay.file}`);
    if (report.localOverlay.routingRefusedReason) {
      lines.push(`  Note: ${report.localOverlay.routingRefusedReason}`);
    }
    if (report.localOverlay.parseError) {
      lines.push(`  Error: ${report.localOverlay.parseError}`);
    }
  }
  if (report.queue.available) {
    lines.push(
      `Queue: total=${report.queue.totalWorkUnits}, pending=${report.queue.pendingWorkUnits}, in_progress=${report.queue.inProgressWorkUnits}, completed=${report.queue.completedWorkUnits}`,
    );
  } else {
    lines.push(`Queue: ${report.queue.reason ?? "unavailable"}`);
  }
  if (report.conclusions.available) {
    lines.push(`Conclusions: ${report.conclusions.count}`);
  } else {
    lines.push(`Conclusions: ${report.conclusions.reason ?? "unavailable"}`);
  }
  for (const p of report.problems) {
    lines.push(`[${p.severity}] ${p.code}: ${p.message}`);
  }
  io.stdout(`${lines.join("\n")}\n`);
}

async function handleSetup(
  args: string[],
  io: Required<CliIO>,
): Promise<number> {
  const parsed = parseFlagArgs(
    args,
    new Set([
      "base-url",
      "workspace",
      "peer",
      "ai-peer",
      "session-strategy",
    ]),
    new Set(["self-hosted", "api-key-stdin", "no-verify", "json"]),
  );
  if (!parsed.ok) {
    io.stderr(`Error: ${parsed.error}\n`);
    return 1;
  }
  const { flags, positionals } = parsed.parsed;
  if (flags.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  if (positionals.length > 0) {
    io.stderr(`Error: Unexpected argument: ${positionals[0]}\n`);
    return 1;
  }

  const jsonMode = Boolean(flags.json);
  const noVerify = Boolean(flags["no-verify"]);
  const apiKeyStdin = Boolean(flags["api-key-stdin"]);
  const selfHosted = Boolean(flags["self-hosted"]);
  const env = io.env;
  const cwd = resolve(io.cwd);
  const home = resolveHomeDir(env);

  const cfgPath = getConfigPath(env);
  const rawGlobal = readRawGlobalFile(cfgPath);
  if (rawGlobal.parseError) {
    io.stderr(`Error: ${rawGlobal.parseError}\n`);
    return 1;
  }

  const envApiKey = env.HONCHO_API_KEY?.trim();
  const hasExplicitBaseUrl = typeof flags["base-url"] === "string";

  let sessionStrategy: SessionStrategy | undefined;
  if (typeof flags["session-strategy"] === "string") {
    const trimmed = flags["session-strategy"].trim();
    if (!isSessionStrategy(trimmed)) {
      io.stderr(
        `Error: ${invalidSessionStrategyMessage(trimmed, "--session-strategy")}\n`,
      );
      return 1;
    }
    sessionStrategy = trimmed;
  }

  const globalBlock = effectiveBlock(
    rawGlobal.file,
    AGY_HOST,
    agyHostOnlyReader,
  ) as Record<string, unknown>;
  const existingGlobalBaseUrl =
    typeof globalBlock.baseUrl === "string" && globalBlock.baseUrl.trim()
      ? globalBlock.baseUrl.trim()
      : undefined;
  const existingGlobalUrlCheck =
    existingGlobalBaseUrl && !isPlaceholderValue(existingGlobalBaseUrl)
      ? validateHttpUrl("baseUrl", existingGlobalBaseUrl)
      : null;
  const existingRealSelfHosted = Boolean(
    existingGlobalUrlCheck?.ok && !isCloud(existingGlobalUrlCheck.url),
  );
  const existingGlobalStrategy = globalBlock.sessionStrategy;
  const existingInvalidStrategy =
    existingGlobalStrategy !== undefined &&
    existingGlobalStrategy !== null &&
    !(
      typeof existingGlobalStrategy === "string" &&
      isSessionStrategy(existingGlobalStrategy.trim())
    );

  if (
    selfHosted &&
    !hasExplicitBaseUrl &&
    (apiKeyStdin || Boolean(envApiKey)) &&
    !existingRealSelfHosted
  ) {
    io.stderr("Error: --self-hosted with credentials requires --base-url <url>\n");
    return 1;
  }

  if (
    !hasExplicitBaseUrl &&
    !apiKeyStdin &&
    (!envApiKey || existingRealSelfHosted)
  ) {
    if (sessionStrategy === undefined && existingInvalidStrategy) {
      io.stderr(
        `Error: ${invalidSessionStrategyMessage(
          typeof existingGlobalStrategy === "string"
            ? existingGlobalStrategy
            : "<non-string>",
          cfgPath,
        )}. Pass --session-strategy <per-chat|per-repo|per-directory> to fix it.\n`,
      );
      return 1;
    }
    try {
      const result = await scaffoldAgySetup({
        env,
        cwd,
        home,
        path: cfgPath,
        workspace: typeof flags.workspace === "string" ? flags.workspace : undefined,
        peerName: typeof flags.peer === "string" ? flags.peer : undefined,
        aiPeer: typeof flags["ai-peer"] === "string" ? flags["ai-peer"] : undefined,
        sessionStrategy,
        selfHosted: selfHosted ? true : undefined,
      });

      const nextSteps: string[] = [];
      if (Boolean(envApiKey) && existingRealSelfHosted) {
        nextSteps.push(
          "Ignored ambient HONCHO_API_KEY because hosts.agy already uses a self-hosted baseUrl; pass --base-url <url> or --api-key-stdin to update credentials.",
        );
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
          `Edit ${result.configPath} and replace ${fields} under hosts.${AGY_HOST}.`,
        );
        if (result.placeholders.includes("apiKey")) {
          nextSteps.push(
            "If your self-hosted server does not require authentication, remove the apiKey field.",
          );
        }
      }
      nextSteps.push(
        "Run `./scripts/run-js.sh ./dist/cli.js status` (or `/honcho:status` in agy) to validate the config and test communication with Honcho.",
      );

      const safeResult = {
        ...result,
        baseUrl: sanitizeDisplayUrl(result.baseUrl),
      };
      if (jsonMode) {
        io.stdout(
          `${JSON.stringify({ ok: true, ...safeResult, nextSteps }, null, 2)}\n`,
        );
      } else {
        const action = safeResult.created ? "Created" : "Updated";
        const lines = [
          `${action} hosts.${AGY_HOST} in ${safeResult.configPath}`,
          `Endpoint: ${safeResult.baseUrl}`,
          `Workspace: ${safeResult.workspace}`,
          `Peers: user=${safeResult.peerName}, ai=${safeResult.aiPeer}`,
          `Session strategy: ${safeResult.sessionStrategy}`,
          ...nextSteps,
        ];
        io.stdout(`${lines.join("\n")}\n`);
      }
      return 0;
    } catch (err) {
      io.stderr(`Error: ${safeErrorText(err)}\n`);
      return 1;
    }
  }

  if (sessionStrategy === undefined && existingInvalidStrategy) {
    io.stderr(
      `Error: ${invalidSessionStrategyMessage(
        typeof existingGlobalStrategy === "string"
          ? existingGlobalStrategy
          : "<non-string>",
        cfgPath,
      )}. Pass --session-strategy <per-chat|per-repo|per-directory> to fix it.\n`,
    );
    return 1;
  }

  const patch: Partial<AgyHostPatch> = {};

  if (typeof flags["base-url"] === "string") {
    const res = validateHttpUrl("baseUrl", flags["base-url"]);
    if (!res.ok) {
      io.stderr(`Error: ${res.error}\n`);
      return 1;
    }
    patch.baseUrl = res.url;
  }

  if (typeof flags.workspace === "string") {
    const err = invalidHonchoName("workspace", flags.workspace, "workspace");
    if (err) {
      io.stderr(`Error: ${err}\n`);
      return 1;
    }
    patch.workspace = flags.workspace.trim();
  }

  if (typeof flags.peer === "string") {
    const err = invalidHonchoName("peerName", flags.peer, "peer");
    if (err) {
      io.stderr(`Error: ${err}\n`);
      return 1;
    }
    patch.peerName = flags.peer.trim();
  }

  if (typeof flags["ai-peer"] === "string") {
    const err = invalidHonchoName("aiPeer", flags["ai-peer"], "peer");
    if (err) {
      io.stderr(`Error: ${err}\n`);
      return 1;
    }
    patch.aiPeer = flags["ai-peer"].trim();
  }

  if (sessionStrategy !== undefined) {
    patch.sessionStrategy = sessionStrategy;
  }

  let providedApiKey: string | undefined;
  let apiKeySource: "apiKey" | "env" | undefined;
  if (apiKeyStdin) {
    const rawKey = (await io.stdinText()).trim();
    if (!rawKey) {
      io.stderr("Error: --api-key-stdin was set, but stdin was empty\n");
      return 1;
    }
    if (isPlaceholderValue(rawKey)) {
      io.stderr(
        "Error: --api-key-stdin received a placeholder value; pass your real Honcho API key\n",
      );
      return 1;
    }
    providedApiKey = rawKey;
    apiKeySource = "apiKey";
    patch.apiKey = rawKey;
  } else if (env.HONCHO_API_KEY && env.HONCHO_API_KEY.trim()) {
    const rawEnvKey = env.HONCHO_API_KEY.trim();
    if (isPlaceholderValue(rawEnvKey)) {
      io.stderr(
        "Error: HONCHO_API_KEY contains a placeholder value; export your real Honcho API key or unset HONCHO_API_KEY\n",
      );
      return 1;
    }
    providedApiKey = rawEnvKey;
    apiKeySource = "env";
    patch.apiKey = providedApiKey;
  }

  // Resolve baseline from global hosts.agy only so repo-local configs and ambient HONCHO_* overrides never skew global setup.
  const baselineEnv: Env = {
    HOME: env.HOME,
    USERPROFILE: env.USERPROFILE,
    USER: env.USER,
    USERNAME: env.USERNAME,
    HONCHO_CONFIG_PATH: env.HONCHO_CONFIG_PATH,
  };
  const current = loadConfig({ cwd: home, env: baselineEnv, home });
  const targetBaseUrl = patch.baseUrl ?? current.baseUrl;
  if (isPlaceholderValue(targetBaseUrl)) {
    io.stderr(
      `Error: baseUrl is still a placeholder (${sanitizeDisplayUrl(targetBaseUrl)}); pass --base-url <url> (or --base-url https://api.honcho.dev for Honcho Cloud)\n`,
    );
    return 1;
  }
  const targetUrlCheck = validateHttpUrl("baseUrl", targetBaseUrl);
  if (!targetUrlCheck.ok) {
    io.stderr(`Error: ${targetUrlCheck.error}\n`);
    return 1;
  }
  const normalizedTargetBaseUrl = targetUrlCheck.url;
  const targetCloud = isCloud(normalizedTargetBaseUrl);
  const currentUrlCheck = !isPlaceholderValue(current.baseUrl)
    ? validateHttpUrl("baseUrl", current.baseUrl)
    : null;
  const serverChanged =
    patch.baseUrl !== undefined &&
    (!currentUrlCheck?.ok ||
      normalizeBaseUrl(patch.baseUrl) !== currentUrlCheck.url);

  let candidateProblems = current.problems;
  const globalApiKeyRaw = rawGlobal.file.hosts?.[AGY_HOST]?.apiKey;
  if (
    !providedApiKey &&
    !targetCloud &&
    typeof globalApiKeyRaw === "string" &&
    isPlaceholderValue(globalApiKeyRaw)
  ) {
    patch.apiKey = undefined;
    candidateProblems = current.problems.filter(
      (p) => p.code !== "placeholder-api-key",
    );
  }

  let candidateAuth: HonchoAuthInfo;
  if (providedApiKey && apiKeySource) {
    candidateAuth = { source: apiKeySource, token: providedApiKey };
  } else if (serverChanged) {
    candidateAuth = { source: "none" };
  } else {
    candidateAuth = current.auth;
  }

  const candidateConfig: HonchoAgyConfig = {
    ...current,
    baseUrl: normalizedTargetBaseUrl,
    dashboardUrl: serverChanged
      ? targetCloud
        ? DEFAULT_CLOUD_DASHBOARD_URL
        : normalizedTargetBaseUrl
      : current.dashboardUrl,
    workspace: patch.workspace ?? current.workspace,
    peerName: patch.peerName ?? current.peerName,
    aiPeer: patch.aiPeer ?? current.aiPeer,
    sessionStrategy: patch.sessionStrategy ?? current.sessionStrategy,
    isCloud: targetCloud,
    auth: candidateAuth,
    problems: candidateProblems,
  };

  let verified = false;
  let latencyMs: number | null = null;

  if (!noVerify) {
    if (candidateConfig.isCloud && candidateConfig.auth.source === "none") {
      io.stderr(
        "Error: Honcho cloud requires an API key. Pass --api-key-stdin or set HONCHO_API_KEY (or use --no-verify).\n",
      );
      return 1;
    }

    try {
      const probe = await withTimeout(
        probeHoncho(candidateConfig, { env, timeout: 10_000 }),
        10_000,
        "Honcho setup verification",
      );
      latencyMs = probe.latencyMs;
      verified = true;
    } catch (err) {
      io.stderr(
        `Error: Honcho connectivity check failed: ${safeErrorText(err)}\n`,
      );
      return 1;
    }
  }

  try {
    await saveAgyHost(patch, { env, path: cfgPath });
  } catch (err) {
    io.stderr(`Error: Could not save configuration: ${safeErrorText(err)}\n`);
    return 1;
  }

  const savedResult = {
    ok: true,
    configPath: cfgPath,
    host: AGY_HOST,
    verified,
    latencyMs,
    workspace: candidateConfig.workspace,
    baseUrl: sanitizeDisplayUrl(candidateConfig.baseUrl),
    dashboardUrl: sanitizeDisplayUrl(candidateConfig.dashboardUrl),
    peerName: candidateConfig.peerName,
    aiPeer: candidateConfig.aiPeer,
    sessionStrategy: candidateConfig.sessionStrategy,
    auth: describeAuth(candidateConfig),
    apiKeyMasked: providedApiKey ? maskSecret(providedApiKey) : undefined,
  };

  if (jsonMode) {
    io.stdout(`${JSON.stringify(savedResult, null, 2)}\n`);
  } else {
    io.stdout(
      [
        `Saved hosts.${AGY_HOST} in ${cfgPath}`,
        `Endpoint: ${savedResult.baseUrl}`,
        `Workspace: ${savedResult.workspace}`,
        `Peers: user=${savedResult.peerName}, ai=${savedResult.aiPeer}`,
        `Session strategy: ${savedResult.sessionStrategy}`,
        `Auth: ${savedResult.auth}`,
        verified
          ? `Connectivity: verified (${latencyMs}ms)`
          : "Connectivity: skipped (--no-verify)",
      ].join("\n") + "\n",
    );
  }
  return 0;
}

async function handleImport(
  args: string[],
  io: Required<CliIO>,
): Promise<number> {
  const parsed = parseFlagArgs(
    args,
    new Set(["source", "limit"]),
    new Set(["dry-run", "json"]),
  );
  if (!parsed.ok) {
    io.stderr(`Error: ${parsed.error}\n`);
    return 1;
  }
  const { flags, positionals } = parsed.parsed;
  if (flags.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  if (positionals.length > 0) {
    io.stderr(`Error: Unexpected argument: ${positionals[0]}\n`);
    return 1;
  }

  let limit: number | undefined;
  if (typeof flags.limit === "string") {
    const num = Number(flags.limit);
    if (!Number.isInteger(num) || num < 1) {
      io.stderr("Error: --limit must be a positive integer\n");
      return 1;
    }
    limit = num;
  }

  const dryRun = Boolean(flags["dry-run"]);
  const jsonMode = Boolean(flags.json);
  const source = typeof flags.source === "string" ? flags.source : undefined;

  const summary = await importTranscripts({
    dryRun,
    source,
    limit,
    cwd: io.cwd,
    env: io.env,
  });

  if (jsonMode) {
    io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    const plannedCount = summary.entries.filter(
      (e) => e.status === "dry-run",
    ).length;
    const lines: string[] = [];
    if (summary.dryRun) {
      lines.push(
        `Dry run: scanned=${summary.scanned}, ready=${plannedCount}, skipped=${summary.skipped}, errors=${summary.errors.length}`,
      );
    } else {
      lines.push(
        `Import: scanned=${summary.scanned}, imported=${summary.imported}, skipped=${summary.skipped}, messagesUploaded=${summary.messagesUploaded}, errors=${summary.errors.length}`,
      );
    }
    for (const err of summary.errors) {
      lines.push(`Error: ${err}`);
    }
    io.stdout(`${lines.join("\n")}\n`);
  }

  return summary.errors.length > 0 ? 1 : 0;
}

async function handleDoctor(
  args: string[],
  io: Required<CliIO>,
): Promise<number> {
  const parsed = parseFlagArgs(args, new Set(), new Set(["json"]));
  if (!parsed.ok) {
    io.stderr(`Error: ${parsed.error}\n`);
    return 1;
  }
  if (parsed.parsed.flags.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  if (parsed.parsed.positionals.length > 0) {
    io.stderr(
      `Error: Unexpected argument: ${parsed.parsed.positionals[0]}\n`,
    );
    return 1;
  }

  const jsonMode = Boolean(parsed.parsed.flags.json);
  const env = io.env;
  const cwd = resolve(io.cwd);
  const home = resolveHomeDir(env);
  const cfgPath = getConfigPath(env);
  const rawGlobal = readRawGlobalFile(cfgPath);
  const config = loadConfig({ cwd, env, home, forceRoutingCheck: true });

  const checks: DoctorCheck[] = [];

  if (rawGlobal.parseError) {
    checks.push({
      name: "config-file",
      status: "fail",
      message: rawGlobal.parseError,
      details: { path: cfgPath },
    });
  } else if (!rawGlobal.exists) {
    checks.push({
      name: "config-file",
      status: "warn",
      message: `Global config file does not exist yet: ${cfgPath}`,
      details: { path: cfgPath },
    });
  } else {
    const topSchema = rawGlobal.file.schemaVersion;
    const hostSchema = rawGlobal.file.hosts?.[AGY_HOST]?.schemaVersion;
    const newerTop =
      typeof topSchema === "number" && topSchema > CONFIG_SCHEMA_VERSION;
    const newerHost =
      typeof hostSchema === "number" && hostSchema > CONFIG_SCHEMA_VERSION;

    if (newerTop || newerHost) {
      checks.push({
        name: "config-file",
        status: "fail",
        message: `Config schema version is newer than supported version ${CONFIG_SCHEMA_VERSION}`,
        details: { path: cfgPath, topSchema, hostSchema },
      });
    } else {
      checks.push({
        name: "config-file",
        status: "ok",
        message: `Valid global config at ${cfgPath}`,
        details: { path: cfgPath, topSchema, hostSchema },
      });
    }
  }

  const nameErrors = config.problems.filter((p) => p.code === "invalid-name");
  if (nameErrors.length > 0) {
    checks.push({
      name: "names",
      status: "fail",
      message: nameErrors.map((p) => p.message).join("; "),
    });
  } else {
    checks.push({
      name: "names",
      status: "ok",
      message: `Valid Honcho identifiers (workspace=${config.workspace}, peerName=${config.peerName}, aiPeer=${config.aiPeer})`,
    });
  }

  const driftIssues = rawGlobal.parseError ? [] : checkConfig(rawGlobal.file);
  const hostConflicts = driftIssues.filter((i) => i.path === "hosts");
  if (hostConflicts.length > 0) {
    checks.push({
      name: "sibling-hosts",
      status: "warn",
      message: hostConflicts.map((i) => i.message).join("; "),
    });
  } else {
    checks.push({
      name: "sibling-hosts",
      status: "ok",
      message: "No sibling host peerName drift detected",
    });
  }

  const ignoredKeys = config.problems.filter((p) => p.code === "ignored-host-key");
  const deprecatedEnv = config.problems.filter((p) => p.code === "deprecated-env");
  if (ignoredKeys.length > 0 || deprecatedEnv.length > 0) {
    checks.push({
      name: "schema-keys",
      status: "warn",
      message: [...ignoredKeys, ...deprecatedEnv].map((p) => p.message).join("; "),
    });
  } else {
    checks.push({
      name: "schema-keys",
      status: "ok",
      message: `hosts.${AGY_HOST} supports apiKey, peerName, workspace, aiPeer, baseUrl, sessionStrategy, and schemaVersion`,
    });
  }

  const strategyErrors = config.problems.filter(
    (p) => p.code === "invalid-session-strategy" && p.severity === "error",
  );
  const strategyWarnings = config.problems.filter(
    (p) => p.code === "invalid-session-strategy" && p.severity === "warning",
  );
  if (strategyErrors.length > 0) {
    checks.push({
      name: "session-strategy",
      status: "fail",
      message: strategyErrors.map((p) => p.message).join("; "),
    });
  } else if (strategyWarnings.length > 0) {
    checks.push({
      name: "session-strategy",
      status: "warn",
      message: `Session strategy: ${config.sessionStrategy} (source: ${config.sources.sessionStrategy}); shadowed warning: ${strategyWarnings.map((p) => p.message).join("; ")}`,
    });
  } else {
    checks.push({
      name: "session-strategy",
      status: "ok",
      message: `Session strategy: ${config.sessionStrategy} (source: ${config.sources.sessionStrategy})`,
    });
  }

  const baseUrlError = config.problems.find(
    (p) => p.code === "placeholder-base-url" || p.code === "invalid-base-url",
  );
  const safeBaseUrl = sanitizeDisplayUrl(config.baseUrl);
  if (baseUrlError) {
    checks.push({
      name: "endpoint",
      status: "fail",
      message: baseUrlError.message,
      details: { baseUrl: safeBaseUrl },
    });
  } else {
    checks.push({
      name: "endpoint",
      status: "ok",
      message: `Endpoint: ${safeBaseUrl}`,
      details: { baseUrl: safeBaseUrl, isCloud: config.isCloud },
    });
  }

  if (hasPlaceholderApiKey(config)) {
    checks.push({
      name: "auth",
      status: "warn",
      message: `apiKey still contains placeholder ${PLACEHOLDER_API_KEY} in ${cfgPath}; replace it with your Honcho API key (or remove apiKey for self-hosted no-auth)`,
      details: { summary: describeAuth(config) },
    });
  } else if (config.isCloud && config.auth.source === "none") {
    checks.push({
      name: "auth",
      status: "warn",
      message: `Cloud endpoint ${safeBaseUrl} has no configured API key`,
      details: { summary: describeAuth(config) },
    });
  } else {
    checks.push({
      name: "auth",
      status: "ok",
      message: `Auth mode: ${describeAuth(config)}`,
    });
  }

  if (config.local.file) {
    if (config.local.parseError) {
      checks.push({
        name: "local-config",
        status: "fail",
        message: config.local.parseError,
        details: { file: config.local.file },
      });
    } else if (config.local.routingRefusedReason) {
      checks.push({
        name: "local-config",
        status: "warn",
        message: config.local.routingRefusedReason,
        details: { file: config.local.file },
      });
    } else {
      checks.push({
        name: "local-config",
        status: "ok",
        message: `Repo-local config trusted: ${config.local.file}`,
        details: { file: config.local.file },
      });
    }
  } else {
    checks.push({
      name: "local-config",
      status: "ok",
      message: "No repo-local .honcho/config.json overlay active",
    });
  }

  const nodeBin = findExecutable("node", env, home);
  const bunBin = findExecutable("bun", env, home);
  if (!nodeBin && !bunBin) {
    checks.push({
      name: "runtime",
      status: "fail",
      message: "Neither node nor bun runtime found in PATH or standard directories",
    });
  } else {
    checks.push({
      name: "runtime",
      status: "ok",
      message: `Runtime available (${[nodeBin ? `node=${nodeBin}` : null, bunBin ? `bun=${bunBin}` : null].filter(Boolean).join(", ")})`,
      details: { node: nodeBin, bun: bunBin },
    });
  }

  const pluginRoot = io.pluginRoot;
  const missingBundles = EXPECTED_DIST_BUNDLES.filter(
    (rel) => !existsSync(join(pluginRoot, rel)),
  );
  if (missingBundles.length > 0) {
    checks.push({
      name: "dist-bundles",
      status: "warn",
      message: `Missing built bundles in ${join(pluginRoot, "dist")}: ${missingBundles.join(", ")}. Run bun run build.`,
      details: { pluginRoot, missing: missingBundles },
    });
  } else {
    checks.push({
      name: "dist-bundles",
      status: "ok",
      message: `All ${EXPECTED_DIST_BUNDLES.length} dist/ bundles present`,
      details: { pluginRoot },
    });
  }

  const agyConfigDir = env.AGY_CONFIG_DIR
    ? resolve(env.AGY_CONFIG_DIR)
    : join(home, ".gemini", "config");
  const legacyHooksPath = join(agyConfigDir, "hooks.json");
  let legacyDetected = false;
  if (existsSync(legacyHooksPath)) {
    try {
      const content = readFileSync(legacyHooksPath, "utf8");
      if (/honcho-memory/i.test(content)) {
        legacyDetected = true;
      }
    } catch {
      // Read-only check; ignore unreadable hooks.json.
    }
  }
  if (legacyDetected) {
    checks.push({
      name: "legacy-hooks",
      status: "warn",
      message: `Legacy manual honcho-memory hook detected in ${legacyHooksPath}; remove it after installing the Honcho plugin to prevent duplicate hook runs`,
      details: { path: legacyHooksPath },
    });
  } else {
    checks.push({
      name: "legacy-hooks",
      status: "ok",
      message: `No legacy manual honcho-memory hook found in ${legacyHooksPath}`,
      details: { path: legacyHooksPath },
    });
  }

  const sanitizedChecks = checks.map((c) => ({
    ...c,
    message: redactSecrets(c.message),
    ...(c.details
      ? {
          details: Object.fromEntries(
            Object.entries(c.details).map(([k, v]) => [
              k,
              typeof v === "string"
                ? k === "baseUrl"
                  ? sanitizeDisplayUrl(v)
                  : redactSecrets(v)
                : v,
            ]),
          ),
        }
      : {}),
  }));
  const hasFailure = sanitizedChecks.some((c) => c.status === "fail");
  const report: DoctorReport = {
    ok: !hasFailure,
    checks: sanitizedChecks,
  };

  if (jsonMode) {
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const lines = sanitizedChecks.map(
      (c) => `[${c.status.toUpperCase()}] ${c.name}: ${c.message}`,
    );
    io.stdout(`${lines.join("\n")}\n`);
  }

  return hasFailure ? 1 : 0;
}

/** Run the `agy-honcho` CLI with the given argv and return an exit code. */
export async function runCli(argv: string[], rawIo: CliIO = {}): Promise<number> {
  const env = rawIo.env ?? process.env;
  const io: Required<CliIO> = {
    stdout: rawIo.stdout ?? ((text) => process.stdout.write(text)),
    stderr: rawIo.stderr ?? ((text) => process.stderr.write(text)),
    stdinText: rawIo.stdinText ?? readProcessStdin,
    env,
    cwd: rawIo.cwd ?? process.cwd(),
    pluginRoot: defaultPluginRoot(env, rawIo.pluginRoot),
  };

  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const [subcommand, ...rest] = argv;
  switch (subcommand) {
    case "status":
      return handleStatus(rest, io);
    case "setup":
      return handleSetup(rest, io);
    case "import":
      return handleImport(rest, io);
    case "doctor":
      return handleDoctor(rest, io);
    default:
      io.stderr(`Error: Unknown command "${subcommand}". Run --help for usage.\n`);
      return 1;
  }
}
