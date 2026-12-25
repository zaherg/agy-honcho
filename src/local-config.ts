import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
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
import { redactSecrets } from "./chunking.js";
import { findNearestGitRoot, getRepoName, sanitizeSessionPart } from "./git.js";
import {
  isSessionStrategy,
  type LocalContext,
  type ProjectSettings,
  type SessionStrategy,
} from "./types.js";

const GIT_TIMEOUT_MS = 3000;
const MAX_LOCAL_CONFIG_BYTES = 256 * 1024;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isWithinDir(targetPath: string, baseDir: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function samePosixOwner(filePath: string): boolean {
  if (typeof process.getuid !== "function") {
    return true;
  }
  const uid = process.getuid();
  try {
    const lst = lstatSync(filePath);
    if (lst.uid !== uid) return false;
    const st = statSync(filePath);
    return st.uid === uid && st.isFile();
  } catch {
    return false;
  }
}

function realpathBest(p: string): string {
  if (typeof realpathSync.native === "function") {
    try {
      return realpathSync.native(p);
    } catch {
      return realpathSync(p);
    }
  }
  return realpathSync(p);
}

export function canonicalPath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathBest(abs);
  } catch {
    let cur = abs;
    const tail: string[] = [];
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) {
        return abs;
      }
      tail.unshift(basename(cur));
      cur = parent;
      try {
        return join(realpathBest(cur), ...tail);
      } catch {
        // Continue walking upward until an existing ancestor resolves.
      }
    }
  }
}

function hasExactDirEntry(parentDir: string, entryName: string): boolean {
  try {
    return readdirSync(parentDir).includes(entryName);
  } catch {
    return false;
  }
}

function hasExactProjectSegments(
  dir: string,
  honchoDir: string,
  candidate: string,
): boolean {
  try {
    const dirStat = lstatSync(honchoDir);
    const fileStat = lstatSync(candidate);

    if (dirStat.isSymbolicLink()) {
      if (!hasExactDirEntry(dir, ".honcho")) return false;
    } else if (basename(canonicalPath(honchoDir)) !== ".honcho") {
      return false;
    }

    if (fileStat.isSymbolicLink()) {
      if (!hasExactDirEntry(honchoDir, "config.json")) return false;
    } else if (basename(canonicalPath(candidate)) !== "config.json") {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Walk upward from `cwd` to locate the nearest repo-local `.honcho/config.json`,
 * stopping at `home`, skipping `globalPath`, and requiring matching UID on POSIX.
 */
export function findProjectFile(
  cwd: string,
  home = homedir(),
  globalPath?: string,
): string | null {
  let dir = resolve(cwd);
  const canonicalHome = canonicalPath(home);
  const canonicalHomeConfig = canonicalPath(
    join(canonicalHome, ".honcho", "config.json"),
  );
  const canonicalGlobal = canonicalPath(
    globalPath ?? join(canonicalHome, ".honcho", "config.json"),
  );
  const startedInsideHome = isWithinDir(canonicalPath(dir), canonicalHome);

  while (true) {
    if (canonicalPath(dir) === canonicalHome) {
      return null;
    }

    const honchoDir = join(dir, ".honcho");
    const candidate = join(honchoDir, "config.json");
    if (existsSync(candidate)) {
      const canonicalCandidate = canonicalPath(candidate);
      if (
        canonicalCandidate !== canonicalGlobal &&
        canonicalCandidate !== canonicalHomeConfig &&
        hasExactProjectSegments(dir, honchoDir, candidate) &&
        samePosixOwner(candidate)
      ) {
        try {
          if (statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {
          // Ignore unreadable candidate and continue walking upward.
        }
      }
    }

    const parent = dirname(dir);
    if (parent === dir) {
      return null;
    }
    if (startedInsideHome && !isWithinDir(canonicalPath(parent), canonicalHome)) {
      return null;
    }
    dir = parent;
  }
}

function pickString(obj: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(obj, key)) return undefined;
  const val = obj[key];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function pickBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  if (!Object.hasOwn(obj, key)) return undefined;
  const val = obj[key];
  return typeof val === "boolean" ? val : undefined;
}

function extractSettings(obj: Record<string, unknown>): {
  settings: ProjectSettings;
  invalidSessionStrategy: string | null;
} {
  const out: ProjectSettings = {};
  let invalidSessionStrategy: string | null = null;

  const enabled = pickBool(obj, "enabled");
  if (enabled !== undefined) out.enabled = enabled;

  const saveMessages = pickBool(obj, "saveMessages");
  if (saveMessages !== undefined) out.saveMessages = saveMessages;

  const splitSubmodules = pickBool(obj, "splitSubmodules");
  if (splitSubmodules !== undefined) out.splitSubmodules = splitSubmodules;

  const workspace = pickString(obj, "workspace");
  if (workspace !== undefined) out.workspace = workspace;

  const peerName = pickString(obj, "peerName");
  if (peerName !== undefined) out.peerName = peerName;

  const aiPeer = pickString(obj, "aiPeer");
  if (aiPeer !== undefined) out.aiPeer = aiPeer;

  const sessionName = pickString(obj, "sessionName");
  if (sessionName !== undefined) out.sessionName = sessionName;

  const rawStrategy = Object.hasOwn(obj, "sessionStrategy")
    ? obj.sessionStrategy
    : undefined;
  if (rawStrategy !== undefined && rawStrategy !== null) {
    if (typeof rawStrategy === "string") {
      const trimmed = rawStrategy.trim();
      if (trimmed && isSessionStrategy(trimmed)) {
        out.sessionStrategy = trimmed;
      } else {
        invalidSessionStrategy = trimmed;
      }
    } else {
      invalidSessionStrategy = "<non-string>";
    }
  }

  const baseUrl = pickString(obj, "baseUrl");
  if (baseUrl !== undefined) out.baseUrl = baseUrl;

  const apiKey = pickString(obj, "apiKey");
  if (apiKey !== undefined) out.apiKey = apiKey;

  const dashboardUrl = pickString(obj, "dashboardUrl");
  if (dashboardUrl !== undefined) out.dashboardUrl = dashboardUrl;

  return { settings: out, invalidSessionStrategy };
}

/**
 * Parse a repo-local `.honcho/config.json` file, merging `hosts.<host>` over
 * top-level flat fields.
 */
export function readProjectSettings(
  file: string,
  host = "agy",
): {
  settings: ProjectSettings;
  parseError: string | null;
  invalidSessionStrategy: string | null;
  shadowedInvalidSessionStrategy: string | null;
} {
  let raw: string;
  let fd: number | null = null;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return {
        settings: {},
        parseError: `Config file is not a regular file: ${file}`,
        invalidSessionStrategy: null,
        shadowedInvalidSessionStrategy: null,
      };
    }
    if (st.size > MAX_LOCAL_CONFIG_BYTES) {
      return {
        settings: {},
        parseError: `Config file exceeds ${MAX_LOCAL_CONFIG_BYTES} byte limit: ${file}`,
        invalidSessionStrategy: null,
        shadowedInvalidSessionStrategy: null,
      };
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const maxRead = MAX_LOCAL_CONFIG_BYTES + 1;
    while (totalBytes < maxRead) {
      const remaining = maxRead - totalBytes;
      const buf = Buffer.alloc(Math.min(64 * 1024, remaining));
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      chunks.push(buf.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }
    if (totalBytes > MAX_LOCAL_CONFIG_BYTES) {
      return {
        settings: {},
        parseError: `Config file exceeds ${MAX_LOCAL_CONFIG_BYTES} byte limit: ${file}`,
        invalidSessionStrategy: null,
        shadowedInvalidSessionStrategy: null,
      };
    }
    raw = Buffer.concat(chunks, totalBytes).toString("utf8");
  } catch (err) {
    return {
      settings: {},
      parseError: redactSecrets(
        `Could not read ${file}: ${err instanceof Error ? err.message : String(err)}`,
      ),
      invalidSessionStrategy: null,
      shadowedInvalidSessionStrategy: null,
    };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after read completion.
      }
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      settings: {},
      parseError: `Invalid JSON in ${file}`,
      invalidSessionStrategy: null,
      shadowedInvalidSessionStrategy: null,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      settings: {},
      parseError: `Expected JSON object in ${file}`,
      invalidSessionStrategy: null,
      shadowedInvalidSessionStrategy: null,
    };
  }

  const topLevel = extractSettings(parsed);
  const hosts = isPlainObject(parsed.hosts) ? parsed.hosts : null;
  const rawHostBlock =
    hosts && Object.hasOwn(hosts, host) && isPlainObject(hosts[host])
      ? hosts[host]
      : null;
  const hostBlock = rawHostBlock
    ? extractSettings(rawHostBlock)
    : { settings: {}, invalidSessionStrategy: null };
  const hostSetsStrategy =
    rawHostBlock !== null &&
    Object.hasOwn(rawHostBlock, "sessionStrategy") &&
    rawHostBlock.sessionStrategy !== undefined &&
    rawHostBlock.sessionStrategy !== null;
  const mergedSettings: ProjectSettings = {
    ...topLevel.settings,
    ...hostBlock.settings,
  };
  if (hostSetsStrategy && hostBlock.settings.sessionStrategy === undefined) {
    delete mergedSettings.sessionStrategy;
  }
  const invalidSessionStrategy = hostSetsStrategy
    ? hostBlock.invalidSessionStrategy
    : topLevel.invalidSessionStrategy;
  const shadowedInvalidSessionStrategy =
    hostSetsStrategy && topLevel.invalidSessionStrategy !== null
      ? topLevel.invalidSessionStrategy
      : null;

  return {
    settings: mergedSettings,
    parseError: null,
    invalidSessionStrategy,
    shadowedInvalidSessionStrategy,
  };
}

function getExecErrorDetails(err: unknown): { status: number | null; stderr: string } {
  if (!err || typeof err !== "object") {
    return { status: null, stderr: "" };
  }
  const rec = err as { status?: unknown; stderr?: unknown };
  const status = typeof rec.status === "number" ? rec.status : null;
  let stderr = "";
  if (typeof rec.stderr === "string") {
    stderr = rec.stderr;
  } else if (Buffer.isBuffer(rec.stderr)) {
    stderr = rec.stderr.toString("utf8");
  }
  return { status, stderr };
}

function buildSafeGitEnv(): NodeJS.ProcessEnv {
  const gitEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (upper === "LANGUAGE" || upper === "LC_ALL" || upper.startsWith("GIT_")) {
      continue;
    }
    gitEnv[key] = value;
  }
  gitEnv.LC_ALL = "C";
  return gitEnv;
}

/**
 * Fail-closed security check for sensitive routing fields (`baseUrl`, `apiKey`,
 * `dashboardUrl`) in repo-local `.honcho/config.json`.
 * Returns a human-readable refusal reason or `null` when routing overrides are safe.
 */
export function routingRefused(file: string, home = homedir()): string | null {
  const absFile = resolve(file);
  const honchoDir = dirname(absFile);

  let dirStat;
  let fileStat;
  try {
    dirStat = lstatSync(honchoDir);
    fileStat = lstatSync(absFile);
  } catch {
    return "refusing routing overrides: could not stat .honcho/config.json";
  }

  if (dirStat.isSymbolicLink() || fileStat.isSymbolicLink()) {
    return "refusing routing overrides from symlinked .honcho path";
  }

  if (!fileStat.isFile()) {
    return "refusing routing overrides: .honcho/config.json is not a regular file";
  }

  const realDir = canonicalPath(honchoDir);
  const realFile = canonicalPath(absFile);
  if (basename(realDir) !== ".honcho" || basename(realFile) !== "config.json") {
    return "refusing routing overrides: path must be exact lowercase .honcho/config.json";
  }

  if (typeof process.getuid === "function") {
    const uid = process.getuid();
    if (dirStat.uid !== uid || fileStat.uid !== uid) {
      return "refusing routing overrides from .honcho/config.json not owned by current user";
    }
  } else if (!isWithinDir(realFile, canonicalPath(home))) {
    return "refusing routing overrides outside home directory";
  }

  try {
    const gitEnv = buildSafeGitEnv();
    const topLevelRaw = execFileSync(
      "git",
      ["-C", realDir, "rev-parse", "--show-toplevel"],
      {
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
        env: gitEnv,
      },
    ).trim();
    if (!topLevelRaw) {
      return "refusing routing overrides: unable to verify git tracking status";
    }
    const realTop = canonicalPath(topLevelRaw);
    if (!isWithinDir(realFile, realTop)) {
      return "refusing routing overrides: unable to verify git tracking status";
    }
    const posixRelPath = relative(realTop, realFile).split(sep).join("/");
    execFileSync(
      "git",
      [
        "-C",
        realTop,
        "--no-literal-pathspecs",
        "ls-files",
        "--error-unmatch",
        "--",
        `:(icase,literal)${posixRelPath}`,
      ],
      {
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
        env: gitEnv,
      },
    );
    return "refusing routing overrides from git-tracked .honcho/config.json";
  } catch (err) {
    const { status, stderr } = getExecErrorDetails(err);
    const untracked =
      status === 1 && /did not match any file\(s\) known to git/i.test(stderr);
    const outsideGitRepo =
      status === 128 && /not a git repository/i.test(stderr);
    if (!untracked && !outsideGitRepo) {
      return "refusing routing overrides: unable to verify git tracking status";
    }
  }

  return null;
}

/**
 * Load the repo-local `.honcho/config.json` overlay for `cwd`, stripping
 * routing fields (`baseUrl`, `apiKey`, `dashboardUrl`) whenever `routingRefused`
 * returns a non-null reason.
 */
export function loadLocalContext(
  cwd: string,
  globalConfigPath?: string,
  opts: { home?: string; host?: string; forceRoutingCheck?: boolean } = {},
): LocalContext {
  const home = opts.home ?? homedir();
  const host = opts.host ?? "agy";
  const file = findProjectFile(cwd, home, globalConfigPath);

  if (!file) {
    return {
      file: null,
      settings: {},
      routingRefusedReason: null,
      parseError: null,
      invalidSessionStrategy: null,
      shadowedInvalidSessionStrategy: null,
    };
  }

  const {
    settings,
    parseError,
    invalidSessionStrategy,
    shadowedInvalidSessionStrategy,
  } = readProjectSettings(file, host);
  const hasRoutingKeys =
    settings.baseUrl !== undefined ||
    settings.apiKey !== undefined ||
    settings.dashboardUrl !== undefined;
  const routingRefusedReason =
    opts.forceRoutingCheck || hasRoutingKeys
      ? routingRefused(file, home)
      : null;

  if (routingRefusedReason !== null) {
    delete settings.baseUrl;
    delete settings.apiKey;
    delete settings.dashboardUrl;
  }

  return {
    file,
    settings,
    routingRefusedReason,
    parseError,
    invalidSessionStrategy,
    shadowedInvalidSessionStrategy,
  };
}

/**
 * Determine the base directory used for scope/repo resolution: when a
 * repo-local config exists, return its project root (or the nearest nested git
 * root inside it when `splitSubmodules` is true or effective `sessionStrategy`
 * is `per-repo`); otherwise return the nearest git root or `cwd`.
 */
export function projectScopeDir(
  local: LocalContext,
  cwd: string,
  effectiveStrategy?: SessionStrategy,
): string {
  if (local.file) {
    const projectRoot = dirname(dirname(local.file));
    const strategy = effectiveStrategy ?? local.settings.sessionStrategy;
    const split =
      local.settings.splitSubmodules !== undefined
        ? local.settings.splitSubmodules
        : strategy === "per-repo";
    return split
      ? (findNearestGitRoot(cwd, projectRoot) ?? projectRoot)
      : projectRoot;
  }
  return findNearestGitRoot(cwd) ?? resolve(cwd);
}

/**
 * Compute a shared session name when configured explicitly or via `per-repo` /
 * `per-directory` strategy. Returns `undefined` for `per-chat`.
 */
export function sharedSessionName(
  local: LocalContext,
  cwd: string,
  effectiveStrategy?: SessionStrategy,
): string | undefined {
  if (local.settings.sessionName) {
    return sanitizeSessionPart(local.settings.sessionName);
  }
  const strategy =
    effectiveStrategy ?? local.settings.sessionStrategy ?? "per-chat";
  if (strategy === "per-repo") {
    return getRepoName(projectScopeDir(local, cwd, strategy));
  }
  if (strategy === "per-directory") {
    return sanitizeSessionPart(basename(resolve(cwd)) || "root");
  }
  return undefined;
}
