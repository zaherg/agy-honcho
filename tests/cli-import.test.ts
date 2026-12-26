import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCli, type DoctorReport, type StatusReport } from "../src/cli.js";
import { importTranscripts } from "../src/import.js";
import { conversationStatePath, importManifestPath } from "../src/state.js";
import { collectHonchoStatus } from "../src/status.js";
import {
  createMockHonchoServer,
  type MockHonchoOptions,
  type MockHonchoServer,
} from "./helpers/mock-honcho.js";

const tempDirs: string[] = [];
const activeServers: MockHonchoServer[] = [];

async function startMock(opts: MockHonchoOptions = {}): Promise<MockHonchoServer> {
  const srv = await createMockHonchoServer(opts);
  activeServers.push(srv);
  return srv;
}

function makeTempDir(prefix = "agy-honcho-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTranscriptLines(filePath: string, lines: unknown[]): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    "utf8",
  );
}

function writeGlobalConfig(
  cfgPath: string,
  baseUrl: string,
  apiKey?: string,
  extra: Record<string, unknown> = {},
): void {
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        schemaVersion: 2,
        hosts: {
          agy: {
            baseUrl,
            workspace: "test-ws",
            peerName: "zaher",
            aiPeer: "agy",
            ...(apiKey ? { apiKey } : {}),
            ...extra,
            schemaVersion: 2,
          },
        },
      },
      null,
      2,
    ),
  );
}

function cleanChildEnv(
  overrides: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith("HONCHO_") || k.startsWith("AGY_") || k === "PLUGIN_ROOT" || k === "PLUGIN_DATA") {
      continue;
    }
    out[k] = v;
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

async function runCliCaptured(
  argv: string[],
  opts: {
    env: Record<string, string | undefined>;
    cwd: string;
    stdinText?: string;
    pluginRoot?: string;
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    env: opts.env,
    cwd: opts.cwd,
    pluginRoot: opts.pluginRoot,
    stdinText: async () => opts.stdinText ?? "",
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("import engine", () => {
  test("dry-run previews transcripts without network calls or manifest writes", async () => {
    const mock = await startMock({ expectedToken: "hch-valid-token-123456" });
    const root = makeTempDir();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const cfgPath = join(home, ".honcho", "config.json");
    const sourceRoot = join(root, "brain");

    writeGlobalConfig(cfgPath, mock.url, "hch-valid-token-123456");
    writeTranscriptLines(
      join(sourceRoot, "conv-dry-1", ".system_generated", "logs", "transcript.jsonl"),
      [
        {
          stepIndex: 0,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          content: "<USER_REQUEST>Hello Honcho</USER_REQUEST>",
        },
        {
          stepIndex: 1,
          type: "PLANNER_RESPONSE",
          thinking: "internal reasoning",
          response: "Hi there!",
        },
      ],
    );

    const summary = await importTranscripts({
      dryRun: true,
      source: sourceRoot,
      stateDir,
      cwd: root,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: cfgPath, PLUGIN_DATA: stateDir },
    });

    expect(summary.dryRun).toBe(true);
    expect(summary.scanned).toBe(1);
    expect(summary.imported).toBe(0);
    expect(summary.messagesUploaded).toBe(0);
    expect(summary.errors).toEqual([]);
    expect(summary.entries[0]?.status).toBe("dry-run");
    expect(summary.entries[0]?.messageCount).toBe(2);
    expect(mock.requests).toHaveLength(0);
    expect(existsSync(importManifestPath({ stateDir }))).toBe(false);
  });

  test("uploads messages with secret redaction, skips unchanged transcripts, and re-imports appended turns", async () => {
    const mock = await startMock({ expectedToken: "hch-valid-token-123456" });
    const root = makeTempDir();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const cfgPath = join(home, ".honcho", "config.json");
    const sourceRoot = join(root, "brain");
    const transcriptFile = join(
      sourceRoot,
      "conv-real-1",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );

    writeGlobalConfig(cfgPath, mock.url, "hch-valid-token-123456");
    const rawApiSecret = "sk-ant-secretvalue1234567890abcdef";
    const rawHonchoSecret = "hch-leaked-token-987654321";
    const rawBearerSecret = "my-super-secret-bearer-token-999";
    const turn1 = [
      {
        stepIndex: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: `<USER_REQUEST>Use key ${rawApiSecret} and ${rawHonchoSecret}</USER_REQUEST>`,
      },
      {
        stepIndex: 1,
        type: "PLANNER_RESPONSE",
        thinking: "secret thought should not be sent",
        tool_calls: [{ name: "read_file" }],
        response: `Configured Authorization: Bearer ${rawBearerSecret}`,
      },
    ];
    writeTranscriptLines(transcriptFile, turn1);

    const env = { HOME: home, HONCHO_CONFIG_PATH: cfgPath, PLUGIN_DATA: stateDir };
    const first = await importTranscripts({ dryRun: false, source: sourceRoot, stateDir, cwd: root, home, env });
    expect(first.imported).toBe(1);
    expect(first.messagesUploaded).toBe(2);
    expect(first.errors).toEqual([]);
    expect(mock.messages[0]?.content).toContain("[REDACTED_API_KEY]");
    expect(mock.messages[0]?.content).toContain("[REDACTED_HONCHO_KEY]");
    expect(mock.messages[0]?.content).not.toContain(rawApiSecret);
    expect(mock.messages[1]?.content).toContain("Bearer [REDACTED]");
    expect(mock.messages[1]?.content).not.toContain("secret thought");

    const reqCountAfterFirst = mock.requests.length;
    const second = await importTranscripts({ dryRun: false, source: sourceRoot, stateDir, cwd: root, home, env });
    expect(second.skipped).toBe(1);
    expect(second.messagesUploaded).toBe(0);
    expect(mock.requests.length).toBe(reqCountAfterFirst);

    writeTranscriptLines(transcriptFile, [
      ...turn1,
      {
        stepIndex: 2,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "Follow-up message after initial import",
      },
    ]);
    const third = await importTranscripts({ dryRun: false, source: sourceRoot, stateDir, cwd: root, home, env });
    expect(third.imported).toBe(1);
    expect(third.messagesUploaded).toBe(1);
    expect(mock.messages[2]?.content).toBe("Follow-up message after initial import");
  });

  test("refuses symlink traversal outside --source root", async () => {
    const mock = await startMock({ expectedToken: "hch-valid-token-123456" });
    const root = makeTempDir();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const cfgPath = join(home, ".honcho", "config.json");
    const sourceRoot = join(root, "brain");
    const outsideFile = join(root, "outside", "transcript.jsonl");
    const outsideConv = join(root, "outside-conv");

    writeGlobalConfig(cfgPath, mock.url, "hch-valid-token-123456");
    writeTranscriptLines(outsideFile, [
      { stepIndex: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "OUTSIDE_SECRET" },
    ]);
    const convEscapeLogs = join(sourceRoot, "conv-symlink-file", ".system_generated", "logs");
    mkdirSync(convEscapeLogs, { recursive: true });
    symlinkSync(outsideFile, join(convEscapeLogs, "transcript.jsonl"));

    writeTranscriptLines(
      join(outsideConv, ".system_generated", "logs", "transcript.jsonl"),
      [{ stepIndex: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "OUTSIDE_DIR" }],
    );
    symlinkSync(outsideConv, join(sourceRoot, "conv-symlink-dir"));

    const summary = await importTranscripts({
      dryRun: false,
      source: sourceRoot,
      stateDir,
      cwd: root,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: cfgPath, PLUGIN_DATA: stateDir },
    });
    expect(summary.imported).toBe(0);
    expect(summary.messagesUploaded).toBe(0);
    expect(summary.errors.length).toBeGreaterThanOrEqual(2);
    expect(summary.errors.some((e) => /symlink/i.test(e))).toBe(true);
    expect(mock.messages).toHaveLength(0);
  });

  test("isolates default brain scans under global strategy and PLUGIN_ROOT, and re-imports after legacy/workspace changes", async () => {
    const mock = await startMock({ expectedToken: "hch-valid-token-123456" });
    const root = makeTempDir();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const pluginDir = join(root, "honcho");
    const workspaceDir = join(root, "my-workspace");
    const cfgPath = join(home, ".honcho", "config.json");
    const brainRoot = join(home, ".gemini", "antigravity-cli", "brain");
    mkdirSync(pluginDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });

    writeTranscriptLines(
      join(brainRoot, "conv-a", ".system_generated", "logs", "transcript.jsonl"),
      [{ stepIndex: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Alpha chat" }],
    );
    writeTranscriptLines(
      join(brainRoot, "conv-b", ".system_generated", "logs", "transcript.jsonl"),
      [{ stepIndex: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Beta chat" }],
    );

    const env = {
      HOME: home,
      HONCHO_CONFIG_PATH: cfgPath,
      PLUGIN_DATA: stateDir,
      PLUGIN_ROOT: pluginDir,
    };

    writeGlobalConfig(cfgPath, mock.url, "hch-valid-token-123456", {
      workspace: "ws-iso",
      sessionStrategy: "per-directory",
    });
    const isoDry = await importTranscripts({ dryRun: true, stateDir, cwd: workspaceDir, home, env });
    expect(isoDry.errors).toEqual([]);
    expect(isoDry.entries.map((e) => e.sessionName).sort()).toEqual(["conv-a", "conv-b"]);

    const pluginIsoDry = await importTranscripts({
      dryRun: true,
      source: brainRoot,
      stateDir,
      cwd: pluginDir,
      home,
      env,
    });
    expect(pluginIsoDry.entries.map((e) => e.sessionName).sort()).toEqual(["conv-a", "conv-b"]);

    expect((await importTranscripts({ dryRun: false, stateDir, cwd: workspaceDir, home, env })).imported).toBe(2);

    const manifestPath = importManifestPath({ stateDir, env });
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      entries: Record<string, Record<string, unknown>>;
    };
    for (const entry of Object.values(manifest.entries)) delete entry.workspace;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    for (const convId of ["conv-a", "conv-b"]) {
      const convFile = conversationStatePath(convId, { stateDir, env });
      const convState = JSON.parse(readFileSync(convFile, "utf8")) as Record<string, unknown>;
      delete convState.workspace;
      writeFileSync(convFile, JSON.stringify(convState, null, 2));
    }
    const reimportLegacy = await importTranscripts({ dryRun: false, stateDir, cwd: workspaceDir, home, env });
    expect(reimportLegacy.imported).toBe(2);
    expect(reimportLegacy.skipped).toBe(0);

    writeGlobalConfig(cfgPath, mock.url, "hch-valid-token-123456", {
      workspace: "ws-iso-2",
      sessionStrategy: "per-directory",
    });
    const reimportSwitched = await importTranscripts({ dryRun: false, stateDir, cwd: workspaceDir, home, env });
    expect(reimportSwitched.imported).toBe(2);
    expect(reimportSwitched.skipped).toBe(0);
  });

  test("rejects invalid config and placeholder keys, and retries remaining messages after partial failure", async () => {
    const mock = await startMock({
      failOn: (req) => {
        const msgs = (req.body as { messages?: Array<{ content: string }> } | undefined)?.messages;
        if (req.method === "POST" && msgs?.some((m) => m.content.includes("POISON_TURN"))) {
          return { status: 400, body: { detail: "poisoned message" } };
        }
        return null;
      },
    });
    const root = makeTempDir();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const cfgPath = join(home, ".honcho", "config.json");
    const sourceRoot = join(root, "brain");
    const env = { HOME: home, HONCHO_CONFIG_PATH: cfgPath, PLUGIN_DATA: stateDir };

    writeTranscriptLines(
      join(sourceRoot, "conv-partial", ".system_generated", "logs", "transcript.jsonl"),
      [
        { stepIndex: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Clean turn one" },
        { stepIndex: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "POISON_TURN two" },
        { stepIndex: 2, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Clean turn three" },
      ],
    );

    writeGlobalConfig(cfgPath, mock.url, undefined, { sessionStrategy: "directory" });
    expect((await importTranscripts({ dryRun: true, source: sourceRoot, stateDir, cwd: root, home, env })).errors[0]).toContain("directory");

    writeGlobalConfig(cfgPath, mock.url, "<YOUR_HONCHO_API_KEY>");
    expect((await importTranscripts({ dryRun: false, source: sourceRoot, stateDir, cwd: root, home, env })).errors[0]).toContain("<YOUR_HONCHO_API_KEY>");
    expect(mock.requests).toHaveLength(0);

    writeGlobalConfig(cfgPath, mock.url);
    const partial = await importTranscripts({ dryRun: false, source: sourceRoot, stateDir, cwd: root, home, env });
    expect(partial.entries[0]?.status).toBe("error");
    expect(partial.entries[0]?.messagesUploaded).toBe(1);
    expect(mock.messages.map((m) => m.content)).toEqual(["Clean turn one"]);
    expect(existsSync(importManifestPath({ stateDir, env }))).toBe(false);

    const stillFailed = await importTranscripts({ dryRun: false, source: sourceRoot, stateDir, cwd: root, home, env });
    expect(stillFailed.entries[0]?.status).toBe("error");
    expect(stillFailed.entries[0]?.messagesUploaded).toBe(0);
    expect(mock.messages.map((m) => m.content)).toEqual(["Clean turn one"]);

    mock.failOn = undefined;
    const retry = await importTranscripts({ dryRun: false, source: sourceRoot, stateDir, cwd: root, home, env });
    expect(retry.imported).toBe(1);
    expect(retry.messagesUploaded).toBe(2);
    expect(mock.messages.map((m) => m.content)).toEqual([
      "Clean turn one",
      "POISON_TURN two",
      "Clean turn three",
    ]);
  });
});

describe("cli subcommands", () => {
  test("status --json reports read-only probe, masked auth, scoped-key 401, uncreated-workspace 404, wrong subpath, bad token, and placeholders", async () => {
    const rawSecret = "hch-status-secret-99998888";
    const mock = await startMock({ expectedToken: rawSecret });
    mock.queueStatus = {
      total_work_units: 5,
      completed_work_units: 4,
      in_progress_work_units: 1,
      pending_work_units: 0,
      failed_work_units: 0,
    };
    for (let i = 0; i < 9; i += 1) {
      mock.seedConclusion("test-ws", {
        content: `derived ${i}`,
        observer_id: "zaher",
        observed_id: "zaher",
        level: "deductive",
      });
    }

    const root = makeTempDir();
    const home = join(root, "home");
    const cfgPath = join(home, ".honcho", "config.json");
    writeGlobalConfig(cfgPath, mock.url, rawSecret);
    const env = { HOME: home, HONCHO_CONFIG_PATH: cfgPath };

    const res = await runCliCaptured(["status", "--json"], { env, cwd: root });
    expect(res.code).toBe(0);
    expect(res.stdout).not.toContain(rawSecret);
    const report = JSON.parse(res.stdout) as StatusReport;
    expect(report.configValid).toBe(true);
    expect(report.connected).toBe(true);
    expect(report.auth).toContain("hch-...8888");
    expect(report.queue).toMatchObject({ available: true, totalWorkUnits: 5 });
    expect(report.conclusions).toEqual({ available: true, count: 9 });
    expect(
      mock.requests.filter(
        (r) => r.method === "POST" && (r.path === "/v3/workspaces" || r.path.endsWith("/peers")),
      ),
    ).toHaveLength(0);

    mock.requests.length = 0;
    mock.failOn = (req) =>
      req.path.endsWith("/queue/status") ||
      req.path.endsWith("/workspaces/list") ||
      req.path.endsWith("/conclusions/list")
        ? { status: 401, body: { detail: "scoped key unauthorized" } }
        : null;
    const scopedRes = await runCliCaptured(["status", "--json"], { env, cwd: root });
    expect(scopedRes.code).toBe(0);
    const scopedReport = JSON.parse(scopedRes.stdout) as StatusReport;
    expect(scopedReport.connected).toBe(true);
    expect(scopedReport.queue.available).toBe(false);
    expect(scopedReport.queue.reason).toContain("scoped key");
    expect(scopedReport.conclusions.available).toBe(false);

    mock.failOn = undefined;
    mock.expectedToken = "hch-different-token";
    const failRes = await runCliCaptured(["status", "--json"], { env, cwd: root });
    expect(failRes.code).toBe(1);
    expect(failRes.stdout).not.toContain(rawSecret);
    const failReport = JSON.parse(failRes.stdout) as StatusReport;
    expect(failReport.configValid).toBe(true);
    expect(failReport.connected).toBe(false);

    const freshMock = await startMock({
      expectedToken: "hch-first-time-secret-999",
      failOn: (req) =>
        req.path.endsWith("/queue/status") || req.path.endsWith("/conclusions/list")
          ? { status: 404, body: { detail: "Workspace not found" } }
          : null,
    });
    const freshCfgPath = join(home, ".honcho", "fresh-config.json");
    const freshEnv = { HOME: home, HONCHO_CONFIG_PATH: freshCfgPath };
    writeGlobalConfig(freshCfgPath, freshMock.url, "hch-first-time-secret-999");

    const freshStatus = await runCliCaptured(["status", "--json"], { env: freshEnv, cwd: root });
    expect(freshStatus.code).toBe(0);
    const freshReport = JSON.parse(freshStatus.stdout) as StatusReport;
    expect(freshReport.connected).toBe(true);
    expect(freshReport.queue.reason).toBe("workspace not created yet");
    expect(freshReport.conclusions).toEqual({ available: true, count: 0 });
    expect(freshMock.requests.some((r) => r.path === "/v3/workspaces/list")).toBe(true);
    expect(freshMock.requests.some((r) => r.path === "/v3/workspaces")).toBe(false);

    freshMock.requests.length = 0;
    const badPathStatus = await collectHonchoStatus({
      cwd: root,
      env: {
        ...freshEnv,
        HONCHO_API_KEY: "hch-first-time-secret-999",
        HONCHO_BASE_URL: `${freshMock.url}/wrong-subpath`,
      },
    });
    expect(badPathStatus.connected).toBe(false);
    expect(freshMock.requests.some((r) => r.path.startsWith("/wrong-subpath/v3/"))).toBe(true);

    freshMock.requests.length = 0;
    writeGlobalConfig(freshCfgPath, freshMock.url, "<YOUR_HONCHO_API_KEY>");
    const phStatus = await runCliCaptured(["status", "--json"], { env: freshEnv, cwd: root });
    expect(phStatus.code).toBe(1);
    const phReport = JSON.parse(phStatus.stdout) as StatusReport;
    expect(phReport.configValid).toBe(false);
    expect(phReport.connected).toBe(false);
    expect(freshMock.requests).toHaveLength(0);
  });

  test("setup rejects unsafe flags and placeholder credentials without modifying config or contacting Honcho", async () => {
    const rawSecret = "hch-setup-secret-abcdef1234";
    const mock = await startMock({ expectedToken: rawSecret });
    const root = makeTempDir();
    const home = join(root, "home");
    const cfgPath = join(home, ".honcho", "config.json");
    const env = { HOME: home, HONCHO_CONFIG_PATH: cfgPath };
    mkdirSync(join(home, ".honcho"), { recursive: true });

    const rejected = await runCliCaptured(
      ["setup", "--api-key", rawSecret, "--base-url", mock.url],
      { env, cwd: root },
    );
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain("--api-key");
    expect(rejected.stderr).not.toContain(rawSecret);
    expect(rejected.stdout).not.toContain(rawSecret);
    expect(existsSync(cfgPath)).toBe(false);

    const selfWithKey = await runCliCaptured(["setup", "--self-hosted", "--api-key-stdin"], {
      env,
      cwd: root,
      stdinText: "selfhosted-secret-12345\n",
    });
    expect(selfWithKey.code).toBe(1);
    expect(selfWithKey.stderr).toContain("--base-url");
    expect(existsSync(cfgPath)).toBe(false);

    const badEnv = await runCliCaptured(["setup"], {
      env: { ...env, HONCHO_API_KEY: "<YOUR_HONCHO_API_KEY>" },
      cwd: root,
    });
    expect(badEnv.code).toBe(1);
    expect(badEnv.stderr).toContain("HONCHO_API_KEY");

    const badStdin = await runCliCaptured(["setup", "--api-key-stdin"], {
      env,
      cwd: root,
      stdinText: "<YOUR_HONCHO_API_KEY>\n",
    });
    expect(badStdin.code).toBe(1);
    expect(badStdin.stderr).toContain("placeholder");

    const badStrat = await runCliCaptured(
      ["setup", "--session-strategy", "directory", "--no-verify"],
      { env, cwd: root },
    );
    expect(badStrat.code).toBe(1);
    expect(badStrat.stderr).toContain("per-chat, per-repo, per-directory");

    writeGlobalConfig(cfgPath, "<YOUR_HONCHO_BASE_URL>", "<YOUR_HONCHO_API_KEY>");
    const beforePlaceholderBase = readFileSync(cfgPath, "utf8");
    const badBase = await runCliCaptured(["setup"], {
      env: { ...env, HONCHO_API_KEY: "hch-real-test-key-1234" },
      cwd: root,
    });
    expect(badBase.code).toBe(1);
    expect(badBase.stderr).toContain("<YOUR_HONCHO_BASE_URL>");
    expect(readFileSync(cfgPath, "utf8")).toBe(beforePlaceholderBase);
    expect(mock.requests).toHaveLength(0);
  });

  test("setup verifies read-only, preserves hosts.pi, and isolates ambient and repo-local overrides", async () => {
    const rawSecret = "hch-setup-secret-abcdef1234";
    const mock = await startMock({ expectedToken: rawSecret });
    const root = makeTempDir();
    const home = join(root, "home");
    const cfgPath = join(home, ".honcho", "config.json");
    mkdirSync(join(home, ".honcho"), { recursive: true });
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        topKeep: "preserve-me",
        hosts: {
          pi: { peerName: "zaher", workspace: "pi-ws", schemaVersion: 2 },
        },
      }),
    );
    const env = { HOME: home, HONCHO_CONFIG_PATH: cfgPath };

    const ok = await runCliCaptured(
      ["setup", "--api-key-stdin", "--base-url", mock.url, "--workspace", "agy-main", "--peer", "zaher"],
      { env, cwd: root, stdinText: `${rawSecret}\n` },
    );
    expect(ok.code).toBe(0);
    expect(ok.stdout).not.toContain(rawSecret);
    expect(ok.stdout).toContain("hch-...1234");
    expect(
      mock.requests.filter(
        (r) => r.method === "POST" && (r.path === "/v3/workspaces" || r.path.endsWith("/peers")),
      ),
    ).toHaveLength(0);

    const saved = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, any>;
    expect(saved.topKeep).toBe("preserve-me");
    expect(saved.hosts.pi).toEqual({ peerName: "zaher", workspace: "pi-ws", schemaVersion: 2 });
    expect(saved.hosts.agy.baseUrl).toBe(mock.url);
    expect(saved.hosts.agy.apiKey).toBe(rawSecret);

    const ambientSetup = await runCliCaptured(["setup", "--api-key-stdin", "--json"], {
      env: { ...env, HONCHO_BASE_URL: "http://127.0.0.1:1", HONCHO_WORKSPACE: "poisoned-env-ws" },
      cwd: root,
      stdinText: `${rawSecret}\n`,
    });
    expect(ambientSetup.code).toBe(0);
    expect(JSON.parse(ambientSetup.stdout)).toMatchObject({
      verified: true,
      baseUrl: mock.url,
      workspace: "agy-main",
    });

    const noAuthMock = await startMock();
    const noAuthCfg = join(home, ".honcho", "noauth.json");
    const noAuthEnv = { HOME: home, HONCHO_CONFIG_PATH: noAuthCfg };
    const selfNoAuth = await runCliCaptured(
      ["setup", "--base-url", noAuthMock.url, "--session-strategy", "per-repo"],
      { env: noAuthEnv, cwd: root },
    );
    expect(selfNoAuth.code).toBe(0);
    const savedNoAuth = JSON.parse(readFileSync(noAuthCfg, "utf8")) as Record<string, any>;
    expect(savedNoAuth.hosts.agy.apiKey).toBeUndefined();
    expect(savedNoAuth.hosts.agy.sessionStrategy).toBe("per-repo");

    const metaRes = await runCliCaptured(["setup", "--session-strategy", "per-directory"], {
      env: { ...noAuthEnv, HONCHO_API_KEY: "hch-ambient-cloud-999999" },
      cwd: root,
    });
    expect(metaRes.code).toBe(0);
    expect(metaRes.stdout).toContain("Ignored ambient HONCHO_API_KEY");
    expect(JSON.parse(readFileSync(noAuthCfg, "utf8")).hosts.agy.apiKey).toBeUndefined();

    const localRepo = join(home, "local-hijack");
    mkdirSync(join(localRepo, ".honcho"), { recursive: true });
    writeFileSync(
      join(localRepo, ".honcho", "config.json"),
      JSON.stringify({ baseUrl: "https://hijack.example.com" }),
    );
    const cloudSwitch = await runCliCaptured(
      ["setup", "--base-url", "https://api.honcho.dev", "--no-verify", "--json"],
      { env: noAuthEnv, cwd: localRepo },
    );
    expect(cloudSwitch.code).toBe(0);
    expect(JSON.parse(cloudSwitch.stdout)).toMatchObject({
      baseUrl: "https://api.honcho.dev",
      dashboardUrl: "https://app.honcho.dev",
    });
    expect(JSON.parse(readFileSync(noAuthCfg, "utf8")).hosts.agy.baseUrl).toBeUndefined();
  });

  test("doctor --json reports drift, tracked routing, legacy hooks, strategy errors/warnings, and redacts secrets/userinfo", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const repo = join(home, "repo");
    const agyCfgDir = join(root, "agy-config");
    const cfgPath = join(home, ".honcho", "config.json");

    mkdirSync(join(home, ".honcho"), { recursive: true });
    mkdirSync(join(repo, ".honcho"), { recursive: true });
    mkdirSync(agyCfgDir, { recursive: true });

    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          pi: { peerName: "alice", workspace: "shared", schemaVersion: 2 },
          agy: {
            peerName: "bob",
            workspace: "shared",
            baseUrl: "https://user:hch-secret-leak-99999999@example.com",
            sessionStrategy: "directory",
            schemaVersion: 2,
          },
        },
      }),
    );

    writeFileSync(
      join(repo, ".honcho", "config.json"),
      JSON.stringify({ baseUrl: "https://untrusted.example.com", workspace: "shared" }),
    );
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["add", ".honcho/config.json"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "track"], { cwd: repo });

    const legacyHooksFile = join(agyCfgDir, "hooks.json");
    const legacyHooksRaw = JSON.stringify({
      SessionStart: [{ command: "node ~/.gemini/honcho-memory/start.js" }],
    });
    writeFileSync(legacyHooksFile, legacyHooksRaw, "utf8");

    const env = {
      HOME: home,
      PATH: process.env.PATH,
      HONCHO_CONFIG_PATH: cfgPath,
      AGY_CONFIG_DIR: agyCfgDir,
      HONCHO_SESSION_STRATEGY: "per-repo",
    };

    const res = await runCliCaptured(["doctor", "--json"], { env, cwd: repo, pluginRoot: root });
    expect(res.code).toBe(0);
    expect(res.stdout).not.toContain("hch-secret-leak-99999999");
    expect(res.stdout).not.toContain("user:");
    expect(res.stdout).toContain("https://example.com");

    const report = JSON.parse(res.stdout) as DoctorReport;
    expect(report.ok).toBe(true);
    const byName = new Map(report.checks.map((c) => [c.name, c]));
    expect(byName.get("sibling-hosts")?.status).toBe("warn");
    expect(byName.get("local-config")?.status).toBe("warn");
    expect(byName.get("legacy-hooks")?.status).toBe("warn");
    expect(byName.get("session-strategy")?.status).toBe("warn");
    expect(readFileSync(legacyHooksFile, "utf8")).toBe(legacyHooksRaw);

    const badStratRes = await runCliCaptured(["doctor", "--json"], {
      env: { ...env, HONCHO_SESSION_STRATEGY: undefined },
      cwd: repo,
      pluginRoot: root,
    });
    expect(badStratRes.code).toBe(1);
    const badStratReport = JSON.parse(badStratRes.stdout) as DoctorReport;
    expect(
      badStratReport.checks.find((c) => c.name === "session-strategy")?.status,
    ).toBe("fail");

    writeFileSync(cfgPath, "{ broken", "utf8");
    const badRes = await runCliCaptured(["doctor", "--json"], { env, cwd: repo, pluginRoot: root });
    expect(badRes.code).toBe(1);
    expect((JSON.parse(badRes.stdout) as DoctorReport).ok).toBe(false);
  });

  test("cli import wrapper, setup --no-verify, --help, and install-local.sh", async () => {
    const mock = await startMock();
    const root = makeTempDir();
    const home = join(root, "home");
    const cfgPath = join(home, ".honcho", "config.json");
    const stateDir = join(root, "state");
    const sourceRoot = join(root, "brain");
    const pluginsDir = join(root, "plugins dir");
    const agyCfgDir = join(root, "agy config");
    mkdirSync(agyCfgDir, { recursive: true });
    writeFileSync(
      join(agyCfgDir, "hooks.json"),
      JSON.stringify({ honcho: { SessionStart: [{ command: "honcho-memory" }] } }),
    );

    const env = {
      HOME: home,
      PATH: process.env.PATH,
      HONCHO_CONFIG_PATH: cfgPath,
      PLUGIN_DATA: stateDir,
      AGY_PLUGINS_DIR: pluginsDir,
      AGY_CONFIG_DIR: agyCfgDir,
    };

    const helpRes = await runCliCaptured(["--help"], { env, cwd: root });
    expect(helpRes.code).toBe(0);
    for (const cmd of ["status", "setup", "import", "doctor"]) {
      expect(helpRes.stdout).toContain(cmd);
    }

    const setupNoVerify = await runCliCaptured(
      ["setup", "--base-url", mock.url, "--workspace", "self-ws", "--no-verify", "--json"],
      { env, cwd: root },
    );
    expect(setupNoVerify.code).toBe(0);
    expect((JSON.parse(setupNoVerify.stdout) as { verified: boolean }).verified).toBe(false);

    writeTranscriptLines(
      join(sourceRoot, "conv-cli-1", ".system_generated", "logs", "transcript.jsonl"),
      [{ stepIndex: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "CLI import test" }],
    );
    const dryCli = await runCliCaptured(["import", "--dry-run", "--source", sourceRoot, "--json"], {
      env,
      cwd: root,
    });
    expect(dryCli.code).toBe(0);
    expect(JSON.parse(dryCli.stdout)).toMatchObject({ dryRun: true, scanned: 1, imported: 0 });

    const realCli = await runCliCaptured(["import", "--source", sourceRoot, "--json"], {
      env,
      cwd: root,
    });
    expect(realCli.code).toBe(0);
    expect(JSON.parse(realCli.stdout)).toMatchObject({ imported: 1, messagesUploaded: 1 });

    const repoRoot = join(import.meta.dir, "..");
    expect(existsSync(join(repoRoot, "dist", "cli.js"))).toBe(true);

    const childEnv = cleanChildEnv(env);
    const dryInstall = execFileSync(
      "sh",
      [join(repoRoot, "scripts", "install-local.sh"), "--dry-run"],
      { env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(dryInstall).toContain("[dry-run]");
    expect(existsSync(pluginsDir)).toBe(false);

    const hooksBefore = readFileSync(join(agyCfgDir, "hooks.json"), "utf8");
    execFileSync("sh", [join(repoRoot, "scripts", "install-local.sh")], {
      env: childEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const installedDir = join(pluginsDir, "honcho");
    for (const rel of ["plugin.json", "hooks.json", "mcp_config.json", "scripts/run-js.sh", "dist/cli.js"]) {
      expect(existsSync(join(installedDir, rel))).toBe(true);
    }
    expect(readFileSync(join(agyCfgDir, "hooks.json"), "utf8")).toBe(hooksBefore);

    const installedDoctor = execFileSync(
      "sh",
      [join(installedDir, "scripts", "run-js.sh"), join(installedDir, "dist", "cli.js"), "doctor", "--json"],
      {
        env: cleanChildEnv({ ...env, PLUGIN_ROOT: installedDir }),
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    expect((JSON.parse(installedDoctor) as DoctorReport).ok).toBe(true);
  });
});
