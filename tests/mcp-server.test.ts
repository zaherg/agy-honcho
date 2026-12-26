import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createMockHonchoServer,
  type MockHonchoServer,
} from "./helpers/mock-honcho.js";

const PROJECT_ROOT = resolve(import.meta.dir, "..");
const MCP_ENTRYPOINT = join(PROJECT_ROOT, "mcp-server.ts");
const TEST_SECRET = "hch-secret-value-1234567890";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  method?: string;
}

class StdioMcpClient {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = "";
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (res: JsonRpcResponse) => void; reject: (err: Error) => void }
  >();
  public readonly rawStdoutLines: string[] = [];
  public readonly stderrChunks: string[] = [];
  public readonly receivedNotifications: string[] = [];
  private roots?: Array<{ uri: string; name?: string }>;
  private stallRoots: boolean;

  constructor(
    env: Record<string, string | undefined>,
    cwd: string,
    clientOpts: { roots?: Array<{ uri: string; name?: string }>; stallRoots?: boolean } = {},
  ) {
    this.roots = clientOpts.roots;
    this.stallRoots = Boolean(clientOpts.stallRoots);
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (
        k.startsWith("HONCHO_") ||
        k === "PLUGIN_ROOT" ||
        k === "PLUGIN_DATA" ||
        k === "AGY_PROJECT_DIR" ||
        k === "AGY_CONVERSATION_ID" ||
        k === "CONVERSATION_ID"
      ) {
        continue;
      }
      cleanEnv[k] = v;
    }
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined) cleanEnv[k] = v;
    }

    this.proc = spawn(process.execPath, [MCP_ENTRYPOINT], {
      cwd,
      env: cleanEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      while (true) {
        const nl = this.buffer.indexOf("\n");
        if (nl === -1) break;
        const line = this.buffer.slice(0, nl).replace(/\r$/, "");
        this.buffer = this.buffer.slice(nl + 1);
        if (!line.trim()) continue;
        this.rawStdoutLines.push(line);
        let parsed: JsonRpcResponse;
        try {
          parsed = JSON.parse(line) as JsonRpcResponse;
        } catch (err) {
          for (const p of this.pending.values()) {
            p.reject(new Error(`Non-JSON-RPC line on stdout: ${line} (${String(err)})`));
          }
          this.pending.clear();
          return;
        }
        if (parsed.method === "roots/list" && parsed.id !== undefined) {
          if (!this.stallRoots) {
            this.proc.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { roots: this.roots ?? [] } })}\n`,
            );
          }
          continue;
        }
        if (parsed.method && parsed.id === undefined) {
          this.receivedNotifications.push(parsed.method);
        }
        if (typeof parsed.id === "number") {
          const waiter = this.pending.get(parsed.id);
          if (waiter) {
            this.pending.delete(parsed.id);
            waiter.resolve(parsed);
          }
        }
      }
    });

    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk: string) => {
      this.stderrChunks.push(chunk);
    });

    this.proc.on("exit", (code) => {
      for (const waiter of this.pending.values()) {
        waiter.reject(
          new Error(`MCP server exited with code ${code}; stderr=${this.stderrChunks.join("")}`),
        );
      }
      this.pending.clear();
    });
  }

  request(method: string, params?: unknown, timeoutMs = 10_000): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`Timed out waiting for ${method} (id=${id}); stderr=${this.stderrChunks.join("")}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolveReq(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectReq(err);
        },
      });
      this.proc.stdin.write(`${payload}\n`);
    });
  }

  notify(method: string, params?: unknown): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) })}\n`);
  }

  async initialize(): Promise<JsonRpcResponse> {
    const capabilities =
      this.roots !== undefined || this.stallRoots ? { roots: {} } : {};
    const res = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities,
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    this.notify("notifications/initialized");
    return res;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
    const res = await this.request("tools/call", { name, arguments: args });
    expect(res.error).toBeUndefined();
    return res.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
  }

  kill(signal: NodeJS.Signals): Promise<number | null> {
    return new Promise<number | null>((resolveExit, rejectExit) => {
      if (this.proc.exitCode !== null) {
        resolveExit(this.proc.exitCode);
        return;
      }
      const timer = setTimeout(
        () => rejectExit(new Error(`Timed out waiting for ${signal} exit`)),
        4000,
      );
      this.proc.once("exit", (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
      this.proc.kill(signal);
    });
  }

  async close(): Promise<void> {
    await new Promise<void>((resolveClose) => {
      if (this.proc.exitCode !== null || this.proc.killed) {
        resolveClose();
        return;
      }
      const timer = setTimeout(() => {
        this.proc.kill("SIGKILL");
        resolveClose();
      }, 3000);
      this.proc.once("exit", () => {
        clearTimeout(timer);
        resolveClose();
      });
      this.proc.stdin.end();
    });
  }
}

function collectForbiddenSchemaKeys(
  node: unknown,
  path = "$",
  found: string[] = [],
): string[] {
  if (!node || typeof node !== "object") return found;
  if (Array.isArray(node)) {
    node.forEach((item, index) => collectForbiddenSchemaKeys(item, `${path}[${index}]`, found));
    return found;
  }
  const forbidden = new Set(["minimum", "maximum", "maxItems", "minItems"]);
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const nextPath = `${path}.${key}`;
    if (forbidden.has(key)) found.push(nextPath);
    collectForbiddenSchemaKeys(value, nextPath, found);
  }
  return found;
}

function seedStandardFixtures(mock: MockHonchoServer): void {
  mock.queueStatus = {
    total_work_units: 3,
    completed_work_units: 2,
    in_progress_work_units: 1,
    pending_work_units: 0,
    failed_work_units: 0,
  };
  mock.seedConclusion("test-ws", {
    id: "conc-derived-1",
    content: "User prefers TypeScript and strict validation across projects.",
    observer_id: "test-user",
    observed_id: "test-user",
    session_id: null,
    level: "deductive",
  });
  mock.seedConclusion("test-ws", {
    id: "conc-derived-long",
    content: `DerivedPrefix-${"D".repeat(700)}-DerivedSuffix`,
    observer_id: "test-user",
    observed_id: "test-user",
    session_id: "repo-alpha",
    level: "inductive",
  });
  mock.seedConclusion("test-ws", {
    id: "conc-explicit-1",
    content: "Explicit observation that should be filtered out by DERIVED_ONLY.",
    observer_id: "test-user",
    observed_id: "test-user",
    session_id: null,
    level: "explicit",
  });
  mock.seedMessage(
    "test-ws",
    "repo-alpha",
    "test-user",
    `MessagePrefix-${"M".repeat(750)}-MessageSuffix`,
  );
}

describe("agy-honcho stdio MCP server", () => {
  let mock: MockHonchoServer;
  const tempRoots: string[] = [];
  const activeClients: StdioMcpClient[] = [];

  beforeAll(async () => {
    mock = await createMockHonchoServer();
  });

  afterEach(async () => {
    mock.reset();
    while (activeClients.length > 0) {
      await activeClients.pop()!.close();
    }
    while (tempRoots.length > 0) {
      rmSync(tempRoots.pop()!, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await mock.close();
  });

  function makeTempSandbox() {
    const root = mkdtempSync(join(tmpdir(), "agy-honcho-mcp-"));
    tempRoots.push(root);
    const home = join(root, "home");
    const projectDir = join(root, "repo-alpha");
    const configPath = join(home, ".honcho", "config.json");
    const logPath = join(home, ".honcho", "agy-honcho.log");
    const pluginData = join(home, ".honcho", "agy-state");
    mkdirSync(dirname(configPath), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    return { root, home, projectDir, configPath, logPath, pluginData };
  }

  function writeAgyConfig(
    configPath: string,
    overrides: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) {
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          schemaVersion: 2,
          ...extra,
          hosts: {
            ...(extra.hosts as Record<string, unknown> | undefined),
            agy: {
              schemaVersion: 2,
              workspace: "test-ws",
              peerName: "test-user",
              aiPeer: "agy",
              baseUrl: mock.url,
              apiKey: TEST_SECRET,
              ...overrides,
            },
          },
        },
        null,
        2,
      ),
    );
  }

  function spawnClient(
    sandbox: ReturnType<typeof makeTempSandbox>,
    extraEnv: Record<string, string | undefined> = {},
    cwd = sandbox.projectDir,
    clientOpts: { roots?: Array<{ uri: string; name?: string }>; stallRoots?: boolean } = {},
  ): StdioMcpClient {
    const client = new StdioMcpClient(
      {
        HOME: sandbox.home,
        HONCHO_CONFIG_PATH: sandbox.configPath,
        HONCHO_LOG_PATH: sandbox.logPath,
        PLUGIN_DATA: sandbox.pluginData,
        AGY_PROJECT_DIR: sandbox.projectDir,
        ...extraEnv,
      },
      cwd,
      clientOpts,
    );
    activeClients.push(client);
    return client;
  }

  test("initialize and tools/list expose 10 tools without schema bounds and with safety annotations", async () => {
    const sandbox = makeTempSandbox();
    writeAgyConfig(sandbox.configPath);
    const client = spawnClient(sandbox);
    const initRes = await client.initialize();
    const initResult = initRes.result as {
      serverInfo?: { name: string };
      capabilities?: { tools?: unknown };
    };
    expect(initResult.serverInfo?.name).toBe("honcho");
    expect(initResult.capabilities?.tools).toBeDefined();

    const listRes = await client.request("tools/list");
    expect(listRes.error).toBeUndefined();
    const tools = (
      listRes.result as {
        tools: Array<{
          name: string;
          inputSchema: Record<string, unknown>;
          annotations?: Record<string, unknown>;
        }>;
      }
    ).tools;

    expect(tools.map((t) => t.name).sort()).toEqual([
      "honcho_chat",
      "honcho_create_conclusion",
      "honcho_delete_conclusion",
      "honcho_get_config",
      "honcho_list_conclusions",
      "honcho_query_conclusions",
      "honcho_search",
      "honcho_set_config",
      "honcho_setup",
      "honcho_status",
    ]);

    for (const tool of tools) {
      expect(collectForbiddenSchemaKeys(tool.inputSchema)).toEqual([]);
      const props = tool.inputSchema.properties as Record<string, { type?: string }> | undefined;
      expect(props?.cwd?.type).toBe("string");
    }

    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.honcho_delete_conclusion.annotations?.destructiveHint).toBe(true);
    for (const ro of [
      "honcho_chat",
      "honcho_search",
      "honcho_list_conclusions",
      "honcho_query_conclusions",
      "honcho_get_config",
      "honcho_status",
    ]) {
      expect(byName[ro].annotations?.readOnlyHint).toBe(true);
    }

    for (const line of client.rawStdoutLines) {
      expect((JSON.parse(line) as { jsonrpc?: string }).jsonrpc).toBe("2.0");
    }
  });

  test("honcho_get_config masks secrets and resolves session and dashboard URL", async () => {
    const sandbox = makeTempSandbox();
    writeAgyConfig(sandbox.configPath);
    mkdirSync(join(sandbox.projectDir, ".honcho"), { recursive: true });
    writeFileSync(
      join(sandbox.projectDir, ".honcho", "config.json"),
      JSON.stringify({ sessionStrategy: "per-repo" }),
    );

    const client = spawnClient(sandbox);
    await client.initialize();
    const res = await client.callTool("honcho_get_config");
    expect(res.isError).toBeUndefined();
    const text = res.content[0].text;
    expect(text).not.toContain(TEST_SECRET);
    const parsed = JSON.parse(text) as {
      workspace: string;
      resolvedSessionName: string | null;
      sessionDashboardUrl: string | null;
      auth: { source: string; maskedToken: string };
    };
    expect(parsed.workspace).toBe("test-ws");
    expect(parsed.resolvedSessionName).toBe("repo-alpha");
    expect(parsed.sessionDashboardUrl).toBe(`${mock.url}/workspaces/test-ws/sessions/repo-alpha`);
    expect(parsed.auth).toMatchObject({ source: "apiKey", maskedToken: "hch-...7890" });
  });

  test("honcho_set_config requires confirm for workspace, validates input, preserves hosts.pi, and refuses repo-pinned fields", async () => {
    const sandbox = makeTempSandbox();
    const piHost = {
      schemaVersion: 2,
      workspace: "pi-ws",
      peerName: "pi-user",
      apiKey: "pi-secret-key-9999",
    };
    writeAgyConfig(sandbox.configPath, {}, { customTopLevel: "keep-me", hosts: { pi: piHost } });

    const client = spawnClient(sandbox);
    await client.initialize();

    const rejectWs = await client.callTool("honcho_set_config", {
      field: "workspace",
      value: "new-ws",
    });
    expect(rejectWs.isError).toBe(true);
    expect(rejectWs.content[0].text).toContain("Confirmation required");

    const badStrategy = await client.callTool("honcho_set_config", {
      field: "sessionStrategy",
      value: "directory",
    });
    expect(badStrategy.isError).toBe(true);
    expect(badStrategy.content[0].text).toContain("per-chat, per-repo, per-directory");

    const invalidPeer = await client.callTool("honcho_set_config", {
      field: "peerName",
      value: "bad peer!",
    });
    expect(invalidPeer.isError).toBe(true);

    expect(
      (await client.callTool("honcho_set_config", { field: "sessionStrategy", value: "per-directory" })).isError,
    ).toBeUndefined();
    expect(
      (await client.callTool("honcho_set_config", { field: "peerName", value: "updated-user" })).isError,
    ).toBeUndefined();
    expect(
      (await client.callTool("honcho_set_config", { field: "workspace", value: "confirmed-ws", confirm: true })).isError,
    ).toBeUndefined();

    const updatedFile = JSON.parse(readFileSync(sandbox.configPath, "utf8"));
    expect(updatedFile.customTopLevel).toBe("keep-me");
    expect(updatedFile.hosts.pi).toEqual(piHost);
    expect(updatedFile.hosts.agy).toMatchObject({
      peerName: "updated-user",
      workspace: "confirmed-ws",
      sessionStrategy: "per-directory",
      apiKey: TEST_SECRET,
    });

    mkdirSync(join(sandbox.projectDir, ".honcho"), { recursive: true });
    writeFileSync(
      join(sandbox.projectDir, ".honcho", "config.json"),
      JSON.stringify({ workspace: "pinned-ws", sessionStrategy: "per-repo" }),
    );
    const refusedPinned = await client.callTool("honcho_set_config", {
      field: "workspace",
      value: "override-ws",
      confirm: true,
    });
    expect(refusedPinned.isError).toBe(true);
    expect(refusedPinned.content[0].text).toContain("repo-local config");
    expect(JSON.parse(readFileSync(sandbox.configPath, "utf8")).hosts.agy.workspace).toBe(
      "confirmed-ws",
    );
  });

  test("honcho_chat handles unified peer, scopes, workspace, 10k clamping, KEY_LEVEL_NOTICE, and maxRetries=0", async () => {
    const sandbox = makeTempSandbox();
    writeAgyConfig(sandbox.configPath);
    const client = spawnClient(sandbox);
    await client.initialize();

    const globalRes = await client.callTool("honcho_chat", { query: "What editor do I prefer?" });
    expect(globalRes.isError).toBeUndefined();
    expect(globalRes.content[0].text).toContain("peer-chat(test-user@test-ws");
    const globalReq = mock.requests.find((r) => r.path.endsWith("/peers/test-user/chat"));
    expect((globalReq?.body as Record<string, unknown>).target).toBeUndefined();
    expect((globalReq?.body as Record<string, unknown>).reasoning_level).toBe("medium");

    mock.requests.length = 0;
    await client.callTool("honcho_chat", { query: "Single?", scope: "repo-alpha" });
    expect(
      (mock.requests.find((r) => r.path.endsWith("/peers/test-user/chat"))?.body as Record<string, unknown>).scope,
    ).toBe("repo-alpha");

    mock.requests.length = 0;
    await client.callTool("honcho_chat", {
      query: "Array?",
      scope: ["repo-alpha", "laptop"],
      reasoning_level: "high",
    });
    const scopedBody = mock.requests.find((r) => r.path.endsWith("/peers/test-user/chat"))?.body as Record<string, unknown>;
    expect(scopedBody.scope).toEqual(["repo-alpha", "laptop"]);
    expect(scopedBody.reasoning_level).toBe("high");

    mock.requests.length = 0;
    const wsRes = await client.callTool("honcho_chat", {
      query: "Q".repeat(12_500),
      workspace: true,
    });
    expect(wsRes.content[0].text).toContain("workspace-chat(test-ws");
    expect(
      ((mock.requests.find((r) => r.path === "/v3/workspaces/test-ws/chat")?.body as Record<string, unknown>).query as string).length,
    ).toBe(10_000);

    mock.failOn = (req) =>
      req.path.endsWith("/chat")
        ? { status: 401, body: { detail: "`scope` requires a workspace- or admin-level key" } }
        : null;
    const scopeDenied = await client.callTool("honcho_chat", {
      query: "Repo conventions?",
      scope: "repo-alpha",
    });
    expect(scopeDenied.isError).toBe(true);
    expect(scopeDenied.content[0].text).toContain("Retry without `scope` or `workspace`");

    mock.failOn = (req) =>
      req.path.endsWith("/chat")
        ? { status: 403, body: { detail: "JWT not permissioned for this resource" } }
        : null;
    const wsDenied = await client.callTool("honcho_chat", {
      query: "Workspace summary?",
      workspace: true,
    });
    expect(wsDenied.isError).toBe(true);
    expect(wsDenied.content[0].text).toContain("Retry without `scope` or `workspace`");

    mock.requests.length = 0;
    mock.failOn = (req) =>
      req.path.endsWith("/chat") ? { status: 500, body: { detail: "Internal failure" } } : null;
    const failed500 = await client.callTool("honcho_chat", { query: "Should not retry" });
    expect(failed500.isError).toBe(true);
    expect(mock.requests.filter((r) => r.path.endsWith("/chat"))).toHaveLength(1);
  });

  test("honcho_search truncates content, clamps limit, applies DERIVED_ONLY, degrades on 401/403, and handles session 404", async () => {
    seedStandardFixtures(mock);
    const sandbox = makeTempSandbox();
    writeAgyConfig(sandbox.configPath);
    const client = spawnClient(sandbox);
    await client.initialize();

    const searchRes = await client.callTool("honcho_search", { query: "TypeScript", limit: 120 });
    expect(searchRes.isError).toBeUndefined();
    const text = searchRes.content[0].text;
    expect(text).toContain("limit=50");
    expect(text).toContain("conc-derived-1");
    expect(text).toContain("conc-derived-long");
    expect(text).not.toContain("conc-explicit-1");
    expect(text).toContain("DerivedPrefix-");
    expect(text).not.toContain("DerivedSuffix");
    expect(text).toContain("MessagePrefix-");
    expect(text).not.toContain("MessageSuffix");
    const msgSearchBody = mock.requests.find((r) => r.path === "/v3/workspaces/test-ws/search")?.body as {
      query?: string;
      limit?: number;
    };
    expect(msgSearchBody.query).toBe("TypeScript");
    expect(msgSearchBody.limit).toBe(50);
    const concQueryBody = mock.requests.find((r) => r.path === "/v3/workspaces/test-ws/conclusions/query")?.body as {
      query?: string;
      top_k?: number;
      filters?: Record<string, unknown>;
    };
    expect(concQueryBody.query).toBe("TypeScript");
    expect(concQueryBody.top_k).toBe(50);
    expect(concQueryBody.filters).toMatchObject({
      level: { in: ["deductive", "inductive", "contradiction"] },
    });

    const noSessionRes = await client.callTool("honcho_search", { query: "x", scope: "session" });
    expect(noSessionRes.isError).toBe(true);
    expect(noSessionRes.content[0].text).toContain("no active session ID");

    for (const status of [401, 403]) {
      mock.failOn = (req) =>
        req.path.endsWith("/conclusions/query") ? { status, body: { detail: "scoped key" } } : null;
      const res = await client.callTool("honcho_search", { query: "TypeScript" });
      expect(res.isError).toBeUndefined();
      expect(res.content[0].text).toContain("Derived conclusions (0):");
      expect(res.content[0].text).toContain("Messages (1):");
    }

    mock.failOn = undefined;
    mock.requests.length = 0;
    const sessionClient = spawnClient(sandbox, { AGY_CONVERSATION_ID: "repo-alpha" });
    await sessionClient.initialize();
    const sessionRes = await sessionClient.callTool("honcho_search", {
      query: "TypeScript",
      scope: "session",
      limit: 0,
    });
    expect(sessionRes.content[0].text).toContain("scope=session, limit=1");
    expect(sessionRes.content[0].text).toContain("Messages (1):");
    const sessionConcBody = mock.requests.find(
      (r) => r.path === "/v3/workspaces/test-ws/conclusions/query",
    )?.body as { filters?: Record<string, unknown> };
    expect(sessionConcBody.filters?.session_id).toBe("repo-alpha");

    mock.requests.length = 0;
    mock.failOn = (req) =>
      req.path === "/v3/workspaces/test-ws/sessions/repo-alpha/search"
        ? { status: 404, body: { detail: "Session not found" } }
        : null;
    const missingRes = await sessionClient.callTool("honcho_search", {
      query: "needle",
      scope: "session",
    });
    expect(missingRes.isError).toBeUndefined();
    expect(missingRes.content[0].text).toContain("Messages (0):");
    expect(mock.requests.filter((r) => r.method === "POST" && r.path.endsWith("/sessions"))).toHaveLength(0);
  });

  test("conclusion lifecycle: create (redacted outbound), list, query, and delete with path-traversal protection", async () => {
    seedStandardFixtures(mock);
    const sandbox = makeTempSandbox();
    writeAgyConfig(sandbox.configPath);
    mkdirSync(join(sandbox.projectDir, ".honcho"), { recursive: true });
    writeFileSync(
      join(sandbox.projectDir, ".honcho", "config.json"),
      JSON.stringify({ sessionStrategy: "per-repo" }),
    );

    const client = spawnClient(sandbox);
    await client.initialize();

    expect((await client.callTool("honcho_create_conclusion", { content: "   \n  " })).isError).toBe(true);

    const createRes = await client.callTool("honcho_create_conclusion", {
      content: `Prefers key ${TEST_SECRET} and Bearer super-secret-bearer-token and ghp_abcdefghijklmnopqrstuvwxyz123456`,
      session_scoped: true,
    });
    expect(createRes.isError).toBeUndefined();
    expect(createRes.content[0].text).not.toContain(TEST_SECRET);
    expect(createRes.content[0].text).toContain("[REDACTED_HONCHO_KEY]");
    expect(createRes.content[0].text).toContain("[REDACTED_GITHUB_TOKEN]");
    const created = (
      mock.requests.find((r) => r.path === "/v3/workspaces/test-ws/conclusions")?.body as {
        conclusions: Array<{ content: string; session_id: string | null }>;
      }
    ).conclusions[0];
    expect(created.session_id).toBe("repo-alpha");
    expect(created.content).not.toContain(TEST_SECRET);
    expect(created.content).not.toContain("super-secret-bearer-token");
    expect(created.content).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
    expect(created.content).toContain("[REDACTED_HONCHO_KEY]");
    expect(created.content).toContain("[REDACTED_GITHUB_TOKEN]");

    mock.requests.length = 0;
    const listRes = await client.callTool("honcho_list_conclusions", { page: 0, size: 200 });
    expect(listRes.content[0].text).toContain("conc-derived-1");
    expect(listRes.content[0].text).not.toContain("conc-explicit-1");
    const listReq = mock.requests.find((r) => r.path === "/v3/workspaces/test-ws/conclusions/list");
    expect(listReq?.query.page).toBe("1");
    expect(listReq?.query.size).toBe("50");

    mock.requests.length = 0;
    const queryRes = await client.callTool("honcho_query_conclusions", { query: "TypeScript", top_k: 99 });
    expect(queryRes.content[0].text).toContain("top_k=50");
    expect(queryRes.content[0].text).toContain("conc-derived-1");
    expect(queryRes.content[0].text).not.toContain("conc-explicit-1");
    const queryBody = mock.requests.find(
      (r) => r.path === "/v3/workspaces/test-ws/conclusions/query",
    )?.body as { query?: string; top_k?: number };
    expect(queryBody.query).toBe("TypeScript");
    expect(queryBody.top_k).toBe(50);

    mock.requests.length = 0;
    for (const invalidId of [
      ".",
      "../peers/victim",
      "%2e%2e%2fsessions%2f1",
      "id;foo",
      "foo..bar",
      "id with space",
      "id?x=1",
    ]) {
      expect((await client.callTool("honcho_delete_conclusion", { id: invalidId })).isError).toBe(true);
    }
    expect(mock.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);

    const delRes = await client.callTool("honcho_delete_conclusion", { id: "conc-derived-1" });
    expect(delRes.isError).toBeUndefined();
    expect(mock.conclusions.some((c) => c.id === "conc-derived-1")).toBe(false);
  });

  test("unconfigured cloud, disabled local config, log secret redaction, and SIGTERM clean exit", async () => {
    const sandbox = makeTempSandbox();
    const unconfiguredClient = spawnClient(sandbox);
    await unconfiguredClient.initialize();
    const cfg = JSON.parse((await unconfiguredClient.callTool("honcho_get_config")).content[0].text) as {
      isCloud: boolean;
      auth: { configured: boolean };
    };
    expect(cfg.isCloud).toBe(true);
    expect(cfg.auth.configured).toBe(false);
    const chatErr = await unconfiguredClient.callTool("honcho_chat", { query: "Hello?" });
    expect(chatErr.isError).toBe(true);
    expect(chatErr.content[0].text).toContain("not configured");
    await unconfiguredClient.close();

    writeAgyConfig(sandbox.configPath);
    const activeClient = spawnClient(sandbox);
    await activeClient.initialize();
    await activeClient.callTool("honcho_get_config");
    await activeClient.callTool("honcho_chat", { query: `Use ${TEST_SECRET}` });
    const logText = readFileSync(sandbox.logPath, "utf8");
    expect(logText.length).toBeGreaterThan(0);
    expect(logText).not.toContain(TEST_SECRET);
    await activeClient.close();

    mkdirSync(join(sandbox.projectDir, ".honcho"), { recursive: true });
    writeFileSync(join(sandbox.projectDir, ".honcho", "config.json"), JSON.stringify({ enabled: false }));
    const disabledClient = spawnClient(sandbox);
    await disabledClient.initialize();
    expect(JSON.parse((await disabledClient.callTool("honcho_get_config")).content[0].text).enabled).toBe(false);
    const disabledChat = await disabledClient.callTool("honcho_chat", { query: "Hello?" });
    expect(disabledChat.isError).toBe(true);
    expect(disabledChat.content[0].text).toContain("disabled");

    expect(await disabledClient.kill("SIGTERM")).toBe(0);
  });

  test("MCP tools skip redundant workspace/peer ensure calls and fall back on 404", async () => {
    seedStandardFixtures(mock);
    const sandbox = makeTempSandbox();
    writeAgyConfig(sandbox.configPath);
    const client = spawnClient(sandbox);
    await client.initialize();

    for (const [tool, args] of [
      ["honcho_chat", { query: "hi?" }],
      ["honcho_search", { query: "Derived" }],
      ["honcho_list_conclusions", { page: 1, size: 5 }],
      ["honcho_query_conclusions", { query: "Derived", top_k: 5 }],
      ["honcho_create_conclusion", { content: "Direct conclusion" }],
    ] as const) {
      expect((await client.callTool(tool, args)).isError).toBeUndefined();
    }
    expect(
      mock.requests.filter((r) => r.path === "/v3/workspaces" || r.path.endsWith("/peers")),
    ).toHaveLength(0);

    mock.requests.length = 0;
    mock.failOn = (req) =>
      req.method === "POST" &&
      req.path === "/v3/workspaces/test-ws/peers/test-user/chat" &&
      !mock.peers.has("test-ws:test-user")
        ? { status: 404, body: { detail: "Peer not found" } }
        : null;
    const chatFallback = await client.callTool("honcho_chat", { query: "Fallback?" });
    expect(chatFallback.isError).toBeUndefined();
    expect(chatFallback.content[0].text).toContain("peer-chat(test-user@test-ws");
    expect(mock.requests.filter((r) => r.path === "/v3/workspaces")).toHaveLength(1);
    expect(mock.requests.filter((r) => r.path === "/v3/workspaces/test-ws/peers")).toHaveLength(1);

    mock.requests.length = 0;
    mock.workspaces.delete("test-ws");
    mock.failOn = (req) =>
      (req.path === "/v3/workspaces/test-ws/search" ||
        req.path === "/v3/workspaces/test-ws/conclusions/query") &&
      !mock.workspaces.has("test-ws")
        ? { status: 404, body: { detail: "Workspace not found" } }
        : null;
    const searchFallback = await client.callTool("honcho_search", { query: "Derived" });
    expect(searchFallback.isError).toBeUndefined();
    expect(searchFallback.content[0].text).toContain("Derived conclusions (2):");
    expect(searchFallback.content[0].text).toContain("conc-derived-1");
    expect(searchFallback.content[0].text).toContain("Messages (0):");
    expect(mock.requests.filter((r) => r.path === "/v3/workspaces")).toHaveLength(1);
  });

  test("honcho_setup and honcho_status MCP wiring enforces identity and pin guards and masks auth", async () => {
    seedStandardFixtures(mock);
    const sandbox = makeTempSandbox();
    const client = spawnClient(sandbox);
    await client.initialize();

    const cloudSetup = await client.callTool("honcho_setup", {
      workspace: "my-ws",
      peer_name: "zaher",
    });
    expect(cloudSetup.isError).toBeUndefined();
    expect(JSON.parse(cloudSetup.content[0].text)).toMatchObject({
      created: true,
      placeholders: ["apiKey"],
    });

    const overwriteBlocked = await client.callTool("honcho_setup", {
      workspace: "sneaky-ws",
    });
    expect(overwriteBlocked.isError).toBe(true);
    expect(overwriteBlocked.content[0].text).toContain("honcho_set_config");
    expect(JSON.parse(readFileSync(sandbox.configPath, "utf8")).hosts.agy.workspace).toBe(
      "my-ws",
    );

    const phStatus = await client.callTool("honcho_status", {});
    expect(JSON.parse(phStatus.content[0].text)).toMatchObject({
      configValid: false,
      connected: false,
    });
    expect(mock.requests).toHaveLength(0);

    mkdirSync(join(sandbox.projectDir, ".honcho"), { recursive: true });
    writeFileSync(join(sandbox.projectDir, ".honcho", "config.json"), JSON.stringify({ workspace: "pinned-ws" }));
    const pinnedRes = await client.callTool("honcho_setup", { workspace: "override-ws" });
    expect(pinnedRes.isError).toBe(true);
    expect(pinnedRes.content[0].text).toContain("repo-local config");

    rmSync(join(sandbox.projectDir, ".honcho"), { recursive: true, force: true });
    writeAgyConfig(sandbox.configPath);
    const okStatus = await client.callTool("honcho_status", {});
    expect(okStatus.content[0].text).not.toContain(TEST_SECRET);
    expect(JSON.parse(okStatus.content[0].text)).toMatchObject({
      configValid: true,
      connected: true,
      queue: { available: true, totalWorkUnits: 3 },
      conclusions: { available: true, count: 3 },
    });
    expect(
      mock.requests.filter((r) => r.method === "POST" && (r.path === "/v3/workspaces" || r.path.endsWith("/peers"))),
    ).toHaveLength(0);
  });

  test("listRoots filtering and explicit cwd validation", async () => {
    const sandbox = makeTempSandbox();
    const pluginDir = join(sandbox.root, "honcho");
    const dummyFile = join(sandbox.root, "not-a-dir.txt");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(dummyFile, "hello");
    writeAgyConfig(sandbox.configPath, { sessionStrategy: "per-directory" });

    const rootsClient = spawnClient(
      sandbox,
      { AGY_PROJECT_DIR: undefined, PLUGIN_ROOT: pluginDir, PWD: pluginDir },
      pluginDir,
      {
        roots: [
          { uri: `${pathToFileURL(sandbox.projectDir).href}?x=1` },
          { uri: `${pathToFileURL(sandbox.projectDir).href}#frag` },
          { uri: "file:////server/share" },
          { uri: pathToFileURL(pluginDir).href },
          { uri: pathToFileURL(sandbox.projectDir).href },
        ],
      },
    );
    await rootsClient.initialize();
    const rootsReport = JSON.parse((await rootsClient.callTool("honcho_status", {})).content[0].text) as {
      cwd: string;
      session: { resolvedName: string | null };
      problems: Array<{ code: string }>;
    };
    expect(rootsReport.cwd).toBe(sandbox.projectDir);
    expect(rootsReport.session.resolvedName).toBe("repo-alpha");
    expect(rootsReport.problems.some((p) => p.code === "mcp-cwd-plugin-root")).toBe(false);

    for (const badCwd of [
      "relative/path",
      join(sandbox.root, "does-not-exist"),
      dummyFile,
      "   ",
      `${sandbox.projectDir}\0bad`,
      "\\\\host\\share",
      "\\/host/share",
    ]) {
      expect((await rootsClient.callTool("honcho_status", { cwd: badCwd })).isError).toBe(true);
    }
  });

  test("PLUGIN_ROOT and repo-local parse/invalid-pin guards isolate refusals without mutating config", async () => {
    const freshSandbox = makeTempSandbox();
    const pluginDir = join(freshSandbox.root, "honcho");
    const pluginSubDir = join(pluginDir, "scripts");
    mkdirSync(pluginSubDir, { recursive: true });

    const freshClient = spawnClient(
      freshSandbox,
      { AGY_PROJECT_DIR: undefined, PLUGIN_ROOT: pluginDir, PWD: pluginDir },
      pluginDir,
    );
    await freshClient.initialize();

    const setupInPlugin = await freshClient.callTool("honcho_setup", { workspace: "new-ws" });
    expect(setupInPlugin.isError).toBe(true);
    expect(setupInPlugin.content[0].text).toContain("plugin directory");
    expect(existsSync(freshSandbox.configPath)).toBe(false);

    mkdirSync(join(freshSandbox.projectDir, ".honcho"), { recursive: true });
    writeFileSync(join(freshSandbox.projectDir, ".honcho", "config.json"), "{bad json");
    const setupOnParseError = await freshClient.callTool("honcho_setup", {
      workspace: "new-ws",
      cwd: freshSandbox.projectDir,
    });
    expect(setupOnParseError.isError).toBe(true);
    expect(setupOnParseError.content[0].text).toContain("parse error");
    expect(existsSync(freshSandbox.configPath)).toBe(false);

    writeAgyConfig(freshSandbox.configPath, { sessionStrategy: "per-directory" });
    const beforeSetConfig = readFileSync(freshSandbox.configPath, "utf8");

    const expReport = JSON.parse(
      (await freshClient.callTool("honcho_status", { cwd: pluginSubDir })).content[0].text,
    ) as {
      session: { resolvedName: string | null; scopes: string[] };
      problems: Array<{ code: string }>;
    };
    expect(expReport.session.resolvedName).toBeNull();
    expect(expReport.session.scopes).toEqual([]);
    expect(expReport.problems.some((p) => p.code === "mcp-cwd-plugin-root")).toBe(true);

    expect((await freshClient.callTool("honcho_search", { query: "x", scope: "session" })).isError).toBe(true);
    expect(
      (await freshClient.callTool("honcho_create_conclusion", { content: "x", session_scoped: true })).isError,
    ).toBe(true);
    expect(
      (await freshClient.callTool("honcho_set_config", { field: "sessionStrategy", value: "per-chat" })).isError,
    ).toBe(true);

    const setParseError = await freshClient.callTool("honcho_set_config", {
      field: "sessionStrategy",
      value: "per-chat",
      cwd: freshSandbox.projectDir,
    });
    expect(setParseError.isError).toBe(true);
    expect(setParseError.content[0].text).toContain("parse error");
    expect(readFileSync(freshSandbox.configPath, "utf8")).toBe(beforeSetConfig);

    writeFileSync(
      join(freshSandbox.projectDir, ".honcho", "config.json"),
      JSON.stringify({ sessionStrategy: "directory" }),
    );
    const setInvalidPin = await freshClient.callTool("honcho_set_config", {
      field: "sessionStrategy",
      value: "per-directory",
      cwd: freshSandbox.projectDir,
    });
    expect(setInvalidPin.isError).toBe(true);
    expect(setInvalidPin.content[0].text).toContain("repo-local config");
    expect(readFileSync(freshSandbox.configPath, "utf8")).toBe(beforeSetConfig);
  });

  test("stalled listRoots cancels at 1s timeout and falls back cleanly", async () => {
    const sandbox = makeTempSandbox();
    const pluginDir = join(sandbox.root, "honcho");
    mkdirSync(pluginDir, { recursive: true });
    writeAgyConfig(sandbox.configPath, { sessionStrategy: "per-directory" });

    const stallClient = spawnClient(
      sandbox,
      { AGY_PROJECT_DIR: undefined, PLUGIN_ROOT: pluginDir, PWD: pluginDir },
      pluginDir,
      { stallRoots: true },
    );
    await stallClient.initialize();
    const stallReport = JSON.parse(
      (await stallClient.callTool("honcho_status", {})).content[0].text,
    ) as {
      session: { resolvedName: string | null; scopes: string[] };
      problems: Array<{ code: string }>;
    };
    expect(stallReport.session.resolvedName).toBeNull();
    expect(stallReport.session.scopes).toEqual([]);
    expect(stallReport.problems.some((p) => p.code === "mcp-cwd-plugin-root")).toBe(true);
    expect(stallClient.receivedNotifications).toContain("notifications/cancelled");
  }, 10_000);
});
