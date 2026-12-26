import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findNearestGitRoot,
  getRepoName,
  getSessionScopes,
  sanitizeSessionPart,
} from "../src/git.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "agy-honcho-git-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function assertNoGitSpawn(fn: () => void): void {
  if (process.platform === "win32") {
    fn();
    return;
  }
  const binDir = makeTempDir("agy-honcho-canary-");
  const marker = join(binDir, "git-spawned");
  const canary = join(binDir, "git");
  writeFileSync(canary, `#!/bin/sh\necho spawned > "${marker}"\nexit 1\n`, "utf8");
  chmodSync(canary, 0o755);

  const prevPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
    fn();
    expect(existsSync(marker)).toBe(false);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("git.ts", () => {
  test("standard git repo and nested subdirectory return sanitized repo basename without spawning git", () => {
    const root = makeTempDir();
    const repo = join(root, "My Repo.v2");
    const nested = join(repo, "packages", "sub-app");
    mkdirSync(nested, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });

    expect(statSync(join(repo, ".git")).isDirectory()).toBe(true);
    expect(getRepoName(repo)).toBe("My-Repo-v2");
    expect(getRepoName(nested)).toBe("My-Repo-v2");

    assertNoGitSpawn(() => {
      expect(getRepoName(nested)).toBe("My-Repo-v2");
    });
  });

  test("linked git worktree resolves primary repository name via --git-common-dir", () => {
    const root = makeTempDir();
    const primary = join(root, "primary-repo");
    const worktree = join(root, "feature-wt");
    mkdirSync(primary, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: primary });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "init",
        "-q",
      ],
      { cwd: primary },
    );
    execFileSync("git", ["worktree", "add", worktree, "-b", "feature-wt", "-q"], {
      cwd: primary,
    });

    const nested = join(worktree, "nested", "dir");
    mkdirSync(nested, { recursive: true });

    expect(statSync(join(worktree, ".git")).isFile()).toBe(true);
    expect(getRepoName(worktree)).toBe("primary-repo");
    expect(getRepoName(nested)).toBe("primary-repo");

    const decoy = join(root, "decoy-repo");
    mkdirSync(decoy, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: decoy });
    const prevGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = join(decoy, ".git");
    try {
      expect(getRepoName(worktree)).toBe("primary-repo");
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
    }
  });

  test("non-git directory returns sanitized directory basename without spawning git", () => {
    const root = makeTempDir();
    const plainDir = join(root, "plain dir!v2");
    const childDir = join(plainDir, "child dir");
    mkdirSync(childDir, { recursive: true });

    expect(getRepoName(plainDir)).toBe("plain-dir-v2");
    expect(getRepoName(childDir)).toBe("child-dir");

    assertNoGitSpawn(() => {
      expect(getRepoName(plainDir)).toBe("plain-dir-v2");
      expect(getRepoName(childDir)).toBe("child-dir");
    });
  });

  test("findNearestGitRoot respects stop directory and getSessionScopes deduplicates", () => {
    const root = makeTempDir();
    const repo = join(root, "scope-repo");
    const nested = join(repo, "packages", "app");
    mkdirSync(nested, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });

    expect(findNearestGitRoot(nested, join(repo, "packages"))).toBeNull();
    expect(findNearestGitRoot(nested, repo)).toBe(repo);
    expect(sanitizeSessionPart("///")).toBe("default");

    const scopes = getSessionScopes(nested);
    expect(scopes[0]).toBe("scope-repo");
    expect(new Set(scopes).size).toBe(scopes.length);
  });
});
