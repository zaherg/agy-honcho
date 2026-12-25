import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_BASE_URL,
  checkConfig,
  configPath,
  effectiveBlock,
  isCloud,
  normalizeBaseUrl,
  saveHost,
  suggestPeerName,
  type ConfigFile,
  type Env,
  type HostConfig,
  type LegacyReader,
} from "@honcho-ai/harness-plugin-core";
import { redactSecrets } from "./chunking.js";
import { getSessionScopes, sanitizeSessionPart } from "./git.js";
import {
  canonicalPath,
  loadLocalContext,
  projectScopeDir,
  sharedSessionName,
} from "./local-config.js";
import {
  SESSION_STRATEGIES,
  isSessionStrategy,
  type ConfigProblem,
  type HonchoAgyConfig,
  type HonchoAuthInfo,
  type SessionStrategy,
  type SettingSource,
} from "./types.js";

export const AGY_HOST = "agy" as const;
export const DEFAULT_CLOUD_DASHBOARD_URL = "https://app.honcho.dev";
export const PLACEHOLDER_API_KEY = "<YOUR_HONCHO_API_KEY>";
export const PLACEHOLDER_BASE_URL = "<YOUR_HONCHO_BASE_URL>";

const HONCHO_NAME_RE = /^[a-zA-Z0-9_-]+$/;
const PLACEHOLDER_RE = /^<[^<>]+>$/;

/**
 * Keys ignored in global `hosts.agy` because `hosts.agy` holds only `apiKey`,
 * `peerName`, `workspace`, `aiPeer`, `baseUrl`, `sessionStrategy`, and
 * `schemaVersion`.
 */
export const DEAD_AGY_HOST_KEYS = [
  "enabled",
  "sessions",
  "saveMessages",
  "timeoutMs",
  "injection",
  "tools",
  "oauthClientId",
  "logging",
  "reasoningLevel",
  "dashboardUrl",
] as const;

export type AgyHostPatch = HostConfig & {
  sessionStrategy?: SessionStrategy;
};

export interface ScaffoldSetupOptions {
  env?: Env;
  cwd?: string;
  home?: string;
  path?: string;
  workspace?: string;
  peerName?: string;
  aiPeer?: string;
  sessionStrategy?: SessionStrategy;
  selfHosted?: boolean;
  preserveExistingIdentity?: boolean;
}

export interface ScaffoldSetupResult {
  configPath: string;
  host: typeof AGY_HOST;
  created: boolean;
  updated: boolean;
  selfHosted: boolean;
  workspace: string;
  peerName: string;
  aiPeer: string;
  sessionStrategy: SessionStrategy;
  baseUrl: string;
  placeholders: Array<"apiKey" | "baseUrl">;
  preservedApiKey: boolean;
  preservedBaseUrl: boolean;
}

export interface LoadConfigOptions {
  cwd?: string;
  env?: Env;
  home?: string;
  forceRoutingCheck?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Host-only reader passed to `@honcho-ai/harness-plugin-core` so unmarked
 * `hosts.agy` blocks keep their own keys while never inheriting legacy
 * top-level settings from `~/.honcho/config.json`.
 */
export const agyHostOnlyReader: LegacyReader = (file, host) => {
  const hosts = isPlainObject(file.hosts) ? file.hosts : {};
  const block =
    Object.hasOwn(hosts, host) && isPlainObject(hosts[host]) ? hosts[host] : {};
  return {
    apiKey: nonEmptyStr(block.apiKey),
    peerName: nonEmptyStr(block.peerName),
    workspace: nonEmptyStr(block.workspace),
    aiPeer: nonEmptyStr(block.aiPeer),
    baseUrl: nonEmptyStr(block.baseUrl),
  };
};

function sanitizeInferredPeerName(raw: unknown): string | undefined {
  const trimmed = nonEmptyStr(raw);
  if (!trimmed) return undefined;
  const cleaned = trimmed
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 200)
    .replace(/-+$/g, "");
  return cleaned || undefined;
}

function defaultOsUsername(env: Env): string {
  const envCandidate =
    sanitizeInferredPeerName(env.USER) ??
    sanitizeInferredPeerName(env.USERNAME);
  if (envCandidate) return envCandidate;
  try {
    const infoCandidate = sanitizeInferredPeerName(userInfo().username);
    if (infoCandidate) return infoCandidate;
  } catch {
    // Ignore passwd lookup failures in minimal environments.
  }
  return "user";
}

function normalizeHttpBaseUrl(raw: string): string {
  return normalizeBaseUrl(
    raw.trim().replace(/^https?:\/\//i, (scheme) => scheme.toLowerCase()),
  );
}

/** Resolve the user home directory, falling back when env values are empty or whitespace. */
export function resolveHomeDir(env: Env = process.env, explicitHome?: string): string {
  return (
    nonEmptyStr(explicitHome) ??
    nonEmptyStr(env.HOME) ??
    nonEmptyStr(env.USERPROFILE) ??
    homedir()
  );
}

function inspectRawConfigFile(path: string): {
  file: ConfigFile;
  parseError: string | null;
} {
  if (!existsSync(path)) {
    return { file: {}, parseError: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!isPlainObject(parsed)) {
      return {
        file: {},
        parseError: `Expected a JSON object in ${path}`,
      };
    }
    return { file: parsed as ConfigFile, parseError: null };
  } catch (err) {
    return {
      file: {},
      parseError: redactSecrets(
        `Invalid JSON in ${path}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  }
}

function pickFromCascade<T>(
  envVal: T | undefined,
  localVal: T | undefined,
  globalVal: T | undefined,
  defaultVal: T,
): { value: T; source: SettingSource } {
  if (envVal !== undefined) return { value: envVal, source: "env" };
  if (localVal !== undefined) return { value: localVal, source: "local" };
  if (globalVal !== undefined) return { value: globalVal, source: "global" };
  return { value: defaultVal, source: "default" };
}

/** Return the global Honcho config path (`HONCHO_CONFIG_PATH` or `~/.honcho/config.json`). */
export function getConfigPath(env: Env = process.env): string {
  return configPath(env);
}

/** Read and return the global `~/.honcho/config.json` object (or `{}`). */
export function loadGlobalConfig(opts: { env?: Env } = {}): ConfigFile {
  const path = getConfigPath(opts.env ?? process.env);
  return inspectRawConfigFile(path).file;
}

/**
 * Validate a Honcho identifier (`workspace`, `peerName`, `aiPeer`, `sessionName`,
 * or `scope`) against the SDK's `[A-Za-z0-9_-]` rules. Returns `null` if valid.
 */
export function invalidHonchoName(
  field: string,
  value: string,
  kind: "workspace" | "peer" | "session" | "scope" = "session",
): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return `${field} must not be empty`;
  }
  const maxLen = kind === "scope" ? 506 : 512;
  if (trimmed.length > maxLen) {
    return `${field} must be at most ${maxLen} characters`;
  }
  if (kind === "scope" && trimmed.startsWith("scope.")) {
    return `${field} must not start with reserved prefix "scope."`;
  }
  if (!HONCHO_NAME_RE.test(trimmed)) {
    return `${field} may only contain letters, numbers, underscores, and hyphens`;
  }
  return null;
}

/** Return true when `value` is a known or angle-bracketed placeholder string. */
export function isPlaceholderValue(value: string | undefined): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return (
    trimmed === PLACEHOLDER_API_KEY ||
    trimmed === PLACEHOLDER_BASE_URL ||
    PLACEHOLDER_RE.test(trimmed)
  );
}

/** Return true when resolved config diagnostics flag a placeholder API key. */
export function hasPlaceholderApiKey(
  config: Pick<HonchoAgyConfig, "problems">,
): boolean {
  return config.problems.some((p) => p.code === "placeholder-api-key");
}

/** Return true when resolved config diagnostics flag a placeholder base URL. */
export function hasPlaceholderBaseUrl(
  config: Pick<HonchoAgyConfig, "problems">,
): boolean {
  return config.problems.some((p) => p.code === "placeholder-base-url");
}

/** Validate and normalize an HTTP or HTTPS URL string. */
export function validateHttpUrl(
  field: string,
  raw: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: `${field} must not be empty` };
  }
  const lower = trimmed.toLowerCase();
  if (trimmed.includes("://")) {
    if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
      return {
        ok: false,
        error: `${field} must use http:// or https://`,
      };
    }
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    const colonIdx = trimmed.indexOf(":");
    const beforeColon = lower.slice(0, colonIdx);
    const afterColon = trimmed.slice(colonIdx + 1);
    // Reject non-HTTP schemes like javascript:, file:, or http:host (missing //),
    // while allowing schemeless host:port and host:port/path.
    if (!/^\d+(?:[/?#]|$)/.test(afterColon)) {
      return {
        ok: false,
        error:
          beforeColon === "localhost"
            ? `${field} is not a valid HTTP(S) URL`
            : `${field} must use http:// or https://`,
      };
    }
  }

  const normalized = normalizeHttpBaseUrl(trimmed);
  try {
    const parsed = new URL(normalized);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.hostname
    ) {
      return { ok: false, error: `${field} is not a valid HTTP(S) URL` };
    }
    return { ok: true, url: normalized };
  } catch {
    return { ok: false, error: `${field} is not a valid HTTP(S) URL` };
  }
}

const SAFE_STRATEGY_TOKEN_RE = /^[a-z][a-z0-9._-]{0,23}$/;
const SECRET_PREFIX_RE =
  /^(?:hch-|sk-|pk-|gh[pousr]_|github_pat_|glpat-|xox|aiza|akia|asia|eyj)/i;
const HEX_TOKEN_RE = /^[0-9a-f]{16,}$/;
const SENSITIVE_URL_PARAM_RE =
  /^(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|auth|key)$/i;
const SENSITIVE_HASH_PARAM_RE =
  /(^|[#&?])(api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|auth|key)=([^&]+)/gi;
const HIERARCHICAL_URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const OPAQUE_NON_CRED_SCHEME_RE =
  /^(?:mailto|sip|sips|acct|data|urn|tel|xmpp|news):/i;

/** Canonicalize a path via nearest-existing-ancestor `realpathSync.native` resolution. */
export function safeRealpath(p: string): string {
  return canonicalPath(p);
}

function isExistingDir(p: string): boolean {
  if (!p || p.includes("\0")) return false;
  try {
    return statSync(resolve(p)).isDirectory();
  } catch {
    return false;
  }
}

function isPathInside(candidate: string, baseDir: string): boolean {
  const rel = relative(baseDir, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/** Return true when `candidate` is `PLUGIN_ROOT` or a subdirectory inside it. */
export function isInsidePluginRoot(candidate: string, env: Env): boolean {
  const pluginRoot = nonEmptyStr(env.PLUGIN_ROOT);
  if (!pluginRoot) return false;
  return isPathInside(safeRealpath(candidate), safeRealpath(pluginRoot));
}

function sanitizeParsedUrl(
  parsed: URL,
  original: string,
  stripTrailingSlash: boolean,
): string | null {
  let mutated = false;
  if (parsed.username || parsed.password) {
    parsed.username = "";
    parsed.password = "";
    mutated = true;
  }
  if (HIERARCHICAL_URL_SCHEME_RE.test(original) || Boolean(parsed.hostname)) {
    if (parsed.search) {
      const sensitiveKeys = new Set<string>();
      for (const key of parsed.searchParams.keys()) {
        if (SENSITIVE_URL_PARAM_RE.test(key)) {
          sensitiveKeys.add(key);
        }
      }
      for (const key of sensitiveKeys) {
        parsed.searchParams.set(key, "REDACTED");
        mutated = true;
      }
    }
    if (parsed.hash) {
      const nextHash = parsed.hash.replace(
        SENSITIVE_HASH_PARAM_RE,
        "$1$2=REDACTED",
      );
      if (nextHash !== parsed.hash) {
        parsed.hash = nextHash;
        mutated = true;
      }
    }
  }
  if (!mutated) {
    return null;
  }
  let formatted = parsed.toString();
  if (
    stripTrailingSlash &&
    parsed.pathname === "/" &&
    !original.endsWith("/") &&
    !parsed.search &&
    !parsed.hash
  ) {
    formatted = formatted.replace(/\/$/, "");
  }
  return formatted;
}

/** Strip URL userinfo credentials and redact sensitive query/hash parameters and secrets. */
export function sanitizeDisplayUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  let cleaned = trimmed;
  if (trimmed.startsWith("//")) {
    try {
      const synthetic = `http:${trimmed}`;
      const parsed = new URL(synthetic);
      const next = sanitizeParsedUrl(parsed, synthetic, true);
      if (next !== null) {
        cleaned = next.slice("http:".length);
      }
    } catch {
      cleaned = cleaned.replace(
        /^(\/\/+)([^:@\s/?#"'<>]*):([^\s/?#"'<>]+)@/,
        "$1$2:[REDACTED]@",
      );
    }
  } else {
    try {
      const parsed = new URL(trimmed);
      const next = sanitizeParsedUrl(
        parsed,
        trimmed,
        parsed.protocol === "http:" || parsed.protocol === "https:",
      );
      if (next !== null) {
        cleaned = next;
      }
    } catch {
      // Keep original string for redaction if it is not a parseable URL.
    }
  }
  if (
    !cleaned.includes("://") &&
    !cleaned.startsWith("//") &&
    !OPAQUE_NON_CRED_SCHEME_RE.test(cleaned)
  ) {
    cleaned = cleaned.replace(
      /^([^:@\s/?#"'<>]*):([^\s/?#"'<>]+)@/,
      "$1:[REDACTED]@",
    );
  }
  return redactSecrets(cleaned);
}

/**
 * Resolve hook working directory, preferring a valid `input.cwd` inside a
 * multi-root workspace and flagging `PLUGIN_ROOT` fallback explicitly.
 */
export function resolveHookCwd(
  input: { workspacePaths?: string[]; cwd?: string },
  env: Env = process.env,
): { cwd: string; cwdIsPluginRoot: boolean } {
  const rawWorkspaces = Array.isArray(input.workspacePaths)
    ? input.workspacePaths
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
    : [];
  const validWorkspaces = rawWorkspaces
    .filter((entry) => isExistingDir(entry))
    .map((entry) => resolve(entry));
  const rawInputCwd =
    typeof input.cwd === "string" && input.cwd.trim()
      ? input.cwd.trim()
      : undefined;
  const inputCwdValid =
    rawInputCwd !== undefined &&
    isExistingDir(rawInputCwd) &&
    !isInsidePluginRoot(rawInputCwd, env);

  if (inputCwdValid && rawInputCwd !== undefined) {
    const resolvedInput = resolve(rawInputCwd);
    const canonInput = safeRealpath(resolvedInput);
    const insideWorkspace = validWorkspaces.some((ws) =>
      isPathInside(canonInput, safeRealpath(ws)),
    );
    if (validWorkspaces.length === 0 || insideWorkspace) {
      return { cwd: resolvedInput, cwdIsPluginRoot: false };
    }
  }

  if (validWorkspaces.length > 0) {
    const chosen =
      validWorkspaces.find((ws) => !isInsidePluginRoot(ws, env)) ??
      validWorkspaces[0]!;
    return { cwd: chosen, cwdIsPluginRoot: isInsidePluginRoot(chosen, env) };
  }

  const fallback = resolve(rawInputCwd ?? rawWorkspaces[0] ?? process.cwd());
  return { cwd: fallback, cwdIsPluginRoot: isInsidePluginRoot(fallback, env) };
}

/** Format a bounded, non-injectable error message for invalid `sessionStrategy` values. */
export function invalidSessionStrategyMessage(
  value: string,
  source: string,
): string {
  const trimmed = value.trim();
  let display: string;
  if (!trimmed) {
    display = '""';
  } else if (trimmed === "<non-string>") {
    display = "<non-string>";
  } else if (
    SAFE_STRATEGY_TOKEN_RE.test(trimmed) &&
    !SECRET_PREFIX_RE.test(trimmed) &&
    !HEX_TOKEN_RE.test(trimmed) &&
    redactSecrets(trimmed) === trimmed
  ) {
    display = `"${trimmed}"`;
  } else {
    display = "<invalid value>";
  }
  return `Invalid sessionStrategy ${display} in ${source}; expected one of: ${SESSION_STRATEGIES.join(", ")}`;
}

function parseRawSessionStrategy(raw: unknown): {
  value?: SessionStrategy;
  invalid?: string;
} {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed && isSessionStrategy(trimmed)) {
      return { value: trimmed };
    }
    return { invalid: trimmed };
  }
  return { invalid: "<non-string>" };
}

/**
 * Load effective Honcho configuration for AGY.
 * Global `hosts.agy` supports `apiKey`, `peerName`, `workspace`, `aiPeer`,
 * `baseUrl`, `sessionStrategy`, and `schemaVersion`.
 * Precedence: `HONCHO_*` env > repo-local `.honcho/config.json` > global
 * `~/.honcho/config.json` `hosts.agy` > defaults.
 * When repo-local config routes `baseUrl` to a different server than the global
 * server, global credentials are never sent to that server.
 */
export function loadConfig(opts: LoadConfigOptions = {}): HonchoAgyConfig {
  const env = opts.env ?? process.env;
  const cwd = resolve(opts.cwd ?? process.cwd());
  const home = resolveHomeDir(env, opts.home);
  const path = getConfigPath(env);

  const { file: globalFile, parseError: globalParseError } =
    inspectRawConfigFile(path);

  const block = effectiveBlock(
    globalFile,
    AGY_HOST,
    agyHostOnlyReader,
  ) as Record<string, unknown>;
  const rawHostBlock =
    isPlainObject(globalFile.hosts) &&
    Object.hasOwn(globalFile.hosts, AGY_HOST) &&
    isPlainObject(globalFile.hosts[AGY_HOST])
      ? (globalFile.hosts[AGY_HOST] as Record<string, unknown>)
      : {};
  const local = loadLocalContext(cwd, path, {
    home,
    host: AGY_HOST,
    forceRoutingCheck: opts.forceRoutingCheck,
  });

  const envBaseUrl =
    nonEmptyStr(env.HONCHO_BASE_URL) ?? nonEmptyStr(env.HONCHO_URL);
  const localBaseUrl =
    local.routingRefusedReason === null
      ? nonEmptyStr(local.settings.baseUrl)
      : undefined;
  const globalBlockBaseUrl = nonEmptyStr(block.baseUrl);
  const globalBlockUrlCheck =
    globalBlockBaseUrl !== undefined
      ? !isPlaceholderValue(globalBlockBaseUrl)
        ? validateHttpUrl("baseUrl", globalBlockBaseUrl)
        : null
      : null;
  const globalBlockResolvedUrl: string | null =
    globalBlockBaseUrl === undefined
      ? DEFAULT_BASE_URL
      : globalBlockUrlCheck?.ok
        ? globalBlockUrlCheck.url
        : null;
  const localUrlCheck =
    localBaseUrl !== undefined
      ? !isPlaceholderValue(localBaseUrl)
        ? validateHttpUrl("baseUrl", localBaseUrl)
        : null
      : null;
  const localResolvedUrl: string | null = localUrlCheck?.ok
    ? localUrlCheck.url
    : null;
  const envBaseUrlKey =
    nonEmptyStr(env.HONCHO_BASE_URL) !== undefined
      ? "HONCHO_BASE_URL"
      : "HONCHO_URL";
  const baseUrlPick = pickFromCascade(
    envBaseUrl,
    localBaseUrl,
    globalBlockBaseUrl,
    DEFAULT_BASE_URL,
  );
  const baseUrlSourcePath =
    baseUrlPick.source === "env"
      ? envBaseUrlKey
      : baseUrlPick.source === "local"
        ? (local.file ?? ".honcho/config.json")
        : path;
  const baseUrlIsPlaceholder = isPlaceholderValue(baseUrlPick.value);
  let baseUrl: string;
  let cloud: boolean;
  let baseUrlInvalidError: string | null = null;
  if (baseUrlIsPlaceholder) {
    baseUrl = baseUrlPick.value.trim();
    cloud = false;
  } else {
    const urlCheck = validateHttpUrl("baseUrl", baseUrlPick.value);
    if (urlCheck.ok) {
      baseUrl = urlCheck.url;
      cloud = isCloud(baseUrl);
    } else {
      baseUrl = baseUrlPick.value.trim();
      cloud = false;
      baseUrlInvalidError = urlCheck.error;
    }
  }

  const workspacePick = pickFromCascade(
    nonEmptyStr(env.HONCHO_WORKSPACE),
    nonEmptyStr(local.settings.workspace),
    nonEmptyStr(block.workspace),
    AGY_HOST,
  );

  const peerNamePick = pickFromCascade(
    nonEmptyStr(env.HONCHO_PEER_NAME),
    nonEmptyStr(local.settings.peerName),
    nonEmptyStr(block.peerName),
    defaultOsUsername(env),
  );

  const aiPeerPick = pickFromCascade(
    nonEmptyStr(env.HONCHO_AI_PEER),
    nonEmptyStr(local.settings.aiPeer),
    nonEmptyStr(block.aiPeer),
    AGY_HOST,
  );

  const invalidSessionStrategies: Array<{
    value: string;
    source: string;
    severity: "error" | "warning";
  }> = [];
  const rawEnvStrategy = nonEmptyStr(env.HONCHO_SESSION_STRATEGY);
  const envStrategyParsed =
    rawEnvStrategy !== undefined ? parseRawSessionStrategy(rawEnvStrategy) : null;
  const localStrategyDefined =
    local.settings.sessionStrategy !== undefined ||
    (local.invalidSessionStrategy !== undefined &&
      local.invalidSessionStrategy !== null);
  const localStrategyParsed = localStrategyDefined
    ? local.settings.sessionStrategy !== undefined
      ? { value: local.settings.sessionStrategy }
      : { invalid: local.invalidSessionStrategy! }
    : null;
  const globalStrategyDefined =
    block.sessionStrategy !== undefined && block.sessionStrategy !== null;
  const globalStrategyParsed = globalStrategyDefined
    ? parseRawSessionStrategy(block.sessionStrategy)
    : null;

  const strategyLayers: Array<{
    source: SettingSource;
    problemSource: string;
    parsed: { value?: SessionStrategy; invalid?: string };
  }> = [];
  if (envStrategyParsed) {
    strategyLayers.push({
      source: "env",
      problemSource: "HONCHO_SESSION_STRATEGY",
      parsed: envStrategyParsed,
    });
  }
  if (localStrategyParsed) {
    strategyLayers.push({
      source: "local",
      problemSource: local.file ?? ".honcho/config.json",
      parsed: localStrategyParsed,
    });
  }
  if (globalStrategyParsed) {
    strategyLayers.push({
      source: "global",
      problemSource: path,
      parsed: globalStrategyParsed,
    });
  }

  let sessionStrategy: SessionStrategy = "per-chat";
  let sessionStrategySource: SettingSource = "default";
  if (strategyLayers.length > 0) {
    const winner = strategyLayers[0]!;
    sessionStrategySource = winner.source;
    if (winner.parsed.value !== undefined) {
      sessionStrategy = winner.parsed.value;
    }
    for (let i = 0; i < strategyLayers.length; i++) {
      const layer = strategyLayers[i]!;
      if (layer.parsed.invalid !== undefined) {
        invalidSessionStrategies.push({
          value: layer.parsed.invalid,
          source: layer.problemSource,
          severity: i === 0 ? "error" : "warning",
        });
      }
    }
  }
  if (
    local.shadowedInvalidSessionStrategy !== undefined &&
    local.shadowedInvalidSessionStrategy !== null
  ) {
    invalidSessionStrategies.push({
      value: local.shadowedInvalidSessionStrategy,
      source: local.file ?? ".honcho/config.json",
      severity: "warning",
    });
  }
  const enabled = local.settings.enabled ?? true;
  const saveMessages = local.settings.saveMessages ?? true;

  const localDashboardUrl =
    local.routingRefusedReason === null
      ? nonEmptyStr(local.settings.dashboardUrl)
      : undefined;
  const defaultDashboardUrl = cloud ? DEFAULT_CLOUD_DASHBOARD_URL : baseUrl;
  let dashboardUrl: string;
  if (localDashboardUrl !== undefined) {
    if (
      localDashboardUrl.includes("{workspace}") ||
      localDashboardUrl.includes("{session}")
    ) {
      dashboardUrl = localDashboardUrl;
    } else {
      const dashCheck = !isPlaceholderValue(localDashboardUrl)
        ? validateHttpUrl("dashboardUrl", localDashboardUrl)
        : null;
      dashboardUrl = dashCheck?.ok ? dashCheck.url : localDashboardUrl;
    }
  } else {
    dashboardUrl =
      baseUrlIsPlaceholder || baseUrlInvalidError
        ? defaultDashboardUrl
        : normalizeHttpBaseUrl(defaultDashboardUrl);
  }

  let auth: HonchoAuthInfo = { source: "none" };
  let placeholderApiKeySource: string | null = null;
  const envApiKey = nonEmptyStr(env.HONCHO_API_KEY);
  const localApiKey =
    local.routingRefusedReason === null
      ? nonEmptyStr(local.settings.apiKey)
      : undefined;
  const globalApiKey = nonEmptyStr(block.apiKey);

  const allowGlobalCreds =
    !baseUrlIsPlaceholder &&
    !baseUrlInvalidError &&
    globalBlockResolvedUrl !== null &&
    globalBlockResolvedUrl === baseUrl;
  const allowLocalCreds =
    !baseUrlIsPlaceholder &&
    !baseUrlInvalidError &&
    (localBaseUrl === undefined
      ? allowGlobalCreds
      : localResolvedUrl !== null && localResolvedUrl === baseUrl);

  const applyKey = (token: string, source: "env" | "apiKey", placeholderPath: string) => {
    if (isPlaceholderValue(token)) {
      placeholderApiKeySource = placeholderPath;
    } else {
      auth = { source, token };
    }
  };

  if (baseUrlPick.source === "local") {
    if (localApiKey) {
      applyKey(localApiKey, "apiKey", local.file ?? ".honcho/config.json");
    } else if (allowGlobalCreds) {
      if (envApiKey) applyKey(envApiKey, "env", "HONCHO_API_KEY");
      else if (globalApiKey) applyKey(globalApiKey, "apiKey", path);
    }
  } else if (baseUrlPick.source === "env") {
    if (envApiKey) {
      applyKey(envApiKey, "env", "HONCHO_API_KEY");
    } else if (localApiKey && allowLocalCreds) {
      applyKey(localApiKey, "apiKey", local.file ?? ".honcho/config.json");
    } else if (globalApiKey && allowGlobalCreds) {
      applyKey(globalApiKey, "apiKey", path);
    }
  } else if (envApiKey) {
    applyKey(envApiKey, "env", "HONCHO_API_KEY");
  } else if (localApiKey) {
    applyKey(localApiKey, "apiKey", local.file ?? ".honcho/config.json");
  } else if (globalApiKey) {
    applyKey(globalApiKey, "apiKey", path);
  }

  const problems = collectProblems({
    path,
    globalFile,
    rawHostBlock,
    globalParseError,
    local,
    baseUrl,
    baseUrlSource: baseUrlPick.source,
    baseUrlSourcePath,
    baseUrlIsPlaceholder,
    baseUrlInvalidError,
    placeholderApiKeySource,
    invalidSessionStrategies,
    workspace: workspacePick.value,
    peerName: peerNamePick.value,
    aiPeer: aiPeerPick.value,
    isCloud: cloud,
    auth,
    env,
  });

  return {
    host: AGY_HOST,
    configPath: path,
    workspace: workspacePick.value,
    peerName: peerNamePick.value,
    aiPeer: aiPeerPick.value,
    baseUrl,
    dashboardUrl,
    sessionStrategy,
    enabled,
    saveMessages,
    isCloud: cloud,
    auth,
    local,
    sources: {
      baseUrl: baseUrlPick.source,
      workspace: workspacePick.source,
      peerName: peerNamePick.source,
      aiPeer: aiPeerPick.source,
      sessionStrategy: sessionStrategySource,
    },
    problems,
  };
}

function collectProblems(args: {
  path: string;
  globalFile: ConfigFile;
  rawHostBlock: Record<string, unknown>;
  globalParseError: string | null;
  local: HonchoAgyConfig["local"];
  baseUrl: string;
  baseUrlSource: SettingSource;
  baseUrlSourcePath: string;
  baseUrlIsPlaceholder: boolean;
  baseUrlInvalidError: string | null;
  placeholderApiKeySource: string | null;
  invalidSessionStrategies: Array<{
    value: string;
    source: string;
    severity: "error" | "warning";
  }>;
  workspace: string;
  peerName: string;
  aiPeer: string;
  isCloud: boolean;
  auth: HonchoAuthInfo;
  env: Env;
}): ConfigProblem[] {
  const problems: ConfigProblem[] = [];

  if (args.globalParseError) {
    problems.push({
      severity: "error",
      code: "parse-error",
      path: args.path,
      message: args.globalParseError,
    });
  }

  if (args.local.parseError && args.local.file) {
    problems.push({
      severity: "error",
      code: "local-parse-error",
      path: args.local.file,
      message: args.local.parseError,
    });
  }

  if (args.local.routingRefusedReason && args.local.file) {
    problems.push({
      severity: "warning",
      code: "routing-refused",
      path: args.local.file,
      message: args.local.routingRefusedReason,
    });
  }

  for (const issue of checkConfig(args.globalFile)) {
    problems.push({
      severity: issue.path === "schemaVersion" ? "error" : "warning",
      code: issue.path === "schemaVersion" ? "newer-schema" : "host-conflict",
      path: args.path,
      message: issue.message,
    });
  }

  const blockSchema = args.globalFile.hosts?.[AGY_HOST]?.schemaVersion;
  if (typeof blockSchema === "number" && blockSchema > CONFIG_SCHEMA_VERSION) {
    problems.push({
      severity: "error",
      code: "newer-schema",
      path: args.path,
      message: `hosts.${AGY_HOST}.schemaVersion (${blockSchema}) is newer than supported version ${CONFIG_SCHEMA_VERSION}`,
    });
  }

  const ignoredKeys = DEAD_AGY_HOST_KEYS.filter(
    (key) => key in args.rawHostBlock,
  );
  if (ignoredKeys.length > 0) {
    problems.push({
      severity: "warning",
      code: "ignored-host-key",
      path: args.path,
      message: `Ignored key(s) in hosts.${AGY_HOST}: ${ignoredKeys.join(", ")}. Global hosts.${AGY_HOST} supports only apiKey, peerName, workspace, aiPeer, baseUrl, sessionStrategy, and schemaVersion.`,
    });
  }

  for (const invalid of args.invalidSessionStrategies) {
    problems.push({
      severity: invalid.severity,
      code: "invalid-session-strategy",
      path: invalid.source,
      message: invalidSessionStrategyMessage(invalid.value, invalid.source),
    });
  }

  if (args.env.HONCHO_ENABLED?.trim().toLowerCase() === "false") {
    problems.push({
      severity: "warning",
      code: "deprecated-env",
      message:
        'HONCHO_ENABLED=false is ignored; disable the plugin with "agy plugin disable honcho" or set "enabled": false in repo-local .honcho/config.json',
    });
  }

  for (const [field, value, kind] of [
    ["workspace", args.workspace, "workspace"],
    ["peerName", args.peerName, "peer"],
    ["aiPeer", args.aiPeer, "peer"],
  ] as const) {
    const err = invalidHonchoName(field, value, kind);
    if (err) {
      problems.push({
        severity: "error",
        code: "invalid-name",
        message: err,
      });
    }
  }

  if (args.baseUrlIsPlaceholder) {
    const placeholderMsg =
      args.baseUrlSource === "env"
        ? `${args.baseUrlSourcePath} still contains placeholder "${args.baseUrl}"; export your self-hosted Honcho server URL or unset ${args.baseUrlSourcePath} for Honcho Cloud`
        : args.baseUrlSource === "local"
          ? `baseUrl in ${args.baseUrlSourcePath} still contains placeholder "${args.baseUrl}"; replace it with your self-hosted Honcho server URL or remove baseUrl`
          : `hosts.${AGY_HOST}.baseUrl still contains placeholder "${args.baseUrl}"; replace it with your self-hosted Honcho server URL or remove baseUrl for Honcho Cloud`;
    problems.push({
      severity: "error",
      code: "placeholder-base-url",
      path: args.baseUrlSourcePath,
      message: placeholderMsg,
    });
  } else if (args.baseUrlInvalidError) {
    const invalidMsg =
      args.baseUrlSource === "env" || args.baseUrlSource === "local"
        ? `${args.baseUrlSourcePath}: ${args.baseUrlInvalidError}`
        : args.baseUrlInvalidError;
    problems.push({
      severity: "error",
      code: "invalid-base-url",
      path: args.baseUrlSourcePath,
      message: invalidMsg,
    });
  }

  if (args.placeholderApiKeySource !== null) {
    const isEnvSource = args.placeholderApiKeySource === "HONCHO_API_KEY";
    problems.push({
      severity: "warning",
      code: "placeholder-api-key",
      path: args.placeholderApiKeySource,
      message: isEnvSource
        ? `HONCHO_API_KEY still contains placeholder "${PLACEHOLDER_API_KEY}"; export your real Honcho API key or unset HONCHO_API_KEY`
        : `apiKey still contains placeholder "${PLACEHOLDER_API_KEY}"; edit ${args.placeholderApiKeySource} and replace it with your Honcho API key (or remove apiKey for a self-hosted server without auth)`,
    });
  } else if (args.isCloud && args.auth.source === "none") {
    problems.push({
      severity: "warning",
      code: "missing-auth",
      message: "Honcho cloud requires an API key; run /honcho:setup or set HONCHO_API_KEY",
    });
  }

  return problems;
}

/**
 * Persist updates into `hosts.agy` inside `~/.honcho/config.json` atomically
 * (`0600`) without touching top-level keys or sibling host entries. Refuses to
 * overwrite unparseable JSON or newer schema versions. Omits `baseUrl` for
 * Honcho cloud and clears any legacy `oauth` grant when saving an API key.
 */
export async function saveAgyHost(
  patch: Partial<AgyHostPatch>,
  opts: { env?: Env; path?: string } = {},
): Promise<void> {
  const path = opts.path ?? getConfigPath(opts.env ?? process.env);
  const { file, parseError } = inspectRawConfigFile(path);

  if (parseError) {
    throw new Error(parseError);
  }
  const blockSchema = file.hosts?.[AGY_HOST]?.schemaVersion;
  if (
    (typeof file.schemaVersion === "number" &&
      file.schemaVersion > CONFIG_SCHEMA_VERSION) ||
    (typeof blockSchema === "number" && blockSchema > CONFIG_SCHEMA_VERSION)
  ) {
    throw new Error(
      `${path} uses a newer Honcho schema version; update agy-honcho before writing`,
    );
  }

  const normalizedPatch: Partial<AgyHostPatch> = { ...patch };
  if (
    "sessionStrategy" in normalizedPatch &&
    normalizedPatch.sessionStrategy !== undefined &&
    !isSessionStrategy(normalizedPatch.sessionStrategy)
  ) {
    throw new Error(
      invalidSessionStrategyMessage(
        typeof normalizedPatch.sessionStrategy === "string"
          ? normalizedPatch.sessionStrategy
          : "<non-string>",
        "sessionStrategy",
      ),
    );
  }
  if (
    "baseUrl" in normalizedPatch &&
    normalizedPatch.baseUrl !== undefined &&
    !isPlaceholderValue(normalizedPatch.baseUrl)
  ) {
    const urlCheck = validateHttpUrl("baseUrl", normalizedPatch.baseUrl);
    if (!urlCheck.ok) {
      throw new Error(urlCheck.error);
    }
    normalizedPatch.baseUrl =
      urlCheck.url === DEFAULT_BASE_URL ? undefined : urlCheck.url;
  }
  if (
    "apiKey" in normalizedPatch &&
    typeof normalizedPatch.apiKey === "string" &&
    normalizedPatch.apiKey.trim()
  ) {
    normalizedPatch.oauth = undefined;
  }

  // saveHost writes every entry in patch, and harness-plugin-core schema allows plugin-specific host keys.
  await saveHost(path, AGY_HOST, normalizedPatch as Partial<HostConfig>, agyHostOnlyReader);
}

/**
 * Create or update `hosts.agy` in `~/.honcho/config.json` with safe defaults
 * and placeholder values (`<YOUR_HONCHO_API_KEY>`, plus `<YOUR_HONCHO_BASE_URL>`
 * when `selfHosted` is true) without overwriting existing real credentials or
 * sibling host entries.
 */
export async function scaffoldAgySetup(
  opts: ScaffoldSetupOptions = {},
): Promise<ScaffoldSetupResult> {
  const env = opts.env ?? process.env;
  const path = opts.path ?? getConfigPath(env);
  const created = !existsSync(path);
  const { file, parseError } = inspectRawConfigFile(path);

  if (parseError) {
    throw new Error(parseError);
  }
  const blockSchema = file.hosts?.[AGY_HOST]?.schemaVersion;
  if (
    (typeof file.schemaVersion === "number" &&
      file.schemaVersion > CONFIG_SCHEMA_VERSION) ||
    (typeof blockSchema === "number" && blockSchema > CONFIG_SCHEMA_VERSION)
  ) {
    throw new Error(
      `${path} uses a newer Honcho schema version; update agy-honcho before writing`,
    );
  }

  for (const [field, value, kind] of [
    ["workspace", opts.workspace, "workspace"],
    ["peerName", opts.peerName, "peer"],
    ["aiPeer", opts.aiPeer, "peer"],
  ] as const) {
    if (value !== undefined) {
      const err = invalidHonchoName(field, value, kind);
      if (err) {
        throw new Error(err);
      }
    }
  }
  if (
    opts.sessionStrategy !== undefined &&
    !isSessionStrategy(opts.sessionStrategy)
  ) {
    throw new Error(
      invalidSessionStrategyMessage(
        typeof opts.sessionStrategy === "string"
          ? opts.sessionStrategy
          : "<non-string>",
        "sessionStrategy",
      ),
    );
  }

  const block = effectiveBlock(file, AGY_HOST, agyHostOnlyReader) as Record<
    string,
    unknown
  >;
  const existingWorkspace = nonEmptyStr(block.workspace);
  const existingPeerName = nonEmptyStr(block.peerName);
  const existingAiPeer = nonEmptyStr(block.aiPeer);
  const existingSessionStrategyParsed = parseRawSessionStrategy(
    block.sessionStrategy,
  );
  const existingSessionStrategy = existingSessionStrategyParsed.value;
  if (
    existingSessionStrategyParsed.invalid !== undefined &&
    opts.sessionStrategy === undefined
  ) {
    throw new Error(
      `${invalidSessionStrategyMessage(
        existingSessionStrategyParsed.invalid,
        path,
      )}. Fix sessionStrategy in ${path} or pass --session-strategy <per-chat|per-repo|per-directory>.`,
    );
  }

  if (opts.preserveExistingIdentity) {
    if (
      opts.workspace !== undefined &&
      existingWorkspace &&
      opts.workspace.trim() !== existingWorkspace
    ) {
      throw new Error(
        `hosts.${AGY_HOST}.workspace is already set to "${existingWorkspace}"; use honcho_set_config with explicit user confirmation to change workspace`,
      );
    }
    if (
      opts.peerName !== undefined &&
      existingPeerName &&
      opts.peerName.trim() !== existingPeerName
    ) {
      throw new Error(
        `hosts.${AGY_HOST}.peerName is already set to "${existingPeerName}"; use honcho_set_config to change peerName`,
      );
    }
    if (
      opts.aiPeer !== undefined &&
      existingAiPeer &&
      opts.aiPeer.trim() !== existingAiPeer
    ) {
      throw new Error(
        `hosts.${AGY_HOST}.aiPeer is already set to "${existingAiPeer}"; use honcho_set_config to change aiPeer`,
      );
    }
    if (
      opts.sessionStrategy !== undefined &&
      existingSessionStrategy &&
      opts.sessionStrategy !== existingSessionStrategy
    ) {
      throw new Error(
        `hosts.${AGY_HOST}.sessionStrategy is already set to "${existingSessionStrategy}"; use honcho_set_config to change sessionStrategy`,
      );
    }
  }

  const workspace = opts.workspace?.trim() || existingWorkspace || AGY_HOST;
  const peerName =
    opts.peerName?.trim() ||
    existingPeerName ||
    sanitizeInferredPeerName(suggestPeerName(file, env)) ||
    defaultOsUsername(env);
  const aiPeer = opts.aiPeer?.trim() || existingAiPeer || AGY_HOST;
  const sessionStrategy: SessionStrategy =
    opts.sessionStrategy ?? existingSessionStrategy ?? "per-chat";

  const existingBaseUrl = nonEmptyStr(block.baseUrl);
  const hasPlaceholderExistingBaseUrl = Boolean(
    existingBaseUrl && isPlaceholderValue(existingBaseUrl),
  );
  const existingUrlCheck =
    existingBaseUrl && !hasPlaceholderExistingBaseUrl
      ? validateHttpUrl("baseUrl", existingBaseUrl)
      : null;
  if (
    existingBaseUrl &&
    !hasPlaceholderExistingBaseUrl &&
    !existingUrlCheck?.ok
  ) {
    throw new Error(
      `hosts.${AGY_HOST}.baseUrl is invalid (${sanitizeDisplayUrl(existingBaseUrl)}); fix baseUrl directly in ${path} or run CLI setup --base-url <url>`,
    );
  }
  const hasRealBaseUrl = Boolean(existingUrlCheck?.ok);
  const hasRealSelfHostedBaseUrl = Boolean(
    existingUrlCheck?.ok && !isCloud(existingUrlCheck.url),
  );
  const existingApiKey = nonEmptyStr(block.apiKey);
  const hasRealApiKey = Boolean(
    existingApiKey && !isPlaceholderValue(existingApiKey),
  );
  const isExistingSelfHostedNoAuth = Boolean(
    hasRealSelfHostedBaseUrl && !existingApiKey,
  );
  const selfHostedRequested = opts.selfHosted === true;

  if (
    selfHostedRequested &&
    hasRealApiKey &&
    (!existingBaseUrl || (existingUrlCheck?.ok && isCloud(existingUrlCheck.url)))
  ) {
    throw new Error(
      `hosts.${AGY_HOST} already has a Honcho Cloud API key configured; edit baseUrl directly in ${path} or run CLI setup --base-url <url> to switch to a self-hosted server`,
    );
  }

  const patch: Partial<AgyHostPatch> = {
    workspace,
    peerName,
    aiPeer,
  };
  if (opts.sessionStrategy !== undefined) {
    patch.sessionStrategy = opts.sessionStrategy;
  }
  const placeholders: Array<"apiKey" | "baseUrl"> = [];

  if (opts.selfHosted === true) {
    if (!hasRealSelfHostedBaseUrl) {
      patch.baseUrl = PLACEHOLDER_BASE_URL;
      placeholders.push("baseUrl");
    }
  } else if (opts.selfHosted === false) {
    if (hasPlaceholderExistingBaseUrl) {
      patch.baseUrl = undefined;
    }
  } else if (hasPlaceholderExistingBaseUrl) {
    placeholders.push("baseUrl");
  }

  if (!hasRealApiKey && !isExistingSelfHostedNoAuth) {
    patch.apiKey = PLACEHOLDER_API_KEY;
    placeholders.push("apiKey");
  } else if (hasRealApiKey && "baseUrl" in patch) {
    // Preserve existing real API key when explicitly switching placeholder baseUrl to Cloud.
    patch.apiKey = existingApiKey;
  }

  await saveAgyHost(patch, { env, path });

  const resolvedSelfHosted = Boolean(
    opts.selfHosted === true ||
      hasRealSelfHostedBaseUrl ||
      (opts.selfHosted === undefined && hasPlaceholderExistingBaseUrl),
  );
  const resolvedBaseUrl =
    opts.selfHosted === true
      ? hasRealSelfHostedBaseUrl && existingUrlCheck?.ok
        ? existingUrlCheck.url
        : PLACEHOLDER_BASE_URL
      : opts.selfHosted === undefined && hasPlaceholderExistingBaseUrl
        ? existingBaseUrl!
        : existingUrlCheck?.ok
          ? existingUrlCheck.url
          : DEFAULT_BASE_URL;

  return {
    configPath: path,
    host: AGY_HOST,
    created,
    updated: !created,
    selfHosted: resolvedSelfHosted,
    workspace,
    peerName,
    aiPeer,
    sessionStrategy,
    baseUrl: sanitizeDisplayUrl(resolvedBaseUrl),
    placeholders,
    preservedApiKey: hasRealApiKey,
    preservedBaseUrl: hasRealBaseUrl && !("baseUrl" in patch),
  };
}

/**
 * Resolve the Honcho session ID for a conversation and working directory,
 * respecting repo-local `sessionName` overrides and `sessionStrategy`.
 */
export function resolveSessionName(
  conversationId: string,
  cwd: string,
  config: Pick<HonchoAgyConfig, "sessionStrategy" | "local">,
): string {
  const shared = sharedSessionName(config.local, cwd, config.sessionStrategy);
  if (shared) return shared;
  if (conversationId && conversationId.trim()) {
    return sanitizeSessionPart(conversationId);
  }
  return sanitizeSessionPart(basename(resolve(cwd)) || "root");
}

/** Compute sanitized, deduplicated session scopes for `cwd` and `config`. */
export function getSessionScopesFor(
  cwd: string,
  config: Pick<HonchoAgyConfig, "local"> &
    Partial<Pick<HonchoAgyConfig, "sessionStrategy">>,
): string[] {
  return getSessionScopes(
    cwd,
    projectScopeDir(config.local, cwd, config.sessionStrategy),
  );
}

/** Build the Honcho dashboard URL for viewing a session. */
export function dashboardSessionUrl(
  config: Pick<HonchoAgyConfig, "dashboardUrl" | "baseUrl" | "workspace" | "isCloud">,
  sessionName: string,
): string {
  const raw =
    config.dashboardUrl ||
    (config.isCloud ? DEFAULT_CLOUD_DASHBOARD_URL : config.baseUrl);
  if (!raw || isPlaceholderValue(raw)) {
    return "";
  }
  if (raw.includes("{workspace}") || raw.includes("{session}")) {
    const expanded = raw
      .replaceAll("{workspace}", encodeURIComponent(config.workspace))
      .replaceAll("{session}", encodeURIComponent(sessionName));
    try {
      const parsed = new URL(expanded);
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        !parsed.hostname
      ) {
        return "";
      }
    } catch {
      return "";
    }
    return sanitizeDisplayUrl(expanded);
  }
  const checked = validateHttpUrl("dashboardUrl", raw);
  if (!checked.ok) {
    return "";
  }
  const root = sanitizeDisplayUrl(checked.url);
  return `${root}/workspaces/${encodeURIComponent(config.workspace)}/sessions/${encodeURIComponent(sessionName)}`;
}

/** Return a human-readable, secret-safe summary of the active auth mode. */
export function describeAuth(
  config: Pick<HonchoAgyConfig, "auth" | "isCloud" | "baseUrl"> & {
    problems?: readonly ConfigProblem[];
    configPath?: string;
  },
): string {
  switch (config.auth.source) {
    case "env":
      return `env HONCHO_API_KEY (${maskSecret(config.auth.token)})`;
    case "apiKey":
      return `apiKey (${maskSecret(config.auth.token)})`;
    case "none": {
      const placeholderProblem = config.problems?.find(
        (p) => p.code === "placeholder-api-key",
      );
      if (placeholderProblem) {
        const source =
          placeholderProblem.path ?? config.configPath ?? "~/.honcho/config.json";
        return `none (placeholder apiKey; replace ${PLACEHOLDER_API_KEY} in ${source})`;
      }
      return config.isCloud
        ? "none (unauthenticated; Honcho cloud requires an API key)"
        : `none (self-hosted no-auth: ${sanitizeDisplayUrl(config.baseUrl)})`;
    }
  }
}

/** Mask an API key or token for safe display in status output and logs. */
export function maskSecret(key: string | undefined): string {
  if (!key) return "(unset)";
  const trimmed = key.trim();
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function isHonchoEnabled(config: Pick<HonchoAgyConfig, "enabled">): boolean {
  return config.enabled;
}

export function isMessageSavingEnabled(
  config: Pick<HonchoAgyConfig, "enabled" | "saveMessages">,
): boolean {
  return config.enabled && config.saveMessages;
}

/** Return configuration diagnostics (errors and warnings) for the current setup. */
export function getConfigDiagnostics(opts: LoadConfigOptions = {}): ConfigProblem[] {
  return loadConfig(opts).problems;
}
