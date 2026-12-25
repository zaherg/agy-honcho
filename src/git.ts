import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const GIT_TIMEOUT_MS = 3000;
const MAX_PART_LENGTH = 200;

/**
 * Build a sanitized `git` subprocess environment with `GIT_*`, `LANGUAGE`, and
 * `LC_ALL` overrides stripped case-insensitively and `LC_ALL` pinned to `"C"`.
 */
export function buildSafeGitEnv(): NodeJS.ProcessEnv {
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
 * Normalize an arbitrary string into a valid Honcho identifier segment matching
 * `[A-Za-z0-9_-]`, falling back to `"default"` when empty.
 */
export function sanitizeSessionPart(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_PART_LENGTH)
    .replace(/-+$/g, "");
  return cleaned || "default";
}

/**
 * Resolve the repository name for `cwd`, skipping `git` subprocess spawns when
 * `.git` is a standard directory or `cwd` is outside a repository, and falling
 * back to `git rev-parse --git-common-dir` for linked worktrees, submodules,
 * and bare repositories so worktrees share the primary repository name.
 */
export function getRepoName(cwd: string): string {
  const absCwd = resolve(cwd);
  const gitRoot = findNearestGitRoot(absCwd);

  if (gitRoot) {
    try {
      if (statSync(join(gitRoot, ".git")).isDirectory()) {
        return sanitizeSessionPart(basename(gitRoot) || "root");
      }
    } catch {
      // Fall through to git rev-parse when .git cannot be stat'd.
    }
  } else if (
    !(existsSync(join(absCwd, "HEAD")) && existsSync(join(absCwd, "objects")))
  ) {
    return sanitizeSessionPart(basename(absCwd) || "root");
  }

  try {
    const raw = execFileSync(
      "git",
      ["rev-parse", "--git-common-dir"],
      {
        cwd: absCwd,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
        env: buildSafeGitEnv(),
      },
    ).trim();

    if (raw) {
      const commonDir = resolve(absCwd, raw);
      const base = basename(commonDir);
      if (base === ".git") {
        const repoRoot = dirname(commonDir);
        const name = basename(repoRoot);
        if (name) return sanitizeSessionPart(name);
      } else {
        const bareName = base.replace(/\.git$/i, "");
        if (bareName) return sanitizeSessionPart(bareName);
      }
    }
  } catch {
    // Non-git directory or git unavailable; fall back to basename.
  }

  return sanitizeSessionPart(basename(absCwd) || "root");
}

/**
 * Walk upward from `cwd` looking for a `.git` entry, optionally stopping at
 * `stop` (inclusive). Returns `null` if no repository root is found.
 */
export function findNearestGitRoot(cwd: string, stop?: string): string | null {
  let dir = resolve(cwd);
  const stopDir = stop ? resolve(stop) : null;

  while (true) {
    if (existsSync(join(dir, ".git"))) {
      return dir;
    }
    if (stopDir && dir === stopDir) {
      return null;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

/**
 * Compute deduplicated Honcho scope names `[repoName, shortHostname]` for a
 * working directory.
 */
export function getSessionScopes(cwd: string, repoDir?: string): string[] {
  const repoScope = getRepoName(repoDir ?? cwd);
  const rawHost = hostname().split(".")[0] ?? "";
  const hostScope = rawHost ? sanitizeSessionPart(rawHost) : "";

  const scopes: string[] = [];
  if (repoScope) scopes.push(repoScope);
  if (hostScope && !scopes.includes(hostScope)) {
    scopes.push(hostScope);
  }
  return scopes;
}
