import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getSessionScopes } from "../src/git.js";
import { runSessionStart } from "../src/hooks/session-start.js";
import { runStop } from "../src/hooks/stop.js";
import { readConversationState } from "../src/state.js";
import type { AgySessionStartOutput } from "../src/types.js";
import {
  createMockHonchoServer,
  type MockHonchoServer,
} from "./helpers/mock-honcho.js";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SESSION_START_SCRIPT = join(REPO_ROOT, "hooks", "session-start.ts");
const STOP_SCRIPT = join(REPO_ROOT, "hooks", "stop.ts");

const tempDirs: string[] = [];
let mockServer: MockHonchoServer | null = null;

function makeTempDir(prefix = "agy-honcho-hooks-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSandboxPaths(root: string) {
  const homeDir = join(root, "home");
  const repoDir = join(root, "repo");
  const stateDir = join(root, "state");
  const configPath = join(homeDir, ".honcho", "config.json");
  const logPath = join(root, "agy-honcho.log");
  mkdirSync(join(homeDir, ".honcho"), { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { homeDir, repoDir, stateDir, configPath, logPath };
}

function writeGlobalConfig(
  configPath: string,
  agyBlock: Record<string, unknown>,
) {
  writeFileSync(
    configPath,
    JSON.stringify({ schemaVersion: 2, hosts: { agy: agyBlock } }, null, 2),
    "utf8",
  );
}

function makeEnv(paths: ReturnType<typeof makeSandboxPaths>) {
  return {
    HOME: paths.homeDir,
    HONCHO_CONFIG_PATH: paths.configPath,
    PLUGIN_DATA: paths.stateDir,
    HONCHO_LOG_PATH: paths.logPath,
  };
}

function extractSystemMessage(output: AgySessionStartOutput): string {
  const step = output.injectSteps?.[0];
  return step && "systemMessage" in step ? step.systemMessage.systemMessage : "";
}

async function runHookSubprocess(
  scriptPath: string,
  stdinText: string,
  envOverrides: Record<string, string>,
) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      v !== undefined &&
      !k.startsWith("HONCHO_") &&
      k !== "PLUGIN_ROOT" &&
      k !== "PLUGIN_DATA" &&
      k !== "AGY_PROJECT_DIR" &&
      k !== "AGY_CONVERSATION_ID" &&
      k !== "CONVERSATION_ID"
    ) {
      env[k] = v;
    }
  }
  Object.assign(env, envOverrides);

  return new Promise<{
    status: number | null;
    stdout: string;
    stderr: string;
    json: Record<string, unknown>;
  }>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`Hook subprocess timed out: ${scriptPath}`));
    }, 15_000);

    child.stdout.on("data", (chunk) =>
      stdoutChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
    );
    child.stderr.on("data", (chunk) =>
      stderrChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
    );
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      try {
        resolvePromise({
          status,
          stdout,
          stderr,
          json: JSON.parse(stdout.trim()) as Record<string, unknown>,
        });
      } catch (err) {
        rejectPromise(
          new Error(
            `Hook subprocess returned invalid JSON (${String(err)}); stdout=${stdout}; stderr=${stderr}`,
          ),
        );
      }
    });

    child.stdin.end(stdinText);
  });
}

beforeEach(async () => {
  mockServer = await createMockHonchoServer();
});

afterEach(async () => {
  if (mockServer) {
    await mockServer.close();
    mockServer = null;
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SessionStart hook", () => {
  test("subprocess emits valid AGY protojson with peer card, unified recall, and attached session peers", async () => {
    const server = mockServer!;
    const paths = makeSandboxPaths(makeTempDir());
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
    });
    server.setPeerCard("agy-test", "zaher", ["Prefers TypeScript", "Uses macOS"]);

    const res = await runHookSubprocess(
      SESSION_START_SCRIPT,
      JSON.stringify({
        conversationId: "conv-abc-123",
        workspacePaths: [paths.repoDir],
        modelName: "gemini-4",
      }),
      makeEnv(paths),
    );

    expect(res.status).toBe(0);
    expect(Object.keys(res.json)).toEqual(["injectSteps"]);
    const msg = (
      res.json.injectSteps as Array<{ systemMessage: { systemMessage: string } }>
    )[0]!.systemMessage.systemMessage;
    expect(msg).toContain("[Honcho Memory for zaher]:");
    expect(msg).toContain("- Prefers TypeScript");
    expect(msg).toContain("honcho_chat");

    const cardReq = server.requests.find((r) => r.path.endsWith("/card"));
    expect(cardReq).toBeDefined();
    expect(cardReq!.query.target).toBeUndefined();
    expect(cardReq!.query.peer_perspective).toBeUndefined();
    expect(server.sessionPeers.get("agy-test:conv-abc-123")).toEqual({
      zaher: {},
      agy: {},
    });
  });

  test("subprocess fails open with {} and exit 0 on invalid stdin and HTTP 500", async () => {
    const server = mockServer!;
    const paths = makeSandboxPaths(makeTempDir());
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy",
      peerName: "zaher",
    });

    const badStdin = await runHookSubprocess(
      SESSION_START_SCRIPT,
      "not-json",
      makeEnv(paths),
    );
    expect(badStdin.status).toBe(0);
    expect(badStdin.json).toEqual({});

    server.failStatus = 500;
    const http500 = await runHookSubprocess(
      SESSION_START_SCRIPT,
      JSON.stringify({ conversationId: "conv-500", workspacePaths: [paths.repoDir] }),
      makeEnv(paths),
    );
    expect(http500.status).toBe(0);
    expect(http500.json).toEqual({});
  });

  test("subprocess exits promptly on hung connections without waiting for orphaned SDK retry timers", async () => {
    const server = mockServer!;
    const paths = makeSandboxPaths(makeTempDir());
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-hang",
      peerName: "zaher",
      aiPeer: "agy",
    });

    server.delayMs = 5000;
    const t0 = Date.now();
    const res = await runHookSubprocess(
      SESSION_START_SCRIPT,
      JSON.stringify({ conversationId: "conv-hang", workspacePaths: [paths.repoDir] }),
      { ...makeEnv(paths), HONCHO_HOOK_TIMEOUT_MS: "2000" },
    );
    expect(res.status).toBe(0);
    expect(res.json).toEqual({});
    expect(Date.now() - t0).toBeLessThan(3500);
  }, 15_000);

  test("handles unconfigured cloud, placeholder key, disabled local config, invalid config, and timeout guards", async () => {
    const server = mockServer!;
    const paths = makeSandboxPaths(makeTempDir());
    const env = makeEnv(paths);
    const opts = { env, stateDir: paths.stateDir, logPath: paths.logPath };

    writeGlobalConfig(paths.configPath, { workspace: "agy", peerName: "zaher" });
    const unconfMsg = extractSystemMessage(
      await runSessionStart(
        { conversationId: "conv-unconf", workspacePaths: [paths.repoDir] },
        opts,
      ),
    );
    expect(unconfMsg).toContain("not configured");
    expect(unconfMsg).toContain("/honcho:setup");

    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy",
      peerName: "zaher",
      apiKey: "<YOUR_HONCHO_API_KEY>",
    });
    expect(
      extractSystemMessage(
        await runSessionStart(
          { conversationId: "conv-ph", workspacePaths: [paths.repoDir] },
          opts,
        ),
      ),
    ).toContain("<YOUR_HONCHO_API_KEY>");
    expect(server.requests).toHaveLength(0);

    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy",
      peerName: "zaher",
    });
    mkdirSync(join(paths.repoDir, ".honcho"), { recursive: true });
    writeFileSync(
      join(paths.repoDir, ".honcho", "config.json"),
      JSON.stringify({ enabled: false }),
    );
    expect(
      await runSessionStart(
        { conversationId: "conv-disabled", workspacePaths: [paths.repoDir] },
        opts,
      ),
    ).toEqual({});
    expect(server.requests).toHaveLength(0);

    rmSync(join(paths.repoDir, ".honcho"), { recursive: true, force: true });
    writeFileSync(paths.configPath, "{not valid json", "utf8");
    expect(
      extractSystemMessage(
        await runSessionStart(
          { conversationId: "conv-bad-cfg", workspacePaths: [paths.repoDir] },
          opts,
        ),
      ),
    ).toContain("[honcho] Invalid configuration:");

    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy",
      peerName: "zaher",
    });
    server.delayMs = 500;
    expect(
      await runSessionStart(
        { conversationId: "conv-to", workspacePaths: [paths.repoDir] },
        { ...opts, timeoutMs: 80 },
      ),
    ).toEqual({});
  });

  test("attaches only missing scopes via scope endpoints and adds peers on existing shared sessions", async () => {
    const server = mockServer!;
    const root = makeTempDir();
    const paths = makeSandboxPaths(root);
    const sharedRepoDir = join(root, "unique-shared-repo");
    mkdirSync(join(sharedRepoDir, ".honcho"), { recursive: true });
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
    });
    writeFileSync(
      join(sharedRepoDir, ".honcho", "config.json"),
      JSON.stringify({ sessionStrategy: "per-repo", sessionName: "shared-repo-1" }),
      "utf8",
    );

    const expectedScopes = getSessionScopes(sharedRepoDir, sharedRepoDir);
    const existingScope = expectedScopes[0]!;
    const missingScopes = expectedScopes.slice(1);
    server.sessions.set("agy-test:shared-repo-1", {
      id: "shared-repo-1",
      uid: "sess-uid-shared-repo-1",
      workspace_id: "agy-test",
      is_active: true,
      metadata: {},
      configuration: {},
      created_at: new Date().toISOString(),
      scopes: [existingScope],
    });

    const out = await runSessionStart(
      { conversationId: "conv-shared-start", workspacePaths: [sharedRepoDir] },
      { env: makeEnv(paths), logPath: paths.logPath },
    );

    expect(extractSystemMessage(out)).toContain("[Honcho Memory for zaher]:");
    const listReq = server.requests.find(
      (r) => r.method === "POST" && r.path === "/v3/workspaces/agy-test/sessions/list",
    );
    expect(listReq?.query.include_scopes).toBe("true");
    expect(
      server.requests.filter(
        (r) => r.method === "POST" && r.path === "/v3/workspaces/agy-test/sessions",
      ),
    ).toHaveLength(0);
    expect(
      server.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === `/v3/workspaces/agy-test/scopes/${existingScope}/sessions`,
      ),
    ).toBe(false);
    for (const missingScope of missingScopes) {
      expect(
        server.requests.some(
          (r) =>
            r.method === "POST" &&
            r.path === `/v3/workspaces/agy-test/scopes/${missingScope}/sessions`,
        ),
      ).toBe(true);
    }
    expect(server.sessionPeers.get("agy-test:shared-repo-1")).toEqual({
      zaher: {},
      agy: {},
    });
  });

  test("skips POST /workspaces in steady state and falls back on 404", async () => {
    const server = mockServer!;
    const paths = makeSandboxPaths(makeTempDir());
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
    });
    server.setPeerCard("agy-test", "zaher", ["Fast card"]);
    const opts = { env: makeEnv(paths), logPath: paths.logPath };

    const steadyOut = await runSessionStart(
      { conversationId: "conv-ss-fast", workspacePaths: [paths.repoDir] },
      opts,
    );
    expect(extractSystemMessage(steadyOut)).toContain("- Fast card");
    expect(server.requests.filter((r) => r.path === "/v3/workspaces")).toHaveLength(0);
    expect(
      server.requests.some((r) => r.path.endsWith("/peers/zaher/card")),
    ).toBe(true);

    server.requests.length = 0;
    server.workspaces.delete("agy-test");
    server.failOn = (req) => {
      if (
        req.method === "POST" &&
        req.path === "/v3/workspaces/agy-test/peers" &&
        !server.workspaces.has("agy-test")
      ) {
        return { status: 404, body: { detail: "Workspace not found" } };
      }
      return null;
    };

    const fallbackOut = await runSessionStart(
      { conversationId: "conv-ss-fallback", workspacePaths: [paths.repoDir] },
      opts,
    );
    expect(extractSystemMessage(fallbackOut)).toContain("- Fast card");
    expect(server.requests.filter((r) => r.path === "/v3/workspaces")).toHaveLength(1);
    expect(server.workspaces.has("agy-test")).toBe(true);
  });

  test("prefers valid multi-root cwd and avoids using PLUGIN_ROOT as session name", async () => {
    const server = mockServer!;
    const root = makeTempDir();
    const paths = makeSandboxPaths(root);
    const pluginDir = join(root, "honcho");
    const subRoot = join(root, "sub-repo");
    mkdirSync(pluginDir, { recursive: true });
    mkdirSync(subRoot, { recursive: true });
    const env = { ...makeEnv(paths), PLUGIN_ROOT: pluginDir };
    const opts = { env, stateDir: paths.stateDir, logPath: paths.logPath, timeoutMs: 5000 };

    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
      sessionStrategy: "per-directory",
    });

    const multiOut = await runSessionStart(
      { conversationId: "conv-multi", workspacePaths: [paths.repoDir, subRoot], cwd: subRoot },
      opts,
    );
    expect(extractSystemMessage(multiOut)).toContain("[Honcho Memory for zaher]:");
    expect(
      server.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === "/v3/workspaces/agy-test/sessions" &&
          (r.body as { id?: string } | undefined)?.id === "sub-repo",
      ),
    ).toBe(true);

    server.requests.length = 0;
    const pluginOut = await runSessionStart({ conversationId: "conv-no-ws", cwd: pluginDir }, opts);
    expect(extractSystemMessage(pluginOut)).toContain("[Honcho Memory for zaher]:");
    expect(
      server.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === "/v3/workspaces/agy-test/sessions" &&
          (r.body as { id?: string } | undefined)?.id === "honcho",
      ),
    ).toBe(false);
    expect(
      server.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === "/v3/workspaces/agy-test/sessions" &&
          (r.body as { id?: string } | undefined)?.id === "conv-no-ws",
      ),
    ).toBe(true);
  });
});

describe("Stop hook", () => {
  test("subprocess uploads filtered messages, redacts secrets, and is idempotent on double-Stop", async () => {
    const server = mockServer!;
    const root = makeTempDir();
    const paths = makeSandboxPaths(root);
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
    });

    const transcriptPath = join(root, "transcript.jsonl");
    const secretKey = "sk-testsecretvalue1234567890abcdef";
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          status: "DONE",
          content: `<USER_REQUEST>Use key ${secretKey} locally</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>`,
        }),
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          status: "DONE",
          content: "<USER_REQUEST>/honcho:status</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          thinking: "Internal secret reasoning",
          tool_calls: [{ name: "read_file" }],
          content: "Configured cleanly.",
        }),
      ].join("\n"),
      "utf8",
    );

    const env = makeEnv(paths);
    const payload = JSON.stringify({
      conversationId: "conv-stop-1",
      workspacePaths: [paths.repoDir],
      transcriptPath,
    });

    const first = await runHookSubprocess(STOP_SCRIPT, payload, env);
    expect(first.status).toBe(0);
    expect(first.json).toEqual({});
    expect(server.messages).toHaveLength(2);
    expect(server.messages[0]!.peer_id).toBe("zaher");
    expect(server.messages[0]!.content).toBe("Use key [REDACTED_API_KEY] locally");
    expect(server.messages[1]!.peer_id).toBe("agy");
    expect(server.messages[1]!.content).toBe("Configured cleanly.");

    const reqCountBefore = server.requests.length;
    const second = await runHookSubprocess(STOP_SCRIPT, payload, env);
    expect(second.status).toBe(0);
    expect(second.json).toEqual({});
    expect(server.messages).toHaveLength(2);
    expect(server.requests.length).toBe(reqCountBefore);
  });

  test("respects saveMessages: false, enabled: false, and placeholder apiKey guards", async () => {
    const server = mockServer!;
    const paths = makeSandboxPaths(makeTempDir());
    const opts = { env: makeEnv(paths), stateDir: paths.stateDir, logPath: paths.logPath };

    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
    });
    mkdirSync(join(paths.repoDir, ".honcho"), { recursive: true });
    for (const localCfg of [{ saveMessages: false }, { enabled: false }]) {
      writeFileSync(
        join(paths.repoDir, ".honcho", "config.json"),
        JSON.stringify(localCfg),
      );
      expect(
        await runStop(
          {
            conversationId: "conv-skip",
            workspacePaths: [paths.repoDir],
            lastUserInput: "Do not save this",
          },
          opts,
        ),
      ).toEqual({});
    }

    rmSync(join(paths.repoDir, ".honcho"), { recursive: true, force: true });
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      apiKey: "<YOUR_HONCHO_API_KEY>",
    });
    expect(
      await runStop(
        {
          conversationId: "conv-ph",
          workspacePaths: [paths.repoDir],
          lastUserInput: "Do not sync with placeholder key",
        },
        opts,
      ),
    ).toEqual({});
    expect(server.requests).toHaveLength(0);
  });

  test("falls back to lastUserInput when transcriptPath is missing and deduplicates repeat Stop", async () => {
    const server = mockServer!;
    const root = makeTempDir();
    const paths = makeSandboxPaths(root);
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
    });
    const opts = { env: makeEnv(paths), stateDir: paths.stateDir, logPath: paths.logPath };
    const input = {
      conversationId: "conv-fallback",
      workspacePaths: [paths.repoDir],
      transcriptPath: join(root, "missing.jsonl"),
      lastUserInput: "<USER_REQUEST>Explain retry backoff</USER_REQUEST>",
    };

    expect(await runStop(input, opts)).toEqual({});
    expect(server.messages).toHaveLength(1);
    expect(server.messages[0]!.content).toBe("Explain retry backoff");

    expect(await runStop(input, opts)).toEqual({});
    expect(server.messages).toHaveLength(1);
  });

  test("fails open on HTTP 500 or timeout without losing messages on retry", async () => {
    const server = mockServer!;
    const root = makeTempDir();
    const paths = makeSandboxPaths(root);
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
    });

    const transcriptPath = join(root, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "Sync me later",
      }),
      "utf8",
    );
    const opts = { env: makeEnv(paths), stateDir: paths.stateDir, logPath: paths.logPath };

    server.failStatus = 500;
    expect(
      await runStop(
        { conversationId: "conv-500-stop", workspacePaths: [paths.repoDir], transcriptPath },
        opts,
      ),
    ).toEqual({});
    expect(server.messages).toHaveLength(0);

    server.failStatus = null;
    await runStop(
      { conversationId: "conv-500-stop", workspacePaths: [paths.repoDir], transcriptPath },
      opts,
    );
    expect(server.messages.map((m) => m.content)).toEqual(["Sync me later"]);

    server.messages.length = 0;
    server.delayMs = 500;
    expect(
      await runStop(
        { conversationId: "conv-timeout-stop", workspacePaths: [paths.repoDir], transcriptPath },
        { ...opts, timeoutMs: 80 },
      ),
    ).toEqual({});
    expect(server.messages).toHaveLength(0);
    expect(existsSync(paths.logPath)).toBe(true);
    expect(readFileSync(paths.logPath, "utf8")).toContain("Stop sync failed open");

    server.delayMs = 0;
    await runStop(
      { conversationId: "conv-timeout-stop", workspacePaths: [paths.repoDir], transcriptPath },
      opts,
    );
    expect(server.messages.map((m) => m.content)).toEqual(["Sync me later"]);
  });

  test("per-chat Stop skips scopes on existing non-empty session to avoid backfill", async () => {
    const server = mockServer!;
    const root = makeTempDir();
    const paths = makeSandboxPaths(root);
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
    });

    const transcriptPath = join(root, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        content: "<USER_REQUEST>First turn</USER_REQUEST>",
      }),
      "utf8",
    );
    const opts = { env: makeEnv(paths), stateDir: paths.stateDir, logPath: paths.logPath };

    await runStop(
      { conversationId: "conv-scopes-1", workspacePaths: [paths.repoDir], transcriptPath },
      opts,
    );
    const firstCreate = server.requests.find(
      (r) => r.method === "POST" && r.path.endsWith("/sessions"),
    );
    expect((firstCreate?.body as { scopes: string[] }).scopes.length).toBeGreaterThan(0);

    server.requests.length = 0;
    const coldStateDir = join(root, "state-cold");
    mkdirSync(coldStateDir, { recursive: true });
    appendFileSync(
      transcriptPath,
      "\n" +
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          status: "DONE",
          content: "<USER_REQUEST>Second turn</USER_REQUEST>",
        }),
      "utf8",
    );

    await runStop(
      { conversationId: "conv-scopes-1", workspacePaths: [paths.repoDir], transcriptPath },
      { ...opts, stateDir: coldStateDir },
    );
    const secondCreate = server.requests.find(
      (r) => r.method === "POST" && r.path.endsWith("/sessions"),
    );
    expect(secondCreate).toBeDefined();
    expect((secondCreate!.body as { scopes?: unknown }).scopes).toBeUndefined();
  });

  test("turn-2 Stop fast path sends a single POST /messages request and uses syncedByteOffset", async () => {
    const server = mockServer!;
    const root = makeTempDir();
    const paths = makeSandboxPaths(root);
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
    });

    const transcriptPath = join(root, "fast-path.jsonl");
    const turn1 = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        content: "<USER_REQUEST>Turn 1 prompt</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Turn 1 reply",
      }),
    ].join("\n");
    writeFileSync(transcriptPath, turn1, "utf8");
    const opts = { env: makeEnv(paths), stateDir: paths.stateDir, logPath: paths.logPath };

    await runStop(
      { conversationId: "conv-fast-1", workspacePaths: [paths.repoDir], transcriptPath },
      opts,
    );
    expect(server.messages.map((m) => m.content)).toEqual([
      "Turn 1 prompt",
      "Turn 1 reply",
    ]);

    server.requests.length = 0;
    appendFileSync(
      transcriptPath,
      "\n" +
        [
          JSON.stringify({
            step_index: 2,
            type: "USER_INPUT",
            source: "USER_EXPLICIT",
            status: "DONE",
            content: "<USER_REQUEST>Turn 2 prompt</USER_REQUEST>",
          }),
          JSON.stringify({
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Turn 2 reply",
          }),
        ].join("\n"),
      "utf8",
    );

    await runStop(
      { conversationId: "conv-fast-1", workspacePaths: [paths.repoDir], transcriptPath },
      opts,
    );
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.method).toBe("POST");
    expect(server.requests[0]!.path).toBe(
      "/v3/workspaces/agy-test/sessions/conv-fast-1/messages",
    );
    expect(server.messages.map((m) => m.content)).toEqual([
      "Turn 1 prompt",
      "Turn 1 reply",
      "Turn 2 prompt",
      "Turn 2 reply",
    ]);
    const state2 = readConversationState("conv-fast-1", { stateDir: paths.stateDir });
    expect(state2.syncedByteOffset).toBe(statSync(transcriptPath).size);

    server.requests.length = 0;
    await runStop(
      { conversationId: "conv-fast-1", workspacePaths: [paths.repoDir], transcriptPath },
      opts,
    );
    expect(server.requests).toHaveLength(0);
  });

  test("turn-2 Stop falls back to full ensure on 404 from POST /messages", async () => {
    const server = mockServer!;
    const root = makeTempDir();
    const paths = makeSandboxPaths(root);
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
    });

    const transcriptPath = join(root, "fallback-404.jsonl");
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        content: "<USER_REQUEST>Turn 1</USER_REQUEST>",
      }),
      "utf8",
    );
    const opts = { env: makeEnv(paths), stateDir: paths.stateDir, logPath: paths.logPath };

    await runStop(
      { conversationId: "conv-404-fallback", workspacePaths: [paths.repoDir], transcriptPath },
      opts,
    );

    server.sessions.delete("agy-test:conv-404-fallback");
    server.sessionPeers.delete("agy-test:conv-404-fallback");
    server.failOn = (req) => {
      if (
        req.method === "POST" &&
        req.path === "/v3/workspaces/agy-test/sessions/conv-404-fallback/messages" &&
        !server.sessions.has("agy-test:conv-404-fallback")
      ) {
        return { status: 404, body: { detail: "Session not found" } };
      }
      return null;
    };

    server.requests.length = 0;
    appendFileSync(
      transcriptPath,
      "\n" +
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          status: "DONE",
          content: "<USER_REQUEST>Turn 2 after 404</USER_REQUEST>",
        }),
      "utf8",
    );

    expect(
      await runStop(
        { conversationId: "conv-404-fallback", workspacePaths: [paths.repoDir], transcriptPath },
        opts,
      ),
    ).toEqual({});
    expect(
      server.requests.filter(
        (r) =>
          r.method === "POST" &&
          r.path === "/v3/workspaces/agy-test/sessions/conv-404-fallback/messages",
      ),
    ).toHaveLength(2);
    expect(server.sessionPeers.get("agy-test:conv-404-fallback")).toEqual({
      zaher: {},
      agy: {},
    });
    expect(server.messages.at(-1)?.content).toBe("Turn 2 after 404");
  });

  test("turn-1 Stop uses single-request fast path after SessionStart", async () => {
    const server = mockServer!;
    const root = makeTempDir();
    const paths = makeSandboxPaths(root);
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
    });
    const opts = { env: makeEnv(paths), stateDir: paths.stateDir, logPath: paths.logPath };

    const startOut = await runSessionStart(
      { conversationId: "conv-t1-fast", workspacePaths: [paths.repoDir] },
      opts,
    );
    expect(extractSystemMessage(startOut)).toContain("[Honcho Memory for zaher]:");

    const transcriptPath = join(root, "turn1-fast.jsonl");
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        content: "<USER_REQUEST>First turn</USER_REQUEST>",
      }),
      "utf8",
    );

    server.requests.length = 0;
    await runStop(
      { conversationId: "conv-t1-fast", workspacePaths: [paths.repoDir], transcriptPath },
      opts,
    );
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.method).toBe("POST");
    expect(server.requests[0]!.path).toBe(
      "/v3/workspaces/agy-test/sessions/conv-t1-fast/messages",
    );
    expect(server.messages.map((m) => m.content)).toEqual(["First turn"]);
  });

  test("SessionStart and Stop fall back without scopes and log warnings on 403 scope membership denial", async () => {
    const server = mockServer!;
    const root = makeTempDir();
    const paths = makeSandboxPaths(root);
    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
    });

    server.failOn = (req) => {
      if (
        req.method === "POST" &&
        req.path.endsWith("/sessions") &&
        Array.isArray((req.body as { scopes?: unknown } | undefined)?.scopes)
      ) {
        return {
          status: 403,
          body: { detail: "Scope membership requires a workspace-level key" },
        };
      }
      return null;
    };

    const opts = { env: makeEnv(paths), stateDir: paths.stateDir, logPath: paths.logPath };
    expect(
      extractSystemMessage(
        await runSessionStart(
          { conversationId: "conv-scope-denied-start", workspacePaths: [paths.repoDir] },
          opts,
        ),
      ),
    ).toContain("[Honcho Memory for zaher]:");

    const transcriptPath = join(root, "scope-denied.jsonl");
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        content: "<USER_REQUEST>Saved without scopes</USER_REQUEST>",
      }),
      "utf8",
    );
    expect(
      await runStop(
        {
          conversationId: "conv-scope-denied-stop",
          workspacePaths: [paths.repoDir],
          transcriptPath,
        },
        opts,
      ),
    ).toEqual({});
    expect(server.messages.map((m) => m.content)).toEqual(["Saved without scopes"]);

    const warnings = readFileSync(paths.logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { level: string; event: string; sessionName?: string })
      .filter((entry) => entry.level === "warn");
    expect(warnings.some((w) => w.sessionName === "conv-scope-denied-start")).toBe(true);
    expect(warnings.some((w) => w.sessionName === "conv-scope-denied-stop")).toBe(true);
    expect(warnings.every((w) => w.event.includes("workspace-level key"))).toBe(true);
  });

  test("mid-chat sessionStrategy and workspace switches reset sync cursor and re-upload transcript history", async () => {
    const server = mockServer!;
    const root = makeTempDir();
    const paths = makeSandboxPaths(root);
    const opts = { env: makeEnv(paths), stateDir: paths.stateDir, logPath: paths.logPath, timeoutMs: 5000 };

    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
      sessionStrategy: "per-chat",
    });
    const transcriptPath = join(root, "switch-transcript.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ stepIndex: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Turn one</USER_REQUEST>" })}\n`,
    );
    await runStop(
      { conversationId: "conv-switch", workspacePaths: [paths.repoDir], transcriptPath },
      opts,
    );
    expect(
      server.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === "/v3/workspaces/agy-test/sessions/conv-switch/messages",
      ),
    ).toBe(true);

    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "agy-test",
      peerName: "zaher",
      aiPeer: "agy",
      sessionStrategy: "per-directory",
    });
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ stepIndex: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Turn two</USER_REQUEST>" })}\n`,
    );
    server.requests.length = 0;
    await runStop(
      { conversationId: "conv-switch", workspacePaths: [paths.repoDir], transcriptPath },
      opts,
    );
    const strategyMsgs = server.requests.find(
      (r) => r.method === "POST" && r.path.endsWith("/workspaces/agy-test/sessions/repo/messages"),
    );
    expect((strategyMsgs?.body as { messages?: unknown[] } | undefined)?.messages).toHaveLength(2);

    writeGlobalConfig(paths.configPath, {
      baseUrl: server.url,
      workspace: "ws-two",
      peerName: "zaher",
      aiPeer: "agy",
      sessionStrategy: "per-directory",
    });
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ stepIndex: 2, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Turn three</USER_REQUEST>" })}\n`,
    );
    server.requests.length = 0;
    await runStop(
      { conversationId: "conv-switch", workspacePaths: [paths.repoDir], transcriptPath },
      opts,
    );
    const wsMsgs = server.requests.find(
      (r) => r.method === "POST" && r.path.endsWith("/workspaces/ws-two/sessions/repo/messages"),
    );
    expect((wsMsgs?.body as { messages?: unknown[] } | undefined)?.messages).toHaveLength(3);
  });
});
