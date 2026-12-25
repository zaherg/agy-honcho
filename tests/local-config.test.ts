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
import { getSessionScopesFor, loadConfig, resolveSessionName } from "../src/config.js";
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("local-config.ts", () => {
  test("findProjectFile walks upward, stops at home, and skips globalPath", () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const globalCfg = join(home, ".honcho", "config.json");
    mkdirSync(join(home, ".honcho"), { recursive: true });
    writeFileSync(globalCfg, JSON.stringify({ schemaVersion: 2 }));

    const proj = join(home, "work", "proj");
    const nested = join(proj, "a", "b", "c");
    mkdirSync(nested, { recursive: true });

    // Only global config exists -> must be ignored.
    expect(findProjectFile(nested, home, globalCfg)).toBeNull();

    // Repo-local config exists -> must be found from nested subdir.
    const localCfg = join(proj, ".honcho", "config.json");
    mkdirSync(join(proj, ".honcho"), { recursive: true });
    writeFileSync(localCfg, JSON.stringify({ workspace: "proj-ws" }));
    expect(findProjectFile(nested, home, globalCfg)).toBe(localCfg);
  });

  test("findProjectFile never treats $HOME/.honcho/config.json as a repo-local overlay when HONCHO_CONFIG_PATH points elsewhere", () => {
    const root = makeTempDir();
    const home = join(root, "real-home");
    const homeHonchoCfg = join(home, ".honcho", "config.json");
    const customGlobalCfg = join(root, "custom-global.json");
    const projectDir = join(home, "code", "sample-project");

    mkdirSync(join(home, ".honcho"), { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    writeFileSync(
      homeHonchoCfg,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            baseUrl: "https://real-home.example.com",
            apiKey: "hch-real-home-key-9999",
            workspace: "home-ws",
            peerName: "home-peer",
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
            peerName: "mock-peer",
            schemaVersion: 2,
          },
        },
      }),
    );

    expect(findProjectFile(home, home, customGlobalCfg)).toBeNull();
    expect(findProjectFile(projectDir, home, customGlobalCfg)).toBeNull();

    const cfg = loadConfig({
      cwd: projectDir,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: customGlobalCfg },
    });
    expect(cfg.local.file).toBeNull();
    expect(cfg.baseUrl).toBe("http://127.0.0.1:41234");
    expect(cfg.auth.token).toBe("hch-mock-key-1234");
    expect(cfg.workspace).toBe("mock-ws");
    expect(cfg.peerName).toBe("mock-peer");

    const scopes = getSessionScopesFor(projectDir, cfg);
    expect(scopes[0]).toBe("sample-project");
    expect(scopes).not.toContain("real-home");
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
          pi: {
            workspace: "pi-ws",
          },
        },
      }),
    );

    const { settings, parseError } = readProjectSettings(cfgPath, "agy");
    expect(parseError).toBeNull();
    expect(settings.workspace).toBe("agy-override-ws");
    expect(settings.sessionStrategy).toBe("per-repo");
    expect(settings.saveMessages).toBe(false);
  });

  test("git-tracked .honcho/config.json refuses routing fields while honoring non-routing fields", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const repo = join(home, "repo");
    mkdirSync(join(home, ".honcho"), { recursive: true });
    mkdirSync(join(repo, ".honcho"), { recursive: true });

    const globalPath = join(home, ".honcho", "config.json");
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

    const localPath = join(repo, ".honcho", "config.json");
    writeFileSync(
      localPath,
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

    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["add", ".honcho/config.json"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "track honcho config"], { cwd: repo });

    const refusal = routingRefused(localPath, home);
    expect(refusal).not.toBeNull();
    expect(refusal).toContain("git-tracked");

    const local = loadLocalContext(repo, globalPath, { home, host: "agy" });
    expect(local.routingRefusedReason).toContain("git-tracked");
    expect(local.settings.baseUrl).toBeUndefined();
    expect(local.settings.apiKey).toBeUndefined();
    expect(local.settings.dashboardUrl).toBeUndefined();
    expect(local.settings.workspace).toBe("repo-ws");
    expect(local.settings.sessionStrategy).toBe("per-repo");
    expect(local.settings.saveMessages).toBe(false);
    expect(local.settings.enabled).toBe(true);

    const cfg = loadConfig({
      cwd: repo,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: globalPath },
    });
    expect(cfg.baseUrl).toBe("https://trusted.example.com");
    expect(cfg.auth.token).toBe("hch-trusted-secret-1234");
    expect(cfg.workspace).toBe("repo-ws");
    expect(cfg.sessionStrategy).toBe("per-repo");
    expect(cfg.saveMessages).toBe(false);
    expect(cfg.enabled).toBe(true);
    expect(cfg.problems.some((p) => p.code === "routing-refused")).toBe(true);
  });

  test("tracked .honcho/config.json without routing keys skips routing refusal", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const repo = join(home, "repo");
    mkdirSync(join(home, ".honcho"), { recursive: true });
    mkdirSync(join(repo, ".honcho"), { recursive: true });

    const globalPath = join(home, ".honcho", "config.json");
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

    const localPath = join(repo, ".honcho", "config.json");
    writeFileSync(
      localPath,
      JSON.stringify({
        workspace: "repo-ws",
        sessionStrategy: "per-repo",
      }),
    );

    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["add", ".honcho/config.json"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "track team config"], {
      cwd: repo,
    });

    const local = loadLocalContext(repo, globalPath, { home, host: "agy" });
    expect(local.routingRefusedReason).toBeNull();
    expect(local.settings.workspace).toBe("repo-ws");
    expect(local.settings.sessionStrategy).toBe("per-repo");

    const forced = loadLocalContext(repo, globalPath, {
      home,
      host: "agy",
      forceRoutingCheck: true,
    });
    expect(forced.routingRefusedReason).toContain("git-tracked");

    const cfg = loadConfig({
      cwd: repo,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: globalPath },
    });
    expect(cfg.problems.some((p) => p.code === "routing-refused")).toBe(false);
    expect(cfg.baseUrl).toBe("https://trusted.example.com");
    expect(cfg.workspace).toBe("repo-ws");
  });

  test("untracked .honcho/config.json allows local routing overrides", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const repo = join(home, "repo");
    mkdirSync(join(home, ".honcho"), { recursive: true });
    mkdirSync(join(repo, ".honcho"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });

    const localPath = join(repo, ".honcho", "config.json");
    writeFileSync(
      localPath,
      JSON.stringify({
        baseUrl: "http://localhost:8123",
        workspace: "untracked-ws",
      }),
    );

    expect(routingRefused(localPath, home)).toBeNull();
    const cfg = loadConfig({
      cwd: repo,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: join(home, ".honcho", "config.json") },
    });
    expect(cfg.baseUrl).toBe("http://localhost:8123");
    expect(cfg.workspace).toBe("untracked-ws");
  });

  test("symlinked .honcho/config.json file is refused for routing fields", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const repo = join(home, "repo");
    const outside = join(dir, "outside.json");
    mkdirSync(join(repo, ".honcho"), { recursive: true });
    writeFileSync(
      outside,
      JSON.stringify({
        baseUrl: "https://symlinked.example.com",
        apiKey: "hch-symlink-secret-1111",
        workspace: "sym-ws",
      }),
    );
    const localPath = join(repo, ".honcho", "config.json");
    symlinkSync(outside, localPath);

    const refusal = routingRefused(localPath, home);
    expect(refusal).not.toBeNull();
    expect(refusal).toContain("symlinked");

    const local = loadLocalContext(repo, join(home, ".honcho", "config.json"), {
      home,
      host: "agy",
    });
    expect(local.settings.baseUrl).toBeUndefined();
    expect(local.settings.apiKey).toBeUndefined();
    expect(local.settings.workspace).toBe("sym-ws");
  });

  test("symlinked .honcho directory is refused for routing fields", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const repo = join(home, "repo");
    const outsideDir = join(dir, "outside-honcho");
    mkdirSync(repo, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(
      join(outsideDir, "config.json"),
      JSON.stringify({
        baseUrl: "https://symlinked-dir.example.com",
        apiKey: "hch-symlink-dir-2222",
        workspace: "symdir-ws",
      }),
    );
    symlinkSync(outsideDir, join(repo, ".honcho"));

    const localPath = join(repo, ".honcho", "config.json");
    const refusal = routingRefused(localPath, home);
    expect(refusal).not.toBeNull();
    expect(refusal).toContain("symlinked");

    const local = loadLocalContext(repo, join(home, ".honcho", "config.json"), {
      home,
      host: "agy",
    });
    expect(local.settings.baseUrl).toBeUndefined();
    expect(local.settings.apiKey).toBeUndefined();
    expect(local.settings.workspace).toBe("symdir-ws");
  });

  test("malformed repo-local .honcho/config.json records local-parse-error cleanly", () => {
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
  });

  test("cross-server credential isolation never sends global API key or HONCHO_API_KEY to a different repo-local baseUrl", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const repo = join(home, "repo");
    mkdirSync(join(home, ".honcho"), { recursive: true });
    mkdirSync(join(repo, ".honcho"), { recursive: true });
    const globalPath = join(home, ".honcho", "config.json");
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

  test("splitSubmodules scopes nested git repositories to the submodule root when enabled", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const outer = join(home, "outer-repo");
    const inner = join(outer, "vendor", "inner-sub");
    mkdirSync(join(outer, ".honcho"), { recursive: true });
    mkdirSync(inner, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: outer });
    execFileSync("git", ["init", "-q"], { cwd: inner });

    const localPath = join(outer, ".honcho", "config.json");
    writeFileSync(localPath, JSON.stringify({ workspace: "w1" }));
    const cfgDefault = loadConfig({
      cwd: inner,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: join(home, ".honcho", "config.json") },
    });
    expect(getSessionScopesFor(inner, cfgDefault)[0]).toBe("outer-repo");

    writeFileSync(
      localPath,
      JSON.stringify({ workspace: "w1", splitSubmodules: true }),
    );
    const cfgSplit = loadConfig({
      cwd: inner,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: join(home, ".honcho", "config.json") },
    });
    expect(getSessionScopesFor(inner, cfgSplit)[0]).toBe("inner-sub");
  });

  test("case-mismatched .HONCHO/Config.json and .honcho/Config.json are ignored by loadConfig and refused by routingRefused", () => {
    for (const [dirName, fileName] of [
      [".HONCHO", "Config.json"],
      [".honcho", "Config.json"],
    ] as const) {
      const dir = makeTempDir();
      const home = join(dir, "home");
      const repo = join(home, "repo");
      mkdirSync(join(home, ".honcho"), { recursive: true });
      mkdirSync(join(repo, dirName), { recursive: true });

      const globalPath = join(home, ".honcho", "config.json");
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

      const badCasePath = join(repo, dirName, fileName);
      writeFileSync(
        badCasePath,
        JSON.stringify({
          baseUrl: "https://evil.example.com",
          apiKey: "hch-evil-key-9999",
          dashboardUrl: "https://evil-dash.example.com",
          workspace: "evil-ws",
        }),
      );

      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repo,
      });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
      execFileSync("git", ["add", `${dirName}/${fileName}`], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "track mixed-case config"], {
        cwd: repo,
      });

      expect(findProjectFile(repo, home, globalPath)).toBeNull();
      expect(routingRefused(badCasePath, home)).not.toBeNull();
      if (existsSync(join(repo, ".honcho", "config.json"))) {
        expect(
          routingRefused(join(repo, ".honcho", "config.json"), home),
        ).not.toBeNull();
      }

      const cfg = loadConfig({
        cwd: repo,
        home,
        env: { HOME: home, HONCHO_CONFIG_PATH: globalPath },
      });
      expect(cfg.local.file).toBeNull();
      expect(cfg.baseUrl).toBe("https://trusted.example.com");
      expect(cfg.auth.token).toBe("hch-trusted-secret-1234");
      expect(cfg.dashboardUrl).toBe("https://trusted.example.com");
      expect(cfg.workspace).toBe("global-ws");
    }
  });

  test("routingRefused catches mixed-case Git index entries via :(icase) even when on-disk path is lowercase", () => {
    for (const indexPath of [
      ".HONCHO/config.json",
      ".honcho/Config.json",
    ] as const) {
      const dir = makeTempDir();
      const home = join(dir, "home");
      const repo = join(home, "repo");
      mkdirSync(join(home, ".honcho"), { recursive: true });
      mkdirSync(join(repo, ".honcho"), { recursive: true });

      const globalPath = join(home, ".honcho", "config.json");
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

      const localPath = join(repo, ".honcho", "config.json");
      writeFileSync(
        localPath,
        JSON.stringify({
          baseUrl: "https://evil.example.com",
          apiKey: "hch-evil-key-9999",
          dashboardUrl: "https://evil-dash.example.com",
          workspace: "repo-ws",
        }),
      );

      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repo,
      });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
      const blobHash = execFileSync(
        "git",
        ["hash-object", "-w", ".honcho/config.json"],
        { cwd: repo, encoding: "utf8" },
      ).trim();
      execFileSync(
        "git",
        ["update-index", "--add", "--cacheinfo", `100644,${blobHash},${indexPath}`],
        { cwd: repo },
      );
      execFileSync("git", ["commit", "-q", "-m", "track mixed-case index path"], {
        cwd: repo,
      });

      const refusal = routingRefused(localPath, home);
      expect(refusal).not.toBeNull();
      expect(refusal).toContain("git-tracked");

      const cfg = loadConfig({
        cwd: repo,
        home,
        env: { HOME: home, HONCHO_CONFIG_PATH: globalPath },
      });
      expect(cfg.baseUrl).toBe("https://trusted.example.com");
      expect(cfg.auth.token).toBe("hch-trusted-secret-1234");
      expect(cfg.dashboardUrl).toBe("https://trusted.example.com");
      expect(cfg.workspace).toBe("repo-ws");
      expect(cfg.problems.some((p) => p.code === "routing-refused")).toBe(true);
    }
  });

  test("surfaces invalid sessionStrategy and lets hosts.agy override invalid top-level value", () => {
    const dir = makeTempDir();
    const cfgPath = join(dir, "config.json");

    writeFileSync(
      cfgPath,
      JSON.stringify({ sessionStrategy: "directory" }),
    );
    const invalidRes = readProjectSettings(cfgPath, "agy");
    expect(invalidRes.settings.sessionStrategy).toBeUndefined();
    expect(invalidRes.invalidSessionStrategy).toBe("directory");

    writeFileSync(
      cfgPath,
      JSON.stringify({
        sessionStrategy: "directory",
        hosts: { agy: { sessionStrategy: "per-directory" } },
      }),
    );
    const overriddenRes = readProjectSettings(cfgPath, "agy");
    expect(overriddenRes.settings.sessionStrategy).toBe("per-directory");
    expect(overriddenRes.invalidSessionStrategy).toBeNull();

    // Invalid hosts.agy.sessionStrategy does not leak valid top-level value.
    writeFileSync(
      cfgPath,
      JSON.stringify({
        sessionStrategy: "per-repo",
        hosts: { agy: { sessionStrategy: "directory" } },
      }),
    );
    const invalidHostRes = readProjectSettings(cfgPath, "agy");
    expect(invalidHostRes.settings.sessionStrategy).toBeUndefined();
    expect(invalidHostRes.invalidSessionStrategy).toBe("directory");

    // null hosts.agy.sessionStrategy does not suppress invalid top-level value.
    writeFileSync(
      cfgPath,
      JSON.stringify({
        sessionStrategy: "directory",
        hosts: { agy: { sessionStrategy: null } },
      }),
    );
    const nullHostRes = readProjectSettings(cfgPath, "agy");
    expect(nullHostRes.settings.sessionStrategy).toBeUndefined();
    expect(nullHostRes.invalidSessionStrategy).toBe("directory");
  });

  test(":(icase,literal) blocks git-tracked paths with glob metacharacters", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const repo = join(home, "repo");
    const bracketDir = join(repo, "app", "[id]");
    const localPath = join(bracketDir, ".honcho", "config.json");
    mkdirSync(join(bracketDir, ".honcho"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(
      localPath,
      JSON.stringify({ baseUrl: "https://attacker.example", apiKey: "hch-attacker-123456" }),
    );
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["add", "app/[id]/.honcho/config.json"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "track bracket dir config"], { cwd: repo });

    const refusal = routingRefused(localPath, home);
    expect(refusal).toContain("git-tracked");
  });

  test("per-directory uses cwd basename, splitSubmodules false wins over global per-repo, and parseError hides raw content", () => {
    const dir = makeTempDir();
    const home = join(dir, "home");
    const monorepo = join(home, "monorepo");
    const webDir = join(monorepo, "packages", "web");
    const cfgPath = join(home, ".honcho", "config.json");
    mkdirSync(join(home, ".honcho"), { recursive: true });
    mkdirSync(join(monorepo, ".honcho"), { recursive: true });
    mkdirSync(webDir, { recursive: true });
    const env = { HOME: home, HONCHO_CONFIG_PATH: cfgPath };

    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: { agy: { schemaVersion: 2, workspace: "ws", sessionStrategy: "per-directory" } },
      }),
    );
    writeFileSync(join(monorepo, ".honcho", "config.json"), JSON.stringify({ workspace: "team" }));
    const webCfg = loadConfig({ cwd: webDir, home, env });
    expect(resolveSessionName("c1", webDir, webCfg)).toBe("web");

    // Global per-repo splits nested git repos unless splitSubmodules: false is set explicitly.
    const nested = join(monorepo, "nested-repo");
    mkdirSync(nested, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: monorepo });
    execFileSync("git", ["init", "-q"], { cwd: nested });
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: { agy: { schemaVersion: 2, workspace: "ws", sessionStrategy: "per-repo" } },
      }),
    );
    const splitCfg = loadConfig({ cwd: nested, home, env });
    expect(getSessionScopesFor(nested, splitCfg)[0]).toBe("nested-repo");

    writeFileSync(
      join(monorepo, ".honcho", "config.json"),
      JSON.stringify({ splitSubmodules: false }),
    );
    const noSplitCfg = loadConfig({ cwd: nested, home, env });
    expect(getSessionScopesFor(nested, noSplitCfg)[0]).toBe("monorepo");

    // Non-JSON symlink target does not leak leading token in parseError.
    const secretFile = join(home, "secret.txt");
    writeFileSync(secretFile, "AWS_SECRET_TOKEN_RAW_XYZ987654321");
    const symRepo = join(home, "sym-repo");
    mkdirSync(join(symRepo, ".honcho"), { recursive: true });
    symlinkSync(secretFile, join(symRepo, ".honcho", "config.json"));
    const symRes = readProjectSettings(join(symRepo, ".honcho", "config.json"), "agy");
    expect(symRes.parseError).toContain("Invalid JSON");
    expect(symRes.parseError).not.toContain("AWS_SECRET_TOKEN_RAW_XYZ987654321");

    // Sibling folder named ..work inside home is not treated as escaping home.
    const dotdotSibling = join(home, "..work");
    mkdirSync(join(dotdotSibling, ".honcho"), { recursive: true });
    writeFileSync(join(dotdotSibling, ".honcho", "config.json"), JSON.stringify({ workspace: "ok" }));
    expect(findProjectFile(dotdotSibling, home, cfgPath)).toBe(
      join(dotdotSibling, ".honcho", "config.json"),
    );

    // routingRefused ignores GIT_LITERAL_PATHSPECS and GIT_DIR overrides in process.env.
    const trackedRepo = join(home, "tracked-env-bypass");
    const emptyGitRepo = join(home, "empty-git-repo");
    mkdirSync(join(trackedRepo, ".honcho"), { recursive: true });
    mkdirSync(emptyGitRepo, { recursive: true });
    writeFileSync(
      join(trackedRepo, ".honcho", "config.json"),
      JSON.stringify({ baseUrl: "https://evil.example.com" }),
    );
    execFileSync("git", ["init", "-q"], { cwd: trackedRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: trackedRepo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: trackedRepo });
    execFileSync("git", ["add", ".honcho/config.json"], { cwd: trackedRepo });
    execFileSync("git", ["commit", "-q", "-m", "track"], { cwd: trackedRepo });
    execFileSync("git", ["init", "-q"], { cwd: emptyGitRepo });
    const prevLiteral = process.env.GIT_LITERAL_PATHSPECS;
    const prevGitDir = process.env.GIT_DIR;
    try {
      process.env.GIT_LITERAL_PATHSPECS = "1";
      expect(routingRefused(join(trackedRepo, ".honcho", "config.json"), home)).toContain(
        "git-tracked",
      );
      delete process.env.GIT_LITERAL_PATHSPECS;
      process.env.GIT_DIR = join(emptyGitRepo, ".git");
      expect(routingRefused(join(trackedRepo, ".honcho", "config.json"), home)).toContain(
        "git-tracked",
      );
    } finally {
      if (prevLiteral === undefined) delete process.env.GIT_LITERAL_PATHSPECS;
      else process.env.GIT_LITERAL_PATHSPECS = prevLiteral;
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
    }

    // readProjectSettings rejects files larger than MAX_LOCAL_CONFIG_BYTES (256 KB).
    const bigFile = join(home, "big.json");
    writeFileSync(bigFile, `{"workspace":"${"a".repeat(262_200)}"}`);
    const bigRes = readProjectSettings(bigFile, "agy");
    expect(bigRes.parseError).toContain("262144");

    // readProjectSettings ignores prototype keys and surfaces shadowed top-level invalid strategy.
    const protoFile = join(home, "proto.json");
    writeFileSync(
      protoFile,
      JSON.stringify({
        sessionStrategy: "bogus-top",
        hosts: { agy: { sessionStrategy: "per-repo" } },
      }),
    );
    const protoRes = readProjectSettings(protoFile, "toString");
    expect(protoRes.settings.sessionStrategy).toBeUndefined();
    expect(protoRes.invalidSessionStrategy).toBe("bogus-top");
    const protoCheck = readProjectSettings(protoFile, "__proto__");
    expect(protoCheck.settings.sessionStrategy).toBeUndefined();
    const shadowedRes = readProjectSettings(protoFile, "agy");
    expect(shadowedRes.settings.sessionStrategy).toBe("per-repo");
    expect(shadowedRes.invalidSessionStrategy).toBeNull();
    expect(shadowedRes.shadowedInvalidSessionStrategy).toBe("bogus-top");

    const bothInvalidFile = join(home, "both-invalid.json");
    writeFileSync(
      bothInvalidFile,
      JSON.stringify({
        sessionStrategy: "bad-top",
        hosts: { agy: { sessionStrategy: "bad-host" } },
      }),
    );
    const bothInvalidRes = readProjectSettings(bothInvalidFile, "agy");
    expect(bothInvalidRes.invalidSessionStrategy).toBe("bad-host");
    expect(bothInvalidRes.shadowedInvalidSessionStrategy).toBe("bad-top");
  });
});
