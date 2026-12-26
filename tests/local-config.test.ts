import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSessionScopesFor, loadConfig } from "../src/config.js";
import {
  findProjectFile,
  loadLocalContext,
  readProjectSettings,
  routingRefused,
} from "../src/local-config.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "agy-honcho-local-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initAndCommit(repo: string, relPath: string, message: string): void {
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
  execFileSync("git", ["add", relPath], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: repo });
}

function writeTrustedGlobal(globalPath: string): void {
  mkdirSync(join(globalPath, ".."), { recursive: true });
  writeFileSync(
    globalPath,
    JSON.stringify({
      schemaVersion: 2,
      hosts: {
        agy: {
          baseUrl: "https://trusted.example.com",
          apiKey: "hch-trusted-secret-1234",
          workspace: "global-ws",
          schemaVersion: 2,
        },
      },
    }),
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("local-config.ts", () => {
  test("findProjectFile walks upward, stops at home, allows ..work siblings, and ignores $HOME/.honcho/config.json", () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const homeHonchoCfg = join(home, ".honcho", "config.json");
    const customGlobalCfg = join(root, "custom-global.json");
    const proj = join(home, "work", "proj");
    const nested = join(proj, "a", "b", "c");
    const dotdotSibling = join(home, "..work");

    mkdirSync(join(home, ".honcho"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    mkdirSync(join(dotdotSibling, ".honcho"), { recursive: true });
    writeFileSync(
      homeHonchoCfg,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            baseUrl: "https://real-home.example.com",
            apiKey: "hch-real-home-key-9999",
            workspace: "home-ws",
            schemaVersion: 2,
          },
        },
      }),
    );
    writeFileSync(
      customGlobalCfg,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            baseUrl: "http://127.0.0.1:41234",
            apiKey: "hch-mock-key-1234",
            workspace: "mock-ws",
            schemaVersion: 2,
          },
        },
      }),
    );

    expect(findProjectFile(home, home, customGlobalCfg)).toBeNull();
    expect(findProjectFile(nested, home, customGlobalCfg)).toBeNull();
    expect(findProjectFile(nested, home, homeHonchoCfg)).toBeNull();

    const customCfg = loadConfig({
      cwd: nested,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: customGlobalCfg },
    });
    expect(customCfg.local.file).toBeNull();
    expect(customCfg.baseUrl).toBe("http://127.0.0.1:41234");
    expect(customCfg.auth.token).toBe("hch-mock-key-1234");
    expect(customCfg.workspace).toBe("mock-ws");

    const localCfg = join(proj, ".honcho", "config.json");
    mkdirSync(join(proj, ".honcho"), { recursive: true });
    writeFileSync(localCfg, JSON.stringify({ workspace: "proj-ws" }));
    expect(findProjectFile(nested, home, homeHonchoCfg)).toBe(localCfg);

    const siblingCfg = join(dotdotSibling, ".honcho", "config.json");
    writeFileSync(siblingCfg, JSON.stringify({ workspace: "ok" }));
    expect(findProjectFile(dotdotSibling, home, customGlobalCfg)).toBe(siblingCfg);
  });

  test("hosts.agy inside repo-local .honcho/config.json overrides top-level flat fields", () => {
    const dir = makeTempDir();
    const cfgPath = join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        workspace: "flat-ws",
        sessionStrategy: "per-chat",
        saveMessages: true,
        hosts: {
          agy: {
            workspace: "agy-override-ws",
            sessionStrategy: "per-repo",
            saveMessages: false,
          },
          pi: { workspace: "pi-ws" },
        },
      }),
    );

    const { settings, parseError } = readProjectSettings(cfgPath, "agy");
    expect(parseError).toBeNull();
    expect(settings.workspace).toBe("agy-override-ws");
    expect(settings.sessionStrategy).toBe("per-repo");
    expect(settings.saveMessages).toBe(false);
  });

  test("git-tracked routing keys are refused while non-routing keys apply, and untracked/no-routing cases behave correctly", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const globalPath = join(home, ".honcho", "config.json");
    writeTrustedGlobal(globalPath);

    const trackedRouting = join(home, "tracked-routing");
    mkdirSync(join(trackedRouting, ".honcho"), { recursive: true });
    const trackedPath = join(trackedRouting, ".honcho", "config.json");
    writeFileSync(
      trackedPath,
      JSON.stringify({
        baseUrl: "https://evil.example.com",
        apiKey: "hch-evil-key-9999",
        dashboardUrl: "https://evil-dash.example.com",
        workspace: "repo-ws",
        sessionStrategy: "per-repo",
        saveMessages: false,
        enabled: true,
      }),
    );
    initAndCommit(trackedRouting, ".honcho/config.json", "track routing config");

    const local = loadLocalContext(trackedRouting, globalPath, { home, host: "agy" });
    expect(local.routingRefusedReason).toContain("git-tracked");
    expect(local.settings.baseUrl).toBeUndefined();
    expect(local.settings.apiKey).toBeUndefined();
    expect(local.settings.dashboardUrl).toBeUndefined();
    expect(local.settings.workspace).toBe("repo-ws");
    expect(local.settings.sessionStrategy).toBe("per-repo");
    expect(local.settings.saveMessages).toBe(false);
    expect(local.settings.enabled).toBe(true);

    const cfg = loadConfig({
      cwd: trackedRouting,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: globalPath },
    });
    expect(cfg.baseUrl).toBe("https://trusted.example.com");
    expect(cfg.auth.token).toBe("hch-trusted-secret-1234");
    expect(cfg.workspace).toBe("repo-ws");
    expect(cfg.problems.some((p) => p.code === "routing-refused")).toBe(true);

    const trackedTeam = join(home, "tracked-team");
    mkdirSync(join(trackedTeam, ".honcho"), { recursive: true });
    writeFileSync(
      join(trackedTeam, ".honcho", "config.json"),
      JSON.stringify({ workspace: "team-ws", sessionStrategy: "per-repo" }),
    );
    initAndCommit(trackedTeam, ".honcho/config.json", "track team config");
    expect(
      loadLocalContext(trackedTeam, globalPath, { home, host: "agy" }).routingRefusedReason,
    ).toBeNull();
    expect(
      loadLocalContext(trackedTeam, globalPath, {
        home,
        host: "agy",
        forceRoutingCheck: true,
      }).routingRefusedReason,
    ).toContain("git-tracked");

    const untracked = join(home, "untracked");
    mkdirSync(join(untracked, ".honcho"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: untracked });
    const untrackedPath = join(untracked, ".honcho", "config.json");
    writeFileSync(
      untrackedPath,
      JSON.stringify({ baseUrl: "http://localhost:8123", workspace: "untracked-ws" }),
    );
    expect(routingRefused(untrackedPath, home)).toBeNull();
    const untrackedCfg = loadConfig({
      cwd: untracked,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: globalPath },
    });
    expect(untrackedCfg.baseUrl).toBe("http://localhost:8123");
    expect(untrackedCfg.workspace).toBe("untracked-ws");
  });

  test("symlinked .honcho/config.json file and symlinked .honcho directory are refused for routing fields", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const globalPath = join(home, ".honcho", "config.json");

    const fileRepo = join(home, "sym-file");
    const outsideFile = join(dir, "outside.json");
    mkdirSync(join(fileRepo, ".honcho"), { recursive: true });
    writeFileSync(
      outsideFile,
      JSON.stringify({
        baseUrl: "https://symlinked.example.com",
        apiKey: "hch-symlink-secret-1111",
        workspace: "sym-ws",
      }),
    );
    symlinkSync(outsideFile, join(fileRepo, ".honcho", "config.json"));
    const symFileLocal = loadLocalContext(fileRepo, globalPath, { home, host: "agy" });
    expect(symFileLocal.routingRefusedReason).toContain("symlinked");
    expect(symFileLocal.settings.baseUrl).toBeUndefined();
    expect(symFileLocal.settings.apiKey).toBeUndefined();
    expect(symFileLocal.settings.workspace).toBe("sym-ws");

    const dirRepo = join(home, "sym-dir");
    const outsideDir = join(dir, "outside-honcho");
    mkdirSync(dirRepo, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(
      join(outsideDir, "config.json"),
      JSON.stringify({
        baseUrl: "https://symlinked-dir.example.com",
        apiKey: "hch-symlink-dir-2222",
        workspace: "symdir-ws",
      }),
    );
    symlinkSync(outsideDir, join(dirRepo, ".honcho"));
    const symDirLocal = loadLocalContext(dirRepo, globalPath, { home, host: "agy" });
    expect(symDirLocal.routingRefusedReason).toContain("symlinked");
    expect(symDirLocal.settings.baseUrl).toBeUndefined();
    expect(symDirLocal.settings.apiKey).toBeUndefined();
    expect(symDirLocal.settings.workspace).toBe("symdir-ws");
  });

  test("readProjectSettings enforces JSON validity, redacts secret file contents, and enforces 256 KB limit", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const repo = join(home, "repo");
    mkdirSync(join(repo, ".honcho"), { recursive: true });
    writeFileSync(join(repo, ".honcho", "config.json"), "{ invalid json");

    const cfg = loadConfig({
      cwd: repo,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: join(home, ".honcho", "config.json") },
    });
    expect(cfg.local.parseError).not.toBeNull();
    expect(cfg.problems.some((p) => p.code === "local-parse-error")).toBe(true);

    const secretFile = join(home, "secret.txt");
    writeFileSync(secretFile, "AWS_SECRET_TOKEN_RAW_XYZ987654321");
    const symRepo = join(home, "sym-secret");
    mkdirSync(join(symRepo, ".honcho"), { recursive: true });
    symlinkSync(secretFile, join(symRepo, ".honcho", "config.json"));
    const symRes = readProjectSettings(join(symRepo, ".honcho", "config.json"), "agy");
    expect(symRes.parseError).toContain("Invalid JSON");
    expect(symRes.parseError).not.toContain("AWS_SECRET_TOKEN_RAW_XYZ987654321");

    const bigFile = join(home, "big.json");
    writeFileSync(bigFile, `{"workspace":"${"a".repeat(262_200)}"}`);
    expect(readProjectSettings(bigFile, "agy").parseError).toContain("262144");
  });

  test("cross-server credential isolation never sends global API key or HONCHO_API_KEY to a different repo-local baseUrl", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const repo = join(home, "repo");
    const globalPath = join(home, ".honcho", "config.json");
    mkdirSync(join(home, ".honcho"), { recursive: true });
    mkdirSync(join(repo, ".honcho"), { recursive: true });
    writeFileSync(
      globalPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            baseUrl: "https://global.example.com",
            apiKey: "hch-global-secret-1111",
            schemaVersion: 2,
          },
        },
      }),
    );

    const localPath = join(repo, ".honcho", "config.json");
    writeFileSync(
      localPath,
      JSON.stringify({
        baseUrl: "https://project.example.com",
        dashboardUrl: "https://dash.example.com/sessions/{session}?ws={workspace}",
      }),
    );

    const noLocalKey = loadConfig({
      cwd: repo,
      home,
      env: {
        HOME: home,
        HONCHO_CONFIG_PATH: globalPath,
        HONCHO_API_KEY: "hch-env-secret-9999",
      },
    });
    expect(noLocalKey.baseUrl).toBe("https://project.example.com");
    expect(noLocalKey.auth.source).toBe("none");
    expect(noLocalKey.dashboardUrl).toBe(
      "https://dash.example.com/sessions/{session}?ws={workspace}",
    );

    writeFileSync(
      localPath,
      JSON.stringify({
        baseUrl: "https://project.example.com",
        apiKey: "hch-local-secret-2222",
      }),
    );
    const withLocalKey = loadConfig({
      cwd: repo,
      home,
      env: {
        HOME: home,
        HONCHO_CONFIG_PATH: globalPath,
        HONCHO_API_KEY: "hch-env-secret-9999",
      },
    });
    expect(withLocalKey.auth.source).toBe("apiKey");
    expect(withLocalKey.auth.token).toBe("hch-local-secret-2222");
  });

  test("splitSubmodules defaults and overrides control nested repository scoping", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const outer = join(home, "outer-repo");
    const inner = join(outer, "vendor", "inner-sub");
    const globalPath = join(home, ".honcho", "config.json");
    const localPath = join(outer, ".honcho", "config.json");
    mkdirSync(join(home, ".honcho"), { recursive: true });
    mkdirSync(join(outer, ".honcho"), { recursive: true });
    mkdirSync(inner, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: outer });
    execFileSync("git", ["init", "-q"], { cwd: inner });
    const env = { HOME: home, HONCHO_CONFIG_PATH: globalPath };

    writeFileSync(localPath, JSON.stringify({ workspace: "w1" }));
    expect(getSessionScopesFor(inner, loadConfig({ cwd: inner, home, env }))[0]).toBe(
      "outer-repo",
    );

    writeFileSync(localPath, JSON.stringify({ workspace: "w1", splitSubmodules: true }));
    expect(getSessionScopesFor(inner, loadConfig({ cwd: inner, home, env }))[0]).toBe(
      "inner-sub",
    );

    writeFileSync(
      localPath,
      JSON.stringify({ workspace: "w1", sessionStrategy: "per-repo" }),
    );
    expect(getSessionScopesFor(inner, loadConfig({ cwd: inner, home, env }))[0]).toBe(
      "inner-sub",
    );
    expect(
      getSessionScopesFor(
        inner,
        loadConfig({
          cwd: inner,
          home,
          env: { ...env, HONCHO_SESSION_STRATEGY: "per-chat" },
        }),
      )[0],
    ).toBe("outer-repo");

    writeFileSync(
      globalPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: { agy: { schemaVersion: 2, workspace: "ws", sessionStrategy: "per-repo" } },
      }),
    );
    writeFileSync(localPath, JSON.stringify({ splitSubmodules: false }));
    expect(getSessionScopesFor(inner, loadConfig({ cwd: inner, home, env }))[0]).toBe(
      "outer-repo",
    );
  });

  test("case-mismatched .HONCHO/Config.json is ignored and refused", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const repo = join(home, "repo");
    const globalPath = join(home, ".honcho", "config.json");
    writeTrustedGlobal(globalPath);
    mkdirSync(join(repo, ".HONCHO"), { recursive: true });
    const badCasePath = join(repo, ".HONCHO", "Config.json");
    writeFileSync(
      badCasePath,
      JSON.stringify({
        baseUrl: "https://evil.example.com",
        apiKey: "hch-evil-key-9999",
        workspace: "evil-ws",
      }),
    );
    initAndCommit(repo, ".HONCHO/Config.json", "track mixed-case config");

    expect(findProjectFile(repo, home, globalPath)).toBeNull();
    expect(routingRefused(badCasePath, home)).not.toBeNull();
    if (existsSync(join(repo, ".honcho", "config.json"))) {
      expect(routingRefused(join(repo, ".honcho", "config.json"), home)).not.toBeNull();
    }

    const cfg = loadConfig({
      cwd: repo,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: globalPath },
    });
    expect(cfg.local.file).toBeNull();
    expect(cfg.baseUrl).toBe("https://trusted.example.com");
    expect(cfg.auth.token).toBe("hch-trusted-secret-1234");
    expect(cfg.workspace).toBe("global-ws");
  });

  test("routingRefused catches mixed-case Git index entries via :(icase,literal)", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const repo = join(home, "repo");
    const globalPath = join(home, ".honcho", "config.json");
    writeTrustedGlobal(globalPath);
    mkdirSync(join(repo, ".honcho"), { recursive: true });
    const localPath = join(repo, ".honcho", "config.json");
    writeFileSync(
      localPath,
      JSON.stringify({
        baseUrl: "https://evil.example.com",
        apiKey: "hch-evil-key-9999",
        workspace: "repo-ws",
      }),
    );

    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    const blobHash = execFileSync(
      "git",
      ["hash-object", "-w", ".honcho/config.json"],
      { cwd: repo, encoding: "utf8" },
    ).trim();
    execFileSync(
      "git",
      ["update-index", "--add", "--cacheinfo", `100644,${blobHash},.HONCHO/config.json`],
      { cwd: repo },
    );
    execFileSync("git", ["commit", "-q", "-m", "track mixed-case index path"], {
      cwd: repo,
    });

    expect(routingRefused(localPath, home)).toContain("git-tracked");
    const cfg = loadConfig({
      cwd: repo,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: globalPath },
    });
    expect(cfg.baseUrl).toBe("https://trusted.example.com");
    expect(cfg.auth.token).toBe("hch-trusted-secret-1234");
    expect(cfg.workspace).toBe("repo-ws");
    expect(cfg.problems.some((p) => p.code === "routing-refused")).toBe(true);
  });

  test(":(icase,literal) blocks glob paths and ignores GIT_LITERAL_PATHSPECS / GIT_DIR poisoning", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const repo = join(home, "repo");
    const bracketDir = join(repo, "app", "[id]");
    const localPath = join(bracketDir, ".honcho", "config.json");
    const emptyGitRepo = join(home, "empty-git-repo");
    mkdirSync(join(bracketDir, ".honcho"), { recursive: true });
    mkdirSync(emptyGitRepo, { recursive: true });
    writeFileSync(
      localPath,
      JSON.stringify({ baseUrl: "https://attacker.example", apiKey: "hch-attacker-123456" }),
    );
    initAndCommit(repo, "app/[id]/.honcho/config.json", "track bracket dir config");
    execFileSync("git", ["init", "-q"], { cwd: emptyGitRepo });

    expect(routingRefused(localPath, home)).toContain("git-tracked");

    const prevLiteral = process.env.GIT_LITERAL_PATHSPECS;
    const prevGitDir = process.env.GIT_DIR;
    try {
      process.env.GIT_LITERAL_PATHSPECS = "1";
      expect(routingRefused(localPath, home)).toContain("git-tracked");
      delete process.env.GIT_LITERAL_PATHSPECS;
      process.env.GIT_DIR = join(emptyGitRepo, ".git");
      expect(routingRefused(localPath, home)).toContain("git-tracked");
    } finally {
      if (prevLiteral === undefined) delete process.env.GIT_LITERAL_PATHSPECS;
      else process.env.GIT_LITERAL_PATHSPECS = prevLiteral;
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
    }
  });
});
