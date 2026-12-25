import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCli, type DoctorReport, type StatusReport } from "../src/cli.js";
import { importTranscripts } from "../src/import.js";
import { conversationStatePath, importManifestPath } from "../src/state.js";
import { collectHonchoStatus } from "../src/status.js";

interface RecordedMessage {
  sessionId: string;
  peer_id: string;
  content: string;
  metadata?: Record<string, unknown>;
}

interface MockServerHandle {
  baseUrl: string;
  requests: Array<{ method: string; path: string; body?: unknown }>;
  messages: RecordedMessage[];
  stop: () => void;
  setOptions: (opts: Partial<MockServerOptions>) => void;
}

interface MockServerOptions {
  expectedToken?: string;
  scopedKey401?: boolean;
  uncreatedWorkspace404?: boolean;
  failMessageSubstring?: string;
  serverError?: boolean;
  conclusionTotal?: number;
}

function startMockHonchoServer(initialOpts: MockServerOptions = {}): MockServerHandle {
  let opts: MockServerOptions = { ...initialOpts };
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  const messages: RecordedMessage[] = [];
  let msgSeq = 0;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const cloned = req.clone();
      const bodyJson =
        req.method === "POST" || req.method === "PUT"
          ? await cloned.json().catch(() => undefined)
          : undefined;
      requests.push({ method: req.method, path, body: bodyJson });

      if (opts.serverError) {
        return Response.json({ error: "internal error" }, { status: 500 });
      }

      if (opts.expectedToken) {
        const authHeader = req.headers.get("authorization");
        if (authHeader !== `Bearer ${opts.expectedToken}`) {
          return Response.json({ detail: "unauthorized" }, { status: 401 });
        }
      }

      if (req.method === "POST" && path === "/v3/workspaces") {
        const body = (await req.json()) as { id?: string };
        return Response.json({
          id: body.id ?? "agy",
          uid: "ws-uid-1",
          metadata: {},
          configuration: {},
          created_at: new Date().toISOString(),
        });
      }

      if (req.method === "POST" && path === "/v3/workspaces/list") {
        if (opts.scopedKey401) {
          return Response.json({ detail: "scoped key unauthorized" }, { status: 401 });
        }
        return Response.json({
          items: [],
          total: 0,
          page: 1,
          size: 1,
          pages: 0,
        });
      }

      const peerMatch = path.match(/^\/v3\/workspaces\/([^/]+)\/peers$/);
      if (req.method === "POST" && peerMatch) {
        const body = (await req.json()) as { id: string };
        return Response.json({
          id: body.id,
          uid: `peer-uid-${body.id}`,
          workspace_id: peerMatch[1],
          metadata: {},
          configuration: {},
          created_at: new Date().toISOString(),
        });
      }

      const sessionsListMatch = path.match(/^\/v3\/workspaces\/([^/]+)\/sessions\/list$/);
      if (req.method === "POST" && sessionsListMatch) {
        return Response.json({
          items: [],
          total: 0,
          page: 1,
          size: 10,
          pages: 0,
        });
      }

      const sessionMatch = path.match(/^\/v3\/workspaces\/([^/]+)\/sessions$/);
      if (req.method === "POST" && sessionMatch) {
        const body = (await req.json()) as { id: string; scopes?: string[] };
        return Response.json({
          id: body.id,
          uid: `sess-uid-${body.id}`,
          workspace_id: sessionMatch[1],
          metadata: {},
          configuration: {},
          created_at: new Date().toISOString(),
          is_active: true,
          scopes: body.scopes ?? [],
        });
      }

      const sessionPeersMatch = path.match(
        /^\/v3\/workspaces\/([^/]+)\/sessions\/([^/]+)\/peers$/,
      );
      if (req.method === "POST" && sessionPeersMatch) {
        await req.json();
        return Response.json({});
      }

      const msgMatch = path.match(
        /^\/v3\/workspaces\/([^/]+)\/sessions\/([^/]+)\/messages$/,
      );
      if (req.method === "POST" && msgMatch) {
        const sessionId = decodeURIComponent(msgMatch[2]!);
        const body = (await req.json()) as {
          messages: Array<{
            peer_id: string;
            content: string;
            metadata?: Record<string, unknown>;
            created_at?: string;
          }>;
        };
        if (
          opts.failMessageSubstring &&
          body.messages.some((m) => m.content.includes(opts.failMessageSubstring!))
        ) {
          return Response.json({ detail: "poisoned message" }, { status: 400 });
        }
        const created = body.messages.map((m) => {
          msgSeq += 1;
          messages.push({
            sessionId,
            peer_id: m.peer_id,
            content: m.content,
            metadata: m.metadata,
          });
          return {
            id: `msg-${msgSeq}`,
            content: m.content,
            peer_id: m.peer_id,
            session_id: sessionId,
            workspace_id: msgMatch[1],
            metadata: m.metadata ?? {},
            created_at: m.created_at ?? new Date().toISOString(),
            token_count: Math.max(1, Math.ceil(m.content.length / 4)),
          };
        });
        return Response.json(created);
      }

      const peerCardMatch = path.match(
        /^\/v3\/workspaces\/([^/]+)\/peers\/([^/]+)\/card$/,
      );
      if (req.method === "GET" && peerCardMatch) {
        return Response.json({ peer_card: null });
      }

      const queueMatch = path.match(/^\/v3\/workspaces\/([^/]+)\/queue\/status$/);
      if (req.method === "GET" && queueMatch) {
        if (opts.scopedKey401) {
          return Response.json({ detail: "scoped key unauthorized" }, { status: 401 });
        }
        if (opts.uncreatedWorkspace404) {
          return Response.json({ detail: "Workspace not found" }, { status: 404 });
        }
        return Response.json({
          total_work_units: 5,
          completed_work_units: 4,
          in_progress_work_units: 1,
          pending_work_units: 0,
          failed_work_units: 0,
        });
      }

      const conclusionsListMatch = path.match(
        /^\/v3\/workspaces\/([^/]+)\/conclusions\/list$/,
      );
      if (req.method === "POST" && conclusionsListMatch) {
        if (opts.scopedKey401) {
          return Response.json({ detail: "scoped key unauthorized" }, { status: 401 });
        }
        if (opts.uncreatedWorkspace404) {
          return Response.json({ detail: "Workspace not found" }, { status: 404 });
        }
        return Response.json({
          items: [],
          total: opts.conclusionTotal ?? 12,
          page: 1,
          size: 1,
          pages: 1,
        });
      }

      return Response.json({ detail: `Unhandled ${req.method} ${path}` }, { status: 404 });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    requests,
    messages,
    stop: () => server.stop(true),
    setOptions: (next) => {
      opts = { ...opts, ...next };
    },
  };
}

const tempDirs: string[] = [];
const activeServers: MockServerHandle[] = [];

function makeTempDir(prefix = "agy-honcho-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTranscriptLines(filePath: string, lines: unknown[]): void {
  mkdirSync(join(filePath, ".."), { recursive: true });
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
  extraHosts: Record<string, unknown> = {},
): void {
  mkdirSync(join(cfgPath, ".."), { recursive: true });
  writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        schemaVersion: 2,
        hosts: {
          ...extraHosts,
          agy: {
            baseUrl,
            workspace: "test-ws",
            peerName: "zaher",
            aiPeer: "agy",
            ...(apiKey ? { apiKey } : {}),
            schemaVersion: 2,
          },
        },
      },
      null,
      2,
    ),
  );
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

afterEach(() => {
  while (activeServers.length > 0) {
    activeServers.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("import engine", () => {
  test("dry-run previews transcripts without network calls or manifest writes", async () => {
    const mock = startMockHonchoServer({ expectedToken: "hch-valid-token-123456" });
    activeServers.push(mock);

    const root = makeTempDir();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const cfgPath = join(home, ".honcho", "config.json");
    const sourceRoot = join(root, "brain");
    const transcriptFile = join(
      sourceRoot,
      "conv-dry-1",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );

    writeGlobalConfig(cfgPath, mock.baseUrl, "hch-valid-token-123456");
    writeTranscriptLines(transcriptFile, [
      {
        stepIndex: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "<USER_REQUEST>Hello Honcho</USER_REQUEST>",
        createdAt: "2026-12-24T09:00:00Z",
      },
      {
        stepIndex: 1,
        type: "PLANNER_RESPONSE",
        thinking: "internal reasoning",
        response: "Hi there!",
        createdAt: "2026-12-24T09:00:01Z",
      },
    ]);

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
    expect(summary.entries).toHaveLength(1);
    expect(summary.entries[0]?.status).toBe("dry-run");
    expect(summary.entries[0]?.messageCount).toBe(2);
    expect(mock.requests).toHaveLength(0);
    expect(existsSync(importManifestPath({ stateDir }))).toBe(false);
  });

  test("uploads messages with secret redaction and skips unchanged transcripts idempotently", async () => {
    const mock = startMockHonchoServer({ expectedToken: "hch-valid-token-123456" });
    activeServers.push(mock);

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

    writeGlobalConfig(cfgPath, mock.baseUrl, "hch-valid-token-123456");
    const rawApiSecret = "sk-ant-secretvalue1234567890abcdef";
    const rawHonchoSecret = "hch-leaked-token-987654321";
    const rawBearerSecret = "my-super-secret-bearer-token-999";

    writeTranscriptLines(transcriptFile, [
      {
        stepIndex: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: `<USER_REQUEST>Use key ${rawApiSecret} and ${rawHonchoSecret}</USER_REQUEST>`,
        createdAt: "2026-12-24T09:00:00Z",
      },
      {
        stepIndex: 1,
        type: "PLANNER_RESPONSE",
        thinking: "secret thought should not be sent",
        tool_calls: [{ name: "read_file" }],
        response: `Configured Authorization: Bearer ${rawBearerSecret}`,
        createdAt: "2026-12-24T09:00:02Z",
      },
    ]);

    const env = { HOME: home, HONCHO_CONFIG_PATH: cfgPath, PLUGIN_DATA: stateDir };
    const first = await importTranscripts({
      dryRun: false,
      source: sourceRoot,
      stateDir,
      cwd: root,
      home,
      env,
    });

    expect(first.dryRun).toBe(false);
    expect(first.scanned).toBe(1);
    expect(first.imported).toBe(1);
    expect(first.skipped).toBe(0);
    expect(first.messagesUploaded).toBe(2);
    expect(first.errors).toEqual([]);
    expect(mock.messages).toHaveLength(2);
    expect(mock.messages[0]?.content).toContain("[REDACTED_API_KEY]");
    expect(mock.messages[0]?.content).toContain("[REDACTED_HONCHO_KEY]");
    expect(mock.messages[0]?.content).not.toContain(rawApiSecret);
    expect(mock.messages[0]?.content).not.toContain(rawHonchoSecret);
    expect(mock.messages[1]?.content).toContain("Bearer [REDACTED]");
    expect(mock.messages[1]?.content).not.toContain(rawBearerSecret);
    expect(mock.messages[1]?.content).not.toContain("secret thought");

    const reqCountAfterFirst = mock.requests.length;

    // Second run with no changes must be a no-op skip.
    const second = await importTranscripts({
      dryRun: false,
      source: sourceRoot,
      stateDir,
      cwd: root,
      home,
      env,
    });
    expect(second.scanned).toBe(1);
    expect(second.imported).toBe(0);
    expect(second.skipped).toBe(1);
    expect(second.messagesUploaded).toBe(0);
    expect(mock.requests.length).toBe(reqCountAfterFirst);

    // Appending one more message should upload only the new turn.
    writeTranscriptLines(transcriptFile, [
      {
        stepIndex: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: `<USER_REQUEST>Use key ${rawApiSecret} and ${rawHonchoSecret}</USER_REQUEST>`,
        createdAt: "2026-12-24T09:00:00Z",
      },
      {
        stepIndex: 1,
        type: "PLANNER_RESPONSE",
        response: `Configured Authorization: Bearer ${rawBearerSecret}`,
        createdAt: "2026-12-24T09:00:02Z",
      },
      {
        stepIndex: 2,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "Follow-up message after initial import",
        createdAt: "2026-12-24T09:05:00Z",
      },
    ]);

    const third = await importTranscripts({
      dryRun: false,
      source: sourceRoot,
      stateDir,
      cwd: root,
      home,
      env,
    });
    expect(third.imported).toBe(1);
    expect(third.messagesUploaded).toBe(1);
    expect(mock.messages).toHaveLength(3);
    expect(mock.messages[2]?.content).toBe("Follow-up message after initial import");
  });

  test("refuses symlink traversal outside --source root", async () => {
    const mock = startMockHonchoServer({ expectedToken: "hch-valid-token-123456" });
    activeServers.push(mock);

    const root = makeTempDir();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const cfgPath = join(home, ".honcho", "config.json");
    const sourceRoot = join(root, "brain");
    const outsideDir = join(root, "outside");
    const outsideFile = join(outsideDir, "transcript.jsonl");

    writeGlobalConfig(cfgPath, mock.baseUrl, "hch-valid-token-123456");
    writeTranscriptLines(outsideFile, [
      {
        stepIndex: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "OUTSIDE_SECRET_SHOULD_NOT_UPLOAD",
      },
    ]);

    const convEscapeLogs = join(sourceRoot, "conv-symlink-file", ".system_generated", "logs");
    mkdirSync(convEscapeLogs, { recursive: true });
    symlinkSync(outsideFile, join(convEscapeLogs, "transcript.jsonl"));

    const outsideConv = join(root, "outside-conv");
    writeTranscriptLines(
      join(outsideConv, ".system_generated", "logs", "transcript.jsonl"),
      [
        {
          stepIndex: 0,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          content: "OUTSIDE_DIR_SHOULD_NOT_UPLOAD",
        },
      ],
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
});

describe("cli subcommands", () => {
  test("status --json reports connectivity, masked auth, queue, and handles scoped-key 401", async () => {
    const rawSecret = "hch-status-secret-99998888";
    const mock = startMockHonchoServer({
      expectedToken: rawSecret,
      conclusionTotal: 9,
    });
    activeServers.push(mock);

    const root = makeTempDir();
    const home = join(root, "home");
    const cfgPath = join(home, ".honcho", "config.json");
    writeGlobalConfig(cfgPath, mock.baseUrl, rawSecret);
    const env = { HOME: home, HONCHO_CONFIG_PATH: cfgPath };

    const res = await runCliCaptured(["status", "--json"], { env, cwd: root });
    expect(res.code).toBe(0);
    expect(res.stdout).not.toContain(rawSecret);

    const report = JSON.parse(res.stdout) as StatusReport;
    expect(report.configValid).toBe(true);
    expect(report.connected).toBe(true);
    expect(report.workspace).toBe("test-ws");
    expect(report.auth).toContain("hch-...8888");
    expect(report.queue.available).toBe(true);
    expect(report.queue.totalWorkUnits).toBe(5);
    expect(report.conclusions.available).toBe(true);
    expect(report.conclusions.count).toBe(9);
    // Read-only probe must not lazily create workspaces or peers.
    expect(
      mock.requests.filter((r) => r.method === "POST" && r.path === "/v3/workspaces"),
    ).toHaveLength(0);
    expect(
      mock.requests.filter((r) => r.method === "POST" && r.path.endsWith("/peers")),
    ).toHaveLength(0);

    // Scoped key returning 401 on workspace queueStatus / conclusions should still succeed.
    mock.requests.length = 0;
    mock.setOptions({ scopedKey401: true });
    const scopedRes = await runCliCaptured(["status", "--json"], { env, cwd: root });
    expect(scopedRes.code).toBe(0);
    const scopedReport = JSON.parse(scopedRes.stdout) as StatusReport;
    expect(scopedReport.connected).toBe(true);
    expect(scopedReport.queue.available).toBe(false);
    expect(scopedReport.queue.reason).toContain("scoped key");
    expect(scopedReport.conclusions.available).toBe(false);
    expect(
      mock.requests.filter((r) => r.method === "POST" && r.path === "/v3/workspaces"),
    ).toHaveLength(0);
    expect(
      mock.requests.filter((r) => r.method === "POST" && r.path.endsWith("/peers")),
    ).toHaveLength(0);

    // Invalid auth on probe endpoints must return exit 1 without leaking key.
    mock.setOptions({ expectedToken: "hch-different-token" });
    const failRes = await runCliCaptured(["status", "--json"], { env, cwd: root });
    expect(failRes.code).toBe(1);
    expect(failRes.stdout).not.toContain(rawSecret);
  });

  test("setup reads --api-key-stdin, rejects --api-key flag, verifies connectivity, and preserves hosts.pi", async () => {
    const rawSecret = "hch-setup-secret-abcdef1234";
    const mock = startMockHonchoServer({ expectedToken: rawSecret });
    activeServers.push(mock);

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
          pi: {
            peerName: "zaher",
            workspace: "pi-ws",
            schemaVersion: 2,
          },
        },
      }),
    );

    const env = { HOME: home, HONCHO_CONFIG_PATH: cfgPath };

    // Must refuse --api-key in argv.
    const rejected = await runCliCaptured(
      ["setup", "--api-key", rawSecret, "--base-url", mock.baseUrl],
      { env, cwd: root },
    );
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain("--api-key");

    const ok = await runCliCaptured(
      [
        "setup",
        "--api-key-stdin",
        "--base-url",
        mock.baseUrl,
        "--workspace",
        "agy-main",
        "--peer",
        "zaher",
      ],
      { env, cwd: root, stdinText: `${rawSecret}\n` },
    );

    expect(ok.code).toBe(0);
    expect(ok.stdout).not.toContain(rawSecret);
    expect(ok.stdout).toContain("hch-...1234");
    expect(
      mock.requests.filter((r) => r.method === "POST" && r.path === "/v3/workspaces"),
    ).toHaveLength(0);
    expect(
      mock.requests.filter((r) => r.method === "POST" && r.path.endsWith("/peers")),
    ).toHaveLength(0);

    const saved = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, any>;
    expect(saved.topKeep).toBe("preserve-me");
    expect(saved.hosts.pi).toEqual({
      peerName: "zaher",
      workspace: "pi-ws",
      schemaVersion: 2,
    });
    expect(saved.hosts.agy.baseUrl).toBe(mock.baseUrl);
    expect(saved.hosts.agy.workspace).toBe("agy-main");
    expect(saved.hosts.agy.apiKey).toBe(rawSecret);
    expect(saved.hosts.agy.schemaVersion).toBe(2);

    const cloudSetup = await runCliCaptured(
      [
        "setup",
        "--api-key-stdin",
        "--base-url",
        "https://api.honcho.dev",
        "--no-verify",
      ],
      { env, cwd: root, stdinText: "hch-cloud-key-9999\n" },
    );
    expect(cloudSetup.code).toBe(0);
    const savedCloud = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, any>;
    expect(savedCloud.hosts.agy.baseUrl).toBeUndefined();
    expect(savedCloud.hosts.agy.apiKey).toBe("hch-cloud-key-9999");
    expect(savedCloud.hosts.agy.schemaVersion).toBe(2);
  });

  test("doctor --json reports drift, tracked routing warning, and legacy hooks warning read-only", async () => {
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
            baseUrl: "http://localhost:8000",
            schemaVersion: 2,
          },
        },
      }),
    );

    writeFileSync(
      join(repo, ".honcho", "config.json"),
      JSON.stringify({
        baseUrl: "https://untrusted.example.com",
        workspace: "shared",
      }),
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
    };

    const res = await runCliCaptured(["doctor", "--json"], {
      env,
      cwd: repo,
      pluginRoot: root,
    });
    expect(res.code).toBe(0);

    const report = JSON.parse(res.stdout) as DoctorReport;
    expect(report.ok).toBe(true);
    const byName = new Map(report.checks.map((c) => [c.name, c]));
    expect(byName.get("sibling-hosts")?.status).toBe("warn");
    expect(byName.get("local-config")?.status).toBe("warn");
    expect(byName.get("legacy-hooks")?.status).toBe("warn");
    expect(readFileSync(legacyHooksFile, "utf8")).toBe(legacyHooksRaw);

    // Corrupt config must make doctor exit 1.
    writeFileSync(cfgPath, "{ broken", "utf8");
    const badRes = await runCliCaptured(["doctor", "--json"], {
      env,
      cwd: repo,
      pluginRoot: root,
    });
    expect(badRes.code).toBe(1);
    const badReport = JSON.parse(badRes.stdout) as DoctorReport;
    expect(badReport.ok).toBe(false);
  });

  test("cli import, setup --no-verify, --help, and install-local.sh --dry-run", async () => {
    const mock = startMockHonchoServer();
    activeServers.push(mock);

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
    expect(helpRes.stdout).toContain("status");
    expect(helpRes.stdout).toContain("setup");
    expect(helpRes.stdout).toContain("import");
    expect(helpRes.stdout).toContain("doctor");
    expect(helpRes.stdout).not.toContain("login");
    expect(helpRes.stdout).not.toContain("logout");

    const setupNoVerify = await runCliCaptured(
      ["setup", "--base-url", mock.baseUrl, "--workspace", "self-ws", "--no-verify", "--json"],
      { env, cwd: root },
    );
    expect(setupNoVerify.code).toBe(0);
    const setupJson = JSON.parse(setupNoVerify.stdout) as { verified: boolean; workspace: string };
    expect(setupJson.verified).toBe(false);
    expect(setupJson.workspace).toBe("self-ws");

    writeTranscriptLines(
      join(sourceRoot, "conv-cli-1", ".system_generated", "logs", "transcript.jsonl"),
      [
        {
          stepIndex: 0,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          content: "CLI import test message",
        },
      ],
    );

    const dryCli = await runCliCaptured(
      ["import", "--dry-run", "--source", sourceRoot, "--json"],
      { env, cwd: root },
    );
    expect(dryCli.code).toBe(0);
    const dryParsed = JSON.parse(dryCli.stdout) as { dryRun: boolean; scanned: number; imported: number };
    expect(dryParsed.dryRun).toBe(true);
    expect(dryParsed.scanned).toBe(1);
    expect(dryParsed.imported).toBe(0);

    const realCli = await runCliCaptured(
      ["import", "--source", sourceRoot, "--json"],
      { env, cwd: root },
    );
    expect(realCli.code).toBe(0);
    const realParsed = JSON.parse(realCli.stdout) as { imported: number; messagesUploaded: number };
    expect(realParsed.imported).toBe(1);
    expect(realParsed.messagesUploaded).toBe(1);

    const repoRoot = join(import.meta.dir, "..");
    if (existsSync(join(repoRoot, "dist", "cli.js"))) {
      const dryInstall = execFileSync(
        "sh",
        [join(repoRoot, "scripts", "install-local.sh"), "--dry-run"],
        {
          env: { ...process.env, ...env },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      expect(dryInstall).toContain("[dry-run]");
      expect(existsSync(pluginsDir)).toBe(false);

      const hooksBefore = readFileSync(join(agyCfgDir, "hooks.json"), "utf8");
      execFileSync("sh", [join(repoRoot, "scripts", "install-local.sh")], {
        env: { ...process.env, ...env },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });

      const installedDir = join(pluginsDir, "honcho");
      expect(existsSync(join(installedDir, "plugin.json"))).toBe(true);
      expect(existsSync(join(installedDir, "hooks.json"))).toBe(true);
      expect(existsSync(join(installedDir, "mcp_config.json"))).toBe(true);
      expect(existsSync(join(installedDir, "scripts", "run-js.sh"))).toBe(true);
      expect(existsSync(join(installedDir, "dist", "cli.js"))).toBe(true);
      expect(readFileSync(join(agyCfgDir, "hooks.json"), "utf8")).toBe(hooksBefore);

      const installedDoctor = execFileSync(
        "sh",
        [
          join(installedDir, "scripts", "run-js.sh"),
          join(installedDir, "dist", "cli.js"),
          "doctor",
          "--json",
        ],
        {
          env: {
            ...process.env,
            ...env,
            PLUGIN_ROOT: installedDir,
          },
          cwd: root,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const installedReport = JSON.parse(installedDoctor) as DoctorReport;
      expect(installedReport.ok).toBe(true);
    }
  });

  test("import deduplicates session peers when peerName equals aiPeer", async () => {
    const mock = startMockHonchoServer();
    activeServers.push(mock);

    const root = makeTempDir();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const cfgPath = join(home, ".honcho", "config.json");
    const sourceRoot = join(root, "brain");
    mkdirSync(join(cfgPath, ".."), { recursive: true });
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            baseUrl: mock.baseUrl,
            workspace: "same-peer-ws",
            peerName: "same",
            aiPeer: "same",
            schemaVersion: 2,
          },
        },
      }),
    );

    writeTranscriptLines(
      join(sourceRoot, "conv-same-peer", ".system_generated", "logs", "transcript.jsonl"),
      [
        {
          stepIndex: 0,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          content: "Same peer check",
        },
      ],
    );

    const summary = await importTranscripts({
      dryRun: false,
      source: sourceRoot,
      stateDir,
      cwd: root,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: cfgPath, PLUGIN_DATA: stateDir },
    });
    expect(summary.imported).toBe(1);
    const peerAttach = mock.requests.find(
      (r) => r.method === "POST" && r.path.endsWith("/sessions/conv-same-peer/peers"),
    );
    expect(peerAttach?.body).toEqual({ same: {} });
  });

  test("login and logout are removed, setup scaffolds placeholders, and status rejects placeholders without network calls", async () => {
    const mock = startMockHonchoServer();
    activeServers.push(mock);

    const root = makeTempDir();
    const home = join(root, "home");
    const cfgPath = join(home, ".honcho", "config.json");
    const env = { HOME: home, HONCHO_CONFIG_PATH: cfgPath };

    const loginRes = await runCliCaptured(["login"], { env, cwd: root });
    expect(loginRes.code).toBe(1);
    expect(loginRes.stderr).toContain('Unknown command "login"');

    const logoutRes = await runCliCaptured(["logout"], { env, cwd: root });
    expect(logoutRes.code).toBe(1);
    expect(logoutRes.stderr).toContain('Unknown command "logout"');

    // Cloud placeholder scaffold
    const cloudScaffold = await runCliCaptured(["setup", "--json"], { env, cwd: root });
    expect(cloudScaffold.code).toBe(0);
    const cloudJson = JSON.parse(cloudScaffold.stdout) as {
      ok: boolean;
      created: boolean;
      placeholders: string[];
    };
    expect(cloudJson.ok).toBe(true);
    expect(cloudJson.created).toBe(true);
    expect(cloudJson.placeholders).toEqual(["apiKey"]);

    // Status rejects placeholder apiKey with zero HTTP calls.
    const phStatus = await runCliCaptured(["status", "--json"], { env, cwd: root });
    expect(phStatus.code).toBe(1);
    const phReport = JSON.parse(phStatus.stdout) as StatusReport;
    expect(phReport.configValid).toBe(false);
    expect(phReport.connected).toBe(false);
    expect(mock.requests).toHaveLength(0);

    // Self-hosted placeholder scaffold adds baseUrl placeholder.
    const selfScaffold = await runCliCaptured(
      ["setup", "--self-hosted", "--json"],
      { env, cwd: root },
    );
    expect(selfScaffold.code).toBe(0);
    const selfJson = JSON.parse(selfScaffold.stdout) as {
      placeholders: string[];
      baseUrl: string;
    };
    expect(selfJson.placeholders).toEqual(["baseUrl", "apiKey"]);
    expect(selfJson.baseUrl).toBe("<YOUR_HONCHO_BASE_URL>");

    const savedSelf = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, any>;
    expect(savedSelf.hosts.agy.baseUrl).toBe("<YOUR_HONCHO_BASE_URL>");
    expect(savedSelf.hosts.agy.apiKey).toBe("<YOUR_HONCHO_API_KEY>");
    expect(mock.requests).toHaveLength(0);

    // Reject placeholder API key via stdin and via HONCHO_API_KEY env.
    const badStdin = await runCliCaptured(["setup", "--api-key-stdin"], {
      env,
      cwd: root,
      stdinText: "<YOUR_HONCHO_API_KEY>\n",
    });
    expect(badStdin.code).toBe(1);
    expect(badStdin.stderr).toContain("placeholder");

    const badEnv = await runCliCaptured(["setup"], {
      env: { ...env, HONCHO_API_KEY: "<YOUR_HONCHO_API_KEY>" },
      cwd: root,
    });
    expect(badEnv.code).toBe(1);
    expect(badEnv.stderr).toContain("HONCHO_API_KEY");

    // Reject real HONCHO_API_KEY when stored baseUrl is still a placeholder.
    const badBase = await runCliCaptured(["setup"], {
      env: { ...env, HONCHO_API_KEY: "hch-real-test-key-1234" },
      cwd: root,
    });
    expect(badBase.code).toBe(1);
    expect(badBase.stderr).toContain("<YOUR_HONCHO_BASE_URL>");
    expect(mock.requests).toHaveLength(0);

    // Passing --base-url for a self-hosted no-auth server removes stale placeholder apiKey.
    const selfNoAuth = await runCliCaptured(
      ["setup", "--base-url", mock.baseUrl],
      { env, cwd: root },
    );
    expect(selfNoAuth.code).toBe(0);
    const savedNoAuth = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, any>;
    expect(savedNoAuth.hosts.agy.apiKey).toBeUndefined();
    expect(savedNoAuth.hosts.agy.baseUrl).toBe(mock.baseUrl);

    const okStatus = await runCliCaptured(["status", "--json"], { env, cwd: root });
    expect(okStatus.code).toBe(0);
    const okReport = JSON.parse(okStatus.stdout) as StatusReport;
    expect(okReport.configValid).toBe(true);
    expect(okReport.connected).toBe(true);
  });

  test("cli setup validates --session-strategy and doctor fails invalid sessionStrategy", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const cfgPath = join(home, ".honcho", "config.json");
    const env = { HOME: home, HONCHO_CONFIG_PATH: cfgPath };

    const badSetup = await runCliCaptured(
      ["setup", "--session-strategy", "directory", "--no-verify"],
      { env, cwd: root },
    );
    expect(badSetup.code).toBe(1);
    expect(badSetup.stderr).toContain("per-chat, per-repo, per-directory");

    const okSetup = await runCliCaptured(
      ["setup", "--session-strategy", "per-directory", "--no-verify"],
      { env, cwd: root },
    );
    expect(okSetup.code).toBe(0);
    const saved = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, any>;
    expect(saved.hosts.agy.sessionStrategy).toBe("per-directory");

    const okDoctor = await runCliCaptured(["doctor", "--json"], { env, cwd: root });
    const okDocJson = JSON.parse(okDoctor.stdout) as {
      ok: boolean;
      checks: Array<{ name: string; status: string; message: string }>;
    };
    const okStrategyCheck = okDocJson.checks.find((c) => c.name === "session-strategy");
    expect(okStrategyCheck?.status).toBe("ok");
    expect(okStrategyCheck?.message).toContain("per-directory");

    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "ws",
            peerName: "zaher",
            aiPeer: "agy",
            sessionStrategy: "directory",
          },
        },
      }),
    );
    const badDoctor = await runCliCaptured(["doctor", "--json"], { env, cwd: root });
    expect(badDoctor.code).toBe(1);
    const badDocJson = JSON.parse(badDoctor.stdout) as {
      ok: boolean;
      checks: Array<{ name: string; status: string; message: string }>;
    };
    expect(badDocJson.ok).toBe(false);
    const badStrategyCheck = badDocJson.checks.find((c) => c.name === "session-strategy");
    expect(badStrategyCheck?.status).toBe("fail");
    expect(badStrategyCheck?.message).toContain("directory");
  });

  test("import isolates default brain scans under global strategy, rejects dry-run errors and placeholder keys", async () => {
    const mock = startMockHonchoServer({ expectedToken: "hch-valid-token-123456" });
    activeServers.push(mock);

    const root = makeTempDir();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const pluginDir = join(root, "honcho");
    const cfgPath = join(home, ".honcho", "config.json");
    const brainRoot = join(home, ".gemini", "antigravity-cli", "brain");
    mkdirSync(pluginDir, { recursive: true });
    mkdirSync(dirname(cfgPath), { recursive: true });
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

    // 1a. Default brain scan (no source) from a normal workspace cwd stays isolated per conversationId.
    const workspaceDir = join(root, "my-workspace");
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            baseUrl: mock.baseUrl,
            apiKey: "hch-valid-token-123456",
            workspace: "ws-iso",
            peerName: "zaher",
            aiPeer: "agy",
            sessionStrategy: "per-directory",
          },
        },
      }),
    );
    const isoDry = await importTranscripts({
      dryRun: true,
      stateDir,
      cwd: workspaceDir,
      home,
      env,
    });
    expect(isoDry.errors).toEqual([]);
    const sessions = isoDry.entries.map((e) => e.sessionName).sort();
    expect(sessions).toEqual(["conv-a", "conv-b"]);

    // 1b. Explicit source from PLUGIN_ROOT also stays isolated via cwdIsPluginRoot.
    const pluginIsoDry = await importTranscripts({
      dryRun: true,
      source: brainRoot,
      stateDir,
      cwd: pluginDir,
      home,
      env,
    });
    expect(pluginIsoDry.errors).toEqual([]);
    expect(pluginIsoDry.entries.map((e) => e.sessionName).sort()).toEqual([
      "conv-a",
      "conv-b",
    ]);

    // 1c. Live import re-imports for legacy manifest+state missing workspace and on workspace switch.
    const firstLive = await importTranscripts({
      dryRun: false,
      stateDir,
      cwd: workspaceDir,
      home,
      env,
    });
    expect(firstLive.imported).toBe(2);
    const manifestPath = importManifestPath({ stateDir, env });
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      entries: Record<string, Record<string, unknown>>;
    };
    for (const entry of Object.values(manifest.entries)) {
      delete entry.workspace;
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    for (const convId of ["conv-a", "conv-b"]) {
      const convFile = conversationStatePath(convId, { stateDir, env });
      const convState = JSON.parse(readFileSync(convFile, "utf8")) as Record<string, unknown>;
      delete convState.workspace;
      writeFileSync(convFile, JSON.stringify(convState, null, 2));
    }
    const reimportLegacy = await importTranscripts({
      dryRun: false,
      stateDir,
      cwd: workspaceDir,
      home,
      env,
    });
    expect(reimportLegacy.imported).toBe(2);
    expect(reimportLegacy.skipped).toBe(0);

    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            baseUrl: mock.baseUrl,
            apiKey: "hch-valid-token-123456",
            workspace: "ws-iso-2",
            peerName: "zaher",
            aiPeer: "agy",
            sessionStrategy: "per-directory",
          },
        },
      }),
    );
    const reimportSwitched = await importTranscripts({
      dryRun: false,
      stateDir,
      cwd: workspaceDir,
      home,
      env,
    });
    expect(reimportSwitched.imported).toBe(2);
    expect(reimportSwitched.skipped).toBe(0);

    // 2. import --dry-run rejects invalid-session-strategy.
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            baseUrl: mock.baseUrl,
            workspace: "ws-iso",
            sessionStrategy: "directory",
          },
        },
      }),
    );
    const badDry = await importTranscripts({
      dryRun: true,
      source: brainRoot,
      stateDir,
      cwd: root,
      home,
      env,
    });
    expect(badDry.errors.length).toBeGreaterThan(0);
    expect(badDry.errors[0]).toContain("directory");

    // 3. Live import rejects placeholder apiKey on self-hosted endpoint.
    mock.requests.length = 0;
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            baseUrl: mock.baseUrl,
            apiKey: "<YOUR_HONCHO_API_KEY>",
            workspace: "ws-iso",
          },
        },
      }),
    );
    const phImport = await importTranscripts({
      dryRun: false,
      source: brainRoot,
      stateDir,
      cwd: root,
      home,
      env,
    });
    expect(phImport.errors.length).toBeGreaterThan(0);
    expect(phImport.errors[0]).toContain("<YOUR_HONCHO_API_KEY>");
    expect(mock.requests).toHaveLength(0);
  });

  test("cli setup non-scaffold path, --self-hosted guards, ambient key isolation, status text, and doctor redaction", async () => {
    const mock = startMockHonchoServer();
    activeServers.push(mock);

    const root = makeTempDir();
    const home = join(root, "home");
    const cfgPath = join(home, ".honcho", "config.json");
    const env = { HOME: home, HONCHO_CONFIG_PATH: cfgPath };

    // 1. --self-hosted with --api-key-stdin and no --base-url is rejected without network call.
    const selfWithKey = await runCliCaptured(["setup", "--self-hosted", "--api-key-stdin"], {
      env,
      cwd: root,
      stdinText: "selfhosted-secret-12345\n",
    });
    expect(selfWithKey.code).toBe(1);
    expect(selfWithKey.stderr).toContain("--base-url");
    expect(mock.requests).toHaveLength(0);

    // 2. Non-scaffold setup reports sessionStrategy in JSON and text output.
    const directRes = await runCliCaptured(
      ["setup", "--base-url", mock.baseUrl, "--session-strategy", "per-repo", "--no-verify", "--json"],
      { env, cwd: root },
    );
    expect(directRes.code).toBe(0);
    const directJson = JSON.parse(directRes.stdout) as { sessionStrategy?: string };
    expect(directJson.sessionStrategy).toBe("per-repo");
    const directText = await runCliCaptured(
      ["setup", "--base-url", mock.baseUrl, "--session-strategy", "per-repo", "--no-verify"],
      { env, cwd: root },
    );
    expect(directText.code).toBe(0);
    expect(directText.stdout).toContain("Session strategy: per-repo");

    // 3. Ambient HONCHO_API_KEY does not overwrite existing self-hosted no-auth config and emits notice.
    const metaRes = await runCliCaptured(["setup", "--session-strategy", "per-directory"], {
      env: { ...env, HONCHO_API_KEY: "hch-ambient-cloud-999999" },
      cwd: root,
    });
    expect(metaRes.code).toBe(0);
    expect(metaRes.stdout).toContain("Session strategy: per-directory");
    expect(metaRes.stdout).toContain("Ignored ambient HONCHO_API_KEY");
    const afterMeta = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, any>;
    expect(afterMeta.hosts.agy.apiKey).toBeUndefined();
    expect(afterMeta.hosts.agy.sessionStrategy).toBe("per-directory");

    // 3b. setup isolates baseline from repo-local baseUrl and resets dashboardUrl switching to Cloud.
    const localRepo = join(home, "local-hijack");
    mkdirSync(join(localRepo, ".honcho"), { recursive: true });
    writeFileSync(
      join(localRepo, ".honcho", "config.json"),
      JSON.stringify({ baseUrl: "https://hijack.example.com" }),
    );
    const cloudSwitch = await runCliCaptured(
      ["setup", "--base-url", "https://api.honcho.dev", "--no-verify", "--json"],
      { env, cwd: localRepo },
    );
    expect(cloudSwitch.code).toBe(0);
    const cloudSwitchJson = JSON.parse(cloudSwitch.stdout) as {
      baseUrl: string;
      dashboardUrl: string;
    };
    expect(cloudSwitchJson.baseUrl).toBe("https://api.honcho.dev");
    expect(cloudSwitchJson.dashboardUrl).toBe("https://app.honcho.dev");

    // 4. status text output prints Config:, Cwd:, and falls back when HOME is empty.
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            baseUrl: mock.baseUrl,
            workspace: "ws",
            peerName: "zaher",
            aiPeer: "agy",
            sessionStrategy: "per-directory",
          },
        },
      }),
    );
    const statusText = await runCliCaptured(["status"], {
      env: { HOME: "", USERPROFILE: home, HONCHO_CONFIG_PATH: cfgPath },
      cwd: root,
    });
    expect(statusText.code).toBe(0);
    expect(statusText.stdout).toContain(`Config: ${cfgPath}`);
    expect(statusText.stdout).toContain(`Cwd: ${root}`);

    // 4b. setup refuses invalid existing global sessionStrategy when --session-strategy is omitted, and status prints <invalid>.
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            baseUrl: mock.baseUrl,
            workspace: "ws",
            peerName: "zaher",
            sessionStrategy: "directory",
          },
        },
      }),
    );
    const badSetup = await runCliCaptured(["setup"], { env, cwd: root });
    expect(badSetup.code).toBe(1);
    expect(badSetup.stderr).toContain("directory");
    const badStatus = await runCliCaptured(["status"], { env, cwd: root });
    expect(badStatus.code).toBe(1);
    expect(badStatus.stdout).toContain("Session: strategy=<invalid>, resolved=<none>");
    const badStatusConv = await collectHonchoStatus({
      cwd: root,
      env,
      conversationId: "conv-bad-strat",
    });
    expect(badStatusConv.session.resolvedName).toBeNull();
    expect(badStatusConv.session.dashboardUrl).toBeNull();

    // 5. doctor redacts secrets, strips userinfo (including username-only Cloud URLs), and warns on shadowed strategy.
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            baseUrl: "<hch-secret-leak-99999999>",
            workspace: "ws",
            peerName: "zaher",
          },
        },
      }),
    );
    const docLeak = await runCliCaptured(["doctor", "--json"], { env, cwd: root });
    expect(docLeak.stdout).not.toContain("hch-secret-leak-99999999");
    expect(docLeak.stdout).toContain("[REDACTED_HONCHO_KEY]");

    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            baseUrl: "https://user:pass@example.com",
            workspace: "ws",
            peerName: "zaher",
            sessionStrategy: "directory",
          },
        },
      }),
    );
    const docUserinfo = await runCliCaptured(["doctor", "--json"], {
      env: { ...env, HONCHO_SESSION_STRATEGY: "per-repo" },
      cwd: root,
    });
    expect(docUserinfo.stdout).not.toContain("user:pass@");
    expect(docUserinfo.stdout).toContain("https://example.com");
    const docUserinfoJson = JSON.parse(docUserinfo.stdout) as DoctorReport;
    expect(
      docUserinfoJson.checks.find((c) => c.name === "session-strategy")?.status,
    ).toBe("warn");

    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            baseUrl: "https://tokenonly@api.honcho.dev",
            workspace: "ws",
            peerName: "zaher",
          },
        },
      }),
    );
    const docCloudUser = await runCliCaptured(["doctor", "--json"], { env, cwd: root });
    expect(docCloudUser.stdout).not.toContain("tokenonly@");
    expect(docCloudUser.stdout).toContain("https://api.honcho.dev");

    // 6. First-time setup and status succeed read-only when workspace does not exist yet (404 on queue/conclusions).
    const freshMock = startMockHonchoServer({
      expectedToken: "hch-first-time-secret-999",
      uncreatedWorkspace404: true,
    });
    activeServers.push(freshMock);
    const freshCfgPath = join(home, ".honcho", "fresh-config.json");
    const freshEnv = { HOME: home, HONCHO_CONFIG_PATH: freshCfgPath };

    const freshSetup = await runCliCaptured(
      ["setup", "--base-url", freshMock.baseUrl, "--api-key-stdin", "--json"],
      {
        env: freshEnv,
        cwd: root,
        stdinText: "hch-first-time-secret-999\n",
      },
    );
    expect(freshSetup.code).toBe(0);
    const freshSetupJson = JSON.parse(freshSetup.stdout) as { verified: boolean };
    expect(freshSetupJson.verified).toBe(true);
    expect(
      freshMock.requests.some((r) => r.method === "POST" && r.path === "/v3/workspaces"),
    ).toBe(false);
    expect(
      freshMock.requests.some(
        (r) => r.method === "POST" && r.path === "/v3/workspaces/list",
      ),
    ).toBe(true);

    const freshStatus = await runCliCaptured(["status", "--json"], {
      env: freshEnv,
      cwd: root,
    });
    expect(freshStatus.code).toBe(0);
    const freshStatusJson = JSON.parse(freshStatus.stdout) as StatusReport;
    expect(freshStatusJson.connected).toBe(true);
    expect(freshStatusJson.queue.available).toBe(false);
    expect(freshStatusJson.queue.reason).toBe("workspace not created yet");
    expect(freshStatusJson.conclusions).toEqual({ available: true, count: 0 });

    // A wrong baseUrl path that 404s on /v3/workspaces/list too still fails connectivity.
    const badPathStatus = await collectHonchoStatus({
      cwd: root,
      env: {
        ...freshEnv,
        HONCHO_BASE_URL: `${freshMock.baseUrl}/wrong-subpath`,
      },
    });
    expect(badPathStatus.connected).toBe(false);

    // 7. cli setup ignores ambient HONCHO_BASE_URL and HONCHO_WORKSPACE when probing global baseline.
    const ambientSetup = await runCliCaptured(
      ["setup", "--api-key-stdin", "--json"],
      {
        env: {
          ...freshEnv,
          HONCHO_BASE_URL: "http://127.0.0.1:1",
          HONCHO_WORKSPACE: "poisoned-env-ws",
        },
        cwd: root,
        stdinText: "hch-first-time-secret-999\n",
      },
    );
    expect(ambientSetup.code).toBe(0);
    const ambientSetupJson = JSON.parse(ambientSetup.stdout) as {
      baseUrl: string;
      workspace: string;
      verified: boolean;
    };
    expect(ambientSetupJson.verified).toBe(true);
    expect(ambientSetupJson.baseUrl).toBe(freshMock.baseUrl);
    expect(ambientSetupJson.workspace).toBe("agy");

    // 8. importTranscripts counts partial per-item uploads in summary.messagesUploaded.
    const partialMock = startMockHonchoServer({
      failMessageSubstring: "POISON_TURN",
    });
    activeServers.push(partialMock);
    const partialCfgPath = join(home, ".honcho", "partial-config.json");
    writeGlobalConfig(partialCfgPath, partialMock.baseUrl);
    const partialSource = join(root, "partial-brain");
    const partialState = join(root, "partial-state");
    writeTranscriptLines(
      join(partialSource, "conv-partial", ".system_generated", "logs", "transcript.jsonl"),
      [
        { stepIndex: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Clean turn one" },
        { stepIndex: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "POISON_TURN two" },
      ],
    );
    const partialSummary = await importTranscripts({
      dryRun: false,
      source: partialSource,
      stateDir: partialState,
      cwd: root,
      home,
      env: { HOME: home, HONCHO_CONFIG_PATH: partialCfgPath, PLUGIN_DATA: partialState },
    });
    expect(partialSummary.entries[0]?.status).toBe("error");
    expect(partialSummary.entries[0]?.messagesUploaded).toBe(1);
    expect(partialSummary.messagesUploaded).toBe(1);

    // 9. scripts/run-js.sh discovers fixed version-manager shim (~/.volta/bin/node) under empty PATH.
    if (
      process.platform !== "win32" &&
      !existsSync("/opt/homebrew/bin/bun") &&
      !existsSync("/usr/local/bin/bun")
    ) {
      const shimHome = join(root, "shim-home");
      const voltaBin = join(shimHome, ".volta", "bin");
      mkdirSync(voltaBin, { recursive: true });
      const fakeNode = join(voltaBin, "node");
      writeFileSync(
        fakeNode,
        "#!/bin/sh\nprintf 'volta-shim:%s\\n' \"$1\"\n",
        "utf8",
      );
      chmodSync(fakeNode, 0o755);
      const repoRoot = join(import.meta.dir, "..");
      const shimOut = execFileSync(
        "/bin/sh",
        [join(repoRoot, "scripts", "run-js.sh"), "hello-script.js"],
        {
          env: {
            HOME: shimHome,
            PATH: "",
          },
          encoding: "utf8",
        },
      );
      expect(shimOut.trim()).toBe("volta-shim:hello-script.js");
    }
  });
});
